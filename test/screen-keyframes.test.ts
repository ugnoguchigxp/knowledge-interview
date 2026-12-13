/**
 * 画面録画の場面画像（src/screen-keyframes.ts）の試験。
 * 前半は合成した ScreenSample による単体試験、後半はデモアプリの録画（似たレイアウトの2つのフォームの往復）による通し試験。
 */
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import type { Config } from '../src/config.js';
import type { MediaInfo, ScenarioBody } from '../src/contracts.js';
import { inspectMedia } from '../src/media.js';
import { run } from '../src/process.js';
import { sampleScreen, type Box, type ScreenFrame, type ScreenSample, type ScreenState, type ScreenTransition } from '../src/screen.js';
import { extractScreenKeyframes, maskEach, screenKeyframes, SCREEN_KEYFRAME_REASON, type ScreenKeyframeCandidate } from '../src/screen-keyframes.js';
import type { StoredEvidence } from '../src/store/types.js';
import { temporary, testConfig } from './fixtures.js';
import { recordDemo, type RecordResult } from './screen/record.js';
import { formRoundTrip, longPage } from './screen/scenarios.js';

// ---------------------------------------------------------------------------
// 合成した ScreenSample
// ---------------------------------------------------------------------------

const W = 960; const H = 540; const GRID = 60; const ROWS = 34;
const SEC = 1_000_000;

/** 画面の種類ごとの16px角のブロック平均。同じレイアウト（地が200）で、種類ごとにいくつかのブロックの文字の量だけが違う。 */
function thumbOf(key: string, overrides: Record<number, number> = {}) {
  const thumb = new Uint8Array(GRID * ROWS).fill(200);
  // 見出し・ラベル・入力欄に当たる位置（全画面で共通のレイアウト）
  for (const [row, value] of [[2, 90], [8, 150], [12, 150], [16, 150]] as const) for (let x = 4; x < 24; x++) thumb[row * GRID + x] = value;
  // 文字の違い: key から決まる値で、ラベルのブロックの平均を数〜数十だけ動かす
  let hash = 7;
  for (const char of key) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  for (let k = 0; k < 8; k++) {
    hash = (hash * 1103515245 + 12345) >>> 0;
    thumb[(8 + k % 3 * 4) * GRID + 4 + k * 2] = 150 - (hash >>> 16) % 40;
  }
  for (const [index, value] of Object.entries(overrides)) thumb[Number(index)] = value;
  return thumb;
}

let serial = 0;
const frame = (timeUs: number, thumb: Uint8Array, extra: Partial<ScreenFrame> = {}): ScreenFrame => ({
  pts: String(++serial), timeBase: '1/1000000', timeUs, changed: [], changeRatio: 0, cursor: null, scroll: null, thumb, grid: GRID, ...extra,
});

type Spec = { key: string; lastUs: number; kind?: 'click' | 'scroll' | 'typing'; area?: Box; thumb?: Uint8Array; cursor?: Box; startUs?: number };

/** 状態の列から ScreenSample を作る。遷移の種類は、その状態「へ」の遷移の種類。 */
function sampleOf(specs: Spec[]): ScreenSample {
  const frames: ScreenFrame[] = [];
  const states: ScreenState[] = [];
  const transitions: ScreenTransition[] = [];
  for (const [i, spec] of specs.entries()) {
    const thumb = spec.thumb ?? thumbOf(spec.key);
    const firstUs = spec.startUs ?? spec.lastUs - 1 * SEC;
    const first = frame(firstUs, thumb);
    const last = frame(spec.lastUs, thumb, spec.cursor ? { cursor: spec.cursor } : {});
    frames.push(first, last);
    states.push({ startUs: firstUs, endUs: spec.lastUs + 500_000, first, last });
    if (i > 0) {
      const previous = states[i - 1]!;
      const kind = spec.kind ?? 'click';
      transitions.push({
        before: previous.last, after: first, startUs: previous.endUs, endUs: firstUs,
        changed: [spec.area ?? { x: 100, y: 100, width: 400, height: 200 }], clickAt: null,
        typing: kind === 'typing', scroll: kind === 'scroll',
      });
    }
  }
  return { width: W, height: H, roi: null, frames, states, transitions };
}

const options = { durationUs: 120 * SEC, perMinute: 4, max: 240 };
const times = (result: { keyframes: ScreenKeyframeCandidate[] }) => result.keyframes.map((k) => k.timeUs / SEC);

