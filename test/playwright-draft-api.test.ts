import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { chromium, type BrowserContext } from 'playwright';
import sharp from 'sharp';
import { createApi } from '../src/api.js';
import { configuration } from '../src/config.js';
import type { MediaInfo } from '../src/contracts.js';
import { assetDir } from '../src/media.js';
import { ktModelConfig } from '../src/pipeline.js';
import type { Judge } from '../src/playwright-draft/model.js';
import type { DraftProgress } from '../src/playwright-draft/protocol.js';
import { Redactor } from '../src/redact.js';
import { Store } from '../src/store.js';
import { verifyScenario } from '../src/verify.js';
import { temporary, testConfig } from './fixtures.js';

const origin = 'https://stage.invalid';
const users = { owner: 'test-owner-000000000000000000', editor: 'test-editor-00000000000000000', viewer: 'test-viewer-00000000000000000' };
const info: MediaInfo = { originUs: 0, durationUs: 4e6, format: 'mp4', audio: null,
  video: { index: 0, startUs: 0, timeBase: '1/1000', width: 1280, height: 800, codec: 'h264', frameRate: '30/1', vfr: false, rotation: 0 } };
const home = `<main style="font:24px sans-serif;padding:32px"><h1>製品検索</h1>
  <button style="font:inherit" onclick="document.querySelector('main').innerHTML='<h1>在庫一覧</h1><h2>製品コード</h2>'">在庫を確認</button>
  <button style="font:inherit">履歴を確認</button></main>`;
const goal = '在庫一覧を開き製品コードの見出しを確認する';
const selectPage = `<main style="font:26px sans-serif;padding:32px"><h1>在庫管理</h1>
<label>対象倉庫 <select style="font:inherit" onchange="document.querySelector('output').textContent='関西の在庫を表示中'"><option>全倉庫</option><option value="east">関東</option><option value="west">関西</option></select></label><p><output></output></p><button style="font:inherit">履歴を確認</button></main>`;
async function setup(t: TestContext, judge?: Judge, html = home, select = false) {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_VAULT: 'memory', KI_ACCESS_TOKENS: JSON.stringify(users),
    KI_KNOWLEDGE_RUNTIME: 'mlx', KI_KNOWLEDGE_MODEL: 'fixture', KI_MLX_PYTHON: 'fixture' });
  if (!judge) {
    const local = await ktModelConfig(configuration({}));
    assert(local.knowledgeMlx && local.knowledgeModel && local.mlxPython, 'MLX の画像モデルが必要です');
    config.knowledgeModel = local.knowledgeModel;
    config.mlxPython = local.mlxPython;
  }
  const store = new Store(config);
  const p = store.createProject('owner', { name: '一覧', goal });
  store.grant(p.id, 'owner', 'editor', 'editor');
  store.grant(p.id, 'owner', 'viewer', 'viewer');
  const id = randomUUID();
  const { job } = store.registerAsset(p.id, 'owner', id, { name: '手順.mp4', path: 'x.mp4', size: 1, sha256: 'x', info }, 'Fast', 'screen');
  store.cancel(job.id);
  const dir = assetDir(config, id);
  await mkdir(dir, { recursive: true });
  const launch = () => chromium.launch({ executablePath: config.chromium });
  const recording = await launch();
  try {
    const page = await recording.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(select ? selectPage : home);
    for (const n of [0, 1]) {
      if (n && select) await page.getByLabel('対象倉庫').selectOption('関西');
      else if (n) await page.getByRole('button', { name: '在庫を確認' }).click();
      const path = n + '.webp';
      await sharp(await page.screenshot()).webp().toFile(join(dir, path));
      store.addEvidence({ id: 'image-' + n, assetId: id, path, startUs: n * 2e6, endUs: null, kind: 'image', reason: '場面',
        pts: String(n * 2000), timeBase: '1/1000', parentId: null, scene: { capture: 'screen', roi: null, kind: n ? 'cut' : 'start' } });
    }
  } finally { await recording.close(); }
  store.addTranscript(id, [{ id: 's1', text: select ? 'ここで対象の倉庫を選んで在庫を表示します。' : '在庫を確認します。', startUs: 0, endUs: 1e6 }], 'test', '録画', null);
  const requests: string[] = [];
  const prepare = async (context: BrowserContext) => {
    await context.route('**/*', route => {
      requests.push(route.request().method() + ' ' + route.request().url());
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    });
  };
  let context: BrowserContext;
  const app = createApi(config, store, undefined, undefined, { launch, prepare: async c => { context = c; await prepare(c); }, judge });
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const path = '/api/assets/' + id + '/playwright';
  const call = (url: string, payload: object, user: keyof typeof users = 'editor') =>
    app.inject({ method: 'POST', url, headers: { authorization: 'Bearer ' + users[user] }, payload });
  const start = (url = origin + '/start', user: keyof typeof users = 'editor', provider?: string) => call(path, {
    url, goal: select ? '対象倉庫を選び、在庫の表示を確認する' : goal, provider,
  }, user);
  return { config, project: p.id, id, store, requests, start, prepare, dir, page: () => context.pages()[0],
    cancel: (session: DraftProgress) => app.inject({ method: 'DELETE', url: path + '/' + session.id,
      headers: { authorization: 'Bearer ' + users.editor } }),
    authorize: () => store.setVerifyOrigins(p.id, 'owner', [origin]),
    next: (s: DraftProgress, data: object = {}, user: keyof typeof users = 'editor') =>
      call(path + '/' + s.id + '/next', { turn: s.turn, ...data }, user) };
}

