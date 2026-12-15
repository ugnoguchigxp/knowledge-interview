import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Value } from 'typebox/value';
import { createApi } from '../src/api.js';
import { generateSpec, lintScenario } from '../src/codegen.js';
import { knowledgeSchema, scenarioSchema, type KnowledgeItem, type ScenarioBody, type Segment } from '../src/contracts.js';
import { answerStep, ktBlocker, startAddress } from '../src/kt.js';
import { ktChapters, ktScenario, uncitedChapters } from '../src/kt-extract.js';
import { processClaim } from '../src/pipeline.js';
import { expandKtPoint, generateKnowledge } from '../src/providers.js';
import { selectTransitions } from '../src/steps.js';
import { Store } from '../src/store.js';
import { hasJapaneseAudio, hasLocalAsr, multipart, syntheticInput, temporary, testConfig } from './fixtures.js';
import { makeScreenVideo } from './screen-fixtures/synthetic.js';

const project = { name: 'デザインを校正する', learners: '新任者', goal: 'ブラウザで結果を比較できる' };
const segments: Segment[] = [0, 402, 928].map((t, i) => ({
  id: 's' + i, startUs: t * 1e6, endUs: (t + 1) * 1e6, text: ['見本を選ぶ', '今のは試しです', '一覧と照合します'][i],
}));
const screen: ScenarioBody = { title: '操作', questions: [], description: '', baseUrl: { kind: 'literal', text: '' },
  steps: [], parameters: [], origins: [], secrets: [] };
const items: KnowledgeItem[] = ktChapters(segments, [], 936e6).map((body, i) => ({
  id: 'k' + i, assetId: 'movie', draftId: 'd', publishedId: null, origin: 'generated', status: 'draft',
  draft: { id: 'd', body, transcriptId: 't', createdAt: '', actor: '解析' },
}));
const input = { project, items, durationUs: 936e6, evidence: [], segments, screen };
const spec = (body: ScenarioBody) => generateSpec(body, { audience: 'review', generatedAt: '', projectId: 'a', scenarioId: 'b',
  revisionId: 'c', sourceName: '画面.mp4', secrets: [] });

