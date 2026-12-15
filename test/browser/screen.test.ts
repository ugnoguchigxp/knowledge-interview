import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { HTTPMethods } from 'fastify';
import { chromium } from 'playwright';
import { createApi } from '../../src/api.js';
import type { ScenarioBody, Step } from '../../src/contracts.js';
import { assetDir, inspectMedia } from '../../src/media.js';
import { Store } from '../../src/store.js';
import { MemoryVault } from '../../src/vault.js';
import { productionWeb, temporary, testConfig } from '../fixtures.js';
import { makeScreenVideo } from '../screen-fixtures/synthetic.js';

const canary = 'Br0wser-CANARY-91c2-秘密';
const appOrigin = 'https://staging.example.com';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

test('Chrome registers a write-only secret, allows a verify origin and approves a generated scenario', { timeout: 180_000 }, async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_VAULT: 'memory' });
  await stat(join(productionWeb, 'index.html'));
  const store = new Store(config);
  const vault = new MemoryVault();
  const app = createApi(config, store, productionWeb, vault);
  const browser = await chromium.launch({ executablePath: config.chromium });
  t.after(async () => { await browser.close(); await app.close(); store.close(); await temp.cleanup(); });

  // 画面録画の素材と、解析で生成された操作手順（前後の画面を証拠に持つ）
  const project = store.createProject('local', { name: '受注システム 画面試験' });
  const video = await makeScreenVideo(config, temp.path);
  const info = await inspectMedia(config, video);
  const assetId = randomUUID();
  const directory = assetDir(config, assetId);
  await mkdir(directory, { recursive: true });
  await copyFile(video, join(directory, 'original.mp4'));
  const registered = store.registerAsset(project.id, 'local', assetId,
    { name: '受注登録.mp4', path: 'original.mp4', size: (await stat(video)).size, sha256: 'x', info }, 'Fast', 'screen');
  store.cancel(registered.job.id);
  const evidence = await Promise.all(['before', 'after'].map(async (side) => {
    const id = randomUUID();
    await writeFile(join(directory, id + '.png'), png);
    store.addEvidence({ id, assetId, kind: 'image', path: id + '.png', pts: null, timeBase: null, startUs: 1_000_000, endUs: null,
      reason: side === 'before' ? '操作前の画面' : '操作後の画面', parentId: null });
    return id;
  }));
  const step = (id: string, extra: Partial<Step>): Step => ({
    id, action: 'click', expect: [], intent: '', source: '映像', span: { startUs: 1_000_000, endUs: 2_000_000 }, segmentIds: [],
    evidence: { before: evidence[0], after: evidence[1] }, destructive: false, knowledgeIds: [], ...extra,
  });
  const body: ScenarioBody = {
    title: '受注システムにログインする', description: '', baseUrl: { kind: 'literal', text: appOrigin }, origins: [appOrigin],
    parameters: [{ name: 'SALES_USER', kind: 'param', description: 'ユーザーID', example: 'sales01' }], secrets: ['SALES_PASSWORD'],
    steps: [
      step('open', { action: 'navigate', url: { kind: 'literal', text: '/login' }, intent: 'ログイン画面を開く' }),
      step('user', { action: 'fill', target: { label: 'ユーザーID' }, value: { kind: 'param', name: 'SALES_USER' }, intent: 'ユーザーIDを入力する' }),
      step('password', { action: 'fill', target: { label: 'パスワード' }, value: { kind: 'secret', name: 'SALES_PASSWORD' }, intent: 'パスワードを入力する' }),
      step('login', { target: { role: 'button', name: 'ログイン', exact: true }, intent: 'ログインする',
        expect: [{ kind: 'url', text: { kind: 'literal', text: '/orders' } }] }),
    ],
    questions: [],
  };
  store.addScenarioCandidate(assetId, null, body);

  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  page.setDefaultTimeout(18_000);
  const errors: string[] = [];
  const leaks: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const origin = `http://${config.host}:${config.port}`;
  // 製品ビルドを読み込み、HTTPはリスナーを使わずFastifyのinjectへ渡す。
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.endsWith('/events')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: []\n\n' });
    const headers = { ...await req.allHeaders(), host: url.host };
    delete (headers as Record<string, string>)['content-length'];
    const response = await app.inject({ method: req.method() as HTTPMethods, url: url.pathname + url.search, headers,
      payload: req.postDataBuffer() || undefined });
    if (response.rawPayload.includes(Buffer.from(canary))) leaks.push(req.method() + ' ' + url.pathname);
    const responseHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) {
      responseHeaders[name] = Array.isArray(value) ? value.join(', ') : String(value);
    }
    await route.fulfill({ status: response.statusCode, headers: responseHeaders, body: response.rawPayload });
  });

  // 秘密情報: 方針を登録し、値は書き込み専用の欄から保管庫へ
  await page.goto(origin + '/#p/' + project.id);
  await page.getByRole('button', { name: '権限と設定' }).click();
  await page.getByRole('button', { name: '秘密情報を追加' }).click();
  await page.getByLabel('名前').fill('sales_password');
  await page.getByLabel('使用を許す接続先（1行に1件）').fill(appOrigin);
  await page.getByRole('button', { name: '方針を保存' }).click();
  await page.getByText('SALES_PASSWORD の方針を保存しました。').waitFor();
  const valueField = page.getByLabel('SALES_PASSWORD の値（書き込み専用）');
  await valueField.fill(canary);
  assert.equal(await valueField.getAttribute('type'), 'password');
  await page.getByRole('button', { name: 'SALES_PASSWORD の値を保存' }).click();
  await page.getByText('SALES_PASSWORD の値を保管庫に保存しました。').waitFor();
  assert.equal(await valueField.inputValue(), '', 'the value is cleared from the form after saving');
  assert.equal(await vault.get(project.id, 'SALES_PASSWORD'), canary);

  await page.getByLabel('接続先（1行に1件）').fill(appOrigin);
  await page.getByRole('button', { name: '接続先を保存' }).click();
  await page.getByText('検証を許す接続先を保存しました。').waitFor();
  assert.deepEqual(store.verifyOrigins(project.id, 'local'), [appOrigin]);

  // 操作手順: 生成コードは秘密情報を名前で参照し、承認できる
  await page.goto(origin + '/#a/' + assetId);
  await page.getByRole('heading', { name: '受注登録.mp4' }).waitFor();
  await page.getByRole('button', { name: '操作手順' }).click();
  await page.getByRole('list', { name: 'シナリオ一覧' }).getByRole('button', { name: /受注システムにログインする/ }).click();
  const code = page.getByLabel('生成されたPlaywrightコード');
  await code.waitFor();
  const source = await code.textContent();
  assert.match(source ?? '', /fillSecret\(/);
  assert.match(source ?? '', /SALES_PASSWORD/);
  await page.getByLabel('各ステップを原本と照合し、秘密情報が含まれないことを確認しました。').check();
  await page.getByRole('button', { name: 'この版を承認' }).click();
  await page.getByLabel('シナリオの編集').getByText('承認済み', { exact: true }).waitFor();
  assert.equal(store.scenarios(assetId)[0]!.status, 'approved');

  assert.ok(!(await page.content()).includes(canary), 'the value is not in the DOM');
  assert.deepEqual(leaks, []);
  assert.deepEqual(errors, []);
});
