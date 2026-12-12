import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Problem } from '../src/config.js';
import type { CaptureKind, MediaInfo, Segment } from '../src/contracts.js';
import {
  defaultSettings, type GateReport, type PresentationBody, type RenderAudience, type Scene, type Timeline, type LintIssue,
} from '../src/presentation/contracts.js';
import { defaultDeps, hyperframesVersion, processRender, renderDir, reviewWatermark, type RenderDeps } from '../src/presentation/job.js';
import { Store } from '../src/store.js';
import { MemoryVault } from '../src/vault.js';
import { temporary, testConfig } from './fixtures.js';

const video: MediaInfo = {
  originUs: 0, durationUs: 60_000_000, format: 'matroska', audio: null,
  video: { index: 0, startUs: 0, timeBase: '1/1000', width: 1280, height: 720, codec: 'h264', frameRate: '30/1', vfr: false, rotation: 0 },
};
const segments: Segment[] = [{ id: 'seg1', startUs: 1_000_000, endUs: 3_000_000, text: '圧力が下回ったらバルブを閉めます', speaker: '山田' }];

async function setup(t: TestContext, env: NodeJS.ProcessEnv = {}, capture: CaptureKind = 'camera') {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_VAULT: 'memory', ...env });
  const store = new Store(config);
  const vault = new MemoryVault();
  t.after(async () => { store.close(); await temp.cleanup(); });
  const project = store.createProject('owner', { name: '設備点検' });
  for (const user of ['reviewer', 'editor'] as const) store.grant(project.id, 'owner', user, user);
  const assetId = randomUUID();
  const registered = store.registerAsset(project.id, 'owner', assetId, { name: '点検.mkv', path: 'original.mkv', size: 10, sha256: 'sha-' + capture, info: video }, 'Fast', capture);
  store.cancel(registered.job.id);
  const transcriptId = store.addTranscript(assetId, segments, 'test', '原本時刻', null);
  const evidenceId = randomUUID();
  store.addEvidence({ id: evidenceId, assetId, kind: 'image', path: 'a.png', pts: null, timeBase: null, startUs: 1_000_000, endUs: null, reason: 'a', parentId: null });
  const saved = store.saveKnowledge(assetId, 'editor', { base: null, transcriptId, body: {
    kind: '手順', title: 'ポンプの起動', claims: [{ text: 'バルブを閉める', source: '発話', segmentIds: ['seg1'], evidenceIds: [evidenceId] }],
    conditions: '', questions: [], related: [],
  } });
  store.approve(saved.id, 'reviewer', saved.draftId!);
  const scene: Scene = {
    id: 's1', role: '手順', durationUs: 3_000_000, visual: { kind: 'still', evidenceId }, overlays: [], captions: [], narration: null, pip: null,
    glossary: [], transition: 'cut', source: { itemId: saved.id, claimIndex: 0 },
  };
  const body: PresentationBody = { title: '設備点検', description: '', settings: defaultSettings, chapters: [{ id: 'c1', title: '章', scenes: [scene] }] };
  const presentation = store.createPresentation(project.id, 'editor', body);
  const approve = () => store.approvePresentation(presentation.id, 'reviewer', store.presentation(presentation.id).draftId, []);
  const claim = (audience: RenderAudience, quality?: 'draft' | 'standard' | 'high') => {
    store.enqueueRender(presentation.id, 'reviewer', { audience, ...(quality ? { quality } : {}) });
    const job = store.claimRender()!;
    assert.ok(job);
    return job;
  };
  return { temp, config, store, vault, project, assetId, presentation, approve, claim, body };
}
type Setup = Awaited<ReturnType<typeof setup>>;

