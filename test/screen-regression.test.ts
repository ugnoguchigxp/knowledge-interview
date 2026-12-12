/**
 * 画面録画の解析（src/screen.ts と src/steps.ts）の回帰試験。
 *
 * 決定的な合成入力（手で組んだフレーム列と、test/screen-fixtures/synthetic.ts の合成映像＋注入したOCR）に対する出力
 * （状態・遷移の境界、クリック位置、入力・スクロールの判定、推定したステップの操作・対象・値）を、
 * test/screen-fixtures/golden/*.json に保存した期待値と完全に比較する。FFmpegに依存する期待値（synthetic-video, steps）は
 * 作成時の版を generatedWith.ffmpeg に持ち、実行中のFFmpegの主版が違うときだけ、構造は完全一致・数値は許容幅つきで比べる。
 * しきい値などの調整で出力が変わると、ここが差分つきで失敗する。意図した変更なら、差分を確かめたうえで
 * `UPDATE_GOLDEN=1 node --test dist/test/screen-regression.test.js` で期待値を作り直す。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Config } from '../src/config.js';
import { inspectMedia } from '../src/media.js';
import { run } from '../src/process.js';
import { detectRoi, guessCapture, sampleScreen, segmentScreen, type Box, type ScreenFrame } from '../src/screen.js';
import { analyzeScreen, type OcrLine, type ScreenAnalysisInput } from '../src/steps.js';
import { Redactor } from '../src/redact.js';
import { BLOCK_DIFF, MERGE, ROI_DETECTION, SAMPLING, SCROLL } from '../src/screen-tuning.js';
import type { Asset } from '../src/store.js';
import { temporary, testConfig } from './fixtures.js';
import { makeCameraVideo, makeScreenVideo } from './screen-fixtures/synthetic.js';

// ---------------------------------------------------------------------------
// 期待値ファイル
// ---------------------------------------------------------------------------

/** tsc の出力先（dist, dist-*）からでもソースからでも期待値の置き場所（ソースの test/）を見つける。 */
function goldenDirectory(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, 'screen-fixtures/golden'), join(here, '../../test/screen-fixtures/golden')]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('期待値の置き場所 test/screen-fixtures/golden が見つかりません');
}

/** 実行中のFFmpegの版（config.ffmpeg の `-version`）。読み取れなければ null。 */
async function ffmpegVersion(config: Config): Promise<{ version: string; major: number } | null> {
  const output = (await run(config.ffmpeg, ['-version'], { timeoutMs: 30_000 })).stdout.toString('utf8');
  const match = /ffmpeg version n?(\d+)((?:\.\d+)*)/i.exec(output);
  return match ? { version: match[1] + match[2], major: Number(match[1]) } : null;
}

/** 比較の許容幅。コードの閾値が「同じ」とみなす範囲から決める（根拠は各行）。 */
const TOLERANCE = {
  /** 時刻: 解析フレーム1枚分（SAMPLING.defaultFps）。状態・遷移の境界はこの格子に乗るので、1枚ずれても同じ判断になる。 */
  timeUs: 1_000_000 / SAMPLING.defaultFps,
  /** 変化矩形の各辺: 1ブロック（BLOCK_DIFF.sizePx、矩形はブロック単位）。ただしフレームに対する割合 rectFraction より小さくはしない。 */
  rectBlockPx: BLOCK_DIFF.sizePx,
  rectFraction: 0.02,
  /** クリック位置: 同じ位置とみなす距離（MERGE.settleSamePointPx）。 */
  pointPx: MERGE.settleSamePointPx,
  /** 共有範囲（ROI）の各辺: 「全体」とみなす差（ROI_DETECTION.fullFrameSizeSlackPx）。 */
  roiPx: ROI_DETECTION.fullFrameSizeSlackPx,
  /** スクロール量: 照合に使う行の間隔（SCROLL.rowStridePx）。 */
  scrollPx: SCROLL.rowStridePx,
};
/** 合成映像の解析フレーム（幅 SAMPLING.defaultWidthPx、共有範囲 1120x640 と同じ縦横比）。0〜1の位置を px に直すのに使う。 */
const FRAME = { width: SAMPLING.defaultWidthPx, height: Math.round((SAMPLING.defaultWidthPx * 640) / 1120) };

