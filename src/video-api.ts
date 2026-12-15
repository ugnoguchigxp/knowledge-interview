import { createReadStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type, type Static } from 'typebox';
import { type Config, Problem } from './config.js';
import { type VideoApprovalInput, type VideoEditInput, videoApprovalInput, videoEditInput } from './contracts.js';
import { ocrSecretScan } from './presentation/inspect.js';
import type { Redactor } from './redact.js';
import type { Store } from './store.js';
import { renderVideo } from './video-export.js';

const output = Type.Object({
  revision: Type.String({ minLength: 1, maxLength: 100 }), audience: Type.Enum(['review', 'approved']),
}, { additionalProperties: false });
type Params = { asset: string };

export function registerVideoRoutes(app: FastifyInstance, config: Config, store: Store, actor: (req: FastifyRequest) => string,
  redactorFor: (project: string) => Promise<Redactor>) {
  const route = '/api/assets/:asset/video-edit';
  const check = async (project: string, clips: VideoEditInput['clips']) => {
    const redactor = await redactorFor(project);
    if (redactor.containsValue(clips).length || redactor.contains(clips.map(c => c.caption).join('')).length) {
      throw new Problem(422, '編集内容に登録済みの秘密情報が含まれています。');
    }
    return redactor;
  };
  app.get<{ Params: Params }>(route, async req => ({ edit: store.videoEdit(req.params.asset, actor(req)) }));
  app.put<{ Params: Params; Body: VideoEditInput }>(route, { schema: { body: videoEditInput } }, async req => {
    const user = actor(req);
    const asset = store.assetFor(req.params.asset, user, 'editor');
    await check(asset.projectId, req.body.clips);
    return store.saveVideoEdit(asset.id, user, req.body);
  });
  app.post<{ Params: Params; Body: VideoApprovalInput }>(route + '/approve', { schema: { body: videoApprovalInput } }, async req => {
    const user = actor(req);
    const asset = store.assetFor(req.params.asset, user, 'reviewer');
    const edit = store.videoEdit(asset.id, user);
    if (!edit || !asset.prepared) throw new Problem(409, '再生できる編集版を選んでください。');
    await check(asset.projectId, edit.clips);
    return store.approveVideoEdit(asset.id, user, req.body);
  });
  let rendering = false;
  app.post<{ Params: Params; Body: Static<typeof output> }>(route + '/export', { schema: { body: output } }, async (req, reply) => {
    const user = actor(req);
    const { revision, audience } = req.body;
    const review = audience === 'review';
    const current = () => store.videoForExport(req.params.asset, actor(req), revision, audience);
    const { asset, edit, approvalId } = current();
    const redactor = await check(asset.projectId, edit.clips);
    if (!review && asset.capture === 'screen' && !(config.python && config.ocrModel)) {
      throw new Problem(422, '画面録画の共有用MP4には秘密情報を検査するOCRの設定が必要です。');
    }
    if (rendering) throw new Problem(429, '動画の書き出し中です。完了後にもう一度お試しください。');
    rendering = true;
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.raw.once('close', abort);
    let dir: string | undefined;
    try {
      dir = await mkdtemp(join(tmpdir(), 'ki-video-'));
      const { path, timeline } = await renderVideo(config, asset, edit, review, dir, controller.signal);
      if (!review && asset.capture === 'screen') {
        const hits = await ocrSecretScan(config, path, timeline, redactor, dir, controller.signal);
        if (!hits || hits.length) throw new Problem(422, '画面に秘密情報が含まれているか、検査できません。');
      }
      await check(asset.projectId, edit.clips);
      controller.signal.throwIfAborted();
      // 書き出し中に取り消しと再承認があった場合も、開始時の承認を使わない。
      if (current().approvalId !== approvalId && !review) throw new Problem(409, '承認が変更されました。再度書き出してください。');
      store.recordExport(asset.projectId, user, 'video.export.' + audience, revision);
      const stream = createReadStream(path);
      const temporary = dir;
      stream.once('close', () => { void rm(temporary, { recursive: true, force: true }).catch(err => req.log.warn(err)); });
      return reply.type('video/mp4').header('Cache-Control', 'private, no-store')
        .header('Content-Disposition', 'attachment; filename="video-' + audience + '.mp4"').send(stream);
    } catch (error) {
      if (dir) await rm(dir, { recursive: true, force: true });
      throw error;
    } finally {
      rendering = false;
      reply.raw.off('close', abort);
    }
  });
}
