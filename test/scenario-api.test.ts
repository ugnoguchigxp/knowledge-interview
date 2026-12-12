import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createApi } from '../src/api.js';
import type { MediaInfo, ScenarioBody, ScenarioItem, Step } from '../src/contracts.js';
import { assetDir } from '../src/media.js';
import { processClaim } from '../src/pipeline.js';
import { run } from '../src/process.js';
import { Store } from '../src/store.js';
import { configuration } from '../src/config.js';
import { MemoryVault, openVault } from '../src/vault.js';
import { multipart, syntheticInput, temporary, testConfig } from './fixtures.js';

const keys = {
  owner: 'test-owner-key-length-0123456789', reviewer: 'test-reviewer-key-length-0123456789',
  editor: 'test-editor-key-length-0123456789', viewer: 'test-viewer-key-length-0123456789',
};
const as = (user: keyof typeof keys) => ({ authorization: 'Bearer ' + keys[user] });
const video: MediaInfo = {
  originUs: 0, durationUs: 60_000_000, format: 'matroska', audio: null,
  video: { index: 0, startUs: 0, timeBase: '1/1000', width: 1280, height: 720, codec: 'h264', frameRate: '30/1', vfr: false, rotation: 0 },
};
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const secretValue = 'Tr0ub4dor&3-horse';

async function setup(t: TestContext) {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_ACCESS_TOKENS: JSON.stringify(keys), KI_VAULT: 'memory' });
  const store = new Store(config);
  const vault = new MemoryVault();
  const app = createApi(config, store, join(temp.path, 'no-web'), vault);
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const project = store.createProject('owner', { name: '受注システム' });
  for (const user of ['reviewer', 'editor', 'viewer'] as const) store.grant(project.id, 'owner', user, user);
  const assetId = randomUUID();
  const registered = store.registerAsset(project.id, 'owner', assetId, { name: '受注登録.mkv', path: 'original.mkv', size: 10, sha256: 'x', info: video }, 'Fast', 'screen');
  store.cancel(registered.job.id);
  await mkdir(assetDir(config, assetId), { recursive: true });
  const evidence = ['before', 'after'].map((name) => {
    const id = randomUUID();
    store.addEvidence({ id, assetId, kind: 'image', path: name + '.png', pts: null, timeBase: null, startUs: 1_000_000, endUs: null, reason: '前後の画面', parentId: null });
    return id;
  });
  for (const name of ['before', 'after']) await writeFile(join(assetDir(config, assetId), name + '.png'), png);
  const segments = [{ id: 'seg1', startUs: 1_000_000, endUs: 3_000_000, text: '保存ボタンを押します' }];
  const transcriptId = store.addTranscript(assetId, segments, 'test', '原本時刻', null);
  const call = (user: keyof typeof keys, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: as(user), ...(payload === undefined ? {} : { payload: payload as object }) });
  return { temp, config, store, vault, app, project, assetId, evidence, transcriptId, call };
}

const step = (id: string, evidence: string[], extra: Partial<Step> = {}): Step => ({
  id, action: 'click', target: { role: 'button', name: '保存', exact: true }, expect: [], intent: '保存する', source: '映像',
  span: { startUs: 1_000_000, endUs: 2_000_000 }, segmentIds: [], evidence: { before: evidence[0], after: evidence[1] },
  destructive: false, knowledgeIds: [], ...extra,
});
const scenario = (steps: Step[], extra: Partial<ScenarioBody> = {}): ScenarioBody => ({
  title: '受注を登録する', description: '', baseUrl: { kind: 'literal', text: 'https://app.example.com' },
  origins: ['https://app.example.com'], parameters: [], secrets: [], steps, questions: [], ...extra,
});

