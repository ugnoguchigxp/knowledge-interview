import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createApi } from '../src/api.js';
import { assetDir, inspectMedia } from '../src/media.js';
import { processClaim } from '../src/pipeline.js';
import { Redactor } from '../src/redact.js';
import { Store } from '../src/store.js';
import { MemoryVault } from '../src/vault.js';
import { syntheticInput, temporary, testConfig } from './fixtures.js';

/**
 * 場面画像を外部の知識抽出へ送るときの漏えい試験（計画の漏えい試験 3 と 4）。
 * 3: 解析の後で秘密情報を登録し、知識だけを再実行しても、値を含む画像は送られない。
 * 4: 画像にだけ値があり、偽のProviderがその値を記述に含めて返しても、DBと応答に値が残らない。
 */
const canary = 'Kn0wl-CANARY-91c4-秘密';
const keys = { owner: 'test-owner-key-length-0123456789', editor: 'test-editor-key-length-0123456789' };
const llmOrigin = 'https://llm.example.test';

/** ローカルモデルの役。OCRは、READS_VALUE が 1 なら画像の中の値を読み取れた前提にする。 */
const fakeModel = (readsValue: boolean) => `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const [, , , task] = process.argv;
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(path.join(__dirname, 'model-requests.log'), task + ' ' + input + '\\n');
const request = JSON.parse(input);
let output = null;
if (task === 'ocr-lines') {
  output = request.paths.map(() => ${readsValue}
    ? [{ text: '点検票', box: [0.1, 0.1, 0.2, 0.05], score: 0.99 }, { text: '暗証 ' + ${JSON.stringify(canary)}, box: [0.1, 0.2, 0.5, 0.05], score: 0.99 }]
    : [{ text: '点検票', box: [0.1, 0.1, 0.2, 0.05], score: 0.99 }]);
} else if (task === 'ocr') {
  output = request.paths.map(() => ['点検票']);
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

async function setup(t: TestContext, readsValue: boolean, reply: (body: string) => object) {
  const temp = await temporary();
  t.after(temp.cleanup);
  const fake = join(temp.path, 'fake-model.js');
  await writeFile(fake, fakeModel(readsValue), { mode: 0o755 });
  const config = testConfig(temp.path, {
    KI_ACCESS_TOKENS: JSON.stringify(keys), KI_VAULT: 'memory', KI_MODEL_PYTHON: fake, KI_OCR_MODEL: 'fake-ocr',
    KI_LLM_URL: llmOrigin + '/v1', KI_LLM_MODEL: 'fake-llm', KI_LLM_VISION: '1', KI_ALLOWED_PROVIDER_ORIGINS: llmOrigin,
  });
  const store = new Store(config);
  const vault = new MemoryVault();
  const app = createApi(config, store, join(temp.path, 'no-web'), vault);
  t.after(async () => { await app.close(); store.close(); });
  const call = (method: 'GET' | 'PUT' | 'POST', url: string, payload?: object) =>
    app.inject({ method, url, headers: { authorization: 'Bearer ' + keys.owner }, ...(payload ? { payload } : {}) });

  const project = store.createProject('owner', { name: '点検' });
  store.setProviderPermission(project.id, 'owner', llmOrigin, 'transcript', true);
  store.setProviderPermission(project.id, 'owner', llmOrigin, 'frame', true);

  const sent: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const body = String(init?.body ?? '');
    sent.push(String(input) + ' ' + body);
    const content = JSON.stringify(reply(body));
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = realFetch; });

  const video = await syntheticInput(config, temp.path, { noAudio: true, duration: 8 });
  const info = await inspectMedia(config, video);
  const assetId = randomUUID();
  await mkdir(assetDir(config, assetId), { recursive: true });
  await copyFile(video, join(assetDir(config, assetId), 'original.mkv'));
  store.registerAsset(project.id, 'owner', assetId,
    { name: '点検.mkv', path: 'original.mkv', size: (await stat(video)).size, sha256: 'x', info }, 'Fast', 'camera');
  const transcript = await call('PUT', '/api/assets/' + assetId + '/transcript', { base: null, segments: [
    { id: 's1', startUs: 1_000_000, endUs: 3_000_000, text: 'ランプが点灯したら運転を停止します。' },
  ] });
  assert.equal(transcript.statusCode, 200);
  const register = async () => {
    assert.equal((await call('PUT', '/api/projects/' + project.id + '/secrets/PANEL_PIN',
      { kind: 'secret', description: '操作盤', origins: [], passwordOnly: false })).statusCode, 200);
    assert.equal((await call('PUT', '/api/projects/' + project.id + '/secrets/PANEL_PIN/value', { value: canary })).statusCode, 204);
  };
  const runNext = async () => {
    const claim = store.claim()!;
    let failure: unknown;
    await processClaim(config, store, claim, { vault, onError: (error) => { failure = error; } });
    assert.ifError(failure);
    const job = store.job(claim.id);
    t.diagnostic('job ' + job.scope + ' ' + job.state + ' notices: ' + JSON.stringify(job.notices ?? []));
    assert.equal(job.state, 'succeeded');
    return job;
  };
  return { config, store, call, project, assetId, sent, register, runNext, vault, temp };
}

const imageCount = (body: string) => (body.match(/"image_url"/g) || []).length;
const plain = { items: [{ kind: '手順', title: '停止', claims: [{ text: 'ランプが点灯したら運転を停止する', source: '発話', segmentIds: ['s1'], evidenceIds: [] }],
  conditions: '', questions: [], related: [] }] };

test('leak 3: secrets registered after analysis keep value-bearing images from a knowledge-only rerun', { timeout: 240_000 }, async (t) => {
  const env = await setup(t, true, () => plain);
  const first = await env.runNext();
  const keyframes = env.store.asset(env.assetId).keyframes;
  assert.ok(keyframes.length > 0, 'the visual stage chose keyframes');
  assert.ok(env.sent.some((body) => imageCount(body) > 0), 'before the secret existed, images were sent');
  assert.ok(first.notices?.some((notice) => notice.includes('frame×')), 'the send was announced');

  await env.register();
  const before = env.sent.length;
  env.store.enqueue(env.assetId, 'Fast', 'knowledge', null);
  const second = await env.runNext();
  const later = env.sent.slice(before);
  assert.ok(later.length > 0, 'the rerun called the provider');
  assert.equal(later.reduce((sum, body) => sum + imageCount(body), 0), 0, 'no image was sent after the value became secret');
  const redactor = new Redactor([{ name: 'PANEL_PIN', value: canary }]);
  for (const body of later) assert.deepEqual(redactor.contains(body), []);
  assert.ok(second.notices?.every((notice) => !notice.includes('frame×')));
  const audits = env.store.auditTrail(env.project.id, 'owner').filter((entry) => entry.action === 'provider.send-images');
  assert.equal(audits.length, 1, 'only the first run was recorded as an image send');
});

test('leak 4: a value only in the image and echoed by the provider never reaches the DB or API', { timeout: 240_000 }, async (t) => {
  // OCRは値を読めない（画像にだけ値がある）。Providerは画像を読んで値を記述に書いた、という想定。
  const env = await setup(t, false, (body) => imageCount(body) ? { items: [{ kind: '注意', title: '暗証 ' + canary,
    claims: [{ text: '操作盤の暗証は ' + canary + ' である', source: '映像', segmentIds: [], imageIds: ['i1'], evidenceIds: [] }],
    conditions: canary, questions: [canary + ' を確認'], related: [] }] } : plain);
  await env.register();
  await env.runNext();
  assert.ok(env.sent.some((body) => imageCount(body) > 0), 'the image was sent because OCR did not see the value');

  const redactor = new Redactor([{ name: 'PANEL_PIN', value: canary }]);
  const leaks: string[] = [];
  const check = (where: string, data: string | Uint8Array) => { if (redactor.contains(data).length) leaks.push(where); };
  for (const url of ['/api/assets/' + env.assetId, '/api/search?q=' + encodeURIComponent('暗証')]) {
    const response = await env.call('GET', url);
    check('GET ' + url, response.rawPayload);
  }
  const stored = JSON.stringify((await env.call('GET', '/api/assets/' + env.assetId)).json());
  assert.match(stored, /伏字:PANEL_PIN/, 'the echoed value was stored in redacted form');
  env.store.close();
  for (const file of await filesUnder(env.config.dataDir)) {
    if (file.endsWith('.mkv') || file.endsWith('.png') || file.endsWith('.jpg')) continue; // 画像の画素は照合の対象外
    check('stored file ' + file.slice(env.config.dataDir.length), await readFile(file));
  }
  assert.deepEqual(leaks, []);
});