type Spy = { log: string[]; compose: { watermark: string | null; timeline: Timeline }[]; progress: string[] };
/** 各段階を、呼ばれた順序を記録するだけの実装に差し替える。 */
function fakeDeps(s: Setup, overrides: Partial<RenderDeps> = {}, options: { ocr?: string[] | null; gate?: GateReport; composeDelayMs?: number; layout?: LintIssue[] } = {}): { deps: RenderDeps; spy: Spy } {
  const spy: Spy = { log: [], compose: [], progress: [] };
  const original = s.store.progressRender.bind(s.store);
  s.store.progressRender = (job, stage, progress) => { spy.progress.push(stage + ':' + progress); original(job, stage, progress); };
  let timeline: Timeline | null = null;
  const deps: RenderDeps = {
    ...defaultDeps,
    heartbeatMs: 20,
    findFont: () => null,
    hyperframesVersion: () => '0.0.0-test',
    evaluateGate: () => options.gate ?? { ok: true, problems: [], warnings: [] },
    async prepareAssets(_config, input) {
      spy.log.push('media');
      input.onProgress(50, '半分');
      await mkdir(join(input.projectDir, 'media'), { recursive: true });
      return { scenes: {}, narration: {}, bgm: null, font: null };
    },
    async composeProject(_dir, input) {
      spy.log.push('compose');
      if (options.composeDelayMs) await new Promise((resolve) => setTimeout(resolve, options.composeDelayMs));
      timeline = input.timeline;
      spy.compose.push({ watermark: input.watermark, timeline: input.timeline });
      return { entry: 'index.html', frames: input.timeline.frames, durationUs: input.timeline.totalUs };
    },
    async renderVideo(_config, _dir, out, _options, onProgress) {
      spy.log.push('video');
      onProgress(50, '描画中');
      onProgress(100, '描画完了');
      await writeFile(out, 'silent');
      return { frames: timeline!.frames, elapsedMs: 5, captureMode: 'beginframe', notes: ['captureMode: beginframe', '注意1'] };
    },
    async mixAudio(_config, _body, _timeline, _media, out) { spy.log.push('audio'); await writeFile(out, 'wav'); },
    async muxVideo(_config, _video, _audio, out) { spy.log.push('mux'); await writeFile(out, 'mp4 bytes'); },
    captionsVtt: () => 'WEBVTT\n',
    chapterEntries: () => [],
    async probeOutput() {
      spy.log.push('probe');
      return { width: 1920, height: 1080, fps: '30/1', durationUs: timeline!.totalUs, hasAudio: true, audioCodec: 'aac', videoCodec: 'h264' };
    },
    async ocrSecretScan() { spy.log.push('ocr'); return options.ocr === undefined ? [] : options.ocr; },
    async checkLayout() { spy.log.push('layout'); return options.layout ?? []; },
    async visionReview() { return null; },
    ...overrides,
  };
  return { deps, spy };
}

const leftovers = async (s: Setup, id: string) => existsSync(renderDir(s.config, id)) ? (await readdir(renderDir(s.config, id))).sort() : null;

test('renderDir accepts only UUID render ids', async (t) => {
  const s = await setup(t);
  const id = randomUUID();
  assert.equal(renderDir(s.config, id), join(s.config.dataDir, 'renders', id));
  for (const bad of ['', '../x', id + '/..', 'abc', id + 'x']) assert.throws(() => renderDir(s.config, bad), { statusCode: 400 });
  assert.match(hyperframesVersion(), /^\d+\.\d+\.\d+/);
});

test('a review render runs every stage in order, marks the watermark and leaves only the artifacts', async (t) => {
  const s = await setup(t);
  const { deps, spy } = fakeDeps(s);
  const job = s.claim('review');
  await processRender(s.config, s.store, s.vault, job, deps);

  assert.deepEqual(spy.log, ['media', 'compose', 'layout', 'video', 'audio', 'mux', 'probe'], '公開用でなければOCRしない');
  assert.deepEqual(spy.compose.map((entry) => entry.watermark), [reviewWatermark]);
  const done = s.store.render(job.id);
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.equal(done.progress, 100);
  assert.deepEqual(done.output, { video: 'presentation.mp4', captions: 'captions.vtt', chapters: 'chapters.json', bytes: done.output!.bytes });
  assert.deepEqual(await leftovers(s, job.id), ['captions.vtt', 'chapters.json', 'presentation.mp4']);
  assert.equal(await readFile(join(renderDir(s.config, job.id), 'presentation.mp4'), 'utf8'), 'mp4 bytes');
  assert.match(done.cacheKey ?? '', /^[0-9a-f]{64}$/);

  const stats = done.stats!;
  assert.deepEqual(Object.keys(stats.stagesMs).sort(), ['audio', 'compose', 'inspect', 'layout', 'media', 'mux', 'resolve', 'video']);
  assert.equal(stats.cached, false);
  assert.equal(stats.frames, spy.compose[0].timeline.frames);
  assert.ok(stats.effectiveFps >= 0);
  assert.ok(stats.maxRssMb > 0);
  assert.equal(stats.bytes, done.output!.bytes);
  assert.ok(stats.notes.includes('captureMode: beginframe'));
  assert.ok(stats.notes.includes('注意1'));
  // 段階ごとに進捗を記録し、増える方向に進む。
  const labels = [...new Set(spy.progress.map((entry) => entry.split(':')[0]))];
  assert.deepEqual(labels.slice(0, 8), ['解決', '素材', '構成', '読みやすさの検査', '映像', '音声', '結合', '検査']);
  const values = spy.progress.map((entry) => Number(entry.split(':')[1]));
  assert.deepEqual(values, [...values].sort((a, b) => a - b));
  assert.ok(values.at(-1)! < 100);
});

