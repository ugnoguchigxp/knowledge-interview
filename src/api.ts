import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import files from '@fastify/static';
import { Type, type Static } from 'typebox';
import { Problem, messageOf, type Config } from './config.js';
import {
  captureKinds, editKnowledgeSchema, editScenarioSchema, jobScopes, lectureReviewInput, modes, paramNamePattern, projectInput, providerKinds, roles, teachingNoteInput, updateProjectInput,
  screenSettingsSchema, secretInfoInput, secretValueInput, transcriptInput,
  type CaptureKind, type DocumentLayout, type Evidence, type KnowledgeInput, type Mode, type ProjectInput, type ProviderKind,
  type Role, type ScenarioInput, type SecretInfoInput, type TranscriptInput,
} from './contracts.js';
import { startAddress } from './kt.js';
import { lintScenario } from './codegen.js';
import { formats, generateScenario, guardSecrets, snapshot, templates, writeReport, writeScenario, writeTimeline, type Format, type Template } from './export.js';
import {
  assetDir, containedPath, cutClip, cutOriginalAudio, ffmpegBase, frameAt, framePosition, ingest, waveform,
} from './media.js';
import { run } from './process.js';
import { localModel } from './providers.js';
import { registerVideoRoutes } from './video-api.js';
import { registerDraftRoutes, type DraftTools } from './playwright-draft/api.js';
import { registerPeopleRoutes } from './people-api.js';
import { invalidateSecretExposure } from './presentation/facts.js';
import { registerPresentationRoutes } from './presentation/api.js';
import { purgeFiles } from './purge.js';
import { enqueueVerify, ktModelConfig } from './pipeline.js';
import { localCorrectionModel } from './correction.js';
import { detectRoi } from './screen.js';
import type { Asset, SearchHit, Store, StoredEvidence, Term } from './store.js';
import { openVault, projectRedactor, type Vault } from './vault.js';

const strict = { additionalProperties: false };
/** 意味検索で順位付けする候補の上限。 */
const semanticCandidates = 80;
const stringId = Type.String({ minLength: 1, maxLength: 100 });
const modeSchema = Type.Union(modes.map((m) => Type.Literal(m)));
const roleSchema = Type.Union(roles.map((role) => Type.Literal(role)));
const clock = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const optId = Type.Union([stringId, Type.Null()]);
const section = Type.Object({ startUs: clock, endUs: clock }, strict);
const jobInput = Type.Object({
  mode: modeSchema,
  // verify は対象（シナリオ・版・パラメータ）が必要なため、専用の経路（/api/scenarios/:scenario/verify）からだけ追加できる。
  base: Type.Optional(stringId),
  scope: Type.Optional(Type.Union(jobScopes.filter((value) => value !== 'verify').map((value) => Type.Literal(value)))),
  section: Type.Optional(section),
  startUrl: Type.Optional(Type.String({ minLength: 1, maxLength: 2000 })),
}, strict);
const evidenceInput = Type.Object({
  kind: Type.Union([Type.Literal('image'), Type.Literal('video'), Type.Literal('audio')]),
  startUs: clock, endUs: Type.Optional(clock),
}, strict);
const rect = Type.Object({
  x: Type.Number({ minimum: 0, maximum: 1 }), y: Type.Number({ minimum: 0, maximum: 1 }),
  width: Type.Number({ minimum: 0.001, maximum: 1 }), height: Type.Number({ minimum: 0.001, maximum: 1 }),
}, strict);
const transformInput = Type.Object({
  action: Type.Union([Type.Literal('crop'), Type.Literal('mask'), Type.Literal('annotate')]),
  area: rect,
}, strict);
const termSchema = Type.Object({
  spelling: Type.String({ minLength: 1, maxLength: 150 }),
  alias: Type.String({ maxLength: 150 }),
  reading: Type.String({ maxLength: 150 }),
  approved: Type.Boolean(),
}, strict);
const termsInput = Type.Object({ terms: Type.Array(termSchema, { maxItems: 1000 }) }, strict);
const originPattern = '^https?://[^/\\s?#@]+$';
const originList = (limit: number) => Type.Array(Type.String({ pattern: originPattern, maxLength: 200 }), { maxItems: limit, uniqueItems: true });
const secretName = Type.String({ pattern: paramNamePattern });
const verifyInput = Type.Object({
  browser: Type.Optional(Type.Literal('brave')),
  revision: stringId,
  parameters: Type.Record(secretName, Type.String({ maxLength: 2000 }), { maxProperties: 60 }),
  headed: Type.Boolean(), allowDestructive: Type.Boolean(), mode: Type.Optional(modeSchema),
}, strict);
const scenarioExportQuery = Type.Object({
  audience: Type.Optional(Type.Enum(['review', 'approved'])), format: Type.Optional(Type.Literal('script')),
}, strict);
const daysValue = Type.Integer({ minimum: 1, maximum: 36500 });
const exportQuery = Type.Object({
  audience: Type.Optional(Type.Enum(['review', 'approved'])),
  template: Type.Optional(Type.Enum(Object.keys(templates))),
}, strict);
type ExportQuery = { audience?: 'review' | 'approved'; template?: Template };
function exportOptions(query: ExportQuery) {
  return { audience: query.audience || 'approved' as const, template: query.template || 'interview' as const };
}

function publicAsset(asset: Asset) {
  const { path: _path, prepared, ...rest } = asset;
  return { ...rest, playbackReady: !!prepared, playbackOffsetUs: prepared?.playbackOffsetUs || 0 };
}
function publicEvidence(evidence: StoredEvidence): Evidence {
  const { path: _, ...result } = evidence;
  return result;
}

const clipMime = { image: 'image/png', audio: 'audio/wav', video: 'video/mp4' };
const contentType = (path: string) => {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return ({ mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska',
    wav: 'audio/wav', mp3: 'audio/mpeg', m4a: 'audio/mp4', flac: 'audio/flac', ogg: 'audio/ogg', opus: 'audio/ogg',
  })[ext] || 'application/octet-stream';
};

