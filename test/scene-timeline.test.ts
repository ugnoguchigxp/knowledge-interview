import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { createApi } from '../src/api.js';
import { generateLectures } from '../src/lectures.js';
import { Redactor } from '../src/redact.js';
import { ticksToUs } from '../src/media.js';
import { processClaim } from '../src/pipeline.js';
import { run } from '../src/process.js';
import { cameraScenes, screenScenes } from '../src/scene-media.js';
import { isSceneImage, timelineRows } from '../src/scene-timeline.js';
import type { ScreenFrame, ScreenSample } from '../src/screen.js';
import { Store } from '../src/store.js';
import { multipart, temporary, testConfig } from './fixtures.js';
import { makeScreenVideo } from './screen-fixtures/synthetic.js';

test('時系列は代表画像と操作数の上限を超えても各遷移を持ち、入力・スクロール・再登場を落とさない', () => {
  const frames: ScreenFrame[] = Array.from({ length: 1201 }, (_, i) => ({
    pts: String(i), timeBase: '1/4', timeUs: i * 250_000, changed: [], changeRatio: 0, cursor: null, scroll: null,
  }));
  const sample: ScreenSample = { frames, width: 960, height: 540, roi: null, states: [],
    transitions: frames.slice(1).map((after, i) => ({
      before: frames[i], after, startUs: frames[i].timeUs, endUs: after.timeUs, clickAt: null, changed: [],
      typing: i === 0, scroll: i === 1,
    })) };
  const { moments } = screenScenes(sample);
  assert.equal(moments.length, 1201);
  assert.deepEqual(moments.slice(0, 4).map(m => m.kind), ['start', 'typing', 'scroll', 'state']);
  assert.deepEqual(moments.map(m => m.pts), frames.map(f => f.pts));
  const camera = cameraScenes(frames.slice(0, 100).map((f, i) => ({ ...f, change: 1, quality: 1, global: i % 4 ? 0 : 1,
    tileMax: i % 4 ? 0 : 1 })), 25e6, testConfig('.', { KI_KEYFRAME_MAX: '1' }));
  assert(camera.moments.length > 8);
  assert.equal(camera.moments[0].timeUs, 0);
});