type Rect4 = { x: number; y: number; width: number; height: number };
const isRect = (v: unknown): v is Rect4 =>
  typeof v === 'object' && v !== null && ['x', 'y', 'width', 'height'].every((k) => typeof (v as Record<string, unknown>)[k] === 'number');

/** 数値の意味（どの許容幅で比べるか）。キー名から決める。指定のない数値は完全に一致させる。 */
type Hint = 'time' | 'rect' | 'roi' | 'point' | 'fraction' | 'scroll' | 'reason' | undefined;
const hintOf = (key: string, inherited: Hint): Hint => {
  if (key === 'roi') return 'roi';
  if (key === 'changed') return 'rect';
  if (key === 'clickAt') return 'point';
  if (key === 'box') return 'fraction';
  if (key === 'scroll') return 'scroll';
  if (key === 'evidenceReasons') return 'reason';
  if (key.endsWith('Us')) return 'time';
  return inherited === 'rect' || inherited === 'reason' || inherited === 'time' ? inherited : undefined;
};

/**
 * FFmpegの版が違うときの比較。構造（要素の数・順序・文字列・真偽・キーの集合）は完全に一致させ、
 * 時刻・矩形・位置・スクロール量だけ TOLERANCE の範囲で許す。違いは「パス: 期待 → 実際」の一覧で返す。
 */
export function compareTolerant(actual: unknown, expected: unknown, path = '$', hint: Hint = undefined, out: string[] = []): string[] {
  const within = (a: number, e: number, tol: number, label: string) => {
    if (Math.abs(a - e) > tol) out.push(path + label + ': ' + e + ' → ' + a + '（許容 ±' + +tol.toFixed(4) + '）');
  };
  if (typeof actual === 'number' && typeof expected === 'number') {
    if (hint === 'time') within(actual, expected, TOLERANCE.timeUs, '');
    else if (hint === 'scroll') within(actual, expected, TOLERANCE.scrollPx, '');
    else if (actual !== expected) out.push(path + ': ' + expected + ' → ' + actual);
    return out;
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    if (actual.length !== expected.length) {
      out.push(path + ': 要素数 ' + expected.length + ' → ' + actual.length);
      return out;
    }
    if (hint === 'fraction' && actual.length === 4 && actual.every((v) => typeof v === 'number')) {
      // [x, y, w, h]（0〜1）。左右・上下の端で比べる。
      const tolX = Math.max(TOLERANCE.rectFraction, TOLERANCE.rectBlockPx / FRAME.width);
      const tolY = Math.max(TOLERANCE.rectFraction, TOLERANCE.rectBlockPx / FRAME.height);
      const [a, e] = [actual as number[], expected as number[]];
      within(a[0], e[0], tolX, '.left'); within(a[0] + a[2], e[0] + e[2], tolX, '.right');
      within(a[1], e[1], tolY, '.top'); within(a[1] + a[3], e[1] + e[3], tolY, '.bottom');
      return out;
    }
    for (const [i, v] of actual.entries()) compareTolerant(v, expected[i], path + '[' + i + ']', hint === 'reason' ? (i === 1 ? 'time' : undefined) : hint, out);
    return out;
  }
  if (isRect(actual) && isRect(expected) && (hint === 'rect' || hint === 'roi')) {
    const tolX = hint === 'roi' ? TOLERANCE.roiPx : Math.max(TOLERANCE.rectBlockPx, TOLERANCE.rectFraction * FRAME.width);
    const tolY = hint === 'roi' ? TOLERANCE.roiPx : Math.max(TOLERANCE.rectBlockPx, TOLERANCE.rectFraction * FRAME.height);
    within(actual.x, expected.x, tolX, '.left'); within(actual.x + actual.width, expected.x + expected.width, tolX, '.right');
    within(actual.y, expected.y, tolY, '.top'); within(actual.y + actual.height, expected.y + expected.height, tolY, '.bottom');
    return out;
  }
  if (hint === 'point' && typeof actual === 'object' && actual !== null && typeof expected === 'object' && expected !== null
    && !Array.isArray(actual) && !Array.isArray(expected)) {
    for (const k of ['x', 'y'] as const) {
      const a = (actual as Record<string, unknown>)[k], e = (expected as Record<string, unknown>)[k];
      if (typeof a === 'number' && typeof e === 'number') within(a, e, TOLERANCE.pointPx, '.' + k);
      else out.push(path + '.' + k + ': ' + String(e) + ' → ' + String(a));
    }
    return out;
  }
  if (typeof actual === 'object' && actual !== null && typeof expected === 'object' && expected !== null
    && !Array.isArray(actual) && !Array.isArray(expected)) {
    const a = actual as Record<string, unknown>, e = expected as Record<string, unknown>;
    const keys = new Set([...Object.keys(a), ...Object.keys(e)]);
    for (const key of keys) {
      if (!(key in a)) out.push(path + '.' + key + ': 期待にあるが実際にない');
      else if (!(key in e)) out.push(path + '.' + key + ': 実際にあるが期待にない');
      else compareTolerant(a[key], e[key], path + '.' + key, hintOf(key, hint), out);
    }
    return out;
  }
  // 文字列・真偽・null、型の違い
  try {
    assert.deepStrictEqual(actual, expected);
  } catch {
    out.push(path + ': ' + JSON.stringify(expected) + ' → ' + JSON.stringify(actual));
  }
  return out;
}