test('an approved render is checked by the gate before rendering and scanned by OCR afterwards', async (t) => {
  const s = await setup(t);
  s.approve();
  const { deps, spy } = fakeDeps(s);
  const job = s.claim('approved');
  await processRender(s.config, s.store, s.vault, job, deps);
  assert.deepEqual(spy.log, ['media', 'compose', 'layout', 'video', 'audio', 'mux', 'probe', 'ocr']);
  assert.deepEqual(spy.compose.map((entry) => entry.watermark), [null]);
  const done = s.store.render(job.id);
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.ok(done.stats!.notes.includes('ocr:clean'));
});

test('an approved render stops before rendering when the gate has a non-OCR problem, but waits for OCR problems', async (t) => {
  const s = await setup(t);
  s.approve();
  const blocked = fakeDeps(s, {}, { gate: { ok: false, problems: [{ code: 'voice-no-consent', message: '声の同意がありません。' }], warnings: [] } });
  const first = s.claim('approved');
  await processRender(s.config, s.store, s.vault, first, blocked.deps);
  const failed = s.store.render(first.id);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error ?? '', /公開の条件/);
  assert.match(failed.error ?? '', /声の同意がありません/);
  assert.deepEqual(blocked.spy.log, [], '素材の段階へ進まない');
  assert.equal(await leftovers(s, first.id), null);

  // OCRの問題だけなら、描画後のOCRの結果で判断する。
  const waiting = fakeDeps(s, {}, { gate: { ok: false, problems: [{ code: 'ocr-required', message: 'OCRが必要です。' }], warnings: [] } });
  const second = s.claim('approved', 'high');
  await processRender(s.config, s.store, s.vault, second, waiting.deps);
  // 描画後に再検査すると、まだ問題が残るためここでは失敗する（OCRを実行したうえで判断する）。
  assert.ok(waiting.spy.log.includes('ocr'));
  assert.equal(s.store.render(second.id).state, 'failed');
  assert.match(s.store.render(second.id).error ?? '', /公開の条件/);
});

test('OCR is mandatory for approved renders of screen recordings, and hits delete the output', async (t) => {
  const s = await setup(t, {}, 'screen');
  s.approve();
  const missing = fakeDeps(s, {}, { ocr: null });
  const first = s.claim('approved');
  await processRender(s.config, s.store, s.vault, first, missing.deps);
  assert.equal(s.store.render(first.id).state, 'failed');
  assert.match(s.store.render(first.id).error ?? '', /OCR/);
  assert.equal(await leftovers(s, first.id), null, '失敗したら成果物を残さない');

  const hit = fakeDeps(s, {}, { ocr: ['DB_PASSWORD'] });
  const second = s.claim('approved', 'high');
  await processRender(s.config, s.store, s.vault, second, hit.deps);
  const failed = s.store.render(second.id);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error ?? '', /DB_PASSWORD/);
  assert.equal(failed.output, null);
  assert.equal(await leftovers(s, second.id), null);

  // 画面録画でなければ、OCRモデルがなくても描画できる（結果は記録する）。
  const camera = await setup(t);
  camera.approve();
  const skipped = fakeDeps(camera, {}, { ocr: null });
  const third = camera.claim('approved');
  await processRender(camera.config, camera.store, camera.vault, third, skipped.deps);
  assert.equal(camera.store.render(third.id).state, 'succeeded');
  assert.ok(camera.store.render(third.id).stats!.notes.includes('ocr:skipped'));
});

