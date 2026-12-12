/** 解説動画のHTTP API。担当: integration */
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type, type Static } from 'typebox';
import { readRange } from '../api.js';
import { Problem, type Config } from '../config.js';
import { roles } from '../contracts.js';
import type { Store } from '../store.js';
import type { Vault } from '../vault.js';
import {
  presentationCheckInput, presentationCreateInput, presentationOpsInput, presentationSaveInput, publishConsentInput, renderInput,
  type PresentationBody, type PresentationCreateInput, type PresentationRevision, type RenderJob,
} from './contracts.js';
import { acceptBody, approvalProblems, draftBody, inspectRevision, secretNamesIn } from './facts.js';
import { textsOf } from './gate.js';
import { defaultDeps, renderFile, renderPreviewStill, type RenderDeps } from './job.js';
import { applyOps } from './ops.js';
import { exportPresentationPackage } from './package.js';
import { plainLanguage } from './rewrite.js';

const strict = { additionalProperties: false };
const identifier = Type.String({ minLength: 1, maxLength: 100 });
const baseInput = Type.Object({ base: identifier }, strict);
const rewriteInput = Type.Object({ sceneId: identifier }, strict);
const stillQuery = Type.Object({
  at: Type.String({ pattern: '^[0-9]{1,16}$' }),
  revision: Type.Optional(identifier),
}, strict);
const downloadQuery = Type.Object({ download: Type.Optional(Type.Literal('1')) }, strict);

/** 静止画の生成にかける時間の上限。 */
const stillTimeoutMs = 60_000;

async function serveFile(request: FastifyRequest, reply: FastifyReply, path: string, type: string, filename?: string) {
  const info = await stat(path).catch(() => { throw new Problem(404, '成果物を参照できません。'); });
  reply.type(type).header('Accept-Ranges', 'bytes').header('Cache-Control', 'private, no-store');
  if (filename) reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(filename));
  if (request.headers.range) {
    const range = readRange(request.headers.range, info.size);
    if (!range) return reply.code(416).header('Content-Range', 'bytes */' + info.size).send();
    reply.code(206).header('Content-Range', 'bytes ' + range.start + '-' + range.end + '/' + info.size)
      .header('Content-Length', String(range.end - range.start + 1));
    return reply.send(createReadStream(path, range));
  }
  reply.header('Content-Length', String(info.size));
  return reply.send(createReadStream(path));
}