/**
 * 期待値と一致することを確かめる。UPDATE_GOLDEN=1 のときは期待値を書き換える。
 * ffmpeg を渡した期待値（FFmpegのエンコード結果に依存するもの）は、先頭に generatedWith: { ffmpeg: 作成時の版 } を持つ。
 * 実行中のFFmpegの主版が同じなら完全一致、違えば compareTolerant で比べる（t.diagnostic に理由を出す）。
 * KI_GOLDEN_FFMPEG_MAJOR=<数> で実行中の主版を上書きできる（版が違う場合の動作を手元で確かめる用）。
 */
async function expectGolden(t: TestContext, name: string, actual: unknown, ffmpeg?: Config) {
  const path = join(goldenDirectory(), name + '.json');
  const value = JSON.parse(JSON.stringify(actual)) as Record<string, unknown>;
  const running = ffmpeg ? await ffmpegVersion(ffmpeg) : null;
  const runningMajor = process.env.KI_GOLDEN_FFMPEG_MAJOR ? Number(process.env.KI_GOLDEN_FFMPEG_MAJOR) : running?.major ?? null;
  if (process.env.UPDATE_GOLDEN === '1') {
    if (ffmpeg && !running) throw new Error('FFmpegの版を読み取れないため、期待値に generatedWith を書けません');
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(running ? { generatedWith: { ffmpeg: running.version }, ...value } : value, null, 2) + '\n');
    return;
  }
  const { generatedWith, ...expected } = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown> & { generatedWith?: { ffmpeg?: string } };
  const message = name + ': 出力が期待値（' + path + '）と違います。意図した変更なら UPDATE_GOLDEN=1 で作り直してください。';
  if (!ffmpeg) {
    assert.ok(!generatedWith, name + ': FFmpegに依存しない期待値に generatedWith があります');
    assert.deepStrictEqual(value, expected, message);
    return;
  }
  const recorded = generatedWith?.ffmpeg;
  assert.ok(recorded, name + ': 期待値に generatedWith.ffmpeg がありません。UPDATE_GOLDEN=1 で作り直してください。');
  const recordedMajor = Number(recorded.split('.')[0]);
  if (runningMajor === recordedMajor) {
    assert.deepStrictEqual(value, expected, message);
    return;
  }
  t.diagnostic(name + ': FFmpeg ' + (runningMajor ?? '不明') + ' で実行（期待値は FFmpeg ' + recorded + ' で作成）。エンコード結果が版で変わりうるため、'
    + '構造は完全一致・時刻（±' + TOLERANCE.timeUs / 1000 + 'ms）と矩形・位置の数値は許容幅つきで比べました。');
  const differences = compareTolerant(value, expected);
  assert.deepStrictEqual(differences, [], message + '（許容幅つきの比較）');
}