test('the same inputs hit the cache: artifacts are linked and no stage runs; a changed body renders again', async (t) => {
  const s = await setup(t);
  const first = fakeDeps(s);
  const original = s.claim('review');
  await processRender(s.config, s.store, s.vault, original, first.deps);
  const rendered = s.store.render(original.id);
  assert.equal(rendered.state, 'succeeded');

  const second = fakeDeps(s);
  const hit = s.claim('review');
  await processRender(s.config, s.store, s.vault, hit, second.deps);
  assert.deepEqual(second.spy.log, [], '段階を実行しない');
  const cached = s.store.render(hit.id);
  assert.equal(cached.state, 'succeeded', cached.error ?? '');
  assert.equal(cached.cacheKey, rendered.cacheKey);
  assert.equal(cached.stats!.cached, true);
  assert.deepEqual(cached.output, rendered.output);
  const a = await stat(join(renderDir(s.config, original.id), 'presentation.mp4'));
  const b = await stat(join(renderDir(s.config, hit.id), 'presentation.mp4'));
  assert.equal(a.ino, b.ino, 'ハードリンク');
  assert.deepEqual(await leftovers(s, hit.id), ['captions.vtt', 'chapters.json', 'presentation.mp4']);

  // 構成を変えるとキーが変わり、描画し直す。品質が違っても別のキー。
  const item = s.store.presentation(s.presentation.id);
  const edited = structuredClone(item.draft.body);
  edited.title = '別の題名';
  s.store.savePresentation(item.id, 'editor', item.draftId, edited);
  const third = fakeDeps(s);
  const fresh = s.claim('review');
  await processRender(s.config, s.store, s.vault, fresh, third.deps);
  assert.ok(third.spy.log.includes('video'));
  assert.notEqual(s.store.render(fresh.id).cacheKey, rendered.cacheKey);
  const quality = fakeDeps(s);
  const high = s.claim('review', 'high');
  await processRender(s.config, s.store, s.vault, high, quality.deps);
  assert.ok(quality.spy.log.includes('video'));
  assert.notEqual(s.store.render(high.id).cacheKey, s.store.render(fresh.id).cacheKey);
  // フォントの指紋・HyperFramesの版もキーに入る。
  const versioned = fakeDeps(s, { hyperframesVersion: () => '9.9.9' });
  const next = s.claim('review');
  await processRender(s.config, s.store, s.vault, next, versioned.deps);
  assert.ok(versioned.spy.log.includes('video'), '版が違えば再利用しない');
});

test('a cache entry whose files are gone is ignored', async (t) => {
  const s = await setup(t);
  const first = fakeDeps(s);
  const original = s.claim('review');
  await processRender(s.config, s.store, s.vault, original, first.deps);
  await (await import('node:fs/promises')).rm(join(renderDir(s.config, original.id), 'captions.vtt'));
  const second = fakeDeps(s);
  const next = s.claim('review');
  await processRender(s.config, s.store, s.vault, next, second.deps);
  assert.ok(second.spy.log.includes('video'));
  assert.equal(s.store.render(next.id).state, 'succeeded');
  assert.equal(s.store.render(next.id).stats!.cached, false);
});