test('KT は開始 URL がなくても根拠のある候補を時系列順に作り、回答で実行手順を変更する', () => {
  const initial = ktScenario({ ...input, items: [...items].reverse() });
  assert(Value.Check(scenarioSchema, initial));
  assert.deepEqual(initial.steps.map(s => s.span?.startUs), [0, 0, 402e6, 928e6, 935e6]);
  assert.equal(initial.steps[2].knowledgeIds[0], 'k1');
  assert.match(spec(initial), /test\.skip\(/);
  let b = answerStep(initial, 'kt-start', { action: 'later' });
  b = answerStep(b, 'kt-k0', { action: 'fill', text: '見本番号', parameter: 'sample' });
  b = answerStep(b, 'kt-k1', { action: 'exclude' });
  b = answerStep(b, 'kt-k2', { action: 'human', text: '一覧を確認してください' });
  b = answerStep(b, 'kt-finish', { action: 'expect', text: '校正済み' });
  assert.match(ktBlocker(b)!, /1 件/);
  const before = b;
  b = answerStep(b, 'kt-start', { action: 'url', text: 'https://stage.invalid/review' });
  assert.equal(ktBlocker(b), null);
  assert.deepEqual(lintScenario(b, []), []);
  assert.deepEqual(b.origins, ['https://stage.invalid']);
  assert.deepEqual(b.steps.slice(1), before.steps.slice(1));
  assert.equal(initial.steps[0].review?.state, 'open');
  assert(Value.Check(scenarioSchema, b));
  const code = spec(b);
  assert.doesNotMatch(code, /test\.skip\(/);
  assert.match(code, /page.goto\("https:\/\/stage.invalid\/review"\)/);
  assert.match(code, /getByLabel\("見本番号".*\.fill\(param\("SAMPLE"\)\)/);
  assert.match(code, /askHuman\(page/);
  assert.match(code, /実行対象外/);
  assert.match(code, /getByText\("校正済み".*toBeVisible/);
  const changed = answerStep(b, 'kt-start', { action: 'url', text: 'https://new.invalid/' });
  assert.deepEqual(changed.origins, ['https://new.invalid']);
  assert.doesNotMatch(spec(changed), /stage.invalid/);
  const manual = answerStep(changed, 'kt-start', { action: 'human' });
  assert.doesNotMatch(spec(manual), /page.goto/);
  assert.deepEqual(manual.origins, []);
  assert.match(ktBlocker(manual)!, /接続先/);
  assert.match(spec(manual), /test\.skip\(/);
  assert.equal(ktScenario({ ...input, startUrl: 'https://stage.invalid/?code=unsafe' }).steps[0].review?.state, 'open');
  assert.equal(ktScenario({ ...input, startUrl: 'https://test.invalid/' }).steps[0].review?.state, 'answered');
  assert.throws(() => answerStep(b, 'kt-finish', { action: 'exclude' }));
  assert.throws(() => answerStep(b, 'kt-k0', { action: 'select', parameter: 'a.value', text: '選択' }));
  assert.throws(() => answerStep({ ...b, secrets: ['TOKEN'] }, 'kt-k0', { action: 'fill', parameter: 'token', text: '鍵' }));
  for (const bad of ['file:///x', 'https://a:b@test.invalid/', 'https://test.invalid/?key=secret', 'https://test.invalid/path#token',
    'https://test.invalid/00112233-aabb-44cc-9900-123456789abc']) assert.throws(() => startAddress(bad));
});

test('画面変化・発話は先頭に偏らず末尾までカバーし、根拠のない回答を採用しない', () => {
  const rows = Array.from({ length: 594 }, (_, i) => ({ startUs: i < 410 ? i * 1e5 : i * 1e6, typing: false, clickAt: null }));
  const picks = selectTransitions(rows, 300);
  assert.equal(picks.length, 300);
  assert.equal(picks[0], rows[0]);
  assert.equal(picks.at(-1), rows.at(-1));
  assert(picks.every((s, i) => !i || s.startUs > picks[i - 1].startUs));
  assert.deepEqual(items.map(k => k.draft.body.claims[0].text), segments.map(s => s.text));
  assert.equal(expandKtPoint({ refs: [] }), null);
  assert(Value.Check(knowledgeSchema, expandKtPoint({ refs: ['s2'], kind: '判断基準', title: '比較', point: '一覧と比較', question: '何を見る？' })));
});

test('端末内モデルに最後の発話も渡し、架空の発話 ID のみの出力は除く', async t => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const sh = join(temp.path, 'local');
  await writeFile(sh, '#!/bin/sh\ncat > "$0.in"\necho \'KI_JSON "{\\"items\\":[{\\"title\\":\\"根拠あり\\",\\"kind\\":\\"手順\\",\\"point\\":\\"照合\\",\\"refs\\":[\\"s141\\"]},{\\"title\\":\\"架空\\",\\"kind\\":\\"注意\\",\\"point\\":\\"引用なし\\",\\"refs\\":[\\"s300\\"]}]}"\'\n', { mode: 0o700 });
  const config = testConfig(temp.path, { KI_KNOWLEDGE_MODEL: 'test', KI_MODEL_PYTHON: sh });
  const lines = Array.from({ length: 141 }, (_, i) => ({ id: 'line-' + i, startUs: i * 1e6, endUs: (i + 1) * 1e6, text: '照合 ' + i }));
  const output = await generateKnowledge(config, lines, [], () => assert.fail(), undefined, 'grounded', undefined, project, true);
  assert.deepEqual(output.bodies?.map(b => b.claims[0].segmentIds), [['line-140']]);
  assert.match(await readFile(sh + '.in', 'utf8'), /照合 140/);
  assert.match(output.notices.join(''), /2 件/);
  const chapters = uncitedChapters(lines, [], 141e6, output.bodies!);
  assert.deepEqual(chapters.map(c => c.claims[0].segmentIds[0]), ['line-0', 'line-60']);
});

test('既存の再生準備済み録画から採用した文字起こしを保持して KT を生成し、回答を版管理する', { timeout: 90_000 }, async t => {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_VAULT: 'memory' });
  const store = new Store(config);
  const app = createApi(config, store);
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const p = store.createProject('local', project);
  const source = await makeScreenVideo(config, temp.path);
  const response = await app.inject({ method: 'POST', url: '/api/projects/' + p.id + '/assets?consent=yes&capture=screen&scope=media',
    ...multipart(await readFile(source), 'review.mp4') });
  assert.equal(response.statusCode, 201);
  const id = response.json().asset.id;
  const endpoint = '/api/assets/' + id;
  await processClaim(config, store, store.claim()!);
  const base = store.asset(id);
  assert(base.prepared);
  assert.equal(store.scenarios(id).length, 0);
  const transcript = store.saveTranscript(id, 'local', { base: null, segments: [segments[0]] });
  const enqueue = () => app.inject({ method: 'POST', url: endpoint + '/jobs', payload: { mode: 'Fast', scope: 'kt' } });
  const queued = await enqueue();
  assert.equal(queued.statusCode, 202);
  assert.equal((await enqueue()).json().id, queued.json().id);
  await processClaim(config, store, store.claim()!);
  assert.equal(store.job(queued.json().id).state, 'succeeded');
  assert.equal(store.transcripts(id).length, 1);
  assert.equal(store.asset(id).transcriptId, transcript.id);
  assert.deepEqual(store.asset(id).prepared, base.prepared);
  assert.equal(store.scenarios(id).length, 1);
  assert(store.items(id).some(item => item.draft.body.claims.some(c => c.segmentIds.includes('s0'))));
  const scenario = store.scenarios(id)[0];
  const body = answerStep(scenario.draft.body, 'kt-start', { action: 'url', text: 'https://stage.invalid/account' });
  const endpoint2 = '/api/scenarios/' + scenario.id;
  const save = (body: ScenarioBody) => app.inject({ method: 'PUT', url: endpoint + '/scenarios/' + scenario.id,
    payload: { base: scenario.draftId, body, transcriptId: transcript.id } });
  assert.equal((await save({ ...body, steps: [{ ...body.steps[0], url: { kind: 'literal', text: 'https://stage.invalid/?key=test' } }] })).statusCode, 422);
  const saved = await save(body);
  assert.equal(saved.statusCode, 200, saved.body.slice(0, 120));
  assert.notEqual(scenario.draftId, saved.json().draftId);
  assert.equal((await save(body)).statusCode, 409);
  assert.equal(store.scenarioRevisions(scenario.id).length, 2);
  assert.deepEqual(store.verifyOriginList(p.id), []);
  store.setVerifyOrigins(p.id, 'local', ['https://stage.invalid']);
  const verify = await app.inject({ method: 'POST', url: endpoint2 + '/verify',
    payload: { revision: saved.json().draftId, parameters: {}, headed: false, allowDestructive: false } });
  assert.equal(verify.statusCode, 422);
  assert.match(verify.body, /KT/);
  const code = await app.inject({ method: 'GET', url: endpoint2 + '/code' });
  assert.equal(code.statusCode, 200);
  assert.match(code.body, /stage.invalid/);
  assert.match(code.body, /test\.skip/);
  assert.equal(store.jobs(id).length, 2);
});

test('音声付きの画面録画から文字起こし、根拠付きの KT、質問付きの操作手順まで作る', {
  skip: !hasLocalAsr() || !hasJapaneseAudio() ? '端末内の音声認識と日本語音声が必要です' : false, timeout: 120_000,
}, async t => {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_VAULT: 'memory' });
  const store = new Store(config);
  const app = createApi(config, store);
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const p = store.createProject('local', project);
  const source = await syntheticInput(config, temp.path);
  const response = await app.inject({ method: 'POST', url: '/api/projects/' + p.id + '/assets?consent=yes&capture=screen&scope=kt',
    ...multipart(await readFile(source), 'record.mkv') });
  assert.equal(response.statusCode, 201);
  const id = response.json().asset.id;
  const stages: string[] = [];
  const claim = store.claim()!;
  await processClaim(config, store, claim, { onStage: stage => { stages.push(stage); } });
  assert.equal(store.job(claim.id).state, 'succeeded', store.job(claim.id).error || '');
  assert.deepEqual(stages, ['media', 'speech', 'screen', 'scenes', 'knowledge', 'kt']);
  const transcript = store.transcript(id, store.asset(id).transcriptId)!;
  assert(transcript.segments.some(s => s.text.trim() && s.endUs > s.startUs));
  const rows = store.items(id);
  assert(rows.length && rows.every(k => k.draft.transcriptId === transcript.id && Value.Check(knowledgeSchema, k.draft.body)));
  assert(rows.some(k => k.draft.body.claims.some(c => c.segmentIds.includes(transcript.segments[0].id))));
  const { body } = store.scenarios(id)[0].draft;
  assert(Value.Check(scenarioSchema, body));
  assert(body.steps.some(step => step.knowledgeIds.includes(rows[0].id)));
  assert(body.steps.some(step => step.evidence.before));
  assert(store.evidence(id).some(e => e.scene?.kind === 'start' && e.path.endsWith('.webp')));
  assert.equal(body.steps[0].review?.kind, 'start');
  assert.equal(body.steps.at(-1)?.review?.kind, 'finish');
  assert.match(spec(body), /test\.skip\(/);
});