// ---------------------------------------------------------------------------
// フレーム列（画面録画の解析フレーム上のピクセル座標）
// ---------------------------------------------------------------------------

const frame = (changed: Box[] = [], extra: Partial<ScreenFrame> = {}): ScreenFrame => ({
  pts: '0', timeBase: '1/1000000', timeUs: 0, changed, changeRatio: changed.length ? 0.1 : 0, cursor: null, scroll: null, ...extra,
});
/** 4fps（250ms間隔）に時刻を割り当てる。 */
const at = (frames: ScreenFrame[], stepUs = 250_000) => frames.map((f, i) => ({ ...f, timeUs: i * stepUs, pts: String(i * stepUs) }));
const none: Box[] = [];
const whole = { x: 0, y: 0, width: 960, height: 540 };

const summarize = (result: ReturnType<typeof segmentScreen>) => ({
  states: result.states.map((s) => ({ startUs: s.startUs, endUs: s.endUs, firstUs: s.first.timeUs, lastUs: s.last.timeUs })),
  transitions: result.transitions.map((t) => ({
    startUs: t.startUs, endUs: t.endUs, beforeUs: t.before.timeUs, afterUs: t.after.timeUs,
    changed: t.changed, clickAt: t.clickAt, typing: t.typing, scroll: t.scroll,
  })),
});

const dialog = { x: 100, y: 100, width: 300, height: 200 };
const spinner = { x: 200, y: 200, width: 32, height: 32 };