test('初期状態と、スクロール以外の遷移の後の安定状態の最後のフレームが候補になる', () => {
  const result = screenKeyframes(sampleOf([{ key: 'A', lastUs: 3 * SEC }, { key: 'B', lastUs: 9 * SEC }, { key: 'C', lastUs: 20 * SEC }]), options);
  assert.deepEqual(times(result), [3, 9, 20]);
  assert.ok(result.keyframes.every((k) => k.appearances.length === 0));
  assert.ok(result.keyframes.every((k) => k.textness >= 0 && k.textness <= 1));
});

test('スクロールだけの遷移の後の状態は候補にならない', () => {
  const result = screenKeyframes(sampleOf([
    { key: 'A', lastUs: 3 * SEC }, { key: 'A-scrolled', lastUs: 8 * SEC, kind: 'scroll' }, { key: 'B', lastUs: 14 * SEC },
  ]), options);
  assert.deepEqual(times(result), [3, 14]);
});

test('入力の途中の状態は候補にならず、入力を終えた状態は候補になる', () => {
  const result = screenKeyframes(sampleOf([
    { key: 'form', lastUs: 3 * SEC },
    // 入力の合間に一息ついた状態（次の入力まで3秒以内）が2つ。最後の入力の後の状態は、次が入力ではないので残る
    { key: 'ty1', lastUs: 6 * SEC, kind: 'typing', area: { x: 100, y: 100, width: 60, height: 20 }, startUs: 4.5 * SEC },
    { key: 'ty2', lastUs: 9 * SEC, kind: 'typing', area: { x: 100, y: 100, width: 90, height: 20 }, startUs: 7.5 * SEC },
    { key: 'ty3', lastUs: 12 * SEC, kind: 'typing', area: { x: 100, y: 100, width: 120, height: 20 }, startUs: 10.5 * SEC },
    { key: 'sent', lastUs: 20 * SEC },
  ]), options);
  assert.deepEqual(times(result), [3, 12, 20]);
});

test('入力のあと長く止まってから別の入力を始めた場合は、前の入力の状態も候補になる', () => {
  const result = screenKeyframes(sampleOf([
    { key: 'form', lastUs: 3 * SEC },
    { key: 'ty1', lastUs: 15 * SEC, kind: 'typing', area: { x: 100, y: 100, width: 60, height: 20 }, startUs: 4.5 * SEC },
    { key: 'ty2', lastUs: 30 * SEC, kind: 'typing', area: { x: 100, y: 200, width: 90, height: 20 }, startUs: 20 * SEC },
  ]), options);
  assert.deepEqual(times(result), [3, 15, 30]);
});

test('往復しても各画面は1枚で、再登場の時刻が先の画像に残る', () => {
  const result = screenKeyframes(sampleOf([
    { key: 'A', lastUs: 3 * SEC }, { key: 'B', lastUs: 10 * SEC }, { key: 'A', lastUs: 18 * SEC },
    { key: 'B', lastUs: 25 * SEC }, { key: 'A', lastUs: 33 * SEC },
  ]), options);
  assert.deepEqual(times(result), [3, 10]);
  assert.deepEqual(result.keyframes[0]!.appearances, [18 * SEC, 33 * SEC]);
  assert.deepEqual(result.keyframes[1]!.appearances, [25 * SEC]);
});

test('レイアウトが同じで文字だけ違うフォームは別の画面のまま残る', () => {
  const result = screenKeyframes(sampleOf([
    { key: '顧客の登録', lastUs: 3 * SEC }, { key: '配送先の登録', lastUs: 10 * SEC }, { key: '顧客の登録', lastUs: 18 * SEC },
  ]), options);
  assert.deepEqual(times(result), [3, 10]);
  // 1つのラベルのブロックだけが数だけ動く差でも別とする
  const nearly = screenKeyframes(sampleOf([
    { key: 'A', lastUs: 3 * SEC, thumb: thumbOf('A') },
    { key: 'A2', lastUs: 10 * SEC, thumb: thumbOf('A', { [8 * GRID + 5]: 200 - 12 }) },
  ]), options);
  assert.equal(nearly.keyframes.length, 2);
});

