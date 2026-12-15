import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createApi } from '../src/api.js';
import type { Evidence, KnowledgeItem } from '../src/contracts.js';
import { containedPath, assetDir, inspectMedia, ticksToUs } from '../src/media.js';
import { processClaim } from '../src/pipeline.js';
import { run } from '../src/process.js';
import { groupKey, Store } from '../src/store.js';
import { hasJapaneseAudio, hasWhisper, multipart, syntheticInput, temporary, testConfig } from './fixtures.js';

test('actual FFmpeg and Whisper connect media, evidence, versions, approval and exports', {
  skip: !hasJapaneseAudio() || !hasWhisper() ? 'bun run setup:whisper and Japanese fixture audio are required' : false,
  timeout: 150_000,
}, async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  const store = new Store(config);
  const app = createApi(config, store);
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const path = await syntheticInput(config, temp.path);
  const bytes = await readFile(path);
  const project = await app.inject({ method: 'POST', url: '/api/projects', payload: { name: '設備保全', equipment: 'ポンプ' } });
  assert.equal(project.statusCode, 201, project.payload);
  const projectId = project.json().id;
  const glossary = await app.inject({ method: 'PUT', url: '/api/projects/' + projectId + '/terms', payload: {
    terms: [{ spelling: '点灯', alias: '', reading: 'てんとう', approved: true }],
  } });
  assert.equal(glossary.statusCode, 200, glossary.payload);
  const intake = '/api/projects/' + projectId + '/assets';
  const refused = await app.inject({ method: 'POST', url: intake, ...multipart(bytes, 'trial.mkv') });
  assert.equal(refused.statusCode, 400);
  const accepted = await app.inject({ method: 'POST', url: intake + '?consent=yes&mode=Fast', ...multipart(bytes, 'trial.mkv') });
  assert.equal(accepted.statusCode, 201, accepted.payload);
  const { asset, job } = accepted.json();
  assert.equal(asset.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(asset.info.audio.startUs - asset.info.video.startUs, 400_000);
  const claim = store.claim()!;
  assert.equal(claim.id, job.id);
  let failure: unknown;
  await processClaim(config, store, claim, { onError: (error) => { failure = error; } });
  assert.ifError(failure);
  assert.equal(store.job(job.id).state, 'succeeded', JSON.stringify(store.job(job.id)));
  const endpoint = '/api/assets/' + asset.id;
  const analyzed = (await app.inject(endpoint)).json();
  assert.equal(analyzed.asset.playbackReady, true);
  const spoken = analyzed.transcripts[0].segments as { id: string; startUs: number; endUs: number; text: string }[];
  assert.match(spoken.map((s) => s.text).join(''), /ポンプ.*点灯.*停止/s);
  assert.ok(spoken.some((s) => s.startUs >= 300_000 && s.startUs < 1_500_000));
  const allEvidence = analyzed.evidence as Evidence[];
  const group = analyzed.asset.groups.find((g: { evidenceIds: string[] }) =>
    g.evidenceIds.some((id) => allEvidence.some((e) => e.id === id && e.startUs >= 4_200_000)));
  assert.ok(group, JSON.stringify(analyzed.asset.groups));
  const chosen = allEvidence.find((e) => group.evidenceIds.includes(e.id) && e.startUs >= 4_200_000)!;
  assert.equal(ticksToUs(chosen.pts!, chosen.timeBase!) - asset.info.originUs, chosen.startUs);
  const selection = await app.inject({ method: 'PUT', url: endpoint + '/candidate-reviews', payload: { group: groupKey(group), evidence: chosen.id } });
  assert.equal(selection.statusCode, 200, selection.payload);
  assert.equal((await app.inject(endpoint)).json().selections[groupKey(group)], chosen.id);

  const frame = await app.inject({ method: 'POST', url: endpoint + '/evidence', payload: { kind: 'image', startUs: 4_250_000 } });
  assert.equal(frame.statusCode, 201, frame.payload);
  assert.equal(frame.json().startUs, 4_200_000);
  const next = await app.inject(endpoint + '/frame-position?at=4200000&direction=next');
  assert.equal(next.statusCode, 200, next.payload);
  assert.equal(next.json().startUs, 4_300_000);
  const rawFrame = await app.inject('/api/evidence/' + frame.json().id);
  assert.equal(rawFrame.statusCode, 200);
  assert.deepEqual([...rawFrame.rawPayload.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  const transformed = await app.inject({ method: 'POST', url: '/api/evidence/' + frame.json().id + '/transform',
    payload: { action: 'mask', area: { x: .55, y: .25, width: .2, height: .25 } } });
  assert.equal(transformed.statusCode, 201, transformed.payload);
  assert.equal(transformed.json().parentId, frame.json().id);
  const playback = await app.inject({ url: endpoint + '/play', headers: { Range: 'bytes=0-127' } });
  assert.equal(playback.statusCode, 206);
  assert.equal(playback.rawPayload.length, 128);
  assert.match(playback.headers['content-range'] as string, /^bytes 0-127\//);
  const playable = store.asset(asset.id);
  const directory = assetDir(config, asset.id);
  const proxyFile = containedPath(directory, playable.prepared!.playback);
  const source = await inspectMedia(config, proxyFile);
  assert.ok(Math.abs(source.audio!.startUs - source.video!.startUs) <= 2_000);
  const pcm = async (file: string) => (await run(config.ffmpeg, ['-v', 'error', '-i', file, '-vn', '-ac', '1',
    '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1'])).stdout;
  const [proxyAudio, originalAudio] = await Promise.all([pcm(proxyFile), pcm(containedPath(directory, playable.prepared!.audio!))]);
  const correspondence = Array.from({ length: 257 }, (_, index) => {
    const shift = index - 128;
    let score = 0;
    for (let sample = 7200; sample < 32_000; sample += 2) {
      score += originalAudio.readInt16LE(sample * 2) * proxyAudio.readInt16LE((sample + shift) * 2);
    }
    return { shift, score };
  }).sort((a, b) => b.score - a.score)[0];
  assert.ok(Math.abs(correspondence.shift) <= 16, 'decoded sample skew: ' + correspondence.shift);
  const audio = await app.inject({ method: 'POST', url: endpoint + '/evidence', payload: { kind: 'audio', startUs: 450_000, endUs: 1_200_000 } });
  assert.equal(audio.statusCode, 201, audio.payload);
  const clip = await app.inject({ method: 'POST', url: endpoint + '/evidence', payload: { kind: 'video', startUs: 3_800_000, endUs: 5_300_000 } });
  assert.equal(clip.statusCode, 201, clip.payload);

  const current = analyzed.asset.transcriptId;
  const manual = await app.inject({ method: 'POST', url: endpoint + '/knowledge', payload: {
    base: null, transcriptId: current, body: {
      kind: '判断基準', title: '警報灯 AX-12 の点灯 <script>',
      claims: [{ text: spoken[0].text, source: '発話', segmentIds: [spoken[0].id],
        evidenceIds: [transformed.json().id, clip.json().id, audio.json().id] }],
      conditions: '準備中', questions: ['警報の確認先はどこですか？'], related: [],
    },
  } });
  assert.equal(manual.statusCode, 201, manual.payload);
  const draft = manual.json() as KnowledgeItem;
  const approved = await app.inject({ method: 'POST', url: '/api/knowledge/' + draft.id + '/approve', payload: { revision: draft.draftId } });
  assert.equal(approved.statusCode, 200, approved.payload);
  const found = (await app.inject('/api/search?q=' + encodeURIComponent('点灯'))).json();
  assert.equal(found.hits[0].id, draft.id);
  assert.equal(found.hits[0].revisionId, draft.draftId);
  const activeApproved = '/export/';
  for (const format of ['zip', 'pdf', 'docx']) {
    const result = await app.inject(endpoint + activeApproved + format);
    assert.equal(result.statusCode, 200, format + ': ' + result.payload.slice(0, 240));
    assert.ok(result.rawPayload.length > 30);
    const { writeFile } = await import('node:fs/promises');
    if (format === 'pdf') assert.equal(result.rawPayload.subarray(0, 4).toString(), '%PDF');
    if (format === 'docx') {
      // Wordが表示できるJPEGで画像だけを埋め込み、動画・音声は入れない。
      const document = join(temp.path, 'export.docx');
      await writeFile(document, result.rawPayload);
      const media = (await run('unzip', ['-Z1', document])).stdout.toString().split('\n').filter((name) => name.startsWith('word/media/'));
      assert.ok(media.length > 0 && media.every((name) => /\.jpe?g$/.test(name)), media.join(', '));
    }
    if (format === 'zip') {
      // 本文・知識・文字起こし・マニフェストと、WebPの根拠画像だけを収める。動画・音声・PDF・DOCX・原本は入れない。
      const archive = join(temp.path, 'export.zip');
      await writeFile(archive, result.rawPayload);
      const names = (await run('unzip', ['-Z1', archive])).stdout.toString().split('\n').filter(Boolean);
      assert.deepEqual(names.filter((name) => !name.startsWith('frames/')).sort(),
        ['index.html', 'knowledge.json', 'manifest.json', 'report.md', 'transcript.json', 'transcript.vtt']);
      assert.ok(names.some((name) => name.startsWith('frames/')));
      assert.ok(names.filter((name) => name.startsWith('frames/')).every((name) => /^frames\/[a-z0-9-]+\.webp$/.test(name)), names.join(', '));
      const entry = async (name: string) => (await run('unzip', ['-p', archive, name])).stdout.toString();
      const page = await entry('index.html');
      assert.match(page, /<img src="frames\/[a-z0-9-]+\.webp"/);
      assert.doesNotMatch(page, /<video|<audio|clips\/|audio\//);
      assert.match(page, /&lt;script&gt;/);
      assert.doesNotMatch(page, /<script>/);
      assert.match(await entry('report.md'), /\(frames\/[a-z0-9-]+\.webp\)/);
      const knowledge = JSON.parse(await entry('knowledge.json')) as { items: { revisionId: string }[] };
      assert.equal(knowledge.items[0]!.revisionId, draft.draftId);
    }
  }
  const rerun = store.enqueue(asset.id, 'Fast', 'audio', { startUs: 400_000, endUs: 2_000_000 });
  const trial = store.claim()!;
  const processing = processClaim(config, store, trial);
  await app.inject({ method: 'POST', url: '/api/jobs/' + trial.id + '/cancel' });
  await processing;
  assert.equal(store.job(rerun.id).state, 'cancelled');
  assert.equal(store.asset(asset.id).transcriptId, current);
  await app.inject({ method: 'POST', url: '/api/jobs/' + trial.id + '/retry' });
  await processClaim(config, store, store.claim()!);
  assert.equal(store.job(rerun.id).state, 'succeeded');
  assert.equal(store.asset(asset.id).transcriptId, current);
  assert.equal(store.item(draft.id).publishedId, draft.draftId);
  const review = await app.inject(endpoint + '/export/zip?audience=review');
  assert.equal(review.statusCode, 200);
  const savedEvidence = store.evidenceById(transformed.json().id);
  const removed = await app.inject({ method: 'DELETE', url: '/api/evidence/' + transformed.json().id });
  assert.equal(removed.statusCode, 200);
  assert.equal(store.item(draft.id).status, 'needs_review');
  assert.equal((await app.inject(endpoint + '/export/zip')).statusCode, 409);
  await assert.rejects(stat(containedPath(assetDir(config, asset.id), savedEvidence.path)), { code: 'ENOENT' });
});

test('limits and authorization block media and external requests', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path, {
    KI_MAX_UPLOAD_BYTES: '64', KI_ACCESS_TOKENS: JSON.stringify({
      owner: 'test-owner-key-length-0123456789', viewer: 'test-viewer-key-length-0123456789',
    }),
  });
  const store = new Store(config);
  const app = createApi(config, store);
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const project = store.createProject('owner', { name: '制限試験' });
  store.grant(project.id, 'owner', 'viewer', 'viewer');
  const intake = '/api/projects/' + project.id + '/assets?consent=yes';
  const payload = multipart(Buffer.alloc(65), 'too-large.mkv');
  assert.equal((await app.inject('/api/projects')).statusCode, 401);
  const tooLarge = await app.inject({ method: 'POST', url: intake, payload: payload.payload,
    headers: { ...payload.headers, authorization: 'Bearer test-owner-key-length-0123456789' } });
  assert.equal(tooLarge.statusCode, 413, tooLarge.payload);
  const readOnly = await app.inject({ method: 'POST', url: intake, payload: payload.payload,
    headers: { ...payload.headers, authorization: 'Bearer test-viewer-key-length-0123456789' } });
  assert.equal(readOnly.statusCode, 403, readOnly.payload);
  assert.deepEqual(store.listAssets(project.id, 'owner'), []);
  const violation = await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'cross-origin' },
    headers: { origin: 'https://other.example', authorization: 'Bearer test-owner-key-length-0123456789' } });
  assert.equal(violation.statusCode, 403);
});