/** 名前 → フレーム列（画面側の見え方を表す手組みの入力）。 */
const cases: Record<string, { frames: ScreenFrame[]; options?: { stableMs?: number } }> = {
  // クリックでダイアログが開く、カーソルだけの動き、同じ位置での入力（1文字ずつ増える）
  'stable states, click position, typing merge and cursor-only frames': {
    frames: at([
      frame(), frame(none, { cursor: { x: 50, y: 60, width: 16, height: 16 } }), frame(none, { cursor: { x: 50, y: 60, width: 16, height: 16 } }), frame(), frame(),
      frame([dialog]), frame(), frame(),
      frame([{ x: 40, y: 400, width: 16, height: 32 }]), frame(), frame(),
      frame([{ x: 56, y: 400, width: 16, height: 32 }]), frame(), frame(),
      frame([{ x: 72, y: 400, width: 16, height: 32 }]), frame(), frame(),
    ]),
  },
  // 落ち着かない変化は状態にならない／フレームが疎でも安定とみなす
  'a change that does not settle is not a state': {
    frames: at([frame(), frame(), frame([{ x: 0, y: 0, width: 100, height: 100 }]), frame([{ x: 300, y: 0, width: 100, height: 100 }]),
      frame([{ x: 0, y: 0, width: 100, height: 100 }]), frame(), frame()]),
  },
  'sparse frames are stable': {
    frames: [frame(), { ...frame([{ x: 0, y: 0, width: 100, height: 100 }]), timeUs: 5_000_000 }, { ...frame(), timeUs: 9_000_000 }],
  },
  // 周期的に繰り返す読み込み表示は除き、文字が増え続ける変化は除かない
  'periodic spinner changes are ignored': {
    frames: at([frame(), frame(), frame(),
      ...Array.from({ length: 12 }, (_, i) => frame([spinner], { signatures: [Array(16).fill(i % 2 ? 40 : 200)] })), frame(), frame()]),
  },
  'text that keeps growing is not ignored': {
    frames: at([frame(), frame(), frame(),
      ...Array.from({ length: 6 }, (_, i) => [frame([spinner], { signatures: [Array(16).fill(250 - i * 30)] }), frame()]).flat(), frame()]),
  },
  'scroll transitions are flagged and not merged with typing': {
    frames: at([frame(), frame(), frame([{ x: 600, y: 20, width: 160, height: 480 }], { scroll: 100 }), frame(), frame()]),
  },
  // 入力欄のフォーカスの強調と、その中の入力は1件にまとめる。押したボタンの見た目の戻りは押した操作に含める
  'focus change merges with typing, settle change merges with the click': {
    frames: (() => {
      const field = { x: 100, y: 100, width: 300, height: 48 };
      const cursor = { x: 200, y: 110, width: 9, height: 13 };
      const typed = (x: number) => ({ x, y: 112, width: 32, height: 16 });
      return at([
        frame(), frame(none, { cursor }), frame(), frame(),
        frame([field]), frame(), frame(),
        frame([typed(120)]), frame([typed(136)]), frame(), frame(),
        frame(none, { cursor: { x: 500, y: 300, width: 9, height: 13 } }), frame([{ x: 0, y: 0, width: 400, height: 400 }]), frame(), frame(),
        frame([{ x: 500, y: 300, width: 32, height: 24 }], { cursor: { x: 508, y: 306, width: 9, height: 13 } }), frame(), frame(),
      ]);
    })(),
  },
  // 実サイトの修正: 再生中の動画（動き続ける領域）は除き、押す前のホバーがあってもクリック位置を保つ
  'moving region (playing video) is excluded and a hover before the click keeps the click position': {
    frames: (() => {
      const video = { x: 64, y: 96, width: 384, height: 224 };
      const part = (k: number) => k % 2 ? video : { x: 64, y: 96 + 16 * (k % 3), width: 384, height: 48 };
      const hover = { x: 576, y: 160, width: 96, height: 48 };
      const cursor = { x: 550, y: 341, width: 12, height: 19 };
      return at([
        frame(), frame(),
        ...Array.from({ length: 12 }, (_, k) => frame([part(k)])),
        frame([part(12), hover]),
        frame([part(13), hover], { cursor }),
        frame([whole]),
        ...Array.from({ length: 10 }, (_, k) => frame([{ x: 0, y: 48, width: 672, height: k % 2 ? 384 : 192 }])),
      ]);
    })(),
  },
  // 実サイトの修正: 不規則な間隔で点滅する印は入力ではなく、そこからカーソルを取らない
  'blinking marker with irregular intervals is not typing and not the cursor': {
    frames: (() => {
      const dot = { x: 720, y: 80, width: 16, height: 16 };
      const signature = [200, 120, 120, 200, 120, 60, 60, 120, 120, 60, 60, 120, 200, 120, 120, 200];
      const blink = (extra: Partial<ScreenFrame> = {}) => frame([dot], { signatures: [signature], ...extra });
      return at([
        frame(), blink(), blink(), frame(), frame(), blink(), frame(), frame(), frame(), frame(), frame(), frame(),
        blink(), frame(), frame(), frame(), frame(), frame(), frame(), frame(),
        frame(none, { cursor: { x: 714, y: 86, width: 12, height: 19 } }), blink(), frame(), frame(), frame(), frame(),
        frame([whole]), frame(), frame(),
      ]);
    })(),
  },
  'small changes while the cursor moves away are not typing': {
    frames: at([
      frame(), frame(), frame(),
      frame([{ x: 528, y: 16, width: 48, height: 64 }]),
      frame([{ x: 528, y: 64, width: 16, height: 16 }], { cursor: { x: 298, y: 287, width: 12, height: 19 } }),
      frame(), frame(), frame(),
    ]),
  },
  // 実サイトの修正: 同じトグルを何度も押す操作は点滅ではない
  'pressing the same toggle several times is not mistaken for a blinking marker': {
    frames: (() => {
      const toggle = { x: 400, y: 200, width: 16, height: 16 };
      const on = [60, 60, 60, 60, 60, 200, 200, 60, 60, 200, 200, 60, 60, 60, 60, 60];
      const press = (extra: Partial<ScreenFrame> = {}) => frame([toggle], { signatures: [on], ...extra });
      return at([
        frame(), frame(none, { cursor: { x: 300, y: 150, width: 12, height: 19 } }), frame(none, { cursor: { x: 398, y: 198, width: 12, height: 19 } }),
        frame(), press(), frame(), frame(), press(), frame(), frame(), press(), frame(), frame(), press(), frame(), frame(),
      ]);
    })(),
  },
  // カーソルの初出（ページ読み込み直後など）の小さな変化は操作ではない
  'a lone small change at the place the cursor later moves from is the cursor appearing': {
    frames: at([
      frame(), frame(), frame([{ x: 300, y: 300, width: 16, height: 16 }]),
      frame(none, { cursor: { x: 420, y: 260, width: 12, height: 19 }, cursorFrom: { x: 300, y: 300, width: 12, height: 19 } }),
      frame(), frame(), frame(), frame(),
    ]),
  },
  // 安定とみなす時間（stableMs）は呼び出し側で変えられる
  'stableMs option shortens the settle time': {
    frames: at([frame(), frame([dialog]), frame(), frame([{ x: 500, y: 100, width: 100, height: 100 }]), frame(), frame()]),
    options: { stableMs: 200 },
  },
  'default settle time ignores a change that lasts one frame only': {
    frames: at([frame(), frame([dialog]), frame(), frame([{ x: 500, y: 100, width: 100, height: 100 }]), frame(), frame()]),
  },
  // 同じ位置のまま続く小さな変化は前の操作の一部
  'a small change at the same click position is part of the click': {
    frames: at([
      frame(), frame(none, { cursor: { x: 300, y: 300, width: 12, height: 19 } }), frame(), frame(),
      frame([{ x: 280, y: 280, width: 128, height: 96 }]), frame(), frame(),
      frame([{ x: 300, y: 300, width: 48, height: 32 }]), frame(), frame(),
    ]),
  },
};