export function registerPresentationRoutes(app: FastifyInstance, config: Config, store: Store, vault: Vault,
  actor: (req: FastifyRequest) => string, deps: RenderDeps = defaultDeps): void {
  const isEditor = (project: string, user: string) => roles.indexOf(store.access(project, user)) >= roles.indexOf('editor');

  const checked = (project: string, body: PresentationBody) => acceptBody(config, store, vault, project, body);
  /** 描画ジョブの閲覧。公開用は閲覧者から、レビュー用は編集者から。 */
  function renderOf(req: FastifyRequest, id: string) {
    const audience = store.render(id).audience;
    return store.renderFor(id, actor(req), audience === 'approved' ? 'viewer' : 'editor');
  }
  function successful(render: RenderJob) {
    if (render.state !== 'succeeded' || !render.output) throw new Problem(409, '描画が完了していません。');
    return render.output;
  }
  /** 配信の直前に、描画した版の本文に登録済みの秘密情報の値がないことを確かめる（描画後に登録された値も含む）。 */
  async function deliverable(req: FastifyRequest, id: string) {
    const { render, item } = renderOf(req, id);
    const output = successful(render);
    const revision = store.presentationRevisionOf(item.id, render.revisionId);
    if ((await secretNamesIn(store, vault, item.projectId, textsOf(revision.body))).length) {
      throw new Problem(409, '登録済みの秘密情報の値が含まれるため、この動画は配信できません。構成を直して描画し直してください。');
    }
    return { render, output };
  }

  app.get<{ Params: { project: string } }>('/api/projects/:project/presentations', async (req) =>
    store.presentations(req.params.project, actor(req)));

  app.post<{ Params: { project: string }; Body: PresentationCreateInput }>('/api/projects/:project/presentations', {
    schema: { body: presentationCreateInput },
  }, async (req, reply) => {
    const user = actor(req);
    store.access(req.params.project, user, 'editor');
    const body = await checked(req.params.project, draftBody(config, store, req.params.project, req.body));
    return reply.code(201).send(store.createPresentation(req.params.project, user, body));
  });

  app.get<{ Params: { id: string } }>('/api/presentations/:id', async (req) => {
    const user = actor(req);
    const item = store.presentationFor(req.params.id, user);
    const editor = isEditor(item.projectId, user);
    const { lint, gate } = await inspectRevision(config, store, vault, item.draft);
    return {
      item,
      revisions: editor ? store.presentationRevisions(item.id, 20) : [item.draft],
      renders: store.renders(item.id, user),
      // 公開の条件の詳細（秘密情報の名前など）は編集者以上にだけ見せる。
      lint: editor ? lint : [],
      gate: editor ? gate : { ok: gate.ok, problems: [], warnings: [] },
    };
  });

  app.put<{ Params: { id: string }; Body: Static<typeof presentationSaveInput> }>('/api/presentations/:id', {
    schema: { body: presentationSaveInput },
  }, async (req) => {
    const user = actor(req);
    const item = store.presentationFor(req.params.id, user, 'editor');
    if (item.draftId !== req.body.base) throw new Problem(409, '解説動画が更新されています。差分を確認してください。');
    return store.savePresentation(item.id, user, req.body.base, await checked(item.projectId, req.body.body));
  });

  app.post<{ Params: { id: string }; Body: Static<typeof presentationOpsInput> }>('/api/presentations/:id/ops', {
    schema: { body: presentationOpsInput },
  }, async (req) => {
    const user = actor(req);
    const item = store.presentationFor(req.params.id, user, 'editor');
    if (item.draftId !== req.body.base) throw new Problem(409, '解説動画が更新されています。差分を確認してください。');
    const body = await checked(item.projectId, applyOps(item.draft.body, req.body.ops));
    return store.savePresentation(item.id, user, req.body.base, body);
  });

  app.get<{ Params: { id: string; revision: string } }>('/api/presentations/:id/revisions/:revision', async (req) => {
    const item = store.presentationFor(req.params.id, actor(req), 'editor');
    return store.presentationRevisionOf(item.id, req.params.revision);
  });

  app.post<{ Params: { id: string }; Body: Static<typeof presentationCheckInput> }>('/api/presentations/:id/checks', {
    schema: { body: presentationCheckInput },
  }, async (req) => store.recordPresentationCheck(req.params.id, actor(req), req.body.base, req.body.sceneId, req.body.kind));

  app.post<{ Params: { id: string }; Body: { base: string } }>('/api/presentations/:id/approve', {
    schema: { body: baseInput },
  }, async (req) => {
    const user = actor(req);
    const item = store.presentationFor(req.params.id, user, 'reviewer');
    const problems: string[] = [];
    if (item.draftId === req.body.base) {
      // OCRは公開用の描画で必須にする。承認では文字の検査までを行う。
      problems.push(...await approvalProblems(config, store, vault, item));
    }
    return store.approvePresentation(item.id, user, req.body.base, problems);
  });

  app.delete<{ Params: { id: string } }>('/api/presentations/:id', async (req, reply) => {
    store.deletePresentation(req.params.id, actor(req));
    return reply.code(204).send();
  });

  // 静止画。ブラウザを使うため同時に1件だけ処理し、混んでいれば待たせずに断る。
  let stills = 0;
  app.get<{ Params: { id: string }; Querystring: { at: string; revision?: string } }>('/api/presentations/:id/still', {
    schema: { querystring: stillQuery },
  }, async (req, reply) => {
    const user = actor(req);
    const item = store.presentationFor(req.params.id, user, 'editor');
    const revision: PresentationRevision = req.query.revision ? store.presentationRevisionOf(item.id, req.query.revision) : item.draft;
    const atUs = Number(req.query.at);
    if (!Number.isSafeInteger(atUs)) throw new Problem(400, '時刻を確認してください。');
    if (atUs >= deps.buildTimeline(revision.body).totalUs) throw new Problem(400, '動画の長さを超える時刻です。');
    if (stills >= 1) throw new Problem(429, '静止画を生成中です。しばらくしてからもう一度お試しください。');
    stills += 1;
    try {
      const png = await renderPreviewStill(config, store, revision, atUs, deps, AbortSignal.timeout(stillTimeoutMs));
      return reply.type('image/png').header('Cache-Control', 'private, no-store').send(png);
    } finally {
      stills -= 1;
    }
  });

  app.post<{ Params: { id: string }; Body: Static<typeof rewriteInput> }>('/api/presentations/:id/rewrite', {
    schema: { body: rewriteInput },
  }, async (req) => {
    const item = store.presentationFor(req.params.id, actor(req), 'editor');
    for (const chapter of item.draft.body.chapters) {
      const scene = chapter.scenes.find((entry) => entry.id === req.body.sceneId);
      if (!scene) continue;
      if (scene.narration?.kind !== 'tts') throw new Problem(422, '言い換えできるのは、合成音声の語りがある場面だけです。');
      return plainLanguage(config, scene.narration.text, { kind: scene.role, title: chapter.title }, AbortSignal.timeout(60_000),
        (origin, kind) => store.allowProvider(item.projectId, origin, kind));
    }
    throw new Problem(404, '場面が見つかりません。');
  });

  app.post<{ Params: { id: string }; Body: { base: string } }>('/api/presentations/:id/redraft', {
    schema: { body: baseInput },
  }, async (req) => {
    const user = actor(req);
    const item = store.presentationFor(req.params.id, user, 'editor');
    if (item.draftId !== req.body.base) throw new Problem(409, '解説動画が更新されています。差分を確認してください。');
    const current = item.draft.body;
    // 出典の知識を場面の順に並べる。出典のない（手で足した）場面は引き継がない。
    const itemIds = [...new Set(current.chapters.flatMap((chapter) => chapter.scenes)
      .flatMap((scene) => scene.source.itemId ? [scene.source.itemId] : []))];
    if (!itemIds.length) throw new Problem(422, '出典の知識がないため、下書きを作り直せません。');
    const body = await checked(item.projectId, draftBody(config, store, item.projectId, {
      title: current.title, description: current.description, settings: current.settings, itemIds,
    }));
    return store.savePresentation(item.id, user, req.body.base, body, { repin: true });
  });

  // ---------------------------------------------------------------------------
  // 描画
  // ---------------------------------------------------------------------------
  app.post<{ Params: { id: string }; Body: Static<typeof renderInput> }>('/api/presentations/:id/renders', {
    schema: { body: renderInput },
  }, async (req, reply) => reply.code(202).send(store.enqueueRender(req.params.id, actor(req), req.body)));

  app.get<{ Params: { render: string } }>('/api/renders/:render', async (req) => renderOf(req, req.params.render).render);
  app.post<{ Params: { render: string } }>('/api/renders/:render/cancel', async (req) =>
    store.cancelRender(req.params.render, actor(req)));
  app.post<{ Params: { render: string } }>('/api/renders/:render/retry', async (req) =>
    store.retryRender(req.params.render, actor(req)));

  app.get<{ Params: { render: string }; Querystring: { download?: '1' } }>('/api/renders/:render/video', {
    schema: { querystring: downloadQuery },
  }, async (req, reply) => {
    const { render, output } = await deliverable(req, req.params.render);
    return serveFile(req, reply, renderFile(config, render.id, output.video), 'video/mp4',
      req.query.download ? 'presentation-' + render.id.slice(0, 8) + '.mp4' : undefined);
  });
  app.get<{ Params: { render: string } }>('/api/renders/:render/captions.vtt', async (req, reply) => {
    const { render, output } = await deliverable(req, req.params.render);
    return serveFile(req, reply, renderFile(config, render.id, output.captions), 'text/vtt; charset=utf-8');
  });
  app.get<{ Params: { render: string } }>('/api/renders/:render/chapters.json', async (req, reply) => {
    const { render, output } = await deliverable(req, req.params.render);
    return serveFile(req, reply, renderFile(config, render.id, output.chapters), 'application/json; charset=utf-8');
  });
  app.get<{ Params: { render: string } }>('/api/renders/:render/package', async (req, reply) => {
    const output = await exportPresentationPackage(config, store, vault, req.params.render, actor(req));
    const stream = createReadStream(output.path);
    stream.once('close', () => { void output.cleanup(); });
    return reply.type('application/zip').header('Content-Length', String(output.size)).header('Cache-Control', 'private, no-store')
      .header('Content-Disposition', 'attachment; filename="presentation-' + req.params.render.slice(0, 8) + '.zip"').send(stream);
  });

  // ---------------------------------------------------------------------------
  // 配布同意
  // ---------------------------------------------------------------------------
  app.put<{ Params: { participant: string }; Body: Static<typeof publishConsentInput> }>('/api/participants/:participant/publish-consent', {
    schema: { body: publishConsentInput },
  }, async (req) => store.setPublishConsent(req.params.participant, actor(req), req.body));
}