test('符号化の雑音とカーソルの位置の違いだけなら同じ画面とみなす', () => {
  const noisy = thumbOf('A');
  for (let i = 0; i < noisy.length; i += 7) noisy[i] = noisy[i]! + (i % 2 ? 1 : -1);
  // カーソルが写ったブロック（検出したカーソルの矩形の周り）だけが大きく違う
  const cursor = { x: 400, y: 300, width: 24, height: 24 };
  const moved = thumbOf('A');
  const index = (Math.floor(300 / 16)) * GRID + Math.floor(400 / 16);
  moved[index] = 40;
  const result = screenKeyframes(sampleOf([
    { key: 'A', lastUs: 3 * SEC }, { key: 'B', lastUs: 10 * SEC },
    { key: 'A', lastUs: 18 * SEC, thumb: noisy },
    { key: 'A', lastUs: 30 * SEC, thumb: moved, cursor },
  ]), options);
  assert.deepEqual(times(result), [3, 10]);
  assert.deepEqual(result.keyframes[0]!.appearances, [18 * SEC, 30 * SEC]);
  // カーソルの矩形が検出されていない場所の大きな違いは、別の画面
  const elsewhere = thumbOf('A');
  elsewhere[20 * GRID + 40] = 40;
  const distinct = screenKeyframes(sampleOf([
    { key: 'A', lastUs: 3 * SEC }, { key: 'A', lastUs: 10 * SEC, thumb: elsewhere, cursor },
  ]), options);
  assert.equal(distinct.keyframes.length, 2);
});

test('削除済みの場面画像の±0.5秒の画面は作らず、通知する', () => {
  const sample = sampleOf([{ key: 'A', lastUs: 3 * SEC }, { key: 'B', lastUs: 10 * SEC }, { key: 'C', lastUs: 20 * SEC }]);
  const result = screenKeyframes(sample, { ...options, exclusions: [{ timeUs: 10.4 * SEC }, { timeUs: 25 * SEC }] });
  assert.deepEqual(times(result), [3, 20]);
  assert.ok(result.notices.some((notice) => notice.includes('削除済み')));
  const edge = screenKeyframes(sample, { ...options, exclusions: [{ timeUs: 10.6 * SEC }] });
  assert.deepEqual(times(edge), [3, 10, 20]);
});

test('区間の内側だけを作り、区間の外で先に現れた画面は再登場として作り直さない', () => {
  const sample = sampleOf([
    { key: 'A', lastUs: 3 * SEC }, { key: 'B', lastUs: 10 * SEC }, { key: 'C', lastUs: 20 * SEC }, { key: 'A', lastUs: 30 * SEC }, { key: 'D', lastUs: 40 * SEC },
  ]);
  const result = screenKeyframes(sample, { ...options, section: { startUs: 15 * SEC, endUs: 45 * SEC } });
  assert.deepEqual(times(result), [20, 40]);
});

test('上限は長さに応じて決まり、最小20枚・最大の枚数を守る', () => {
  const many = (count: number, stepUs: number) => sampleOf(Array.from({ length: count }, (_, i) => ({
    key: 'screen-' + i + '-' + (i * 7 % 13), lastUs: (i + 1) * stepUs,
    thumb: thumbOf('x', { [(i % 30) * GRID + 30 + Math.floor(i / 30)]: 20 + i * 3 % 100, [2000 - i]: 10 + i }),
  })));
  // 10分で1分あたり1枚なら、10枚ではなく最小の20枚
  const short = screenKeyframes(many(40, 15 * SEC), { durationUs: 600 * SEC, perMinute: 1, max: 240 });
  assert.equal(short.keyframes.length, 20);
  assert.ok(short.notices.some((notice) => notice.includes('上限（20枚）')));
  // 最大の枚数が最小より小さければ最大が優先
  const capped = screenKeyframes(many(40, 15 * SEC), { durationUs: 600 * SEC, perMinute: 4, max: 12 });
  assert.equal(capped.keyframes.length, 12);
  // 長ければ1分あたりの枚数に応じて増える（密度の上限は1分8枚）
  const long = screenKeyframes(many(40, 15 * SEC), { durationUs: 600 * SEC, perMinute: 4, max: 240 });
  assert.equal(long.keyframes.length, 40);
});