test('golden: segmentScreen on hand-built frame sequences', async (t) => {
  const actual = Object.fromEntries(Object.entries(cases).map(([name, c]) => [name, summarize(segmentScreen(c.frames, c.options))]));
  await expectGolden(t, 'segmentation', actual);
});

// ---------------------------------------------------------------------------
// 合成映像
// ---------------------------------------------------------------------------

test('golden: ROI, capture kind and segmentation of the synthetic screen recording', { timeout: 180_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const video = await makeScreenVideo(config, temp.path);
  const info = await inspectMedia(config, video);
  const roi = await detectRoi(config, video, info);
  const camera = await makeCameraVideo(config, temp.path);
  const sample = await sampleScreen(config, video, info, { roi });
  await expectGolden(t, 'synthetic-video', {
    roi,
    capture: await guessCapture(config, video, info),
    cameraCapture: await guessCapture(config, camera, await inspectMedia(config, camera)),
    size: { width: sample.width, height: sample.height },
    cursorFramesUs: sample.frames.filter((f) => f.cursor).map((f) => f.timeUs),
    scrollFrames: sample.frames.filter((f) => f.scroll !== null).map((f) => ({ timeUs: f.timeUs, scroll: f.scroll })),
    ...summarize({ states: sample.states, transitions: sample.transitions }),
  }, config);
});

// ---------------------------------------------------------------------------
// ステップ推定（合成映像と、注入したOCR）
// ---------------------------------------------------------------------------

const line = (text: string, x: number, y: number, w: number, h: number): OcrLine => ({ text, box: [x, y, w, h], score: 0.95 });
// 合成映像の共有範囲(80,40,1120x640)に対する0〜1の位置
const rel = (x: number, y: number, w: number, h: number): [number, number, number, number] => [(x - 80) / 1120, (y - 40) / 640, w / 1120, h / 640];

type OcrCase = { ocr?: (paths: string[]) => Promise<OcrLine[][]>; secretNames?: string[]; redactor?: Redactor };

