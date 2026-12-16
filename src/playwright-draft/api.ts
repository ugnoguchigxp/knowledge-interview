import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { chromium, type Browser, type BrowserContext } from 'playwright';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { guardOrigins } from '../../runtime/ki-runtime.js';
import { Problem, type Config } from '../config.js';
import { scenarioSchema } from '../contracts.js';
import { startAddress } from '../kt.js';
import { ktModelConfig } from '../pipeline.js';
import type { Redactor } from '../redact.js';
import type { Store } from '../store.js';
import { parameterizeInputs } from '../scenario-parameters.js';
import { recordingOcr } from './ocr.js';
import { visionJudge, visionSetup, type Judge } from './model.js';
import type { DraftStart, DraftTurn } from './protocol.js';
import { loginVisible } from './screen.js';
import { DraftSession } from './session.js';

const clock = Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }));
const start = Type.Object({
  url: Type.String({ minLength: 1, maxLength: 2000 }), goal: Type.String({ maxLength: 300 }),
  fromUs: clock, toUs: clock, provider: Type.Optional(Type.String({ maxLength: 240 })),
}, { additionalProperties: false });
const next = Type.Object({
  turn: Type.Integer({ minimum: 0 }), login: Type.Optional(Type.Boolean()), finish: Type.Optional(Type.Boolean()),
  value: Type.Optional(Type.String({ maxLength: 200 })), hint: Type.Optional(Type.String({ maxLength: 500 })),
}, { additionalProperties: false });

export type DraftTools = {
  launch?: () => Promise<Browser>; prepare?: (context: BrowserContext) => Promise<void>; judge?: Judge;
};
type Active = {
  user: string; asset: string; source: string; project: string; session: DraftSession; busy: boolean;
  close: () => Promise<void>; renew: () => void;
};
type Path = { asset: string; id: string };
const path = '/api/assets/:asset/playwright';