export function readRange(value: string, size: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!match || (!match[1] && !match[2])) return undefined;
  const first = Number(match[1]);
  const second = Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(second)) return undefined;
  if (!match[1]) return second > 0 ? { start: Math.max(0, size - second), end: size - 1 } : undefined;
  if (first >= size || (match[2] && second < first)) return undefined;
  return { start: first, end: match[2] ? Math.min(second, size - 1) : size - 1 };
}

async function serveMedia(request: FastifyRequest, reply: FastifyReply, path: string, type: string, filename?: string) {
  const fs = await stat(path).catch(() => { throw new Problem(404, 'メディアファイルを参照できません。'); });
  reply.type(type).header('Accept-Ranges', 'bytes').header('Cache-Control', 'private, no-store');
  if (filename) reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(filename));
  if (request.headers.range) {
    const range = readRange(request.headers.range, fs.size);
    if (!range) return reply.code(416).header('Content-Range', 'bytes */' + fs.size).send();
    reply.code(206).header('Content-Range', 'bytes ' + range.start + '-' + range.end + '/' + fs.size)
      .header('Content-Length', String(range.end - range.start + 1));
    return reply.send(createReadStream(path, range));
  }
  reply.header('Content-Length', String(fs.size));
  return reply.send(createReadStream(path));
}