test('既存の画面録画から WebP と時系列 ZIP を取得でき、再抽出は同じ根拠を再利用し、除外を守る', { timeout: 90_000 }, async t => {
  const tmp = await temporary();
  const config = testConfig(tmp.path, { KI_VAULT: 'memory', KI_KEYFRAME_MAX: '1' });
  const store = new Store(config);
  const app = createApi(config, store);
  t.after(async () => { await app.close(); store.close(); await tmp.cleanup(); });
  const project = store.createProject('local', { name: '時系列' });
  const movie = await makeScreenVideo(config, tmp.path);
  const imported = await app.inject({ method: 'POST', url: '/api/projects/' + project.id + '/assets?consent=yes&capture=screen&scope=media',
    ...multipart(await readFile(movie), 'screen.mp4') });
  assert.equal(imported.statusCode, 201);
  const id = imported.json().asset.id;
  await processClaim(config, store, store.claim()!);
  const url = '/api/assets/' + id;
  const segments = [
    { id: 'first', startUs: 0, endUs: 3e6, text: '開始 <script>alert()</script>' },
    { id: 'end', startUs: 10e6, endUs: 11e6, text: '最後の確認' },
  ];
  const transcript = store.saveTranscript(id, 'local', { base: null, segments });
  const roi = { x: 80, y: 40, width: 1120, height: 640 };
  store.setScreen(id, 'local', 'screen', { roi });
  const scenes = () => store.evidence(id).filter(isSceneImage).sort((a, b) => a.startUs - b.startUs);
  const extract = async (section?: { startUs: number; endUs: number }) => {
    const queued = await app.inject({ method: 'POST', url: url + '/jobs', payload: { mode: 'Fast', scope: 'scenes', section } });
    assert.equal(queued.statusCode, 202);
    const job = store.claim()!;
    const stages: string[] = [];
    await processClaim(config, store, job, { onStage: key => { stages.push(key); } });
    assert.equal(store.job(job.id).state, 'succeeded', store.job(job.id).error ?? '');
    assert.deepEqual(stages, ['scenes']);
    return scenes();
  };
  const first = await extract();
  assert(first.length >= 3);
  assert.equal(first[0].scene.kind, 'start');
  assert.equal(first[0].startUs, 0);
  assert(first.some(e => e.startUs >= 4e6 && e.startUs < 5e6));
  assert(first.some(e => e.startUs >= 9e6));
  for (const image of first) {
    assert.equal(image.startUs, ticksToUs(image.pts!, image.timeBase!) - store.asset(id).info.originUs);
    assert.match(image.path, /\.webp$/);
    const res = await app.inject({ method: 'GET', url: '/api/evidence/' + image.id + '?download=yes' });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'image/webp');
    assert.match(String(res.headers['content-disposition']), /\.webp/);
    const meta = await sharp(res.rawPayload).metadata();
    assert.deepEqual([meta.format, meta.width, meta.height], ['webp', 1120, 640]);
  }
  const rows = timelineRows(first, segments);
  assert.equal(rows.length, first.length + 2);
  assert.equal(rows[0].image?.id, first[0].id);
  assert.equal(rows[1].speech?.id, segments[0].id);
  assert(rows.every((row, i) => !i || row.at >= rows[i - 1].at));
  // API 経由で、同じレクチャーの発話と複数画像が一緒にモデルへ渡されることを確かめる。
  const runner = join(tmp.path, 'model');
  await writeFile(runner, `#!/usr/bin/env bun
const { requests } = await Bun.stdin.json()
if (process.argv[3] !== 'lecture-mlx' || requests.length !== 1 || requests[0].images.length < 2 ||
   !requests[0].images.every(p => p.endsWith('.webp')) || !requests[0].prompt.includes('開始') ||
   !requests[0].prompt.includes('最後の確認')) throw Error('invalid multimodal request')
console.log('KI_JSON ' + JSON.stringify([JSON.stringify({ title: '一連の手順', note: '入力後に確認します。' })]))
`, { mode: 0o700 });
  const model = { ...config, knowledgeMlx: true, knowledgeModel: 'test', mlxPython: runner };
  const job = await app.inject({ method: 'POST', url: url + '/jobs', payload: { mode: 'Fast', scope: 'lectures' } });
  assert.equal(job.statusCode, 202);
  await processClaim(model, store, store.claim()!);
  assert.equal(store.job(job.json().id).state, 'succeeded', store.job(job.json().id).error ?? '');
  const [lecture] = store.lectures(id);
  assert.deepEqual(lecture.segmentIds, ['first', 'end']);
  assert.deepEqual(lecture.imageIds, first.map(e => e.id));
  assert.equal(lecture.status, 'pending');
  assert.equal(lecture.basis, 'multimodal');
  const review = (payload: object) => app.inject({ method: 'PUT', url: url + '/lectures/' + lecture.id, payload });
  assert.equal((await review({ base: lecture.revision, correction: { title: '', note: '保存' } })).statusCode, 400);
  assert.equal((await review({ base: lecture.revision })).json().status, 'accepted');
  assert.equal((await review({ base: lecture.revision })).statusCode, 409);
  const correction = { title: '内容の確認', note: '最後に <script> を確認' };
  const changed = await review({ base: store.lectures(id)[0].revision, correction });
  assert.equal(changed.statusCode, 200);
  assert.equal(changed.json().suggestion.note, lecture.note);
  assert.equal(changed.json().note, correction.note);
  assert.equal(changed.json().status, 'edited');
  const zip = await app.inject({ method: 'GET', url: url + '/timeline.zip' });
  assert.equal(zip.statusCode, 200);
  const file = join(tmp.path, 'timeline.zip');
  await writeFile(file, zip.rawPayload);
  const fromZip = async (name: string) => (await run('unzip', ['-p', file, name])).stdout.toString();
  const manifest = JSON.parse(await fromZip('timeline.json'));
  assert.deepEqual(manifest.events.map((r: { startUs: number }) => r.startUs), rows.map(r => r.at));
  assert.doesNotMatch(await fromZip('index.html'), /<script>/);
  assert.match(await fromZip('index.html'), /内容の確認/);
  assert.equal(manifest.lectures[0].note, correction.note);
  assert.deepEqual(manifest.lectures[0].imageIds, lecture.imageIds);
  assert.match(await fromZip('transcript.vtt'), /最後の確認/);
  const all = (await run('unzip', ['-Z', '-1', file])).stdout.toString().split('\n');
  assert.equal(all.filter(path => path.endsWith('.webp')).length, first.length);
  assert.deepEqual(await extract(), first);
  assert.deepEqual(await extract({ startUs: 4e6, endUs: 5e6 }), first);
  assert.equal(store.lectures(id)[0].note, correction.note);
  const removed = first[1];
  const deleted = await app.inject({ method: 'DELETE', url: '/api/evidence/' + removed.id });
  assert.equal(deleted.statusCode, 200);
  assert.deepEqual(deleted.json(), { ok: true });
  assert.equal((await app.inject({ method: 'GET', url: '/api/evidence/' + removed.id })).statusCode, 404);
  assert(!(await extract()).some(e => e.pts === removed.pts));
  assert.deepEqual(store.lectures(id), []);
  assert.equal((await review({ base: changed.json().revision })).statusCode, 409);
  assert.equal(store.asset(id).transcriptId, transcript.id);
  assert.equal(store.transcripts(id).length, 1);
  assert.equal(store.items(id).length + store.scenarios(id).length, 0);
});