test('認証は利用者に任せ、接続先・権限・重複実行を検査し、確認済みの操作だけを新規保存する', async t => {
  let count = 0;
  const s = await setup(t, async r => {
    count++;
    assert.equal(r.frames.at(-1)?.id, 'image-1');
    assert.doesNotMatch(JSON.stringify(r.live.candidates), /private|認証/);
    assert(r.live.image.length > 500);
    if (r.verify) return { match: true, ref: 'e2', reason: '製品コードが表示されました' };
    return r.last && r.frames.length === 1 ? { action: 'done', ref: 'e2', frame: 1 } : { action: 'click', ref: 'e2', frame: 2 };
  }, '<input type="password" value="private"><button onclick="document.body.innerHTML=document.querySelector(\'template\').innerHTML">認証</button><template>' + home + '</template>');
  assert.equal((await s.start()).statusCode, 403);
  s.authorize();
  assert.equal((await s.start(origin, 'viewer')).statusCode, 403);
  assert.equal((await s.start(origin + '/?token=unsafe')).statusCode, 422);
  assert.deepEqual(s.requests, []);
  const opened = await s.start();
  assert.equal(opened.statusCode, 200, opened.body);
  const login = opened.json();
  assert.equal(login.phase, 'login');
  assert.equal(login.login, true);
  assert.equal((await s.next(login, {}, 'owner')).statusCode, 404);
  const wait = (await s.next(login)).json();
  assert.equal(wait.phase, 'login');
  assert.equal(count, 0);
  await s.page().getByRole('button', { name: '認証' }).click();
  const first = (await s.next(wait)).json();
  assert.equal(first.phase, 'running', JSON.stringify(first));
  assert.equal((await s.next(wait)).statusCode, 409);
  assert.equal(count, 2);
  const end = (await s.next(first)).json();
  assert.equal(end.phase, 'complete', JSON.stringify(end));
  assert.deepEqual(end.saved.draft.body.steps.map((step: { action: string }) => step.action), ['navigate', 'human', 'click', 'assert']);
  assert.doesNotMatch(JSON.stringify(end), /private/);
  assert.equal(s.store.scenarios(s.id).length, 1);
  assert.equal(s.store.scenarios(s.id)[0].origin, 'generated');
  assert.equal((await s.next(end)).statusCode, 404);
});

test('画面録画の外部送信を許可しても検証用ブラウザの画像は別に許可が必要で、中止後の続行はできない', async t => {
  const s = await setup(t, async () => assert.fail('モデルは呼び出さない'));
  s.authorize();
  const provider = 'https://model.invalid';
  s.config.llmVision = true;
  s.config.llmUrl = provider;
  s.config.llmModel = 'fixture';
  s.config.permitted.add(provider);
  for (const kind of ['screen', 'screen-image', 'transcript'] as const) s.store.setProviderPermission(s.project, 'owner', provider, kind, true);
  assert.equal((await s.start(origin, 'editor', provider)).statusCode, 403);
  s.store.setProviderPermission(s.project, 'owner', provider, 'live-screen', true);
  assert.equal((await s.start()).statusCode, 403);
  assert.deepEqual(s.requests, []);
  const opened = (await s.start(origin, 'editor', provider)).json();
  const page = s.page();
  assert.equal((await s.cancel(opened)).statusCode, 204);
  assert(page.isClosed());
  assert.equal((await s.next(opened)).statusCode, 404);
});