const ocrCases: Record<string, OcrCase> = {
  // 文字の読み取りがない: 押した対象も入力値も分からない
  'no OCR': {},
  // ボタンの押下と、入力欄への入力（ダイアログ内の「Saved」も現れる）
  'click on a labelled button and typed text': {
    ocr: async (paths) => paths.map((path) => [
      line('Save', ...rel(200, 120, 160, 48)),
      line('Name', ...rel(200, 470, 80, 10)),
      line('https://app.example.com/orders', ...rel(700, 42, 300, 20)),
      line('http://docs.example.net/help', ...rel(300, 600, 300, 20)),
      ...(path.includes('001-after') ? [line('Saved', ...rel(530, 180, 220, 14))] : []),
      ...(path.includes('002-after') ? [line('Hello', ...rel(210, 512, 90, 16))] : []),
    ]),
  },
  // 実サイトの修正: パスワード欄は値を読まず、秘密情報として扱う
  'masked password input is a secret': {
    ocr: async (paths) => paths.map((path) => [
      line('Save', ...rel(200, 120, 160, 48)),
      line('パスワード', ...rel(200, 470, 80, 10)),
      ...(path.includes('002-after') ? [line('●●●●●', ...rel(210, 512, 90, 16))] : []),
    ]),
    secretNames: ['LOGIN_PASSWORD'],
  },
  // 実サイトの修正: 検索欄をクリックして入力し、入力候補の一覧が開いても入力として読む
  'search box with a suggestion list is read as fill': {
    ocr: async (paths) => paths.map((path) => [
      line('ホーム', ...rel(100, 300, 60, 16)), line('設定', ...rel(100, 340, 60, 16)),
      line('ヘルプ', ...rel(100, 380, 60, 16)), line('ログイン', ...rel(900, 140, 80, 16)),
      ...(path.includes('001-before') ? [line('検索', ...rel(230, 140, 40, 16))] : []),
      ...(path.includes('001-after') || path.includes('002') ? [line('Q Playwright', ...rel(210, 140, 120, 16)), line('playwright tutorial', ...rel(230, 190, 200, 16))] : []),
    ]),
  },
  // 押したボタンの文字の読み違い（「検索」→「検褱」）は入力ではない
  'misread button label is a click, not fill': {
    ocr: async (paths) => paths.map((path) => [
      line('ホーム', ...rel(100, 300, 60, 16)), line('設定', ...rel(100, 340, 60, 16)), line('ヘルプ', ...rel(100, 380, 60, 16)),
      line(path.includes('001-after') ? '検褱' : '検索', ...rel(250, 140, 40, 16)),
    ]),
  },
};

const summarizeBody = (result: Awaited<ReturnType<typeof analyzeScreen>>, notices: string[]) => ({
  title: result.body.title,
  origins: result.body.origins,
  secrets: result.body.secrets,
  questions: result.body.questions,
  notices,
  steps: result.body.steps.map((s) => ({
    id: s.id, action: s.action, intent: s.intent, source: s.source, target: s.target, value: s.value, key: s.key, url: s.url,
    expect: s.expect, note: s.note, destructive: s.destructive, span: s.span, segmentIds: s.segmentIds,
    hasBefore: !!s.evidence.before, hasAfter: !!s.evidence.after,
  })),
  evidenceReasons: result.evidence.map((e) => [e.reason, e.startUs]),
});

test('golden: step inference on the synthetic screen recording with injected OCR', { timeout: 600_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const video = await makeScreenVideo(config, temp.path);
  const info = await inspectMedia(config, video);
  const settings = { roi: await detectRoi(config, video, info) };
  const asset = { id: randomUUID(), projectId: 'p', name: '受注登録.mp4', path: 'original.mp4', sha256: '', size: 0, info, prepared: null,
    transcriptId: null, groups: [], createdAt: '', deleted: false } as unknown as Asset;

  const actual: Record<string, unknown> = {};
  let n = 0;
  for (const [name, c] of Object.entries(ocrCases)) {
    const directory = join(temp.path, 'asset-' + ++n);
    await mkdir(directory);
    const notices: string[] = [];
    const input: ScreenAnalysisInput = {
      config, asset, settings, original: video, segments: [
        { id: 'seg-1', startUs: 1_000_000, endUs: 3_500_000, text: '保存ボタンを押します。' },
        { id: 'seg-9', startUs: 11_000_000, endUs: 11_900_000, text: '以上です。' },
      ], mode: 'Fast', directory, prefix: 'p' + n, signal: new AbortController().signal, notices, redactor: c.redactor ?? new Redactor([]),
      secretNames: c.secretNames ?? [], existing: [], authorize: () => { throw new Error('外部送信は許可されていません'); },
      ...(c.ocr ? { ocr: c.ocr } : {}),
    };
    actual[name] = summarizeBody(await analyzeScreen(input), notices);
  }
  await expectGolden(t, 'steps', actual, config);
});

// ---------------------------------------------------------------------------
// 版が違うときの許容比較（compareTolerant）の確認。保存した期待値に摂動を加えて、通る変化と落ちる変化を確かめる
// ---------------------------------------------------------------------------