test('scenarios are versioned with conflict detection, and viewers only see approved versions', async (t) => {
  const s = await setup(t);
  const base = '/api/assets/' + s.assetId + '/scenarios';
  const created = await s.call('editor', 'POST', base, { base: null, transcriptId: null, body: scenario([step('s1', s.evidence)]) });
  assert.equal(created.statusCode, 201, created.payload);
  const item = created.json() as ScenarioItem;
  assert.equal(item.origin, 'human');
  assert.equal(item.status, 'draft');
  assert.equal((await s.call('editor', 'POST', base, { base: item.draftId, transcriptId: null, body: scenario([step('s1', s.evidence)]) })).statusCode, 409);

  const edited = await s.call('editor', 'PUT', base + '/' + item.id, { base: item.draftId, transcriptId: null, body: scenario([step('s1', s.evidence), step('s2', s.evidence)]) });
  assert.equal(edited.statusCode, 200, edited.payload);
  const stale = await s.call('editor', 'PUT', base + '/' + item.id, { base: item.draftId, transcriptId: null, body: scenario([step('s1', s.evidence)]) });
  assert.equal(stale.statusCode, 409);
  const revisions = (await s.call('editor', 'GET', '/api/scenarios/' + item.id + '/revisions')).json();
  assert.equal(revisions.length, 2);
  assert.equal(revisions[0].id, edited.json().draftId);
  assert.equal((await s.call('viewer', 'GET', '/api/scenarios/' + item.id + '/revisions')).statusCode, 403);
  assert.equal((await s.call('viewer', 'POST', base, { base: null, transcriptId: null, body: scenario([step('s1', s.evidence)]) })).statusCode, 403);

  assert.deepEqual((await s.call('viewer', 'GET', base)).json(), []);
  assert.equal((await s.call('editor', 'GET', base)).json().length, 1);
  assert.equal((await s.call('editor', 'DELETE', '/api/scenarios/' + item.id)).statusCode, 204);
  assert.equal((await s.call('editor', 'GET', base)).json().length, 0);
  const audit = s.store.auditTrail(s.project.id, 'owner').map((row) => row.action);
  assert.ok(audit.includes('scenario.save') && audit.includes('scenario.delete'));
});

test('approval enforces its conditions with reasons, and later changes require review again', async (t) => {
  const s = await setup(t);
  const base = '/api/assets/' + s.assetId + '/scenarios';
  const save = async (body: ScenarioBody, id?: string, from: string | null = null) => {
    const response = await s.call('editor', id ? 'PUT' : 'POST', base + (id ? '/' + id : ''), { base: from, transcriptId: s.transcriptId, body });
    assert.ok(response.statusCode < 300, response.payload);
    return response.json() as ScenarioItem;
  };
  const approve = (item: ScenarioItem, user: keyof typeof keys = 'reviewer') =>
    s.call(user, 'POST', '/api/scenarios/' + item.id + '/approve', { revision: item.draftId });
  let item = await save(scenario([step('s1', s.evidence, { source: '未確認' })], { origins: [] }));
  assert.equal((await approve(item, 'editor')).statusCode, 403);
  const rejected = await approve(item);
  assert.equal(rejected.statusCode, 422);
  assert.match(rejected.json().error, /接続先/);
  assert.match(rejected.json().error, /未確認/);
  item = await save(scenario([step('s1', [], { source: '推定' })], { secrets: ['SALES_PASSWORD'] }), item.id, item.draftId);
  const second = (await approve(item)).json().error as string;
  assert.match(second, /根拠がない/);
  assert.match(second, /SALES_PASSWORD/);
  item = await save(scenario([step('s1', [], { segmentIds: ['seg1'] })], { secrets: ['SALES_PASSWORD'] }), item.id, item.draftId);
  assert.match((await approve(item)).json().error, /登録されていない/);
  assert.equal((await s.call('owner', 'PUT', '/api/projects/' + s.project.id + '/secrets/SALES_PASSWORD',
    { kind: 'secret', description: '', origins: [], passwordOnly: true })).statusCode, 200);
  const fill = step('s2', s.evidence, { action: 'fill', target: { label: 'パスワード' }, value: { kind: 'secret', name: 'SALES_PASSWORD' } });
  item = await save(scenario([step('s1', s.evidence, { segmentIds: ['seg1'] }), fill], { secrets: ['SALES_PASSWORD'] }), item.id, item.draftId);
  const approved = await approve(item);
  assert.equal(approved.statusCode, 200, approved.payload);
  assert.equal(approved.json().status, 'approved');
  assert.equal(approved.json().publishedId, item.draftId);
  assert.equal((await approve(item)).statusCode, 200);
  assert.equal((await s.call('owner', 'POST', '/api/scenarios/' + item.id + '/approve', { revision: 'stale' })).statusCode, 409);
  const visible = (await s.call('viewer', 'GET', base)).json() as ScenarioItem[];
  assert.equal(visible.length, 1);
  assert.equal(visible[0].draft.id, item.draftId);

  const later = await save(scenario([step('s1', s.evidence, { segmentIds: ['seg1'] })]), item.id, item.draftId);
  assert.equal(later.status, 'draft');
  assert.equal(later.publishedId, item.draftId, 'the published version stays until re-approval');
  assert.equal((await s.call('viewer', 'GET', base)).json()[0].draft.id, item.draftId);

  // 採用済みの文字起こしの発話が変わると要再確認になる。
  assert.equal((await approve(later)).statusCode, 200);
  const edit = await s.call('editor', 'PUT', '/api/assets/' + s.assetId + '/transcript', {
    base: s.transcriptId, segments: [{ id: 'seg1', startUs: 1_000_000, endUs: 3_000_000, text: '保存ボタンを押して確定します' }],
  });
  assert.equal(edit.statusCode, 200, edit.payload);
  assert.equal(s.store.scenario(item.id).status, 'needs_review');
  assert.equal(s.store.scenario(item.id).publishedId, null);

  // 証拠を外すと、承認済みの版は要再確認になる。
  const current = s.store.asset(s.assetId).transcriptId;
  const fresh = await s.call('editor', 'PUT', base + '/' + item.id, { base: later.draftId, transcriptId: current,
    body: scenario([step('s1', s.evidence)]) });
  assert.equal(fresh.statusCode, 200, fresh.payload);
  assert.equal((await approve(fresh.json())).statusCode, 200);
  assert.equal(s.store.scenario(item.id).status, 'approved');
  assert.equal((await s.call('editor', 'DELETE', '/api/evidence/' + s.evidence[0])).statusCode, 200);
  assert.equal(s.store.scenario(item.id).status, 'needs_review');
});