test('目次で選んだ話題の境界でだけ区切り、発話と複数の画像を同じポイントに渡す', async t => {
  const tmp = await temporary();
  t.after(() => tmp.cleanup());
  const runner = join(tmp.path, 'lecture-model');
  await writeFile(runner, `#!/usr/bin/env bun
const input = await Bun.stdin.json();
if (process.argv[3] === 'knowledge-mlx') {
  const prompt = input.messages[0].content;
  if (prompt.includes('private-source') || !prompt.includes('説明17')) throw Error('unmasked or truncated');
  console.log('KI_JSON ' + JSON.stringify(JSON.stringify({ points: [
    { start: 'A', title: '表の準備' }, { start: 'C', title: '結果の確認' },
  ] })));
} else {
  const requests = input.requests;
  if (requests.length !== 2 || requests.some(r => r.images.length !== 4) ||
      !requests[0].prompt.includes('説明5') || requests[0].prompt.includes('説明6') ||
      !requests[1].prompt.includes('説明6') || !requests[1].prompt.includes('説明17')) throw Error('binding');
  console.log('KI_JSON ' + JSON.stringify(requests.map((r,i) => JSON.stringify({title: '見出し'+i, note: '注釈'+i}))));
}
`, { mode: 0o700 });
  const config = testConfig(tmp.path, { KI_MLX_PYTHON: runner, KI_KNOWLEDGE_RUNTIME: 'mlx', KI_KNOWLEDGE_MODEL: 'test' });
  const segments = Array.from({ length: 18 }, (_, i) => ({
    id: 's' + i, startUs: i * 3e6, endUs: i * 3e6 + 1e6, text: '説明' + i + ' private-source',
  }));
  const evidence = Array.from({ length: 54 }, (_, i) => ({
    id: 'f' + i, assetId: 'video', kind: 'image' as const, path: i + '.webp', startUs: i * 1e6, endUs: null,
    timeBase: '1/1', pts: String(i), parentId: null, reason: '変化',
    scene: { capture: 'screen' as const, kind: 'cut' as const, roi: null },
  }));
  const result = await generateLectures(config, { segments, evidence, durationUs: 54e6, directory: tmp.path,
    redactor: new Redactor([{ name: 'secret', value: 'private-source' }]), signal: new AbortController().signal,
    authorize: () => assert.fail('外部に送らない') });
  assert.deepEqual(result.map(p => [p.startUs, p.endUs, p.segmentIds.length, p.imageIds.length]), [[0, 18e6, 6, 18], [18e6, 54e6, 12, 36]]);
  assert.deepEqual(result.flatMap(p => p.segmentIds), segments.map(s => s.id));
  assert.deepEqual(result.flatMap(p => p.imageIds), evidence.map(e => e.id));
  assert(result.every(p => p.highlights.every(id => p.imageIds.includes(id))));
});