// biome-ignore lint/suspicious/noExplicitAny: 期待値JSONの深い入れ子を、型を付けずに書き換えて確かめるため
type Loose = any;

test('compareTolerant: small encoding differences pass, decision changes fail', async () => {
  const load = async (name: string) => {
    const { generatedWith: _generatedWith, ...rest } = JSON.parse(await readFile(join(goldenDirectory(), name + '.json'), 'utf8')) as Record<string, Loose>;
    return rest;
  };
  const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
  const video = await load('synthetic-video');
  const steps = await load('steps');
  assert.deepStrictEqual(compareTolerant(clone(video), video), []);
  assert.deepStrictEqual(compareTolerant(clone(steps), steps), []);

  // 通る: 時刻が1フレーム、矩形の辺が1ブロック、クリック位置・スクロール量・ROIが少しずれる
  const near = clone(video);
  near.states[1].endUs += TOLERANCE.timeUs;
  near.transitions[0].startUs += TOLERANCE.timeUs;
  near.transitions[0].changed[0].x += BLOCK_DIFF.sizePx;
  near.transitions[0].changed[0].width -= BLOCK_DIFF.sizePx;
  near.transitions[0].changed[1].height += BLOCK_DIFF.sizePx;
  near.transitions[0].clickAt.x += 3;
  near.scrollFrames[0].scroll += SCROLL.rowStridePx;
  near.roi.width += ROI_DETECTION.fullFrameSizeSlackPx;
  near.cursorFramesUs[0] -= TOLERANCE.timeUs;
  assert.deepStrictEqual(compareTolerant(near, video), []);

  const nearSteps = clone(steps);
  const click = nearSteps['click on a labelled button and typed text'].steps[0];
  click.span.endUs += TOLERANCE.timeUs;
  click.target.box[0] += 0.015;
  nearSteps['click on a labelled button and typed text'].evidenceReasons[1][1] += TOLERANCE.timeUs;
  assert.deepStrictEqual(compareTolerant(nearSteps, steps), []);

  // 落ちる: 許容幅を超える、または判断に関わる構造が変わる
  const fails = (mutate: (v: Loose) => void, base: unknown, source: Loose, pattern: RegExp) => {
    const changed = clone(source);
    mutate(changed);
    const differences = compareTolerant(changed, base);
    assert.ok(differences.length > 0 && pattern.test(differences.join('\n')), '検出できませんでした: ' + pattern + ' / ' + differences.join('\n'));
  };
  fails((v) => { v.states[1].endUs += 2 * TOLERANCE.timeUs; }, video, video, /states\[1\]\.endUs/);
  fails((v) => { v.transitions[0].changed[0].x += 2 * BLOCK_DIFF.sizePx; }, video, video, /changed\[0\]\.left/);
  fails((v) => { v.transitions[0].clickAt.y += MERGE.settleSamePointPx + 1; }, video, video, /clickAt\.y/);
  fails((v) => { v.transitions[0].typing = true; }, video, video, /typing/);
  fails((v) => { v.transitions.pop(); }, video, video, /transitions: 要素数/);
  fails((v) => { v.capture = 'camera'; }, video, video, /capture/);
  fails((v) => { v.roi.x += ROI_DETECTION.fullFrameSizeSlackPx + 1; }, video, video, /roi\.left/);
  const name = 'click on a labelled button and typed text';
  fails((v) => { v[name].steps[0].action = 'fill'; }, steps, steps, /action/);
  fails((v) => { v[name].steps.pop(); }, steps, steps, /steps: 要素数/);
  fails((v) => { v[name].steps[0].target.name = 'Cancel'; }, steps, steps, /target\.name/);
  fails((v) => { v[name].steps[1].value.text = 'World'; }, steps, steps, /value\.text/);
  fails((v) => { v[name].steps[0].source = '未確認'; }, steps, steps, /source/);
  fails((v) => { v[name].steps[0].expect[0].target.text = 'Failed'; }, steps, steps, /expect/);
  fails((v) => { v[name].notices.push('追加'); }, steps, steps, /notices: 要素数/);
  fails((v) => { v[name].steps[0].target.box[1] += 0.1; }, steps, steps, /box\.top/);
});
