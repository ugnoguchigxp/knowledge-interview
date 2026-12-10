import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout } from 'node:timers/promises';
import test from 'node:test';
import { readRange } from '../src/api.js';
import { configuration, providerEndpoint } from '../src/config.js';
import type { MediaInfo } from '../src/contracts.js';
import { ticksToUs } from '../src/media.js';
import { planFrames } from '../src/pipeline.js';
import { parseSpans } from '../src/providers.js';
import { Store } from '../src/store.js';
import { temporary, testConfig } from './fixtures.js';

const video: MediaInfo = {
  originUs: 100_000, durationUs: 8_000_000, format: 'matroska', audio: null,
  video: { index: 0, startUs: 100_000, timeBase: '1/1000', width: 320, height: 240, codec: 'ffv1',
    frameRate: '20/1', vfr: true, rotation: 0 },
};

test('signed PTS and range reads preserve their units and bounds', () => {
  assert.equal(ticksToUs('-3003', '1/90000'), -33367);
  assert.equal(ticksToUs('9007199254740993', '1/1000000000'), 9007199254741);
  assert.throws(() => ticksToUs('4.2', '1/1000'));
  assert.deepEqual(readRange('bytes=-3', 12), { start: 9, end: 11 });
  assert.deepEqual(readRange('bytes=3-', 12), { start: 3, end: 11 });
  assert.equal(readRange('bytes=12-', 12), undefined);
  assert.equal(readRange('bytes=1-4,6-7', 12), undefined);
});

test('automatic capture proposes the later change and respects a model abstention', () => {
  const frames = [0, 1, 2, 3, 4, 5, 6].map((i) => ({
    pts: String(1000 * i + 100), timeBase: '1/1000', timeUs: i * 1e6, quality: .4, change: i === 4 ? .2 : 0,
  }));
  const segment = { id: 'speech', startUs: 1_000_000, endUs: 2_000_000, text: 'ランプが点灯します。' };
  const candidate = planFrames(frames, [segment], 8_000_000)[0];
  assert.equal(candidate.frames[0].pts, '4100');
  assert.equal(candidate.frames[0].timeUs, 4_000_000);
  assert.deepEqual(planFrames(frames, [segment], 8_000_000, new Map([['speech', []]]))[0].frames, []);
  assert.match(planFrames(frames.map((f) => ({ ...f, change: 0 })), [], 8_000_000)[0].reason, /特定できません/);
  assert.deepEqual(parseSpans([[1, 2]], 300_000, 8_000_000), [{ startUs: 1_300_000, endUs: 2_300_000 }]);
  assert.throws(() => parseSpans([[2, 1]], 0, 5_000_000));
  assert.throws(() => parseSpans([[0, 9]], 0, 5_000_000));
  const long = Array.from({ length: 180 }, (_, i) => ({
    id: String(i), startUs: i * 2_000_000, endUs: i * 2_000_000 + 1_000_000, text: '操作を確認します。',
  }));
  const sampled = planFrames([], long, 400_000_000);
  assert.equal(sampled.length, 120);
  assert.equal(sampled[0].segmentId, '0');
  assert.equal(sampled.at(-1)?.segmentId, '179');
});

test('job claims and commits survive reconnection, and expired trials cannot write', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  const first = new Store(config);
  const second = new Store(config);
  t.after(async () => { first.close(); second.close(); await temp.cleanup(); });
  const project = first.createProject('local', { name: '検証' });
  const { job } = first.registerAsset(project.id, 'local', randomUUID(), {
    name: 'test.mkv', path: 'original.mkv', size: 100, sha256: 'hash', info: video,
  }, 'Fast');
  const attempt = first.claim(150)!;
  assert.equal(attempt.id, job.id);
  assert.equal(second.claim(), null);
  assert.deepEqual(first.commitStep(attempt, 'media', () => ({ value: 12 })), { value: 12 });
  await setTimeout(170);
  const recovered = second.claim()!;
  assert.notEqual(recovered.token, attempt.token);
  assert.equal(recovered.attempts, 2);
  assert.equal(first.heartbeat(attempt), false);
  assert.throws(() => first.commitStep(attempt, 'speech', () => 1), { name: 'AbortError' });
  assert.deepEqual(second.commitStep(recovered, 'media', () => assert.fail('stage ran twice')), { value: 12 });
  const cursor = first.jobSnapshot(job.assetId).id;
  first.cancel(job.id);
  assert.equal(second.heartbeat(recovered), false);
  second.finish(recovered, 'failed', 'cancel', []);
  assert.equal(first.job(job.id).state, 'cancelled');
  assert.deepEqual(first.eventsAfter(job.assetId, cursor).map(({ value }) => JSON.parse(value)[0].state), ['running', 'cancelled']);
  first.retry(job.id);
  const resumed = second.claim()!;
  assert.deepEqual(second.step(job.id, 'media'), { value: 12 });
  second.finish(resumed, 'succeeded', null, []);
  assert.equal(first.job(job.id).state, 'succeeded');
});