test('failures are recorded in Japanese, never thrown, and remove every working file', async (t) => {
  const s = await setup(t);
  const plain = fakeDeps(s, { async renderVideo() { throw new Error('Chrome crashed at /Users/x/secret/path'); } });
  const first = s.claim('review');
  await assert.doesNotReject(processRender(s.config, s.store, s.vault, first, plain.deps));
  const failed = s.store.render(first.id);
  assert.equal(failed.state, 'failed');
  assert.ok(!(failed.error ?? '').includes('/Users/'), '内部の情報を出さない');
  assert.match(failed.error ?? '', /処理に失敗しました/);
  assert.equal(await leftovers(s, first.id), null);

  const problem = fakeDeps(s, { async mixAudio() { throw new Problem(503, '合成音声のProviderが設定されていません。'); } });
  const second = s.claim('review', 'high');
  await processRender(s.config, s.store, s.vault, second, problem.deps);
  assert.equal(s.store.render(second.id).error, '合成音声のProviderが設定されていません。');
  assert.equal(await leftovers(s, second.id), null);

  for (const [name, override, pattern] of [
    ['解像度', { probeOutput: async () => ({ width: 1280, height: 720, fps: '30/1', durationUs: 3_000_000, hasAudio: true, audioCodec: 'aac', videoCodec: 'h264' }) }, /解像度/],
    ['FPS', { probeOutput: async () => ({ width: 1920, height: 1080, fps: '25/1', durationUs: 3_000_000, hasAudio: true, audioCodec: 'aac', videoCodec: 'h264' }) }, /FPS/],
    ['尺', { probeOutput: async () => ({ width: 1920, height: 1080, fps: '30/1', durationUs: 9_000_000, hasAudio: true, audioCodec: 'aac', videoCodec: 'h264' }) }, /長さ/],
    ['音声', { probeOutput: async () => ({ width: 1920, height: 1080, fps: '30/1', durationUs: 3_000_000, hasAudio: false, audioCodec: null, videoCodec: 'h264' }) }, /音声/],
  ] as const) {
    const fake = fakeDeps(s, override);
    const job = s.claim('review');
    await processRender(s.config, s.store, s.vault, job, fake.deps);
    assert.equal(s.store.render(job.id).state, 'failed', name);
    assert.match(s.store.render(job.id).error ?? '', pattern, name);
    assert.equal(await leftovers(s, job.id), null, name);
  }
});

test('a stage that exceeds its time limit fails the render', async (t) => {
  const s = await setup(t);
  const slow = fakeDeps(s, {
    stageTimeoutMs: { ...defaultDeps.stageTimeoutMs, video: 40 },
    renderVideo: (_config, _dir, _out, _options, _progress, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason));
    }),
  });
  const job = s.claim('review');
  await processRender(s.config, s.store, s.vault, job, slow.deps);
  const failed = s.store.render(job.id);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error ?? '', /制限時間/);
  assert.equal(await leftovers(s, job.id), null);
});

test('a render longer than KI_RENDER_MAX_SECONDS fails before any work', async (t) => {
  const s = await setup(t, { KI_RENDER_MAX_SECONDS: '1' });
  const fake = fakeDeps(s);
  const job = s.claim('review');
  await processRender(s.config, s.store, s.vault, job, fake.deps);
  assert.equal(s.store.render(job.id).state, 'failed');
  assert.match(s.store.render(job.id).error ?? '', /長すぎ/);
  assert.deepEqual(fake.spy.log, []);
});

test('a cancel request aborts the running stage and removes the output', async (t) => {
  const s = await setup(t);
  let entered: () => void = () => {};
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  let seen: unknown = null;
  const fake = fakeDeps(s, {
    renderVideo: (_config, _dir, _out, _options, _progress, signal) => new Promise((_resolve, reject) => {
      entered();
      signal.addEventListener('abort', () => { seen = signal.reason; reject(signal.reason); });
    }),
  });
  const job = s.claim('review');
  const running = processRender(s.config, s.store, s.vault, job, fake.deps);
  await inside;
  assert.equal(s.store.cancelRender(job.id, 'editor').cancelRequested, true);
  await running;
  const cancelled = s.store.render(job.id);
  assert.equal(cancelled.state, 'cancelled');
  assert.equal((seen as Error | null)?.name, 'AbortError');
  assert.equal(await leftovers(s, job.id), null);
  assert.ok(!fake.spy.log.includes('audio'), '中断後は次の段階へ進まない');
});