test('1分あたり8枚を超える区間では、変化の大きい画面を優先して残す', () => {
  const specs: Spec[] = Array.from({ length: 12 }, (_, i) => ({
    key: 'dense-' + i, lastUs: (i + 1) * 4 * SEC,
    thumb: thumbOf('x', { [(10 + i) * GRID + 40]: 30 + i * 9 }),
    // 偶数番号は画面の大半が変わる遷移、奇数番号は小さな変化
    area: i % 2 === 0 ? { x: 0, y: 0, width: 800, height: 400 } : { x: 100, y: 100, width: 32, height: 16 },
  }));
  const result = screenKeyframes(sampleOf(specs), { durationUs: 60 * SEC, perMinute: 4, max: 240 });
  const kept = result.keyframes.map((k) => k.timeUs);
  assert.equal(kept.length, 8);
  for (const start of kept) assert.ok(kept.filter((t) => t >= start && t - start < 60 * SEC).length <= 8);
  assert.ok(result.notices.some((notice) => notice.includes('1分あたり8枚')));
  const large = specs.filter((_, i) => i > 0 && i % 2 === 0).map((s) => s.lastUs);
  assert.ok(large.every((t) => kept.includes(t)), '大きく変わった画面は残る');
});

// ---------------------------------------------------------------------------
// 通し試験: デモアプリの録画
// ---------------------------------------------------------------------------

let workspace: Awaited<ReturnType<typeof temporary>>;
let config: Config;
type Analysis = { recording: RecordResult; info: MediaInfo; sample: ScreenSample; selected: ReturnType<typeof screenKeyframes> };
let forms: Analysis;
let long: Analysis;

const FRAME_COLOR = [0x16, 0x18, 0x1d];

async function analyze(body: ScenarioBody, name: string): Promise<Analysis> {
  // 会議ツールの枠つき（共有範囲 x=60,y=120,1280x720）。枠の色は、共有範囲の外にだけ写る
  // 録画の開始が遅れると、先頭の操作が映像より前になり、正解の時刻が0に潰れる（screen-record.test.ts の既知の不安定さ）。撮り直す。
  let recording = await recordDemo({ config, dir: workspace.path, body, name, variant: { frame: true, cursor: false } });
  for (let attempt = 1; attempt < 5 && recording.truth.some((entry) => entry.startUs <= 0 || entry.endUs <= entry.startUs); attempt++) {
    recording = await recordDemo({ config, dir: workspace.path, body, name, variant: { frame: true, cursor: false } });
  }
  assert.ok(recording.truth.every((entry) => entry.startUs > 0 && entry.endUs > entry.startUs), '録画の正解の時刻が映像に合わない');
  const info = await inspectMedia(config, recording.video);
  const sample = await sampleScreen(config, recording.video, info, { roi: recording.roi });
  return { recording, info, sample, selected: screenKeyframes(sample, { durationUs: info.durationUs, perMinute: 4, max: 240 }) };
}

before(async () => {
  workspace = await temporary();
  config = testConfig(workspace.path);
  forms = await analyze(formRoundTrip(), 'forms');
  long = await analyze(longPage(), 'long');
}, { timeout: 300_000 });
after(async () => { await workspace?.cleanup(); });

const truthOf = (analysis: Analysis, id: string) => analysis.recording.truth.find((entry) => entry.stepId === id)!;

test('通し: 似たレイアウトの2つのフォームは別の画像になり、往復しても各画面1枚になる', () => {
  const { selected } = forms;
  const shown = JSON.stringify(selected.keyframes.map((k) => [k.timeUs / SEC, k.appearances.map((t) => t / SEC)]));
  // 録画の最初の白紙、A（空）、B、A（氏名を入力）の4枚。AとBは、戻ったときに再登場として記録される。
  // 映像は操作の時刻より遅れて写ることがあるので、時刻は操作との前後ではなく、画面どうしの順序で確かめる。
  assert.equal(selected.keyframes.length, 4, shown);
  const [blank, a0, b0, a1] = selected.keyframes as [ScreenKeyframeCandidate, ScreenKeyframeCandidate, ScreenKeyframeCandidate, ScreenKeyframeCandidate];
  assert.ok(blank.timeUs < a0.timeUs && a0.timeUs < b0.timeUs && b0.timeUs < a1.timeUs, shown);
  assert.deepEqual(blank.appearances, [], shown);
  assert.equal(a0.appearances.length, 1, 'Aに戻ったときは再登場: ' + shown);
  assert.ok(a0.appearances[0]! > b0.timeUs && a0.appearances[0]! < a1.timeUs, 'Bの後、氏名の入力の前: ' + shown);
  assert.equal(b0.appearances.length, 1, 'Bにもう一度進んだときは再登場: ' + shown);
  assert.ok(b0.appearances[0]! > a1.timeUs, '氏名の入力の後: ' + shown);
  assert.deepEqual(a1.appearances, [], shown);
});