export function createApi(config: Config, store: Store, webRoot = resolve('web/dist'), vault: Vault = openVault(config), draftTools?: DraftTools) {
  const app = Fastify({ logger: false, trustProxy: false, bodyLimit: 4 * 1024 ** 2, ajv: { customOptions: { coerceTypes: false, removeAdditional: false } } });
  const sessionLifetimeMs = 12 * 60 * 60_000;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const digests = Array.from(config.tokens, ([token, name]) => ({ hash: digest(token), name }));
  /** 現在の設定でアクセス鍵を持つ利用者。鍵を外した利用者の既存セッションは受け付けない。 */
  const configuredActors = new Set(config.tokens.values());
  if (configuredActors.size) store.pruneSessionsExcept(Array.from(configuredActors));
  /** 設定済みの全アクセス鍵とSHA-256の定数時間比較をする。どれに一致したかで所要時間が変わらないよう、全件を走査する。 */
  function actorOfToken(candidate: string | undefined): string | null {
    if (!candidate) return null;
    const hash = digest(candidate);
    let found: string | null = null;
    for (const entry of digests) if (timingSafeEqual(hash, entry.hash) && found === null) found = entry.name;
    return found;
  }
  /** セッションIDはCookie値のSHA-256。生の値はDBに置かない。 */
  const sessionId = (cookie: string) => digest(cookie).toString('hex');
  function tokenOf(req: FastifyRequest) {
    return req.headers.cookie?.split(';').map((part) => part.trim()).find((part) => part.startsWith('ki_session='))?.slice(11);
  }
  function actor(req: FastifyRequest): string {
    if (!config.tokens.size) return 'local';
    const direct = actorOfToken(req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1]);
    if (direct) return direct;
    const token = tokenOf(req);
    if (token) {
      const id = sessionId(token);
      const session = store.sessionActor(id, Date.now());
      if (session && configuredActors.has(session)) return session;
      if (session) store.deleteSession(id);
    }
    throw new Problem(401, 'ログインしてください。');
  }
  function sessionCookie(req: FastifyRequest, value: string, maxAge: number) {
    return 'ki_session=' + value + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + maxAge
      + (req.protocol === 'https' || config.secureCookie ? '; Secure' : '');
  }
  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
      .header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; object-src 'none'; frame-ancestors 'none'");
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
    if (!config.tokens.size && !['localhost', '127.0.0.1', '[::1]', '::1'].includes(request.hostname)) {
      throw new Problem(403, 'ローカルから接続してください。');
    }
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.headers.origin) {
      let valid = false;
      try { valid = new URL(request.headers.origin).host === request.headers.host; } catch {}
      if (!valid) throw new Problem(403, 'アプリと同じ接続元から操作してください。');
    }
    if (request.headers['sec-fetch-site'] === 'cross-site' && request.url.startsWith('/api/')) {
      throw new Problem(403, 'アプリと同じ接続元から操作してください。');
    }
  });
  app.setErrorHandler((error, _req, reply) => {
    const failure = error as Error & { statusCode?: number; validation?: unknown; code?: string };
    const status = failure.statusCode && failure.statusCode >= 400 && failure.statusCode <= 599 ? failure.statusCode : 500;
    const message = error instanceof Problem ? error.message : status === 413 ? 'アップロード上限を超えています。'
      : status === 400 ? '入力の形式を確認してください。' : messageOf(error);
    reply.code(status).send({ error: message });
  });

  app.register(multipart, { limits: { files: 1, fields: 0, parts: 1, fileSize: config.maxUploadBytes } });
  if (existsSync(webRoot)) app.register(files, { root: webRoot, prefix: '/', setHeaders(response, file) {
    if (file.endsWith('.html')) response.setHeader('Cache-Control', 'no-cache');
  } });

  app.get('/api/health', async () => ({ ok: true }));
  app.get('/api/session', async (req) => ({ actor: actor(req) }));
  app.post<{ Body: { token: string } }>('/api/session', { schema: { body: Type.Object({
    token: Type.String({ minLength: 24, maxLength: 512 }),
  }, strict) } }, async (req, reply) => {
    const name = actorOfToken(req.body.token);
    if (!name) throw new Problem(401, 'アクセス鍵を確認してください。');
    const time = Date.now();
    store.pruneSessions(time);
    const token = randomBytes(32).toString('base64url');
    store.saveSession(sessionId(token), name, time + sessionLifetimeMs);
    reply.header('Set-Cookie', sessionCookie(req, token, sessionLifetimeMs / 1000));
    return { actor: name };
  });
  app.delete('/api/session', async (req, reply) => {
    const token = tokenOf(req);
    if (token) store.deleteSession(sessionId(token));
    reply.header('Set-Cookie', sessionCookie(req, '', 0));
    return { ok: true };
  });
  const generation = !!(config.llmUrl && config.llmModel || config.knowledgeModel && (config.knowledgeMlx ? config.mlxPython : config.python));
  const redactorFor = (project: string) => projectRedactor(vault, project, store.secretInfos(project).map((secret) => secret.name));
  /** 登録済みの秘密情報の値を含む本文は保存しない。 */
  async function rejectSecrets(project: string, value: unknown) {
    if ((await redactorFor(project)).containsValue(value).length) {
      throw new Problem(422, '本文に登録済みの秘密情報の値が含まれています。値を取り除き、秘密情報の名前（伏字）で参照してください。');
    }
  }
  app.get('/api/capabilities', async (req) => {
    const user = actor(req);
    const model = await ktModelConfig(config);
    const lectures = generation || !!model.knowledgeModel;
    return { brave: !config.tokens.size && !!config.brave && existsSync(config.brave),
      screen: { kt: true, playwright: true, scenes: true, lectures, ocr: !!(config.python && config.ocrModel), vision: !!(config.python && config.visionModel),
        vault: vault.kind, llm: generation },
      correction: config.correctionModel ? 'external' : localCorrectionModel(model) ? 'local' : null,
      fast: !!config.asrUrl || !!config.japaneseAsr || (existsSync(config.whisperBin) && existsSync(config.whisperModel)),
      temporal: !!config.python, aligner: !!(config.python && config.alignmentModel),
      generation,
      search: !!(config.python && (config.embeddingModel || config.rerankerModel)), maxBytes: config.maxUploadBytes,
      origins: Array.from(config.permitted), organization: config.organizationAdmins.has(user) };
  });

  app.get('/api/projects', async (req) => store.listProjects(actor(req)));
  app.post<{ Body: ProjectInput }>('/api/projects', { schema: { body: projectInput } }, async (req, reply) => {
    return reply.code(201).send(store.createProject(actor(req), req.body));
  });
  app.put<{ Params: { project: string }; Body: Static<typeof updateProjectInput> }>('/api/projects/:project',
    { schema: { body: updateProjectInput } }, async (req) => {
      const user = actor(req);
      store.access(req.params.project, user, 'editor');
      await rejectSecrets(req.params.project, req.body.project);
      return store.updateProject(req.params.project, user, req.body.base, req.body.project);
    });
  const notesUrl = '/api/projects/:project/notes';
  app.get<{ Params: { project: string } }>(notesUrl, async req => store.teachingNotes(req.params.project, actor(req)));
  type NoteRequest = { Params: { project: string; note?: string }; Body: Static<typeof teachingNoteInput> };
  const saveNote = async (req: FastifyRequest<NoteRequest>) => {
    const user = actor(req);
    store.access(req.params.project, user, 'editor');
    await rejectSecrets(req.params.project, req.body);
    return store.saveNote(req.params.project, user, req.body, req.params.note);
  };
  app.post<NoteRequest>(notesUrl, { schema: { body: teachingNoteInput } }, saveNote);
  app.put<NoteRequest>(notesUrl + '/:note', { schema: { body: teachingNoteInput } }, saveNote);
  app.delete<{ Params: { project: string; note: string }; Querystring: { revision: string } }>(notesUrl + '/:note',
    { schema: { querystring: Type.Object({ revision: stringId }, strict) } }, async req => {
      store.deleteNote(req.params.project, actor(req), req.params.note, req.query.revision);
      return { ok: true };
    });
  app.get<{ Params: { project: string } }>('/api/projects/:project/members', async (req) =>
    store.members(req.params.project, actor(req)));
  app.get<{ Params: { project: string } }>('/api/projects/:project/audit', async (req) =>
    store.auditTrail(req.params.project, actor(req)));
  app.put<{ Params: { project: string }; Body: { actor: string; role: Role } }>('/api/projects/:project/members', {
    schema: { body: Type.Object({ actor: Type.String({ pattern: '^[A-Za-z0-9_-]{1,50}$' }), role: roleSchema }, strict) },
  }, async (req) => {
    store.grant(req.params.project, actor(req), req.body.actor, req.body.role);
    return { ok: true };
  });
  app.put<{ Params: { project: string }; Body: { origin: string; kind: ProviderKind; allow: boolean } }>(
    '/api/projects/:project/provider-permissions', { schema: { body: Type.Object({
      origin: Type.String({ maxLength: 240 }), kind: Type.Union(providerKinds.map((kind) => Type.Literal(kind))), allow: Type.Boolean(),
    }, strict) } }, async (req) => {
      const origin = req.body.origin;
      if (!config.permitted.has(origin)) throw new Problem(403, '管理者が許可したProviderの接続先を指定してください。');
      store.setProviderPermission(req.params.project, actor(req), origin, req.body.kind, req.body.allow);
      return { ok: true };
    },
  );
  app.get<{ Params: { project: string } }>('/api/projects/:project/provider-permissions', async (req) =>
    store.providerPermissions(req.params.project, actor(req)));
  app.get<{ Params: { project: string } }>('/api/projects/:project/retention', async (req) =>
    ({ days: store.retention(req.params.project, actor(req)) }));
  app.get<{ Params: { project: string }; Querystring: { days?: string } }>('/api/projects/:project/retention/impact', {
    schema: { querystring: Type.Object({ days: Type.Optional(Type.String({ pattern: '^[1-9][0-9]{0,4}$' })) }, strict) },
  }, async (req) => ({ expired: store.retentionImpact(req.params.project, actor(req), req.query.days ? Number(req.query.days) : null) }));
  app.put<{ Params: { project: string }; Body: { days: number | null } }>('/api/projects/:project/retention', {
    schema: { body: Type.Object({ days: Type.Union([daysValue, Type.Null()]) }, strict) },
  }, async (req) => {
    store.setRetention(req.params.project, actor(req), req.body.days);
    return { days: req.body.days };
  });
  /** 承認済みの知識が引用した根拠の ID。閲覧者にはこれだけを見せる。 */
  const approvedEvidence = (assetId: string) => new Set(store.publicItems(assetId).flatMap((item) =>
    item.revision.body.claims.flatMap((claim) => claim.evidenceIds)));
  /** 閲覧者向けの場面画像: 承認済みの知識が引用したものだけ。読み取りの文字と除外の記録は返さない。 */
  const viewerKeyframes = (asset: Asset, approved: ReadonlySet<string>) => ({
    keyframes: asset.keyframes.filter((keyframe) => approved.has(keyframe.evidenceId))
      .map(({ ocr: _ocr, description: _description, ...keyframe }) => keyframe),
    keyframeExclusions: [],
  });
  app.get<{ Params: { project: string } }>('/api/projects/:project/assets', async (req) => {
    const user = actor(req);
    const assets = store.listAssets(req.params.project, user);
    if (store.access(req.params.project, user) !== 'viewer') return assets.map(publicAsset);
    return assets.map((asset) => publicAsset({ ...asset, groups: [], ...viewerKeyframes(asset, approvedEvidence(asset.id)) }));
  });
  app.post<{ Params: { project: string }; Querystring: { mode?: Mode; consent?: string; capture?: CaptureKind; scope?: 'media' | 'all' | 'kt' | 'playwright' } }>('/api/projects/:project/assets', {
    schema: { querystring: Type.Object({
      mode: Type.Optional(modeSchema), consent: Type.Literal('yes'), capture: Type.Optional(Type.Enum(captureKinds)),
      scope: Type.Optional(Type.Enum(['all', 'media', 'kt', 'playwright'])),
    }, strict) },
  }, async (req, reply) => {
    const name = actor(req);
    const project = req.params.project;
    store.access(project, name, 'editor');
    const id = randomUUID();
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.raw.once('aborted', abort);
    try {
      const part = await req.file();
      if (!part) throw new Problem(400, 'メディアファイルを選んでください。');
      const input = await ingest(config, id, part.filename, part.file, () => part.file.truncated, controller.signal);
      const value = store.registerAsset(project, name, id, input, req.query.mode || 'Fast', req.query.capture || 'camera', req.query.scope);
      return reply.code(201).send({ asset: publicAsset(value.asset), job: value.job });
    } catch (error) {
      await rm(assetDir(config, id), { recursive: true, force: true });
      throw error;
    } finally {
      req.raw.off('aborted', abort);
    }
  });
  app.get<{ Params: { asset: string } }>('/api/assets/:asset', async (req) => {
    const user = actor(req);
    const asset = store.assetFor(req.params.asset, user);
    const role = store.access(asset.projectId, user);
    const approved = role === 'viewer' ? approvedEvidence(asset.id) : undefined;
    const items = role === 'viewer' ? store.publicItems(asset.id).map((item) => ({
      id: item.id, assetId: asset.id, draftId: item.revision.id, publishedId: item.revision.id,
      status: 'approved', origin: 'human', draft: { ...item.revision, body: { ...item.revision.body, related: [] } },
    })) : store.items(asset.id).map((item) => ({
      ...item,
      draft: { ...item.draft, body: { ...item.draft.body, related: item.draft.body.related.filter((related) => {
        try { store.assetFor(store.item(related).assetId, user); return true; } catch { return false; }
      }) } },
    }));
    const transcript = store.transcripts(asset.id);
    const quotes = new Map<string, Set<string>>();
    if (role === 'viewer') for (const { draft } of items) {
      if (!draft.transcriptId) continue;
      const ids = quotes.get(draft.transcriptId) || new Set<string>();
      for (const claim of draft.body.claims) for (const id of claim.segmentIds) ids.add(id);
      quotes.set(draft.transcriptId, ids);
    }
    const layout = store.layout(asset.id);
    return {
      // 閲覧者には、承認済みの知識が引用した場面画像だけを見せる。除外の記録は編集者にだけ返す。
      asset: publicAsset(role === 'viewer' ? { ...asset, prepared: null, transcriptId: null, groups: [],
        ...viewerKeyframes(asset, approved ?? new Set()) } : asset), role,
      lectures: role === 'viewer' || !asset.info.video ? [] : store.lectures(asset.id),
      jobs: role === 'viewer' ? [] : store.jobs(asset.id),
      stages: role === 'viewer' ? [] : store.stageRuns(asset.id),
      transcripts: role === 'viewer' ? transcript.filter((entry) => quotes.has(entry.id)).map((entry) => ({
        ...entry, parent: null, segments: entry.segments.filter((segment) => quotes.get(entry.id)!.has(segment.id)).map(({ speaker: _speaker, ...segment }) => segment),
      })) : transcript,
      evidence: store.evidence(asset.id).filter((entry) => !approved || approved.has(entry.id)).map(publicEvidence),
      items, layout: role === 'viewer' ? { ...layout, introduction: '', order: layout.order.filter((id) => items.some((item) => item.id === id)) } : layout,
      selections: role === 'viewer' ? {} : store.selections(asset.id),
    };
  });
  app.delete<{ Params: { asset: string } }>('/api/assets/:asset', async (req) => {
    const { id, renderIds } = store.deleteAsset(req.params.asset, actor(req));
    const { purgePending } = await purgeFiles(config, store, [id], renderIds);
    return { ok: true, purgePending };
  });
  app.get<{ Params: { asset: string } }>('/api/assets/:asset/play', async (req, reply) => {
    const asset = store.assetFor(req.params.asset, actor(req), 'editor');
    if (!asset.prepared) throw new Problem(404, 'プレビューを準備しています。');
    const path = containedPath(assetDir(config, asset.id), asset.prepared.playback);
    return serveMedia(req, reply, path, contentType(path));
  });
  app.get<{ Params: { asset: string } }>('/api/assets/:asset/original', async (req, reply) => {
    const asset = store.assetFor(req.params.asset, actor(req), 'editor');
    const path = containedPath(assetDir(config, asset.id), asset.path);
    return serveMedia(req, reply, path, contentType(path), asset.name);
  });
  app.get<{ Params: { asset: string } }>('/api/assets/:asset/waveform', async (req) => {
    const asset = store.assetFor(req.params.asset, actor(req), 'editor');
    const audio = asset.prepared?.audio;
    return { peaks: audio ? await waveform(containedPath(assetDir(config, asset.id), audio)) : [], durationUs: asset.info.durationUs };
  });
  app.get<{ Params: { asset: string }; Querystring: { at: string; direction: 'next' | 'previous' } }>(
    '/api/assets/:asset/frame-position', { schema: { querystring: Type.Object({
      at: Type.String({ pattern: '^\\d{1,15}$' }), direction: Type.Enum(['next', 'previous']),
    }, strict) } }, async (req) => {
      const asset = store.assetFor(req.params.asset, actor(req), 'editor');
      return framePosition(config, containedPath(assetDir(config, asset.id), asset.path), asset.info, Number(req.query.at), req.query.direction);
    });

  app.get<{ Params: { asset: string } }>('/api/assets/:asset/events', async (req, reply) => {
    const name = actor(req);
    const asset = store.assetFor(req.params.asset, name, 'editor');
    reply.hijack();
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    reply.raw.write(': connected\n\n');
    let cursor = Number(req.headers['last-event-id']) || 0;
    let pulse = 0;
    const emit = () => {
      try {
        store.assetFor(asset.id, name, 'editor');
        if (!cursor) {
          const snapshot = store.jobSnapshot(asset.id);
          cursor = snapshot.id;
          reply.raw.write('id: ' + cursor + '\ndata: ' + JSON.stringify(snapshot.jobs) + '\n\n');
          return;
        }
        const events = store.eventsAfter(asset.id, cursor);
        if (events.length) for (const entry of events) {
          cursor = entry.id;
          if (!reply.raw.write('id: ' + cursor + '\ndata: ' + entry.value + '\n\n')) break;
        }
        else if (++pulse % 12 === 0) {
          reply.raw.write(': heartbeat\n\n');
        }
      } catch { reply.raw.end(); }
    };
    emit();
    const timer = setInterval(emit, 1000);
    timer.unref();
    reply.raw.once('close', () => clearInterval(timer));
  });
  app.post<{ Params: { asset: string }; Body: Static<typeof jobInput> }>('/api/assets/:asset/jobs', {
    schema: { body: jobInput },
  }, async (req, reply) => {
    const asset = store.assetFor(req.params.asset, actor(req), 'editor');
    if ((req.body.scope === 'correction' || req.body.scope === 'dictionary') && req.body.base !== asset.transcriptId) {
      throw new Problem(409, '採用版が変わっています。文字起こしを再読み込みしてください。');
    }
    let startUrl: string | undefined;
    if (req.body.startUrl) {
      try { startUrl = startAddress(req.body.startUrl); }
      catch { throw new Problem(422, '認証情報やクエリを含まない検証用 URL を指定してください。'); }
      await rejectSecrets(asset.projectId, startUrl);
    }
    return reply.code(202).send(store.enqueue(asset.id, req.body.mode, req.body.scope || 'all', req.body.section || null, null, startUrl));
  });
  for (const operation of ['cancel', 'retry'] as const) {
    app.post<{ Params: { job: string } }>('/api/jobs/:job/' + operation, async (req) => {
      const job = store.job(req.params.job);
      // 所有者の操作が必要な検証は再実行も所有者に限る
      const role = operation === 'retry' && job.scope === 'verify' && (job.target?.allowDestructive || job.target?.browser === 'brave') ? 'owner' : 'editor';
      store.assetFor(job.assetId, actor(req), role);
      return store[operation](job.id);
    });
  }
  app.put<{ Params: { asset: string; point: string }; Body: Static<typeof lectureReviewInput> }>(
    '/api/assets/:asset/lectures/:point', { schema: { body: lectureReviewInput } }, async req => {
      const user = actor(req);
      const { asset, point } = req.params;
      const target = store.assetFor(asset, user, 'editor');
      if (req.body.correction) await rejectSecrets(target.projectId, req.body.correction);
      return store.reviewLecture(asset, user, point, req.body);
    });
  app.put<{ Params: { asset: string }; Body: TranscriptInput }>('/api/assets/:asset/transcript', {
    schema: { body: transcriptInput },
  }, async (req) => {
    const user = actor(req);
    const asset = store.assetFor(req.params.asset, user, 'editor');
    // 人の編集にも値が混ざりうるため、保存の前に伏字にする。
    const redactor = await redactorFor(asset.projectId);
    const input = redactor.empty ? req.body : { ...req.body, segments: redactor.segments(req.body.segments).segments };
    return store.saveTranscript(asset.id, user, input);
  });
  app.post<{ Params: { asset: string; transcript: string }; Body: { base: string | null; selected?: string[] } }>(
    '/api/assets/:asset/transcripts/:transcript/adopt',
    { schema: { body: Type.Object({ base: optId, selected: Type.Optional(Type.Array(stringId, { minItems: 1, maxItems: 10000 })) }, strict) } },
    async (req) => store.adoptTranscript(req.params.asset, actor(req), req.params.transcript, req.body.base, req.body.selected),
  );
  app.put<{ Params: { asset: string }; Body: { group: string; evidence: string | null } }>(
    '/api/assets/:asset/candidate-reviews', { schema: { body: Type.Object({ group: stringId, evidence: optId }, strict) } },
    async (req) => {
      store.selectEvidence(req.params.asset, actor(req), req.body.group, req.body.evidence);
      return { ok: true };
    });

  const evidenceFor = (id: string, user: string, minimum: Role = 'viewer') => {
    const evidence = store.evidenceById(id);
    const asset = store.assetFor(evidence.assetId, user, minimum);
    if (store.access(asset.projectId, user) === 'viewer' && !store.publicItems(asset.id).some((entry) =>
      entry.revision.body.claims.some((claim) => claim.evidenceIds.includes(id)))) {
      throw new Problem(404, '承認済みの根拠メディアを参照してください。');
    }
    return { asset, evidence };
  };
  app.get<{ Params: { evidence: string }; Querystring: { download?: string } }>('/api/evidence/:evidence', async (req, reply) => {
    const { asset, evidence } = evidenceFor(req.params.evidence, actor(req));
    return serveMedia(req, reply, containedPath(assetDir(config, asset.id), evidence.path),
      evidence.kind === 'image' && evidence.path.endsWith('.webp') ? 'image/webp' : clipMime[evidence.kind],
      req.query.download === 'yes' ? evidence.path : undefined);
  });
  app.post<{ Params: { asset: string }; Body: Static<typeof evidenceInput> }>(
    '/api/assets/:asset/evidence', { schema: { body: evidenceInput } }, async (req, reply) => {
      const user = actor(req);
      const asset = store.assetFor(req.params.asset, user, 'editor');
      const directory = assetDir(config, asset.id);
      const { kind, startUs, endUs } = req.body;
      if (startUs >= asset.info.durationUs || (kind !== 'image' &&
          (!endUs || endUs <= startUs || endUs > asset.info.durationUs || endUs - startUs > 120_000_000))) {
        throw new Problem(400, '原本内の開始と終了を指定してください。クリップは120秒以内です。');
      }
      const id = randomUUID();
      const path = id + ({ image: '.png', video: '.mp4', audio: '.wav' })[kind];
      const destination = containedPath(directory, path);
      const original = containedPath(directory, asset.path);
      let info: Pick<Evidence, 'pts' | 'timeBase' | 'startUs'> = { pts: null, timeBase: null, startUs };
      try {
        if (kind === 'image') info = await frameAt(config, original, asset.info, startUs, destination);
        else if (kind === 'audio') await cutOriginalAudio(config, original, asset.info, startUs, endUs!, destination);
        else {
          if (!asset.info.video || !asset.prepared) throw new Problem(422, '閲覧用動画を準備してから切り出してください。');
          const offset = asset.prepared.playbackOffsetUs;
          await cutClip(config, containedPath(directory, asset.prepared.playback), Math.max(0, startUs - offset), endUs! - offset, destination, false);
        }
        store.assetFor(asset.id, user, 'editor');
        return reply.code(201).send(publicEvidence(store.addEvidence({
          id, assetId: asset.id, kind, path, ...info, endUs: kind === 'image' ? null : endUs!, reason: '担当者が指定した時刻', parentId: null,
          streamIndex: kind === 'audio' ? asset.info.audio?.index : asset.info.video?.index,
        })));
      } catch (error) { await rm(destination, { force: true }); throw error; }
    },
  );
  app.post<{ Params: { evidence: string }; Body: Static<typeof transformInput> }>('/api/evidence/:evidence/transform',
    { schema: { body: transformInput } }, async (req, reply) => {
      const user = actor(req);
      const { asset, evidence } = evidenceFor(req.params.evidence, user, 'editor');
      if (evidence.kind !== 'image') throw new Problem(422, '画像を選んでください。');
      const { action, area } = req.body;
      if (area.x + area.width > 1.000001 || area.y + area.height > 1.000001) throw new Problem(400, '画像の範囲内で指定してください。');
      const directory = assetDir(config, asset.id);
      const id = randomUUID();
      const path = id + '.png';
      const dest = containedPath(directory, path);
      const coordinates = action === 'crop'
        ? 'crop=w=iw*' + area.width + ':h=ih*' + area.height + ':x=iw*' + area.x + ':y=ih*' + area.y
        : 'drawbox=x=iw*' + area.x + ':y=ih*' + area.y + ':w=iw*' + area.width + ':h=ih*' + area.height
          + (action === 'mask' ? ':color=black:t=fill' : ':color=yellow:t=4');
      try {
        await run(config.ffmpeg, [...ffmpegBase, '-protocol_whitelist', 'file,pipe', '-i', containedPath(directory, evidence.path),
          '-vf', coordinates, '-frames:v', '1', '-update', '1', dest], { timeoutMs: 30_000 });
        evidenceFor(evidence.id, user, 'editor');
        const reason = { crop: '元画像から切り抜き', mask: '元画像の指定範囲をマスキング', annotate: '元画像に確認箇所を表示' }[action];
        return reply.code(201).send(publicEvidence(store.addEvidence({ ...evidence, scene: undefined, id, path, parentId: evidence.id, reason })));
      } catch (error) { await rm(dest, { force: true }); throw error; }
    },
  );
  app.delete<{ Params: { evidence: string } }>('/api/evidence/:evidence', async (req) => {
    const user = actor(req);
    const { asset, evidence } = evidenceFor(req.params.evidence, user, 'editor');
    store.detachEvidence(asset.id, evidence.id, user);
    await rm(containedPath(assetDir(config, asset.id), evidence.path), { force: true });
    return { ok: true };
  });

  app.post<{ Params: { asset: string }; Body: KnowledgeInput }>('/api/assets/:asset/knowledge', { schema: { body: editKnowledgeSchema } },
    async (req, reply) => {
      const user = actor(req);
      await rejectSecrets(store.assetFor(req.params.asset, user, 'editor').projectId, req.body.body);
      return reply.code(201).send(store.saveKnowledge(req.params.asset, user, req.body));
    });
  app.put<{ Params: { asset: string; item: string }; Body: KnowledgeInput }>('/api/assets/:asset/knowledge/:item',
    { schema: { body: editKnowledgeSchema } },
    async (req) => {
      const user = actor(req);
      await rejectSecrets(store.assetFor(req.params.asset, user, 'editor').projectId, req.body.body);
      return store.saveKnowledge(req.params.asset, user, req.body, req.params.item);
    });
  app.get<{ Params: { item: string } }>('/api/knowledge/:item/revisions', async (req) => {
    const item = store.item(req.params.item);
    store.assetFor(item.assetId, actor(req), 'editor');
    return store.revisions(item.id);
  });
  app.get<{ Params: { item: string } }>('/api/knowledge/:item/reference', async (req) =>
    store.reference(req.params.item, actor(req)));
  app.get<{ Params: { item: string } }>('/api/knowledge/:item/suggestions', async (req) =>
    store.suggestions(req.params.item, actor(req)));
  app.post<{ Params: { item: string }; Body: { revision: string } }>('/api/knowledge/:item/approve',
    { schema: { body: Type.Object({ revision: stringId }, strict) } },
    async (req) => store.approve(req.params.item, actor(req), req.body.revision));
  app.put<{ Params: { asset: string }; Body: DocumentLayout }>('/api/assets/:asset/layout', {
    schema: { body: Type.Object({ title: Type.String({ maxLength: 200 }), introduction: Type.String({ maxLength: 3000 }),
      order: Type.Array(stringId, { maxItems: 3000, uniqueItems: true }) }, strict) },
  }, async (req) => {
    store.saveLayout(req.params.asset, actor(req), req.body);
    return { ok: true };
  });

  app.get<{ Params: { project: string } }>('/api/projects/:project/terms', async (req) => {
    store.access(req.params.project, actor(req), 'editor');
    return store.terms(req.params.project);
  });
  app.put<{ Params: { project: string }; Body: { terms: Omit<Term, 'id'>[] } }>('/api/projects/:project/terms', {
    schema: { body: termsInput },
  }, async (req) => store.setTerms(req.params.project, actor(req), req.body.terms));
  function organization(project: string, user: string) {
    store.access(project, user, 'owner');
    if (!config.organizationAdmins.has(user)) throw new Problem(403, '組織共通辞書の管理権限が必要です。');
  }
  app.get<{ Params: { project: string } }>('/api/projects/:project/organization-terms', async (req) => {
    organization(req.params.project, actor(req));
    return store.organizationTerms();
  });
  app.put<{ Params: { project: string }; Body: { terms: Omit<Term, 'id'>[] } }>('/api/projects/:project/organization-terms', {
    schema: { body: termsInput },
  }, async (req) => {
    const user = actor(req);
    organization(req.params.project, user);
    return store.setOrganizationTerms(req.params.project, user, req.body.terms);
  });

  app.get<{ Querystring: { q: string; project?: string; semantic?: string } }>('/api/search', {
    schema: { querystring: Type.Object({ q: Type.String({ minLength: 1, maxLength: 250 }),
      project: Type.Optional(stringId), semantic: Type.Optional(Type.Literal('yes')) }, strict) },
  }, async (req) => {
    const user = actor(req);
    const { q, project, semantic } = req.query;
    const lexical = store.search(user, q, project);
    if (semantic !== 'yes' || !config.python || !(config.embeddingModel || config.rerankerModel)) {
      return { hits: lexical, method: 'キーワード' };
    }
    // 候補は語句検索の一致（最大30件）を必ず含め、残りを新しい資料の承認済み知識で埋める。
    // 全件を対象にした意味検索には、埋め込みの永続化とベクトル索引が要る。
    const candidates = [...new Map([...lexical, ...store.searchable(user, project, semanticCandidates)]
      .map((hit) => [hit.id, hit])).values()].slice(0, semanticCandidates);
    if (!candidates.length) return { hits: [], method: 'キーワード' };
    try {
      const signal = AbortSignal.timeout(75_000);
      const rank = async (entries: SearchHit[], task: 'embed' | 'rerank', model: string) => {
        const scores = await localModel(config, task, model,
          { query: q, texts: entries.map((hit) => hit.title + ' ' + hit.excerpt) }, signal);
        if (!Array.isArray(scores) || scores.length !== entries.length ||
            scores.some((score) => typeof score !== 'number' || !Number.isFinite(score))) throw new Error('ranking result');
        return entries.map((hit, i) => ({ ...hit, score: scores[i] as number })).sort((a, b) => b.score - a.score);
      };
      const shortlist = config.embeddingModel ? await rank(candidates, 'embed', config.embeddingModel) : candidates;
      const ranked = config.rerankerModel ? await rank(shortlist.slice(0, 30), 'rerank', config.rerankerModel) : shortlist;
      // 順位付けの間に承認が取り消された版を除く。資料の新しさで絞らず、候補の版をそのまま照会する。
      const current = store.published(user, ranked.map((hit) => hit.revisionId), project);
      return { method: '意味検索', hits: ranked.filter((hit) => current.has(hit.revisionId)).slice(0, 20) };
    } catch {
      return { hits: store.search(user, q, project), method: 'キーワード', notice: '意味検索の結果を取得できませんでした。' };
    }
  });

  app.get<{ Params: { asset: string } }>('/api/assets/:asset/timeline.zip', async (req, reply) => {
    const output = await writeTimeline(config, store, req.params.asset, actor(req), vault);
    const stream = output.stream();
    stream.once('close', () => { void output.cleanup(); });
    return reply.type('application/zip').header('Content-Length', String(output.size))
      .header('Content-Disposition', 'attachment; filename="' + output.filename + '"').send(stream);
  });
  app.get<{ Params: { asset: string }; Querystring: ExportQuery }>('/api/assets/:asset/export-preview', {
    schema: { querystring: exportQuery },
  }, async (req) => {
    const report = snapshot(store, req.params.asset, actor(req), exportOptions(req.query));
    return {
      title: report.title, items: report.items.map(({ id, revision }) => ({ id, revisionId: revision.id, title: revision.body.title })),
      evidenceCount: report.evidence.length,
    };
  });
  app.get<{ Params: { asset: string; format: Format }; Querystring: ExportQuery }>(
    '/api/assets/:asset/export/:format', { schema: {
      params: Type.Object({ asset: stringId, format: Type.Union(formats.map((value) => Type.Literal(value))) }, strict),
      querystring: exportQuery,
    } }, async (req, reply) => {
      const report = await writeReport(config, store, req.params.asset, actor(req), req.params.format, exportOptions(req.query), vault);
      const stream = report.stream();
      stream.once('close', () => { void report.cleanup(); });
      return reply.type(report.mime).header('Content-Length', String(report.size))
        .header('Content-Disposition', 'attachment; filename="knowledge-interview.' + req.params.format + '"').send(stream);
    },
  );
  // -------------------------------------------------------------------------
  // 画面操作の習得
  // -------------------------------------------------------------------------
  app.put<{ Params: { asset: string }; Body: { capture: CaptureKind; settings: Asset['screen'] } }>(
    '/api/assets/:asset/screen', { schema: { body: Type.Object({ capture: Type.Enum(captureKinds), settings: screenSettingsSchema }, strict) } },
    async (req) => publicAsset(store.setScreen(req.params.asset, actor(req), req.body.capture, req.body.settings)));
  app.post<{ Params: { asset: string } }>('/api/assets/:asset/screen/detect', async (req) => {
    const asset = store.assetFor(req.params.asset, actor(req), 'editor');
    if (!asset.info.video) throw new Problem(422, '映像のある素材を選んでください。');
    const signal = AbortSignal.timeout(120_000);
    return { roi: await detectRoi(config, containedPath(assetDir(config, asset.id), asset.path), asset.info, signal) };
  });

  app.get<{ Params: { asset: string } }>('/api/assets/:asset/scenarios', async (req) => {
    const user = actor(req);
    const asset = store.assetFor(req.params.asset, user);
    return store.access(asset.projectId, user) === 'viewer' ? store.publicScenarioItems(asset.id) : store.scenarios(asset.id);
  });
  app.post<{ Params: { asset: string }; Body: ScenarioInput }>('/api/assets/:asset/scenarios', { schema: { body: editScenarioSchema } },
    async (req, reply) => {
      const user = actor(req);
      await rejectSecrets(store.assetFor(req.params.asset, user, 'editor').projectId, req.body.body);
      return reply.code(201).send(store.saveScenario(req.params.asset, user, req.body));
    });
  app.put<{ Params: { asset: string; scenario: string }; Body: ScenarioInput }>('/api/assets/:asset/scenarios/:scenario',
    { schema: { body: editScenarioSchema } }, async (req) => {
      const user = actor(req);
      await rejectSecrets(store.assetFor(req.params.asset, user, 'editor').projectId, req.body.body);
      return store.saveScenario(req.params.asset, user, req.body, req.params.scenario);
    });
  app.delete<{ Params: { scenario: string } }>('/api/scenarios/:scenario', async (req, reply) => {
    store.deleteScenario(req.params.scenario, actor(req));
    return reply.code(204).send();
  });
  app.get<{ Params: { scenario: string } }>('/api/scenarios/:scenario/revisions', async (req) => {
    store.scenarioFor(req.params.scenario, actor(req), 'editor');
    return store.scenarioRevisions(req.params.scenario);
  });
  app.post<{ Params: { scenario: string }; Body: { revision: string } }>('/api/scenarios/:scenario/approve',
    { schema: { body: Type.Object({ revision: stringId }, strict) } }, async (req) => {
      const { item, asset } = store.scenarioFor(req.params.scenario, actor(req), 'reviewer');
      const problems: string[] = [];
      if (item.draftId === req.body.revision) {
        const body = item.draft.body;
        if ((await redactorFor(asset.projectId)).containsValue(body).length) {
          problems.push('本文に登録済みの秘密情報の値が含まれています。');
        }
        problems.push(...lintScenario(body, store.secretInfos(asset.projectId).map((secret) => secret.name)));
      }
      return store.approveScenario(item.id, actor(req), req.body.revision, problems);
    });

  app.get<{ Params: { scenario: string }; Querystring: { revision?: string } }>('/api/scenarios/:scenario/code', {
    schema: { querystring: Type.Object({ revision: Type.Optional(stringId) }, strict) },
  }, async (req) => {
    const { item, asset } = store.scenarioFor(req.params.scenario, actor(req), 'editor');
    const revisionId = req.query.revision || item.draftId;
    const { files, problems } = await generateScenario(store, item, asset, revisionId, revisionId === item.publishedId ? 'approved' : 'review');
    guardSecrets(await redactorFor(asset.projectId), JSON.stringify(files));
    return { files, problems };
  });
  app.get<{ Params: { scenario: string }; Querystring: Static<typeof scenarioExportQuery> }>('/api/scenarios/:scenario/export', {
    schema: { querystring: scenarioExportQuery },
  }, async (req, reply) => {
    const output = await writeScenario(config, store, req.params.scenario, actor(req), req.query.audience || 'approved', vault, req.query.format === 'script');
    const stream = output.stream();
    stream.once('close', () => { void output.cleanup(); });
    return reply.type('application/zip').header('Content-Length', String(output.size))
      .header('Content-Disposition', 'attachment; filename="' + output.filename + '"').send(stream);
  });
  app.post<{ Params: { scenario: string }; Body: Static<typeof verifyInput> }>('/api/scenarios/:scenario/verify', {
    schema: { body: verifyInput },
  }, async (req, reply) => reply.code(202).send(await enqueueVerify(config, store, vault, actor(req), req.params.scenario, req.body)));
  app.get<{ Params: { scenario: string } }>('/api/scenarios/:scenario/runs', async (req) => {
    store.scenarioFor(req.params.scenario, actor(req), 'editor');
    return store.scenarioRuns(req.params.scenario);
  });

  const secretRoute = '/api/projects/:project/secrets/:name';
  const secretParams = Type.Object({ project: stringId, name: secretName }, strict);
  app.get<{ Params: { project: string } }>('/api/projects/:project/secrets', async (req) => store.secrets(req.params.project, actor(req)));
  app.put<{ Params: { project: string; name: string }; Body: SecretInfoInput }>(secretRoute, {
    schema: { params: secretParams, body: secretInfoInput },
  }, async (req) => store.putSecret(req.params.project, actor(req), req.params.name, req.body));
  app.put<{ Params: { project: string; name: string }; Body: { value: string } }>(secretRoute + '/value', {
    schema: { params: secretParams, body: secretValueInput },
  }, async (req, reply) => {
    const user = actor(req);
    store.secretFor(req.params.project, user, req.params.name);
    await vault.set(req.params.project, req.params.name, req.body.value);
    store.markSecretSet(req.params.project, user, req.params.name);
    await invalidateSecretExposure(store, vault, req.params.project);
    return reply.code(204).send();
  });
  app.delete<{ Params: { project: string; name: string } }>(secretRoute, { schema: { params: secretParams } }, async (req, reply) => {
    const user = actor(req);
    store.secretFor(req.params.project, user, req.params.name);
    if (vault.kind !== 'env') await vault.remove(req.params.project, req.params.name);
    store.deleteSecret(req.params.project, user, req.params.name);
    return reply.code(204).send();
  });
  app.get<{ Params: { project: string } }>('/api/projects/:project/verify-origins', async (req) =>
    ({ origins: store.verifyOrigins(req.params.project, actor(req)) }));
  app.put<{ Params: { project: string }; Body: { origins: string[] } }>('/api/projects/:project/verify-origins', {
    schema: { body: Type.Object({ origins: originList(20) }, strict) },
  }, async (req) => ({ origins: store.setVerifyOrigins(req.params.project, actor(req), req.body.origins) }));

  registerVideoRoutes(app, config, store, actor, redactorFor);
  registerDraftRoutes(app, config, store, actor, redactorFor, draftTools);
  registerPeopleRoutes(app, config, store, actor);
  registerPresentationRoutes(app, config, store, vault, actor);
  return app;
}
