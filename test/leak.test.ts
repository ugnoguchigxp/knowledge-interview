import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createApi } from '../src/api.js';
import { assetDir, inspectMedia } from '../src/media.js';
import { processClaim } from '../src/pipeline.js';
import { run } from '../src/process.js';
import { Redactor } from '../src/redact.js';
import { Store } from '../src/store.js';
import { MemoryVault } from '../src/vault.js';
import { temporary, testConfig } from './fixtures.js';
import { makeScreenVideo } from './screen-fixtures/synthetic.js';

/**
 * カナリア試験。登録した秘密の値が、発話・画面の文字・モデルの応答に現れても、
 * DB・モデルへの送信・通知・証拠・出力物のどこにも残らないことを確かめる。合格条件は0件。
 */
const canary = 'Kn0wl-CANARY-7f3e-秘密';
const keys = { owner: 'test-owner-key-length-0123456789', editor: 'test-editor-key-length-0123456789' };
const llmOrigin = 'https://llm.example.test';

/** Pythonの代わりにローカルモデルの役をする。OCRは平文の欄に打たれた秘密の値も読んでしまう前提にする。 */
const fakeModel = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const [, , , task] = process.argv;
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(path.join(__dirname, 'model-requests.log'), task + ' ' + input + '\\n');
const request = JSON.parse(input);
const value = ${JSON.stringify(canary)};
let output = null;
if (task === 'ocr-lines') {
  output = request.paths.map(() => [
    { text: 'メモ', box: [0.10, 0.10, 0.08, 0.04], score: 0.99 },
    { text: 'メモ: ' + value, box: [0.10, 0.16, 0.40, 0.04], score: 0.99 },
    { text: 'パスワード', box: [0.10, 0.30, 0.10, 0.04], score: 0.99 },
    { text: '●●●●●●●●', box: [0.10, 0.36, 0.20, 0.04], score: 0.99 },
    { text: '保存', box: [0.12, 0.50, 0.05, 0.04], score: 0.99 },
  ]);
} else if (task === 'screen-step') {
  output = request.requests.map(() => ({ action: 'click', target: { role: 'button', name: '保存 ' + value }, intent: value + ' を押す', expect: [] }));
} else if (task === 'vision') {
  output = { observations: [value] };
}
process.stdout.write('KI_JSON ' + JSON.stringify(output) + '\\n');
`;

async function filesUnder(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) out.push(...await filesUnder(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

test('canary: a registered secret never leaves the vault through the screen pipeline, model requests, DB or exports', { timeout: 240_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const fake = join(temp.path, 'fake-model.js');
  await writeFile(fake, fakeModel, { mode: 0o755 });
  const config = testConfig(temp.path, {
    KI_ACCESS_TOKENS: JSON.stringify(keys), KI_VAULT: 'memory', KI_MODEL_PYTHON: fake, KI_OCR_MODEL: 'fake-ocr', KI_VISION_MODEL: 'fake-vision',
    KI_LLM_URL: llmOrigin + '/v1', KI_LLM_MODEL: 'fake-llm', KI_ALLOWED_PROVIDER_ORIGINS: llmOrigin,
  });
  const store = new Store(config);
  const vault = new MemoryVault();
  const app = createApi(config, store, join(temp.path, 'no-web'), vault);
  t.after(async () => { await app.close(); store.close(); });
  const call = (user: keyof typeof keys, method: 'GET' | 'PUT' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url, headers: { authorization: 'Bearer ' + keys[user] }, ...(payload ? { payload } : {}) });

  const project = store.createProject('owner', { name: '受注システム' });
  store.grant(project.id, 'owner', 'editor', 'editor');
  store.setProviderPermission(project.id, 'owner', llmOrigin, 'transcript', true);
  store.setProviderPermission(project.id, 'owner', llmOrigin, 'screen', true);
  assert.equal((await call('owner', 'PUT', '/api/projects/' + project.id + '/secrets/SALES_PASSWORD',
    { kind: 'secret', description: '営業システム', origins: ['https://app.example.com'], passwordOnly: true })).statusCode, 200);
  assert.equal((await call('owner', 'PUT', '/api/projects/' + project.id + '/secrets/SALES_PASSWORD/value', { value: canary })).statusCode, 204);

  // モデルへの送信をすべて記録する。応答は値を含まない固定の知識候補。
  const sent: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    sent.push(String(input) + ' ' + String(init?.body ?? ''));
    const content = JSON.stringify({ items: [{ kind: '手順', title: '保存する', claims: [{ text: '保存を押す', source: '発話', segmentIds: ['s1'], evidenceIds: [] }],
      conditions: '', questions: [], related: [] }] });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const video = await makeScreenVideo(config, temp.path);
  const info = await inspectMedia(config, video);
  const assetId = randomUUID();
  await mkdir(assetDir(config, assetId), { recursive: true });
  await copyFile(video, join(assetDir(config, assetId), 'original.mp4'));
  const registered = store.registerAsset(project.id, 'editor', assetId,
    { name: '受注登録.mp4', path: 'original.mp4', size: (await stat(video)).size, sha256: 'x', info }, 'Balanced', 'screen');
  // 発話にも値が入っていた場合（ナレーションで読み上げた等）。文字起こしの保存時に伏字になる。
  const transcript = await call('editor', 'PUT', '/api/assets/' + assetId + '/transcript', { base: null, segments: [
    { id: 's1', startUs: 1_000_000, endUs: 3_000_000, text: 'パスワードは ' + canary + ' です。保存を押します。' },
  ] });
  t.diagnostic('transcript PUT ' + transcript.statusCode);

  const claim = store.claim()!;
  assert.equal(claim.id, registered.job.id);
  let failure: unknown;
  await processClaim(config, store, claim, { vault, onError: (error) => { failure = error; } });
  const job = store.job(claim.id);
  t.diagnostic('job ' + job.state + ' ' + (job.error ?? '') + ' notices: ' + JSON.stringify(job.notices ?? []));
  assert.ifError(failure);
  assert.equal(job.state, 'succeeded');

  const redactor = new Redactor([{ name: 'SALES_PASSWORD', value: canary }]);
  const leaks: string[] = [];
  const check = (where: string, data: string | Uint8Array) => { if (redactor.contains(data).length) leaks.push(where); };

  // 1. モデルへの送信（ローカルモデルの入力とHTTP）
  const modelLog = await readFile(join(temp.path, 'model-requests.log'), 'utf8').catch(() => '');
  assert.match(modelLog, /^ocr-lines /m, 'the OCR model was called');
  for (const line of modelLog.split('\n').filter(Boolean)) {
    // OCRの入力は画像のパスだけ。画像自体は塗りつぶし後に保存される。
    check('local model request: ' + line.split(' ')[0], line);
  }
  sent.forEach((body, i) => {
    check('http request #' + i, body);
  });

  // 2. 保存されたもの: DB（WALを含む）と素材ディレクトリのすべてのファイル
  store.close();
  for (const file of await filesUnder(config.dataDir)) {
    if (file.endsWith('.mp4')) continue; // 原本は利用者が持ち込んだもの
    check('stored file ' + file.slice(config.dataDir.length), await readFile(file));
  }
  const reopened = new Store(config);
  t.after(() => reopened.close());
  const replaced = createApi(config, reopened, join(temp.path, 'no-web'), vault);
  t.after(() => replaced.close());
  const get = (url: string) => replaced.inject({ method: 'GET', url, headers: { authorization: 'Bearer ' + keys.editor } });

  // 3. API の応答: 素材・シナリオ・ジョブ・証拠
  for (const url of ['/api/assets/' + assetId, '/api/assets/' + assetId + '/scenarios', '/api/projects/' + project.id + '/secrets']) {
    const response = await get(url);
    check('GET ' + url + ' ' + response.statusCode, response.rawPayload);
  }
  const scenarios = (await get('/api/assets/' + assetId + '/scenarios')).json() as { id: string }[];
  assert.ok(scenarios.length > 0, 'a scenario draft was generated');
  for (const scenario of scenarios) {
    for (const url of ['/api/scenarios/' + scenario.id + '/code', '/api/scenarios/' + scenario.id + '/export?audience=review',
      '/api/scenarios/' + scenario.id + '/revisions']) {
      const response = await get(url);
      check('GET ' + url + ' ' + response.statusCode, response.rawPayload);
    }
  }
  // 4. 出力物（全形式）
  for (const format of ['zip', 'pdf', 'docx']) {
    const response = await get('/api/assets/' + assetId + '/export/' + format + '?audience=review');
    check('export ' + format + ' ' + response.statusCode, response.rawPayload);
    // ZIP・DOCXは圧縮されるため、展開した中身でも照合する。
    if (format !== 'pdf' && response.statusCode === 200) {
      const archive = join(temp.path, 'export.' + format);
      await writeFile(archive, response.rawPayload);
      check('export ' + format + ' contents', (await run('unzip', ['-p', archive])).stdout);
    }
  }
  assert.deepEqual(leaks, []);

  // 試験が空振りしていないこと: 値は実際に流れ込み、伏字になって届いている
  t.diagnostic('model tasks: ' + modelLog.split('\n').filter(Boolean).map((line) => line.split(' ')[0]).join(',') + ' http: ' + sent.length);
  assert.match(modelLog, /^screen-step .*伏字:SALES_PASSWORD/m, 'the screen model saw the OCR text only in redacted form');
  assert.ok(sent.some((body) => body.includes('伏字:SALES_PASSWORD')), 'the text model saw the speech only in redacted form');
  const stored = JSON.stringify((await get('/api/assets/' + assetId)).json());
  assert.match(stored, /伏字:SALES_PASSWORD/);
});