test('saving rejects sensitive examples, secret values and secrets in expectations', async (t) => {
  const s = await setup(t);
  const base = '/api/assets/' + s.assetId + '/scenarios';
  const post = (body: ScenarioBody) => s.call('editor', 'POST', base, { base: null, transcriptId: null, body });
  const withExample = await post(scenario([step('s1', s.evidence)], { parameters: [{ name: 'TOKEN', kind: 'sensitive', description: '', example: 'abc' }] }));
  assert.equal(withExample.statusCode, 422);
  const duplicated = await post(scenario([step('s1', s.evidence), step('s1', s.evidence)]));
  assert.equal(duplicated.statusCode, 400);
  const inExpect = await post(scenario([step('s1', s.evidence, { expect: [{ kind: 'text', text: { kind: 'secret', name: 'SALES_PASSWORD' } } as never] })]));
  assert.ok([400, 422].includes(inExpect.statusCode), String(inExpect.statusCode));

  await s.call('owner', 'PUT', '/api/projects/' + s.project.id + '/secrets/SALES_PASSWORD', { kind: 'secret', description: '', origins: [], passwordOnly: true });
  assert.equal((await s.call('owner', 'PUT', '/api/projects/' + s.project.id + '/secrets/SALES_PASSWORD/value', { value: secretValue })).statusCode, 204);
  for (const form of [secretValue, encodeURIComponent(secretValue), Buffer.from(secretValue).toString('base64')]) {
    const leaked = await post(scenario([step('s1', s.evidence, { intent: 'ログインする ' + form })]));
    assert.equal(leaked.statusCode, 422, form);
    assert.doesNotMatch(leaked.payload, new RegExp(secretValue.replace(/[.*+?^${}()|[\]\\&]/g, '\\$&')));
  }
  assert.equal((await post(scenario([step('s1', s.evidence, { intent: 'ログインする［伏字:SALES_PASSWORD］' })]))).statusCode, 201);
  const knowledge = await s.call('editor', 'POST', '/api/assets/' + s.assetId + '/knowledge', { base: null, transcriptId: null, body: {
    kind: '注意', title: '確認', claims: [{ text: '値は ' + secretValue, source: '未確認', segmentIds: [], evidenceIds: [] }],
    conditions: '', questions: [], related: [],
  } });
  assert.equal(knowledge.statusCode, 422);
});