test('確認待ちで終了したら照合済みの範囲だけを保存し、未確認のテストはスキップする', async t => {
  const s = await setup(t, async r => r.verify ? { match: true, ref: 'e2' } :
    r.last && r.frames.length === 1 ? { action: 'ask', reason: '完了条件が不明です' } : { action: 'click', ref: 'e2', frame: 2 });
  s.authorize();
  const step = (await s.next((await s.start()).json())).json();
  const question = (await s.next(step)).json();
  assert.equal(question.phase, 'question');
  assert.equal(question.canSave, true);
  const end = (await s.next(question, { finish: true })).json();
  assert.equal(end.phase, 'stopped');
  const body = end.saved.draft.body;
  assert.deepEqual(body.steps.map((item: { action: string }) => item.action), ['navigate', 'click', 'human']);
  assert.equal(body.steps[2].review.state, 'open');
  assert.throws(() => s.store.approveScenario(end.saved.id, 'owner', end.saved.draftId), /確認|質問/);
});

test('変更要求と権限取消後の読み取りを止める', async t => {
  let calls = 0;
  const s = await setup(t, async () => { calls++; return { action: 'click', ref: 'e1', frame: 2 }; },
    '<button onclick="fetch(\'/change\',{method:\'POST\'})">続きを見る</button>');
  s.authorize();
  const result = (await s.next((await s.start()).json())).json();
  assert.equal(result.phase, 'stopped');
  assert.match(result.message, /遮断/);
  assert.equal(calls, 1);
  assert(!s.requests.some(r => r.includes('/change')));
  assert.equal(s.store.scenarios(s.id).length, 0);
  const next = (await s.start()).json();
  s.store.setVerifyOrigins(s.project, 'owner', []);
  assert.equal((await s.next(next)).statusCode, 403);
  assert.equal(calls, 1);
});

test('実画面と録画をモデルで照合し、新しいブラウザで生成手順を再実行する', { timeout: 240_000 }, async t => {
  const s = await setup(t, process.env.KI_TEST_DRAFT_MLX === '1' ? undefined : async r =>
    r.verify ? { match: true, ref: 'e2' } : r.frames.length === 1 ? { action: 'done', ref: 'e2', frame: 1 } : { action: 'click', ref: 'e2', frame: 2 });
  s.authorize();
  let progress = (await s.start()).json();
  for (let i = 0; i < 2; i++) {
    progress = (await s.next(progress)).json();
    assert.equal(progress.phase, i ? 'complete' : 'running', JSON.stringify(progress));
  }
  const body = s.store.scenarios(s.id)[0].draft.body;
  assert.equal(body.steps[1].target?.name, '在庫を確認');
  assert.deepEqual(body.steps[1].evidence, { before: 'image-0', after: 'image-1' });
  const result = await verifyScenario({ config: s.config, body, parameters: {}, secretPolicies: {}, resolveSecret: async () => null,
    allowedOrigins: [origin], headed: false, allowDestructive: false, redactor: new Redactor([]), recording: {}, outputDir: join(s.dir, 'verify'),
    signal: new AbortController().signal, prepare: s.prepare });
  assert.deepEqual(result.results.map(r => r.state), ['passed', 'passed', 'passed']);
});

test('発話にない選択肢を画像から選んで検証し、再実行時の選択ずれを見逃さない', { timeout: 240_000 }, async t => {
  const s = await setup(t, process.env.KI_TEST_DRAFT_MLX === '1' ? undefined : async r =>
    r.verify ? { match: true, ref: 'e3' } : r.frames.length === 1 ? { action: 'done', ref: 'e3', frame: 1 }
      : { action: 'select', option: '関西', ref: 'e2', frame: 2 }, selectPage, true);
  s.authorize();
  const first = (await s.next((await s.start()).json())).json();
  assert.equal(first.phase, 'running', JSON.stringify(first));
  assert.equal(await s.page().getByLabel('対象倉庫').inputValue(), 'west');
  const result = (await s.next(first)).json();
  assert.equal(result.phase, 'complete', JSON.stringify(result));
  const body = s.store.scenarios(s.id)[0].draft.body;
  const replay = (reset: boolean) => verifyScenario({ config: s.config, body, parameters: {}, secretPolicies: {}, resolveSecret: async () => null,
    allowedOrigins: [origin], headed: false, allowDestructive: false, redactor: new Redactor([]), recording: {}, outputDir: join(s.dir, 'verify'),
    signal: new AbortController().signal, timeoutMs: 1000, prepare: reset ? async c => {
      await c.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8',
        body: selectPage.replace('onchange="', 'onchange="this.selectedIndex=1;') }));
    } : s.prepare });
  assert.deepEqual((await replay(false)).results.map(r => r.state), ['passed', 'passed', 'passed']);
  assert.deepEqual((await replay(true)).results.map(r => r.state), ['passed', 'failed', 'skipped']);
});