test('losing the lease because the approved revision changed aborts without touching other files', async (t) => {
  const s = await setup(t);
  s.approve();
  let entered: () => void = () => {};
  const inside = new Promise<void>((resolve) => { entered = resolve; });
  const fake = fakeDeps(s, {
    renderVideo: (_config, _dir, _out, _options, _progress, signal) => new Promise((_resolve, reject) => {
      entered();
      signal.addEventListener('abort', () => reject(signal.reason));
    }),
  });
  const job = s.claim('approved');
  const running = processRender(s.config, s.store, s.vault, job, fake.deps);
  await inside;
  // 公開版を作り直す（旧版の公開用の試行は失効し、描画は削除待ちになる）。
  const item = s.store.presentation(s.presentation.id);
  const edited = structuredClone(item.draft.body);
  edited.title = '承認し直した題名';
  const draft = s.store.savePresentation(item.id, 'editor', item.draftId, edited);
  s.store.approvePresentation(item.id, 'reviewer', draft.draftId, []);
  await assert.doesNotReject(running);
  assert.ok(s.store.pendingRenderPurge().includes(job.id));
  assert.ok(!fake.spy.log.includes('audio'));
  // 試行ごとの作業ディレクトリは消えている（成果物のディレクトリの削除は Worker の削除待ちの処理が行う）。
  const files = await leftovers(s, job.id);
  assert.ok(files === null || files.every((name) => !name.startsWith('attempt-')));
});

test('the heartbeat keeps the lease alive during a long stage', async (t) => {
  const s = await setup(t);
  const beats: boolean[] = [];
  const original = s.store.heartbeatRender.bind(s.store);
  s.store.heartbeatRender = (job, leaseMs) => { const alive = original(job, leaseMs); beats.push(alive); return alive; };
  const fake = fakeDeps(s, { heartbeatMs: 15 }, { composeDelayMs: 120 });
  const job = s.claim('review');
  await processRender(s.config, s.store, s.vault, job, fake.deps);
  assert.ok(beats.length >= 3, 'ハートビートを定期的に送る');
  assert.ok(beats.every(Boolean));
  assert.equal(s.store.render(job.id).state, 'succeeded', s.store.render(job.id).error ?? '');
});

test('page layout errors stop an approved render and are kept as notes in a review render', async (t) => {
  const s = await setup(t);
  s.approve();
  const issue: LintIssue = { level: 'error', code: 'text-overflow', message: '字幕が枠からはみ出しています。', sceneId: 'x' };
  const blocked = fakeDeps(s, {}, { layout: [issue] });
  const approved = s.claim('approved');
  await processRender(s.config, s.store, s.vault, approved, blocked.deps);
  const failed = s.store.render(approved.id);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error ?? '', /はみ出し/);
  assert.ok(!blocked.spy.log.includes('video'), '描画の前に止まる');

  const review = fakeDeps(s, {}, { layout: [issue] });
  const job = s.claim('review');
  await processRender(s.config, s.store, s.vault, job, review.deps);
  const done = s.store.render(job.id);
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.ok(done.stats!.notes.some((note) => note.startsWith('layout:error:text-overflow:x')));
});

test('vision warnings are notes only, and a failing vision model does not fail the render', async (t) => {
  const s = await setup(t);
  const warned = fakeDeps(s, { async visionReview() { return [{ sceneId: 'x', message: '文字が小さい' }]; } });
  const first = s.claim('review');
  await processRender(s.config, s.store, s.vault, first, warned.deps);
  assert.ok(s.store.render(first.id).stats!.notes.includes('vision:x 文字が小さい'));
  const broken = fakeDeps(s, { async visionReview() { throw new Error('model'); } });
  const second = s.claim('review', 'high');
  await processRender(s.config, s.store, s.vault, second, broken.deps);
  const done = s.store.render(second.id);
  assert.equal(done.state, 'succeeded', done.error ?? '');
  assert.ok(done.stats!.notes.includes('vision:failed'));
});

test('working files left by an earlier attempt are removed when the render starts again', async (t) => {
  const s = await setup(t);
  const { deps } = fakeDeps(s);
  const job = s.claim('review');
  const stale = join(renderDir(s.config, job.id), 'attempt-deadbeef');
  await mkdir(join(stale, 'work'), { recursive: true });
  await writeFile(join(stale, 'work', 'clip.mp4'), 'old');
  await processRender(s.config, s.store, s.vault, job, deps);
  assert.equal(s.store.render(job.id).state, 'succeeded');
  assert.deepEqual((await readdir(renderDir(s.config, job.id))).filter((name) => name.startsWith('attempt-')), []);
});