test('approval, data egress, dictionary and removal enforce project boundaries', async (t) => {
  const temp = await temporary();
  const store = new Store(testConfig(temp.path));
  t.after(async () => { store.close(); await temp.cleanup(); });
  const project = store.createProject('owner', { name: '保全' });
  store.grant(project.id, 'owner', 'reviewer', 'reviewer');
  store.grant(project.id, 'owner', 'viewer', 'viewer');
  store.grant(project.id, 'owner', 'editor', 'editor');
  const { asset } = store.registerAsset(project.id, 'owner', randomUUID(), {
    name: 'test.mkv', path: 'original.mkv', size: 100, sha256: 'hash', info: video,
  }, 'Fast');
  const speech = [{ id: 'a', startUs: 1000, endUs: 2_000_000, text: '警報灯 AX-12 が点灯した場合は停止します。' }];
  const transcriptId = store.addTranscript(asset.id, speech, 'Whisper', '原本', null);
  const input = { base: null, transcriptId, body: {
    kind: '判断基準' as const, title: '警報灯の点灯 AX-12', conditions: '',
    claims: [{ text: speech[0].text, source: '発話' as const, segmentIds: ['a'], evidenceIds: [] }], questions: [], related: [],
  } };
  const draft = store.saveKnowledge(asset.id, 'editor', input);
  assert.throws(() => store.approve(draft.id, 'editor', draft.draftId!), { statusCode: 403 });
  assert.deepEqual(store.search('viewer', '点灯'), []);
  assert.equal(store.approve(draft.id, 'reviewer', draft.draftId!).status, 'approved');
  assert.equal(store.search('viewer', '点灯')[0].id, draft.id);
  assert.equal(store.search('viewer', '警報灯')[0].id, draft.id);
  assert.equal(store.search('viewer', 'ＡＸ-１２')[0].id, draft.id);
  assert.deepEqual(store.search('unknown', '警報灯'), []);
  const changed = store.saveKnowledge(asset.id, 'editor', { ...input, base: draft.draftId,
    body: { ...input.body, title: '下書きの別名' } }, draft.id);
  assert.equal(changed.publishedId, draft.draftId);
  assert.equal(store.search('viewer', '警報灯')[0].title, input.body.title);
  assert.throws(() => store.saveKnowledge(asset.id, 'editor', { ...input, base: draft.draftId }, draft.id), { statusCode: 409 });
  store.saveTranscript(asset.id, 'editor', { base: transcriptId, segments: [{ ...speech[0], text: '警報灯が消灯したら停止します。' }] });
  assert.equal(store.item(draft.id).status, 'needs_review');
  assert.deepEqual(store.search('viewer', '警報灯'), []);

  assert.throws(() => providerEndpoint(configuration({}), 'https://provider.example/v1', '/audio/transcriptions'), { statusCode: 403 });
  assert.throws(() => store.allowProvider(project.id, 'https://provider.example', 'audio'), { statusCode: 403 });
  store.setProviderPermission(project.id, 'owner', 'https://provider.example', 'audio', true);
  store.allowProvider(project.id, 'https://provider.example', 'audio');
  assert.throws(() => store.allowProvider(project.id, 'https://provider.example', 'transcript'), { statusCode: 403 });
  store.setTerms(project.id, 'reviewer', [{ spelling: 'AX-12', alias: 'エーエックス', reading: 'えーえっくす', approved: true }]);
  assert.throws(() => store.setTerms(project.id, 'editor', []), { statusCode: 403 });
  store.setTerms(project.id, 'reviewer', []);
  assert.deepEqual(store.terms(project.id), []);

  store.deleteAsset(asset.id, 'owner');
  assert.throws(() => store.asset(asset.id), { statusCode: 404 });
  assert.equal(store.items(asset.id).length, 0);
  assert.equal(store.transcripts(asset.id).length, 0);
  assert.deepEqual(store.pendingPurge(), [asset.id]);
  assert.equal(store.auditTrail(project.id, 'owner')[0].action, 'asset.delete');
});
