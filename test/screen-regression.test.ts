/**
 * 画面録画の解析（src/screen.ts と src/steps.ts）の回帰試験。
 *
 * 決定的な合成入力（手で組んだフレーム列と、test/screen-fixtures/synthetic.ts の合成映像＋注入したOCR）に対する出力
 * （状態・遷移の境界、クリック位置、入力・スクロールの判定、推定したステップの操作・対象・値）を、
 * test/screen-fixtures/golden/*.json に保存した期待値と完全に比較する。
 * しきい値などの調整で出力が変わると、ここが差分つきで失敗する。意図した変更なら、差分を確かめたうえで
 * `UPDATE_GOLDEN=1 node --test dist/test/screen-regression.test.js` で期待値を作り直す。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspectMedia } from '../src/media.js';
import { detectRoi, guessCapture, sampleScreen, segmentScreen, type Box, type ScreenFrame } from '../src/screen.js';
import { analyzeScreen, type OcrLine, type ScreenAnalysisInput } from '../src/steps.js';
import { Redactor } from '../src/redact.js';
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

/** 期待値と一致することを確かめる。UPDATE_GOLDEN=1 のときは期待値を書き換える。 */
async function expectGolden(name: string, actual: unknown) {
  const path = join(goldenDirectory(), name + '.json');
  const value = JSON.parse(JSON.stringify(actual)) as unknown;
  if (process.env.UPDATE_GOLDEN === '1') {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(value, null, 2) + '\n');
    return;
  }
  const expected = JSON.parse(await readFile(path, 'utf8')) as unknown;
  assert.deepStrictEqual(value, expected, name + ': 出力が期待値（' + path + '）と違います。意図した変更なら UPDATE_GOLDEN=1 で作り直してください。');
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

test('golden: segmentScreen on hand-built frame sequences', async () => {
  const actual = Object.fromEntries(Object.entries(cases).map(([name, c]) => [name, summarize(segmentScreen(c.frames, c.options))]));
  await expectGolden('segmentation', actual);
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
  await expectGolden('synthetic-video', {
    roi,
    capture: await guessCapture(config, video, info),
    cameraCapture: await guessCapture(config, camera, await inspectMedia(config, camera)),
    size: { width: sample.width, height: sample.height },
    cursorFramesUs: sample.frames.filter((f) => f.cursor).map((f) => f.timeUs),
    scrollFrames: sample.frames.filter((f) => f.scroll !== null).map((f) => ({ timeUs: f.timeUs, scroll: f.scroll })),
    ...summarize({ states: sample.states, transitions: sample.transitions }),
  });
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
  await expectGolden('steps', actual);
});