export function registerDraftRoutes(app: FastifyInstance, config: Config, store: Store, actor: (req: FastifyRequest) => string,
  redactorFor: (project: string) => Promise<Redactor>, tools: DraftTools = {}) {
  const sessions = new Map<string, Active>();
  app.addHook('onClose', async () => { await Promise.all([...sessions.values()].map(s => s.close())); });

  function find(params: Path, user: string) {
    const active = sessions.get(params.id);
    if (!active || active.user !== user || active.asset !== params.asset) throw new Problem(404, '作成セッションが見つかりません。開始 URL を開き直してください。');
    return active;
  }
  function source(asset: string, user: string) {
    store.assetFor(asset, user, 'editor');
    const data = store.lectureSource(asset);
    if (data.asset.capture !== 'screen' || !data.asset.info.video) throw new Problem(422, '画面録画を指定してください。');
    return { ...data, images: data.images.filter(f => f.scene.capture === 'screen') };
  }
  app.get<{ Params: Path }>(path, async req => {
    const user = actor(req);
    const { asset, images } = source(req.params.asset, user);
    return { ...visionSetup(await ktModelConfig(config)), frames: images.length, recordingOcr: recordingOcr(config),
      origins: store.verifyOrigins(asset.projectId, user), goal: store.projectContext(asset.projectId).goal || '' };
  });

  app.post<{ Params: Path; Body: DraftStart }>(path, { schema: { body: start } }, async req => {
    const user = actor(req);
    const { asset, images, key } = source(req.params.asset, user);
    const project = asset.projectId;
    const { goal, fromUs = 0, toUs = asset.info.durationUs } = req.body;
    const frames = images.filter(f => f.startUs >= fromUs && f.startUs <= toUs);
    if (frames.length < 2) throw new Problem(422, '区間内に録画の場面画像が2枚以上必要です。レクチャーで時系列を抽出するか範囲を広げてください。');
    let url: string;
    try { url = startAddress(req.body.url); } catch { throw new Problem(422, '認証情報・クエリを含まない検証用 URL を指定してください。'); }
    const origins = [new URL(url).origin];
    const permitted = store.verifyOrigins(project, user);
    if (!permitted.includes(origins[0])) throw new Problem(403, '所有者が許可した検証用の接続先を指定してください。');
    const cfg = await ktModelConfig(config);
    const { model, provider } = visionSetup(cfg);
    if (!model) throw new Problem(422, '画像対応のモデルが設定されていません。');
    if (provider && provider !== req.body.provider) throw new Problem(403, '画像・画面項目・発話の送信先を確認してください。');
    const redactor = await redactorFor(project);
    if (redactor.containsValue([goal, url]).length) throw new Problem(422, '開始 URL や目的に秘密情報を含めないでください。');
    const authorize = () => {
      store.assetFor(asset.id, user, 'editor');
      const current = store.verifyOriginList(project);
      if (!origins.every(o => current.includes(o))) throw new Problem(403, '検証用の接続許可が変更されました。');
      if (provider) for (const kind of ['screen', 'screen-image', 'live-screen', 'transcript'] as const) {
        if (!store.providerAllowed(project, provider, kind)) throw new Problem(403,
          '外部モデルには「画面の項目名」「画面録画の画像」「検証用ブラウザの画像」「文字起こし」の送信許可が必要です。権限と設定を確認してください。');
      }
    };
    authorize();
    const id = randomUUID();
    const controller = new AbortController();
    let browser: Browser;
    try { browser = await (tools.launch?.() ?? chromium.launch({ executablePath: config.chromium, headless: false })); }
    catch { throw new Problem(503, 'サーバーの端末で Chromium のウィンドウを開けません。画面を表示できる環境で実行してください。'); }
    let timer: ReturnType<typeof setTimeout>;
    const close = async () => {
      if (controller.signal.aborted) return;
      sessions.delete(id);
      clearTimeout(timer);
      controller.abort();
      await browser.close().catch(() => {});
    };
    const renew = () => { clearTimeout(timer); timer = setTimeout(() => void close(), 10 * 60_000); timer.unref(); };
    let blocked = '';
    try {
      const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block', acceptDownloads: false });
      context.setDefaultTimeout(6000);
      await tools.prepare?.(context);
      let automated = false;
      // ログインは人が担当する。自動操作に移行した後は、更新要求・追加ウィンドウ・ダイアログを許可しない。
      await context.route('**/*', async route => {
        const request = route.request();
        if (request.isNavigationRequest() && !store.verifyOriginList(project).includes(new URL(request.url()).origin)) {
          blocked = '移動先の許可が変更されました。';
          await route.abort('blockedbyclient');
        } else if (automated && !['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
          blocked = 'データ変更の可能性がある通信を遮断しました。';
          await route.abort('blockedbyclient');
        } else await route.fallback();
      });
      await context.routeWebSocket('**/*', socket => socket.close());
      await guardOrigins(context, { origins: permitted, onEvent: event => {
        if (event.type === 'origin-blocked' && event.topLevel) blocked = '許可されていない画面への移動を遮断しました。ログイン先も検証用の接続先に指定してください。';
      } });
      const page = await context.newPage();
      context.on('page', popup => { if (automated) { blocked = '新しいウィンドウが開いたため停止しました。'; void popup.close().catch(() => {}); } });
      page.on('dialog', dialog => {
        if (automated) { blocked = '確認ダイアログが表示されたため停止しました。'; void dialog.dismiss().catch(() => {}); }
      });
      page.on('framenavigated', frame => {
        if (frame !== page.mainFrame() || frame.url() === 'about:blank') return;
        const origin = new URL(frame.url()).origin;
        if (!permitted.includes(origin) || automated && !origins.includes(origin) || !origins.includes(origin) && origins.length >= 10) {
          blocked = '許可していない接続先への移動を中止しました。';
          void page.close().catch(() => {});
        } else if (!origins.includes(origin)) origins.push(origin);
      });
      const check = () => {
        controller.signal.throwIfAborted();
        authorize();
        if (store.lectureSource(asset.id).key !== key) throw new Problem(409, '素材が更新されました。開始画面からやり直してください。');
        if (blocked || page.isClosed() || !origins.includes(new URL(page.url()).origin)) throw new Problem(409, blocked || '開始画面を開き直してください。');
      };
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      check();
      const begin = () => {
        if (context.pages().length !== 1) throw new Problem(409, 'ログイン用の別ウィンドウを閉じ、開始画面だけを残してください。');
        automated = true;
      };
      const session = new DraftSession({
        page, url, origins, goal, frames, speech: store.transcript(asset.id, asset.transcriptId)?.segments ?? [],
        check, begin, judge: tools.judge ?? visionJudge(cfg, store, project, asset.id, randomUUID(), check), signal: controller.signal,
      });
      session.login = await loginVisible(page);
      sessions.set(id, { user, asset: asset.id, project, source: key, session, close, renew, busy: false });
      browser.on('disconnected', () => void close());
      renew();
      return session.progress(id);
    } catch (error) {
      await close();
      if (error instanceof Problem) throw error;
      throw new Problem(422, blocked || '検証用 URL を開けません。接続先とブラウザを確認してください。');
    }
  });

  app.post<{ Params: Path; Body: DraftTurn }>(path + '/:id/next', { schema: { body: next } }, async req => {
    const active = find(req.params, actor(req));
    const { user, asset, project, session } = active;
    if (active.busy || req.body.turn !== session.turn) throw new Problem(409, 'この操作は処理中か、既に実行済みです。');
    active.busy = true;
    active.renew();
    const current = () => {
      if (!sessions.has(req.params.id)) throw new Problem(409, '作成が中止されました。');
      const data = source(asset, user);
      if (data.key !== active.source) throw new Problem(409, '録画の画像・文字起こしが更新されました。');
      return data.asset;
    };
    try {
      const recording = current();
      const redactor = await redactorFor(project);
      if (redactor.containsValue(req.body).length) throw new Problem(422, '秘密情報を入力しないでください。');
      try {
        await session.next(req.body, redactor);
      } catch (error) {
        if (error instanceof Problem && error.statusCode === 403) throw error;
        session.phase = 'stopped';
        session.message = error instanceof Problem ? redactor.text(error.message) : '画面操作を確認できませんでした。最後に照合できた手順まで残します。';
      }
      current();
      const result = session.progress(req.params.id);
      if (session.phase === 'complete' || session.phase === 'stopped') {
        if (result.canSave) {
          const body = parameterizeInputs(session.body(), store.secretInfos(project).map(s => s.name));
          if (!Value.Check(scenarioSchema, body) || (await redactorFor(project)).containsValue(body).length) {
            throw new Problem(422, '生成内容を保存できません。秘密情報と手順の形式を確認してください。');
          }
          current();
          result.saved = store.addScenarioCandidate(asset, recording.transcriptId, body);
        }
        await active.close();
      } else active.renew();
      return result;
    } catch (error) {
      await active.close();
      throw error;
    } finally { active.busy = false; }
  });
  app.delete<{ Params: Path }>(path + '/:id', async (req, reply) => {
    await find(req.params, actor(req)).close();
    return reply.code(204).send();
  });
}