test('通し: スクロールだけの状態は場面画像にならない', () => {
  const { sample, selected } = long;
  const scrolls = sample.transitions.filter((transition) => transition.scroll);
  assert.ok(scrolls.length >= 1, 'この録画ではスクロールが起きる');
  const chosen = new Set(selected.keyframes.map((k) => k.pts));
  for (const transition of scrolls) {
    const state = sample.states.find((entry) => entry.first.pts === transition.after.pts);
    if (state) assert.ok(!chosen.has(state.last.pts), 'スクロール後の状態は候補にならない');
  }
  // 白紙・手順書の先頭・確認ボタンを押した後（スクロール済みで、結果の文字が変わった画面）
  assert.equal(selected.keyframes.length, 3, JSON.stringify(selected.keyframes.map((k) => k.timeUs / SEC)));
  assert.ok(selected.keyframes[2]!.timeUs > truthOf(long, 'confirm').startUs);
});

async function listing(directory: string) {
  return (await readdir(directory)).sort();
}

async function rgb(path: string, width: number, height: number) {
  const { stdout } = await run(config.ffmpeg, ['-v', 'error', '-i', path, '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], { outputLimit: width * height * 3 + 1024 });
  assert.equal(stdout.length, width * height * 3);
  return stdout;
}

async function pngSize(path: string) {
  const header = (await readFile(path)).subarray(0, 24);
  return { width: header.readUInt32BE(16), height: header.readUInt32BE(20) };
}

test('通し: 共有範囲だけを保存し、新しい画像は必ずマスクを通す。使い回しと拒否も扱う', { timeout: 120_000 }, async () => {
  const { recording, info, selected } = forms;
  const directory = join(workspace.path, 'out-1');
  await mkdir(directory, { recursive: true });
  const calls: { path: string; timeUs: number }[] = [];
  const base = {
    config, original: recording.video, info, roi: recording.roi, assetId: 'asset-1', candidates: selected.keyframes,
    directory, prefix: 'kf', existing: [] as StoredEvidence[], signal: new AbortController().signal,
  };
  const first = await extractScreenKeyframes({
    ...base, mask: maskEach(async (path, timeUs) => { calls.push({ path, timeUs }); assert.ok((await readFile(path)).length > 0, 'マスクの時点で画像がある'); return true; }),
  });
  assert.equal(first.evidence.length, 4);
  assert.equal(first.keyframes.length, 4);
  assert.deepEqual(calls.map((call) => call.timeUs), selected.keyframes.map((k) => k.timeUs), '新しい画像すべてにマスクを通した');
  assert.deepEqual(first.notices, []);
  assert.ok(first.keyframes.every((k) => k.cause === 'state'));
  assert.deepEqual(first.keyframes.map((k) => k.appearances), selected.keyframes.map((k) => k.appearances));
  for (const [i, record] of first.evidence.entries()) {
    assert.equal(record.kind, 'image');
    assert.equal(record.reason, SCREEN_KEYFRAME_REASON);
    assert.equal(record.pts, selected.keyframes[i]!.pts);
    assert.equal(record.startUs, selected.keyframes[i]!.timeUs);
    assert.equal(first.keyframes[i]!.evidenceId, record.id);
    const path = join(directory, record.path);
    assert.deepEqual(await pngSize(path), { width: recording.roi.width, height: recording.roi.height }, '共有範囲の大きさ');
    // 枠の色（共有範囲の外にだけある）が、画像の外周のどこにもない
    const pixels = await rgb(path, recording.roi.width, recording.roi.height);
    const near = (x: number, y: number) => {
      const o = (y * recording.roi.width + x) * 3;
      return FRAME_COLOR.every((c, k) => Math.abs(pixels[o + k]! - c) <= 6);
    };
    for (let x = 0; x < recording.roi.width; x++) assert.ok(!near(x, 0) && !near(x, recording.roi.height - 1), '上下の端に枠がない');
    for (let y = 0; y < recording.roi.height; y++) assert.ok(!near(0, y) && !near(recording.roi.width - 1, y), '左右の端に枠がない');
  }
  assert.deepEqual((await listing(directory)).filter((name) => name.includes('raw')), [], '一時画像は残らない');

  // 使い回し: 同じPTSで同じ大きさの既存の証拠があれば、理由が違っても新しい証拠を作らない。
  // ただし保存後に登録された秘密情報を反映するため、使い回す画像もマスクに通す（その場で塗り直す）。
  const remasked: string[] = [];
  const second = await extractScreenKeyframes({
    ...base, existing: first.evidence.map((record) => ({ ...record, reason: '操作前の画面' })),
    mask: maskEach(async (path) => { remasked.push(path); return true; }),
  });
  assert.equal(second.evidence.length, 0);
  assert.deepEqual(second.keyframes.map((k) => k.evidenceId), first.keyframes.map((k) => k.evidenceId));
  assert.deepEqual(remasked.sort(), first.evidence.map((record) => join(directory, record.path)).sort());
  // 使い回す画像がマスクで拒否されたら、その画像は場面画像にしない（ファイルは他の証拠のものなので消さない）
  const third = await extractScreenKeyframes({
    ...base, existing: first.evidence.map((record) => ({ ...record, reason: '操作前の画面' })),
    mask: async (images) => images.map(() => false),
  });
  assert.equal(third.keyframes.length, 0);
  for (const record of first.evidence) assert.ok((await readFile(join(directory, record.path))).length > 0);
  const rejectedDirectory = join(workspace.path, 'out-2');
  await mkdir(rejectedDirectory, { recursive: true });
  // 拒否: 2枚目だけマスクできない画像は保存せず、場面画像にもしない
  let call = 0;
  const partial = await extractScreenKeyframes({
    ...base, directory: rejectedDirectory, existing: [], mask: maskEach(async () => ++call !== 2),
  });
  assert.equal(partial.evidence.length, 3);
  assert.equal(partial.keyframes.length, 3);
  assert.deepEqual(partial.keyframes.map((k) => k.timeUs), [selected.keyframes[0]!.timeUs, selected.keyframes[2]!.timeUs, selected.keyframes[3]!.timeUs]);
  assert.ok(partial.notices.some((notice) => notice.includes('保存しませんでした')));
  assert.deepEqual(await listing(rejectedDirectory), partial.evidence.map((record) => record.path).sort(), '拒否された画像も一時画像も残らない');
});

test('通し: マスクが失敗したときは、マスクしていない画像を1枚も残さない', { timeout: 120_000 }, async () => {
  const { recording, info, selected } = forms;
  const directory = join(workspace.path, 'out-3');
  await mkdir(directory, { recursive: true });
  let call = 0;
  await assert.rejects(extractScreenKeyframes({
    config, original: recording.video, info, roi: recording.roi, assetId: 'asset-1', candidates: selected.keyframes,
    directory, prefix: 'kf', existing: [], signal: new AbortController().signal,
    mask: maskEach(async () => { if (++call === 2) throw new Error('OCR失敗'); return true; }),
  }), /OCR失敗/);
  assert.deepEqual(await listing(directory), []);
});

test('通し: 共有範囲の大きさが違う既存の画像は使い回さない', { timeout: 120_000 }, async () => {
  const { recording, info, selected } = forms;
  const directory = join(workspace.path, 'out-4');
  await mkdir(directory, { recursive: true });
  const calls: number[] = [];
  const full = await extractScreenKeyframes({
    config, original: recording.video, info, roi: recording.roi, assetId: 'asset-1', candidates: selected.keyframes.slice(0, 1),
    directory, prefix: 'kf', existing: [], signal: new AbortController().signal, mask: maskEach(async () => true),
  });
  // 同じPTSの既存画像は 1280x720 だが、今度の共有範囲は 640x360
  const narrower = { x: 60, y: 120, width: 640, height: 360 };
  const again = await extractScreenKeyframes({
    config, original: recording.video, info, roi: narrower, assetId: 'asset-1', candidates: selected.keyframes.slice(0, 1),
    directory, prefix: 'kf2', existing: full.evidence, signal: new AbortController().signal, mask: maskEach(async (_path, timeUs) => { calls.push(timeUs); return true; }),
  });
  assert.equal(again.evidence.length, 1);
  assert.deepEqual(calls, [selected.keyframes[0]!.timeUs]);
  assert.deepEqual(await pngSize(join(directory, again.evidence[0]!.path)), { width: 640, height: 360 });
});