test('secret values are write-only and appear in no response, audit row or export', async (t) => {
  const s = await setup(t);
  const url = '/api/projects/' + s.project.id + '/secrets/SALES_PASSWORD';
  const policy = { kind: 'secret', description: '営業システムのパスワード', origins: ['https://app.example.com'], passwordOnly: true };
  assert.equal((await s.call('editor', 'PUT', url, policy)).statusCode, 403);
  assert.equal((await s.call('owner', 'PUT', '/api/projects/' + s.project.id + '/secrets/lower', policy)).statusCode, 400);
  const registered = await s.call('owner', 'PUT', url, policy);
  assert.equal(registered.statusCode, 200, registered.payload);
  assert.equal(registered.json().setAt, null);
  assert.equal((await s.call('owner', 'PUT', url + '/value', { value: 'abc' })).statusCode, 400);
  assert.equal((await s.call('editor', 'PUT', url + '/value', { value: secretValue })).statusCode, 403);
  assert.equal((await s.call('owner', 'PUT', '/api/projects/' + s.project.id + '/secrets/MISSING/value', { value: secretValue })).statusCode, 404);
  const set = await s.call('owner', 'PUT', url + '/value', { value: secretValue });
  assert.equal(set.statusCode, 204);
  assert.equal(set.payload, '');
  assert.equal(await s.vault.get(s.project.id, 'SALES_PASSWORD'), secretValue);
  const listed = await s.call('editor', 'GET', '/api/projects/' + s.project.id + '/secrets');
  assert.equal(listed.statusCode, 200);
  assert.ok(listed.json()[0].setAt);
  assert.equal(listed.json()[0].setBy, 'owner');
  assert.equal((await s.call('viewer', 'GET', '/api/projects/' + s.project.id + '/secrets')).statusCode, 403);
  const audit = await s.call('owner', 'GET', '/api/projects/' + s.project.id + '/audit');
  assert.ok(audit.json().some((row: { action: string }) => row.action === 'secret.set'));
  for (const response of [registered, set, listed, audit]) assert.equal(response.payload.includes(secretValue), false);
  assert.equal(JSON.stringify(s.store.auditTrail(s.project.id, 'owner')).includes(secretValue), false);

  // 登録の前に本文へ入っていた値は、出力で検出して止める。
  const leak = '社内メモ ' + secretValue;
  const created = await s.call('editor', 'POST', '/api/assets/' + s.assetId + '/knowledge', { base: null, transcriptId: null, body: {
    kind: '注意', title: '共有メモ', claims: [{ text: leak, source: '未確認', segmentIds: [], evidenceIds: [] }],
    conditions: '', questions: [], related: [],
  } });
  assert.equal(created.statusCode, 422, 'registered values are refused when saved');
  s.store.saveKnowledge(s.assetId, 'editor', { base: null, transcriptId: null, body: {
    kind: '注意', title: '共有メモ', claims: [{ text: leak.replace(secretValue, 'x'), source: '推定', segmentIds: [], evidenceIds: [] }],
    conditions: '', questions: [], related: [],
  } });
  const stored = s.store.items(s.assetId)[0];
  // DBを直接書き換えて、保存後に値が紛れ込んだ状態を作る。
  (s.store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
    .prepare('UPDATE revisions SET body=? WHERE id=?').run(JSON.stringify({ ...stored.draft.body, title: leak }), stored.draftId);
  for (const format of ['html', 'md', 'json', 'jsonl', 'csv', 'docx', 'zip']) {
    const response = await s.call('editor', 'GET', '/api/assets/' + s.assetId + '/export/' + format + '?audience=review');
    assert.equal(response.statusCode, 422, format + ' ' + response.payload.slice(0, 120));
    assert.match(response.json().error, /秘密情報/);
    assert.equal(response.payload.includes(secretValue), false);
  }

  const scenarioItem = (await s.call('editor', 'POST', '/api/assets/' + s.assetId + '/scenarios', { base: null, transcriptId: null,
    body: scenario([step('s1', s.evidence)], { description: 'ok' }) })).json() as ScenarioItem;
  const scenarioUrl = '/api/scenarios/' + scenarioItem.id + '/export?audience=review';
  assert.equal((await s.call('editor', 'GET', scenarioUrl)).statusCode, 200);
  (s.store as unknown as { db: { prepare: (sql: string) => { run: (...args: unknown[]) => void } } }).db
    .prepare('UPDATE scenario_revisions SET body=? WHERE id=?').run(JSON.stringify(scenario([step('s1', s.evidence, { intent: leak })])), scenarioItem.draftId);
  const blocked = await s.call('editor', 'GET', scenarioUrl);
  assert.equal(blocked.statusCode, 422);
  assert.equal(blocked.payload.includes(secretValue), false);
  const code = await s.call('editor', 'GET', '/api/scenarios/' + scenarioItem.id + '/code');
  assert.equal(code.statusCode, 422, 'the preview is scanned too');
  assert.equal(code.payload.includes(secretValue), false);

  assert.equal((await s.call('editor', 'DELETE', url)).statusCode, 403);
  assert.equal((await s.call('owner', 'DELETE', url)).statusCode, 204);
  assert.equal(await s.vault.get(s.project.id, 'SALES_PASSWORD'), null);
  assert.deepEqual((await s.call('owner', 'GET', '/api/projects/' + s.project.id + '/secrets')).json(), []);
});

test('review and approved exports are ZIPs generated from the right version', async (t) => {
  const s = await setup(t);
  const created = (await s.call('editor', 'POST', '/api/assets/' + s.assetId + '/scenarios', { base: null, transcriptId: s.transcriptId,
    body: scenario([step('s1', s.evidence, { segmentIds: ['seg1'] })]) })).json() as ScenarioItem;
  const code = (await s.call('editor', 'GET', '/api/scenarios/' + created.id + '/code?revision=' + created.draftId)).json();
  assert.deepEqual(code.problems, []);
  assert.ok(code.files.some((file: { path: string; content: string }) => /\.spec\.ts$/.test(file.path) && file.content.includes('"保存"')));
  assert.equal((await s.call('editor', 'GET', '/api/scenarios/' + created.id + '/code?revision=nope')).statusCode, 404);
  assert.equal((await s.call('viewer', 'GET', '/api/scenarios/' + created.id + '/code')).statusCode, 403);

  assert.equal((await s.call('viewer', 'GET', '/api/scenarios/' + created.id + '/export')).statusCode, 409);
  assert.equal((await s.call('viewer', 'GET', '/api/scenarios/' + created.id + '/export?audience=review')).statusCode, 403);
  const review = await s.call('editor', 'GET', '/api/scenarios/' + created.id + '/export?audience=review');
  assert.equal(review.statusCode, 200, review.payload.slice(0, 200));
  const archive = join(s.temp.path, 'review.zip');
  await writeFile(archive, review.rawPayload);
  const names = (await run('unzip', ['-Z1', archive])).stdout.toString();
  assert.match(names, /\.spec\.ts/);
  assert.match(names, /evidence\/001-s1-before\.png/);
  assert.match(names, /evidence\/001-s1-after\.png/);
  assert.match(names, /ki-runtime\.ts/);

  assert.equal((await s.call('reviewer', 'POST', '/api/scenarios/' + created.id + '/approve', { revision: created.draftId })).statusCode, 200);
  const approved = await s.call('viewer', 'GET', '/api/scenarios/' + created.id + '/export');
  assert.equal(approved.statusCode, 200);
  await writeFile(join(s.temp.path, 'approved.zip'), approved.rawPayload);
  const approvedNames = (await run('unzip', ['-Z1', join(s.temp.path, 'approved.zip')])).stdout.toString();
  assert.doesNotMatch(approvedNames, /evidence\//);
});

test('verification jobs are limited to allowed origins and never accept secrets as parameters', async (t) => {
  const s = await setup(t);
  const created = (await s.call('editor', 'POST', '/api/assets/' + s.assetId + '/scenarios', { base: null, transcriptId: null,
    body: scenario([step('s1', s.evidence)], { secrets: ['SALES_PASSWORD'], parameters: [{ name: 'USER_ID', kind: 'param', description: '' }] }) })).json() as ScenarioItem;
  const verify = (user: keyof typeof keys, extra: object = {}) => s.call(user, 'POST', '/api/scenarios/' + created.id + '/verify',
    { revision: created.draftId, parameters: { USER_ID: 'tanaka' }, headed: false, allowDestructive: false, ...extra });
  const origins = '/api/projects/' + s.project.id + '/verify-origins';
  assert.deepEqual((await s.call('editor', 'GET', origins)).json(), { origins: [] });
  assert.equal((await s.call('viewer', 'GET', origins)).statusCode, 403);
  assert.equal((await s.call('editor', 'PUT', origins, { origins: ['https://app.example.com'] })).statusCode, 403);
  assert.equal((await s.call('owner', 'PUT', origins, { origins: ['https://app.example.com/login'] })).statusCode, 400);
  assert.equal((await verify('editor')).statusCode, 422);
  const saved = await s.call('owner', 'PUT', origins, { origins: ['https://app.example.com', 'https://staging.example.com'] });
  assert.deepEqual(saved.json().origins, ['https://app.example.com', 'https://staging.example.com']);
  assert.deepEqual((await s.call('editor', 'GET', origins)).json().origins.length, 2);

  assert.equal((await verify('viewer')).statusCode, 403);
  assert.equal((await verify('editor', { parameters: { SALES_PASSWORD: 'x' } })).statusCode, 422);
  assert.equal((await verify('editor', { allowDestructive: true })).statusCode, 403);
  assert.equal((await verify('editor', { headed: true })).statusCode, 422, 'remote configurations only run headless');
  assert.equal((await verify('editor', { revision: 'unknown' })).statusCode, 404);
  await s.call('owner', 'PUT', '/api/projects/' + s.project.id + '/secrets/API_KEY', { kind: 'secret', description: '', origins: [], passwordOnly: false });
  await s.call('owner', 'PUT', '/api/projects/' + s.project.id + '/secrets/API_KEY/value', { value: secretValue });
  assert.equal((await verify('editor', { parameters: { USER_ID: secretValue } })).statusCode, 422);
  const job = await verify('editor');
  assert.equal(job.statusCode, 202, job.payload);
  assert.equal(job.json().scope, 'verify');
  assert.deepEqual(job.json().target, { scenarioId: created.id, revisionId: created.draftId, parameters: { USER_ID: 'tanaka' }, headed: false, allowDestructive: false });
  assert.equal((await verify('editor')).json().id, job.json().id, 'the same request reuses the active job');
  assert.equal((await verify('owner', { allowDestructive: true })).statusCode, 409, 'another verification is already active');
  assert.deepEqual((await s.call('editor', 'GET', '/api/scenarios/' + created.id + '/runs')).json(), []);
  // 解析のジョブ追加の経路から検証は作れない。
  assert.equal((await s.call('editor', 'POST', '/api/assets/' + s.assetId + '/jobs', { mode: 'Fast', scope: 'verify' })).statusCode, 400);

  // 中断した検証は自動で再開しない（画面操作の重複を避ける）
  const claimed = s.store.claim(1)!;
  assert.equal(claimed.id, job.json().id);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(s.store.claim(), null);
  assert.equal(s.store.job(claimed.id).state, 'failed');
  assert.match(s.store.job(claimed.id).error ?? '', /自動では再実行しません/);

  // 破壊的操作を許した検証の再実行は所有者だけ
  const destructive = await verify('owner', { allowDestructive: true });
  assert.equal(destructive.statusCode, 202, destructive.payload);
  s.store.cancel(destructive.json().id);
  assert.equal((await s.call('editor', 'POST', '/api/jobs/' + destructive.json().id + '/retry')).statusCode, 403);
  assert.equal((await s.call('owner', 'POST', '/api/jobs/' + destructive.json().id + '/retry')).statusCode, 200);
});

test('capabilities, screen settings, provider kind and screen import', async (t) => {
  const s = await setup(t);
  const capabilities = (await s.call('viewer', 'GET', '/api/capabilities')).json();
  assert.deepEqual(Object.keys(capabilities.screen).sort(), ['llm', 'ocr', 'vault', 'vision']);
  assert.equal(capabilities.screen.vault, 'memory');

  const detail = (await s.call('viewer', 'GET', '/api/assets/' + s.assetId)).json();
  assert.equal(detail.asset.capture, 'screen');
  assert.deepEqual(detail.asset.screen, { roi: null });
  const url = '/api/assets/' + s.assetId + '/screen';
  const roi = { x: 100, y: 50, width: 800, height: 600 };
  assert.equal((await s.call('viewer', 'PUT', url, { capture: 'screen', settings: { roi } })).statusCode, 403);
  assert.equal((await s.call('editor', 'PUT', url, { capture: 'screen', settings: { roi: { ...roi, width: 5000 } } })).statusCode, 422);
  assert.equal((await s.call('editor', 'PUT', url, { capture: 'tablet', settings: { roi } })).statusCode, 400);
  const updated = await s.call('editor', 'PUT', url, { capture: 'screen', settings: { roi } });
  assert.equal(updated.statusCode, 200, updated.payload);
  assert.deepEqual(updated.json().screen, { roi });
  assert.equal(updated.json().path, undefined);
  assert.equal(s.store.asset(s.assetId).capture, 'screen');
  assert.equal((await s.call('editor', 'PUT', url, { capture: 'camera', settings: { roi: null } })).json().capture, 'camera');
  assert.equal((await s.call('editor', 'POST', '/api/assets/' + s.assetId + '/jobs', { mode: 'Fast', scope: 'screen' })).statusCode, 422);

  const permissions = '/api/projects/' + s.project.id + '/provider-permissions';
  assert.equal((await s.call('owner', 'PUT', permissions, { origin: 'https://provider.example', kind: 'screen', allow: true })).statusCode, 403,
    'only origins permitted by the administrator can be allowed');
  s.store.setProviderPermission(s.project.id, 'owner', 'https://provider.example', 'screen', true);
  s.store.allowProvider(s.project.id, 'https://provider.example', 'screen');
  assert.throws(() => s.store.allowProvider(s.project.id, 'https://provider.example', 'audio'), { statusCode: 403 });

  const input = await syntheticInput(s.config, s.temp.path, { noAudio: true, duration: 3 });
  const { readFile } = await import('node:fs/promises');
  const bytes = await readFile(input);
  const imported = await s.app.inject({ method: 'POST', url: '/api/projects/' + s.project.id + '/assets?consent=yes&mode=Fast&capture=screen',
    headers: { ...as('editor'), ...multipart(bytes, 'screen.mkv').headers }, payload: multipart(bytes, 'screen.mkv').payload });
  assert.equal(imported.statusCode, 201, imported.payload);
  assert.equal(imported.json().asset.capture, 'screen');
  const importedId = imported.json().asset.id as string;
  const screenJob = s.store.job(imported.json().job.id);
  assert.equal(screenJob.scope, 'all');
  s.store.cancel(screenJob.id);
  const camera = await s.app.inject({ method: 'POST', url: '/api/projects/' + s.project.id + '/assets?consent=yes&capture=camera',
    headers: { ...as('editor'), ...multipart(bytes, 'camera.mkv').headers }, payload: multipart(bytes, 'camera.mkv').payload });
  assert.equal(camera.json().asset.capture, 'camera');
  assert.equal((await s.app.inject({ method: 'POST', url: '/api/projects/' + s.project.id + '/assets?consent=yes&capture=tablet',
    headers: { ...as('editor'), ...multipart(bytes, 'x.mkv').headers }, payload: multipart(bytes, 'x.mkv').payload })).statusCode, 400);
  const detected = await s.call('editor', 'POST', '/api/assets/' + importedId + '/screen/detect');
  assert.equal(detected.statusCode, 200, detected.payload);
  assert.ok('roi' in detected.json());
  assert.equal(s.store.asset(importedId).screen.roi, null, 'detection does not save');
});

test('secret values in speech are replaced before the transcript reaches the knowledge stage', async (t) => {
  const s = await setup(t);
  await s.call('owner', 'PUT', '/api/projects/' + s.project.id + '/secrets/SALES_PASSWORD', { kind: 'secret', description: '', origins: [], passwordOnly: true });
  await s.call('owner', 'PUT', '/api/projects/' + s.project.id + '/secrets/SALES_PASSWORD/value', { value: secretValue });
  const id = randomUUID();
  const registered = s.store.registerTranscriptAsset(s.project.id, 'editor', id, { name: '会議.vtt', path: 'original.vtt', size: 1, sha256: 'y' }, {
    segments: [{ id: 'a', startUs: 0, endUs: 2_000_000, text: 'パスワードは ' + secretValue + ' です。ログインして保存します。' }],
    provider: 'test', timeSource: '原本時刻', timed: true, speakers: [],
  });
  const claim = s.store.claim()!;
  assert.equal(claim.assetId, registered.asset.id);
  let failure: unknown;
  await processClaim(s.config, s.store, claim, { vault: s.vault, onError: (error) => { failure = error; } });
  assert.ifError(failure);
  assert.equal(s.store.job(claim.id).state, 'succeeded');
  const items = s.store.items(id);
  assert.ok(items.length > 0);
  const dump = JSON.stringify(items);
  assert.equal(dump.includes(secretValue), false);
  assert.match(dump, /伏字:SALES_PASSWORD/);
});

test('file vault is encrypted and private, env vault is read-only, and neither needs the OS keychain', async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const key = Buffer.alloc(32, 7).toString('base64');
  const config = testConfig(temp.path, { KI_VAULT: 'file', KI_VAULT_KEY: key });
  const vault = openVault(config);
  assert.equal(vault.kind, 'file');
  assert.equal(await vault.get('p', 'SALES_PASSWORD'), null);
  await Promise.all([vault.set('p', 'SALES_PASSWORD', secretValue), vault.set('p', 'API_KEY', 'another-secret-1')]);
  assert.equal(await vault.get('p', 'SALES_PASSWORD'), secretValue);
  assert.equal(await vault.get('q', 'SALES_PASSWORD'), null);
  const file = join(config.dataDir, 'vault.json.enc');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const raw = await readFile(file, 'utf8');
  assert.equal(raw.includes(secretValue) || raw.includes('SALES_PASSWORD'), false);
  const other = openVault(testConfig(join(temp.path, 'x'), { KI_VAULT: 'file', KI_VAULT_KEY: Buffer.alloc(32, 9).toString('base64') }));
  assert.equal(other.kind, 'file');
  await vault.remove('p', 'SALES_PASSWORD');
  assert.equal(await vault.get('p', 'SALES_PASSWORD'), null);
  assert.equal(await vault.get('p', 'API_KEY'), 'another-secret-1');
  assert.throws(() => configuration({ KI_VAULT: 'file', KI_VAULT_KEY: 'short' }), /KI_VAULT_KEY/);

  process.env.KI_SECRET_SALES_PASSWORD = secretValue;
  t.after(() => { delete process.env.KI_SECRET_SALES_PASSWORD; });
  const env = openVault(testConfig(temp.path, { KI_VAULT: 'env' }));
  assert.equal(await env.get('p', 'SALES_PASSWORD'), secretValue);
  assert.equal(await env.get('p', 'UNSET_NAME'), null);
  await assert.rejects(env.set('p', 'SALES_PASSWORD', 'x'), { statusCode: 409 });
  await assert.rejects(env.remove('p', 'SALES_PASSWORD'), { statusCode: 409 });
});
