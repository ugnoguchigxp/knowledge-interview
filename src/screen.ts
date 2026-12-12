/**
 * 画面録画の解析: 共有範囲、画面状態の検出、変化矩形、カーソル・スクロールの判定。
 * 担当: coder C
 */
import { Problem, type Config } from './config.js';
import type { CaptureKind, MediaInfo, ScreenSettings, VideoStream } from './contracts.js';
import { ffmpegBase, inputArgs, ticksToUs } from './media.js';
import { run } from './process.js';

/** 解析フレーム（共有範囲を切り出して縮小した画像）上のピクセル座標。 */
export type Box = { x: number; y: number; width: number; height: number };
export type ScreenFrame = {
  pts: string; timeBase: string; timeUs: number;
  /** 前のフレームから変化した領域（カーソルとみなした小領域は除く） */
  changed: Box[];
  /** 解析フレームに対する変化面積の割合（0〜1） */
  changeRatio: number;
  /** カーソルとみなした小領域 */
  cursor: Box | null;
  /** 縦方向の平行移動量（px）。正は下方向。スクロールでなければnull */
  scroll: number | null;
  /** changedと同じ順の、変化領域の4×4の平均輝度（周期的な変化の判定用。省略可） */
  signatures?: number[][];
  /** カーソルが直前までいた位置（カーソルのフレームのみ）。単独で現れた小領域がカーソルの初出かどうかの判定に使う。 */
  cursorFrom?: Box;
  /** 画面全体のブロック平均（粗い画面の指紋。実質的な変化が残ったかの比較用。省略可）と、その横のブロック数 */
  thumb?: Uint8Array; grid?: number;
};
export type ScreenState = { startUs: number; endUs: number; first: ScreenFrame; last: ScreenFrame };
export type ScreenTransition = {
  /** 前の安定状態の最後のフレームと、次の安定状態の最初のフレーム */
  before: ScreenFrame; after: ScreenFrame;
  startUs: number; endUs: number;
  changed: Box[];
  /** 変化の直前にカーソルが止まった位置（解析フレーム座標） */
  clickAt: { x: number; y: number } | null;
  /** 同じ矩形の中で文字が増えていく連続変化（入力） */
  typing: boolean;
  /** 画面全体の平行移動（スクロール） */
  scroll: boolean;
};
export type ScreenSample = {
  /** 解析フレームの大きさ */
  width: number; height: number;
  roi: ScreenSettings['roi'];
  frames: ScreenFrame[]; states: ScreenState[]; transitions: ScreenTransition[];
};

const even = (value: number) => Math.max(2, Math.floor(value / 2) * 2);

/** 回転を適用した表示上の大きさ。 */
export function displaySize(video: VideoStream) {
  return Math.abs(video.rotation) % 180 === 90 ? { width: video.height, height: video.width }
    : { width: video.width, height: video.height };
}

/** 黒帯などを除いた共有範囲の推定（FFmpeg cropdetect）。全体ならnull。 */
export async function detectRoi(config: Config, original: string, info: MediaInfo, signal?: AbortSignal): Promise<ScreenSettings['roi']> {
  const video = info.video;
  if (!video) return null;
  const full = displaySize(video);
  const seconds = info.durationUs / 1e6;
  const votes = new Map<string, { count: number; crop: number[] }>();
  let samples = 0;
  for (const fraction of [0.1, 0.3, 0.5, 0.7, 0.9]) {
    const { stderr } = await run(config.ffmpeg, [
      '-nostdin', '-hide_banner', '-loglevel', 'info', '-max_alloc', '268435456',
      '-ss', Math.max(0, seconds * fraction - 0.5).toFixed(3), ...inputArgs(original), '-map', '0:' + video.index,
      '-an', '-frames:v', '4', '-vf', 'cropdetect=limit=24:round=2:reset=0', '-f', 'null', '-',
    ], { signal, timeoutMs: 60_000 });
    const last = [...stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)].at(-1);
    if (!last) continue;
    samples++;
    const [w, h, x, y] = last.slice(1).map(Number);
    const crop = [x - x % 2, y - y % 2, w - w % 2, h - h % 2];
    const key = crop.join(':');
    votes.set(key, { count: (votes.get(key)?.count ?? 0) + 1, crop });
  }
  const area = (crop: number[]) => crop[2] * crop[3];
  const best = [...votes.values()].sort((a, b) => b.count - a.count || area(b.crop) - area(a.crop))[0];
  if (!best || samples >= 3 && best.count < 2) return null;
  const [x, y, width, height] = best.crop;
  if (width < 16 || height < 16 || width * height < full.width * full.height * 0.2) return null;
  if (x <= 2 && y <= 2 && width >= full.width - 4 && height >= full.height - 4) return null;
  return { x, y, width: Math.min(width, full.width - x), height: Math.min(height, full.height - y) };
}

/** 画面録画らしさの推定（静止部分の多さと輪郭密度）。 */
export async function guessCapture(config: Config, original: string, info: MediaInfo, signal?: AbortSignal): Promise<CaptureKind> {
  const video = info.video;
  if (!video) return 'camera';
  const display = displaySize(video);
  const width = 320;
  const height = even(Math.round(width * display.height / display.width));
  const size = width * height;
  const seconds = info.durationUs / 1e6;
  let still = 0; let stills = 0; let flat = 0; let strong = 0; let weak = 0; let images = 0;
  for (const fraction of [0.1, 0.25, 0.4, 0.55, 0.7, 0.85]) {
    const { stdout } = await run(config.ffmpeg, [
      ...ffmpegBase, '-ss', Math.max(0, seconds * fraction - 0.5).toFixed(3), ...inputArgs(original), '-map', '0:' + video.index,
      '-an', '-vf', 'fps=2,scale=' + width + ':' + height + ':flags=area,format=gray', '-frames:v', '3',
      '-c:v', 'rawvideo', '-f', 'rawvideo', 'pipe:1',
    ], { signal, timeoutMs: 60_000, outputLimit: 8 * 1024 * 1024 });
    for (let at = 0; at + size <= stdout.length; at += size) {
      const image = stdout.subarray(at, at + size);
      images++;
      for (let y = 0; y < height - 1; y++) {
        for (let x = 0; x < width - 1; x++) {
          const i = y * width + x;
          const gradient = Math.max(Math.abs(image[i] - image[i + 1]), Math.abs(image[i] - image[i + width]));
          if (gradient <= 2) flat++;
          else if (gradient > 48) strong++;
          else weak++;
        }
      }
      if (at >= size) {
        const previous = stdout.subarray(at - size, at);
        let same = 0;
        for (let i = 0; i < size; i++) if (Math.abs(image[i] - previous[i]) <= 2) same++;
        still += same / size;
        stills++;
      }
    }
  }
  if (!images) return 'camera';
  const flatRatio = flat / (images * (width - 1) * (height - 1));
  const edgeRatio = strong / Math.max(1, strong + weak);
  const score = 0.35 * (stills ? still / stills : flatRatio) + 0.35 * flatRatio + 0.3 * Math.min(1, edgeRatio / 0.5);
  return score >= 0.65 && flatRatio >= 0.5 ? 'screen' : 'camera';
}

// ---------------------------------------------------------------------------
// フレーム間の差分
// ---------------------------------------------------------------------------

const BLOCK = 16;
const BLOCK_DELTA = 5;
type Component = { box: Box; blocks: number };

/** 16px角のブロック平均。 */
function blockMeans(frame: Uint8Array, width: number, height: number, bw: number, out: Float32Array, counts: Uint16Array) {
  out.fill(0);
  for (let y = 0; y < height; y++) {
    const row = (y >> 4) * bw;
    const base = y * width;
    for (let bx = 0; bx < bw; bx++) {
      let sum = 0;
      const end = Math.min(width, (bx + 1) * BLOCK);
      for (let x = bx * BLOCK; x < end; x++) sum += frame[base + x];
      out[row + bx] += sum;
    }
  }
  for (let i = 0; i < out.length; i++) out[i] /= counts[i];
}

/** 変化したブロックを、間が1ブロック以内のものまで連結して矩形にする。 */
function components(mask: Uint8Array, bw: number, bh: number, width: number, height: number): Component[] {
  const seen = new Uint8Array(mask.length);
  const output: Component[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    const stack = [start];
    seen[start] = 1;
    let x0 = bw; let y0 = bh; let x1 = 0; let y1 = 0; let blocks = 0;
    while (stack.length) {
      const index = stack.pop()!;
      const bx = index % bw;
      const by = (index - bx) / bw;
      blocks++;
      x0 = Math.min(x0, bx); x1 = Math.max(x1, bx); y0 = Math.min(y0, by); y1 = Math.max(y1, by);
      for (let dy = -2; dy <= 2; dy++) {
        const ny = by + dy;
        if (ny < 0 || ny >= bh) continue;
        for (let dx = -2; dx <= 2; dx++) {
          const nx = bx + dx;
          if (nx < 0 || nx >= bw) continue;
          const next = ny * bw + nx;
          if (mask[next] && !seen[next]) { seen[next] = 1; stack.push(next); }
        }
      }
    }
    output.push({
      blocks, box: {
        x: x0 * BLOCK, y: y0 * BLOCK,
        width: Math.min(width, (x1 + 1) * BLOCK) - x0 * BLOCK, height: Math.min(height, (y1 + 1) * BLOCK) - y0 * BLOCK,
      },
    });
  }
  return output;
}

const centre = (box: Box) => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });
const cursorSized = (c: Component) => c.blocks <= 12 && c.box.width <= 112 && c.box.height <= 112;

/** 領域の横方向の輪郭量。カーソルは描かれている側のフレームで大きくなる。 */
function activity(frame: Uint8Array, width: number, box: Box) {
  let sum = 0;
  for (let y = box.y; y < box.y + box.height; y++) {
    for (let x = box.x; x < box.x + box.width - 1; x++) sum += Math.abs(frame[y * width + x] - frame[y * width + x + 1]);
  }
  return sum;
}

function signature(frame: Uint8Array, width: number, box: Box): number[] {
  const out: number[] = [];
  for (let cy = 0; cy < 4; cy++) {
    for (let cx = 0; cx < 4; cx++) {
      const xs = box.x + Math.floor(box.width * cx / 4); const xe = Math.max(xs + 1, box.x + Math.floor(box.width * (cx + 1) / 4));
      const ys = box.y + Math.floor(box.height * cy / 4); const ye = Math.max(ys + 1, box.y + Math.floor(box.height * (cy + 1) / 4));
      let sum = 0; let n = 0;
      for (let y = ys; y < ye; y++) for (let x = xs; x < xe; x++) { sum += frame[y * width + x]; n++; }
      out.push(Math.round(sum / n));
    }
  }
  return out;
}

/** 変化領域の縦方向のずれを、行の一致で推定する。±200px。合わなければnull。 */
function estimateShift(previous: Uint8Array, current: Uint8Array, width: number, height: number, box: Box): number | null {
  const step = Math.max(1, Math.ceil(box.width / 96));
  const columns: number[] = [];
  for (let x = box.x; x < box.x + box.width; x += step) columns.push(x);
  const rows: number[] = [];
  for (let y = box.y; y < box.y + box.height; y += 2) {
    let low = 255; let high = 0;
    for (const x of columns) { const v = current[y * width + x]; if (v < low) low = v; if (v > high) high = v; }
    if (high - low >= 40) rows.push(y);
  }
  if (rows.length < 6) return null;
  const matches = (shift: number) => {
    let ok = 0;
    for (const y of rows) {
      const source = y - shift;
      if (source < 0 || source >= height) continue;
      let delta = 0;
      for (const x of columns) delta += Math.abs(current[y * width + x] - previous[source * width + x]);
      if (delta / columns.length <= 6) ok++;
    }
    return ok;
  };
  const base = matches(0) / rows.length;
  let best = 0; let bestCount = 0;
  for (let shift = 1; shift <= 200; shift++) {
    for (const signed of [shift, -shift]) {
      const count = matches(signed);
      if (count > bestCount) { best = signed; bestCount = count; }
    }
  }
  const fraction = bestCount / rows.length;
  return best !== 0 && fraction >= 0.5 && base < 0.5 && fraction >= base + 0.25 ? best : null;
}

/** 画素の差が大きいところの外接矩形。キャレットの点滅やカーソルの正確な位置の判定に使う。 */
function strongBounds(previous: Uint8Array, current: Uint8Array, width: number, box: Box): (Box & { count: number }) | null {
  let x0 = Infinity; let y0 = Infinity; let x1 = -1; let y1 = -1; let count = 0;
  for (let y = box.y; y < box.y + box.height; y++) {
    for (let x = box.x; x < box.x + box.width; x++) {
      if (Math.abs(current[y * width + x] - previous[y * width + x]) < 40) continue;
      count++;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
  return count ? { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1, count } : null;
}

/** 細い縦線だけの変化（入力欄のキャレットの点滅）。操作ではない。 */
const caretLike = (previous: Uint8Array, current: Uint8Array, width: number, c: Component) => {
  const strong = c.blocks <= 4 ? strongBounds(previous, current, width, c.box) : null;
  return !!strong && strong.width <= 4 && strong.height >= 6;
};

/** カーソルの絵柄。最初に見つけた矢印の画素を覚え、以後の位置を探すのに使う。 */
type Glyph = { width: number; height: number; data: Uint8Array; dark: number };
type Tracked = { index: number; box: Box; glyph: Glyph };

function cutGlyph(frame: Uint8Array, width: number, box: Box): Glyph {
  const data = new Uint8Array(box.width * box.height);
  for (let y = 0; y < box.height; y++) for (let x = 0; x < box.width; x++) data[y * box.width + x] = frame[(box.y + y) * width + box.x + x];
  return { width: box.width, height: box.height, data, dark: data.reduce((n, v) => n + (v < 70 ? 1 : 0), 0) };
}

/**
 * 絵柄と画像の違い（0〜100）。画素の平均絶対差と、暗い画素（矢印の塗り）の位置の重なりの、良い方を使う。
 * 後者は、ボタンなど背景が違う場所でも矢印を見つけられる。
 */
function glyphError(frame: Uint8Array, width: number, glyph: Glyph, x: number, y: number): number {
  let sum = 0; let both = 0; let either = 0;
  for (let j = 0; j < glyph.height; j++) {
    const row = (y + j) * width + x;
    const base = j * glyph.width;
    for (let i = 0; i < glyph.width; i++) {
      const [a, b] = [frame[row + i], glyph.data[base + i]];
      sum += Math.abs(a - b);
      if (a < 70 || b < 70) { either++; if (a < 70 && b < 70) both++; }
    }
  }
  const mean = sum / (glyph.width * glyph.height);
  return glyph.dark >= 8 && either ? Math.min(mean, 100 * (1 - both / either)) : mean;
}

const GLYPH_LIMIT = 40;
const TRACK_LIMIT = 33;

/** 指定した範囲（周囲12pxを含む）から、絵柄に最も近い位置を探す。 */
function findGlyph(frame: Uint8Array, width: number, height: number, glyph: Glyph, areas: Box[], limit = GLYPH_LIMIT): Box | null {
  let best: { x: number; y: number; error: number } | null = null;
  for (const area of areas) {
    const x0 = Math.max(0, area.x - 12); const y0 = Math.max(0, area.y - 12);
    const x1 = Math.min(width - glyph.width, area.x + area.width + 12 - glyph.width);
    const y1 = Math.min(height - glyph.height, area.y + area.height + 12 - glyph.height);
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const error = glyphError(frame, width, glyph, x, y);
        if (error < (best?.error ?? Infinity)) best = { x, y, error };
      }
    }
  }
  return best && best.error <= limit ? { x: best.x, y: best.y, width: glyph.width, height: glyph.height } : null;
}

/** 輪郭のある（矢印らしい）絵柄か。 */
const hasInk = (glyph: Glyph) => {
  const mean = glyph.data.reduce((sum, v) => sum + v, 0) / glyph.data.length;
  return Math.sqrt(glyph.data.reduce((sum, v) => sum + (v - mean) ** 2, 0) / glyph.data.length) > 25;
};

/** 2つの絵柄で、背景（中央値）と大きく違う画素（輪郭・塗り）の位置がどれだけ重なるか（0〜1）。 */
function inkOverlap(a: Glyph, b: Glyph): number {
  const ink = (g: Glyph) => {
    const sorted = [...g.data].sort((x, y) => x - y);
    const background = sorted[sorted.length >> 1];
    return g.data.map((v) => (Math.abs(v - background) > 70 ? 1 : 0));
  };
  const [x, y] = [ink(a), ink(b)];
  let both = 0; let either = 0;
  for (let i = 0; i < x.length; i++) { both += x[i] & y[i]; either += x[i] | y[i]; }
  return either ? both / either : 0;
}

/**
 * 1枚のフレームを前のフレームと比べる。
 * カーソルは、最初に見つけた矢印の絵柄を以後のフレームで探して追う（変化領域のうち、カーソルの前後の位置にあたる小領域は変化に数えない）。
 * 最初の1回だけは、輪郭が増える小領域と減る小領域が同じ大きさ・同じ絵柄の組になっていることから見つける。
 * 大きな変化がずれで説明できるスクロールも区別する。キャレットの点滅は変化に数えない。
 */
function compare(
  previous: Uint8Array, current: Uint8Array, previousMeans: Float32Array, means: Float32Array,
  layout: { width: number; height: number; bw: number; bh: number }, index: number, tracked: { value: Tracked | null },
): Pick<ScreenFrame, 'changed' | 'changeRatio' | 'cursor' | 'scroll' | 'signatures' | 'cursorFrom'> {
  const { width, height, bw, bh } = layout;
  const mask = new Uint8Array(bw * bh);
  let any = false;
  for (let i = 0; i < mask.length; i++) {
    if (Math.abs(means[i] - previousMeans[i]) >= BLOCK_DELTA) { mask[i] = 1; any = true; }
  }
  // 平均がほとんど変わらなくても、文字の形が変わった（0が2になる）ブロックは変化とする。
  const strong = new Uint16Array(bw * bh);
  for (let y = 0; y < height; y++) {
    const row = (y >> 4) * bw;
    const base = y * width;
    for (let x = 0; x < width; x++) {
      const d = current[base + x] - previous[base + x];
      if (d >= 56 || d <= -56) strong[row + (x >> 4)]++;
    }
  }
  for (let i = 0; i < mask.length; i++) if (!mask[i] && strong[i] >= 12) { mask[i] = 1; any = true; }
  const none = { changed: [], changeRatio: 0, cursor: null, scroll: null };
  if (!any) return none;
  let found = components(mask, bw, bh, width, height).filter((c) => !caretLike(previous, current, width, c));
  if (!found.length) return none;

  let cursor: Box | null = null;
  let cursorFrom: Box | undefined;
  const small = found.filter(cursorSized);
  const at = tracked.value;
  if (at) {
    // 似方が弱い一致（実サイトでは点滅する丸い印や文字の一部が 37〜40 で一致した）は、直前の位置に跡（矢印が消えた変化）があるときだけ採る。
    // 止まったままのカーソルの外で起きた変化をカーソルと取り違えないため。
    const areas = small.length ? small.map((c) => c.box) : [];
    const now = findGlyph(current, width, height, at.glyph, areas, TRACK_LIMIT)
      ?? (found.some((c) => touches(c.box, at.box, 4)) ? findGlyph(current, width, height, at.glyph, areas) : null);
    if (now && (Math.abs(now.x - at.box.x) > 2 || Math.abs(now.y - at.box.y) > 2)) {
      cursor = now;
      cursorFrom = at.box;
    }
  }
  if (!cursor && small.length === 2) {
    // 最初の1回: 矢印が消える側と現れる側が、同じ大きさ・同じ絵柄になる。
    const gain = small.map((c) => activity(current, width, c.box) - activity(previous, width, c.box));
    if (gain[0] * gain[1] < 0 && Math.min(Math.abs(gain[0]), Math.abs(gain[1])) > 100) {
      const [now, was] = gain[0] > 0 ? [small[0].box, small[1].box] : [small[1].box, small[0].box];
      const [a, b] = [strongBounds(previous, current, width, now), strongBounds(previous, current, width, was)];
      const usable = (box: Box | null): box is Box & { count: number } => !!box && box.width >= 6 && box.height >= 8 && box.width <= 28 && box.height <= 28;
      // 一部しか差が出ない側もあるため、使える側のうち大きい方の絵柄を取り、もう一方の領域にも同じ絵柄があることを確かめる。
      const choices = [{ box: a, now: true }, { box: b, now: false }].filter((c): c is { box: Box & { count: number }; now: boolean } => usable(c.box))
        .sort((x, y) => y.box.width * y.box.height - x.box.width * x.box.height);
      if (choices.length) {
        const { box, now: fromNow } = choices[0];
        const glyph = cutGlyph(fromNow ? current : previous, width, box);
        const other = findGlyph(fromNow ? previous : current, width, height, glyph, [fromNow ? was : now]);
        const similar = !at || Math.abs(glyph.width - at.glyph.width) <= 0.4 * at.glyph.width && Math.abs(glyph.height - at.glyph.height) <= 0.4 * at.glyph.height;
        if (similar && other && hasInk(glyph) && inkOverlap(glyph, cutGlyph(fromNow ? previous : current, width, other)) >= 0.5) {
          cursor = fromNow ? box : other;
          cursorFrom = fromNow ? other : box;
          tracked.value = { index, box: cursor, glyph };
        }
      }
    }
  }
  if (cursor) {
    if (at && tracked.value === at) tracked.value = { ...at, index, box: cursor };
    // カーソルの前後の位置にあたる小さな領域は、操作ではない
    const near = [cursor, ...(cursorFrom ? [cursorFrom] : [])];
    found = found.filter((c) => !(cursorSized(c) && near.some((box) => touches(c.box, box, 12))));
    if (!found.length) return { changed: [], changeRatio: 0, cursor, scroll: null, ...(cursorFrom ? { cursorFrom } : {}) };
  }
  let scroll: number | null = null;
  const large = found.filter((c) => c.box.width * c.box.height >= width * height * 0.05 || c.box.height >= height * 0.3 && c.box.width >= 48);
  if (large.length) {
    const biggest = large.sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height)[0];
    const shift = estimateShift(previous, current, width, height, biggest.box);
    if (shift !== null && large.every((c) => c === biggest || estimateShift(previous, current, width, height, c.box) === shift)) scroll = shift;
  }
  return {
    changed: found.map((c) => c.box), changeRatio: found.reduce((sum, c) => sum + c.blocks, 0) / mask.length, cursor, scroll,
    ...(cursorFrom ? { cursorFrom } : {}), signatures: found.map((c) => signature(current, width, c.box)),
  };
}

/** 共有範囲を切り出して最大4fpsで取得し、変化矩形・カーソル・スクロール・状態・遷移を求める。 */
export async function sampleScreen(
  config: Config, original: string, info: MediaInfo, settings: ScreenSettings, signal?: AbortSignal,
  options: { fps?: number; width?: number } = {},
): Promise<ScreenSample> {
  const video = info.video;
  if (!video) throw new Problem(422, '映像トラックがありません。');
  const display = displaySize(video);
  const roi = settings.roi && settings.roi.x < display.width && settings.roi.y < display.height ? {
    x: settings.roi.x - settings.roi.x % 2, y: settings.roi.y - settings.roi.y % 2,
    width: 0, height: 0,
  } : null;
  if (roi) {
    roi.width = even(Math.min(settings.roi!.width, display.width - roi.x));
    roi.height = even(Math.min(settings.roi!.height, display.height - roi.y));
  }
  const source = roi ?? { x: 0, y: 0, ...display };
  const width = even(Math.min(options.width ?? 960, source.width));
  const height = even(Math.round(source.height * width / source.width));
  const fps = options.fps ?? 4;
  const frameSize = width * height;
  const layout = { width, height, bw: Math.ceil(width / BLOCK), bh: Math.ceil(height / BLOCK) };
  const counts = new Uint16Array(layout.bw * layout.bh);
  for (let by = 0; by < layout.bh; by++) {
    for (let bx = 0; bx < layout.bw; bx++) {
      counts[by * layout.bw + bx] = Math.min(BLOCK, width - bx * BLOCK) * Math.min(BLOCK, height - by * BLOCK);
    }
  }
  const frames: ScreenFrame[] = [];
  const stamps: { pts: string; timeBase: string }[] = [];
  let [current, previous] = [Buffer.allocUnsafe(frameSize), Buffer.allocUnsafe(frameSize)];
  let [means, previousMeans] = [new Float32Array(counts.length), new Float32Array(counts.length)];
  let filled = 0;
  let seen = 0;
  const tracked: { value: Tracked | null } = { value: null };
  let lineBuffer = '';
  let timeBase = video.timeBase;
  const select = "select='isnan(prev_selected_t)+gte(t-prev_selected_t," + (1 / fps).toFixed(4) + ")'";
  const filter = [select, ...(roi ? ['crop=' + roi.width + ':' + roi.height + ':' + roi.x + ':' + roi.y] : []),
    'scale=' + width + ':' + height + ':flags=area', 'format=gray', 'showinfo'].join(',');
  await run(config.ffmpeg, [
    '-nostdin', '-hide_banner', '-loglevel', 'info', '-max_alloc', '268435456', '-copyts', ...inputArgs(original),
    '-map', '0:' + video.index, '-an', '-vf', filter,
    '-fps_mode:v', 'passthrough', '-c:v', 'rawvideo', '-threads', '2', '-f', 'rawvideo', 'pipe:1',
  ], {
    signal, timeoutMs: 60 * 60_000,
    onStderr(chunk) {
      const lines = (lineBuffer + chunk).split(/[\r\n]/);
      lineBuffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.includes('showinfo')) continue;
        const base = line.match(/config in time_base: (\d+\/\d+)/);
        if (base) timeBase = base[1];
        const pts = line.match(/\bn:\s*\d+\s+pts:\s*(-?\d+)/);
        if (pts) stamps.push({ pts: pts[1], timeBase });
      }
    },
    onStdout(chunk) {
      let offset = 0;
      while (offset < chunk.length) {
        const length = Math.min(chunk.length - offset, frameSize - filled);
        chunk.copy(current, filled, offset, offset + length);
        filled += length;
        offset += length;
        if (filled < frameSize) continue;
        blockMeans(current, width, height, layout.bw, means, counts);
        frames.push({
          pts: '', timeBase: '', timeUs: 0,
          ...(seen === 0 ? { changed: [], changeRatio: 0, cursor: null, scroll: null }
            : compare(previous, current, previousMeans, means, layout, seen, tracked)),
          thumb: Uint8Array.from(means, (v) => Math.round(v)), grid: layout.bw,
        });
        seen++;
        [current, previous] = [previous, current];
        [means, previousMeans] = [previousMeans, means];
        filled = 0;
      }
    },
  });
  if (frames.length !== stamps.length) throw new Problem(422, '解析フレームと原本PTSの件数が一致しません。');
  const timed = frames.flatMap((frame, i) => {
    const timeUs = ticksToUs(stamps[i].pts, stamps[i].timeBase) - info.originUs;
    return timeUs >= 0 && timeUs <= info.durationUs ? [{ ...frame, ...stamps[i], timeUs }] : [];
  });
  return { width, height, roi: roi ?? null, frames: timed, ...segmentScreen(timed) };
}

// ---------------------------------------------------------------------------
// 状態と遷移
// ---------------------------------------------------------------------------

const unionBox = (boxes: Box[]): Box => {
  const x0 = Math.min(...boxes.map((b) => b.x)); const y0 = Math.min(...boxes.map((b) => b.y));
  const x1 = Math.max(...boxes.map((b) => b.x + b.width)); const y1 = Math.max(...boxes.map((b) => b.y + b.height));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
};
const touches = (a: Box, b: Box, gap = 0) => a.x <= b.x + b.width + gap && b.x <= a.x + a.width + gap
  && a.y <= b.y + b.height + gap && b.y <= a.y + a.height + gap;

/** 重なる矩形を1つにまとめる。 */
function mergeBoxes(boxes: Box[]): Box[] {
  const pending = boxes.map((b) => ({ ...b }));
  const output: Box[] = [];
  while (pending.length) {
    let box = pending.pop()!;
    for (let again = true; again;) {
      again = false;
      for (let i = pending.length - 1; i >= 0; i--) {
        if (touches(box, pending[i])) { box = unionBox([box, pending[i]]); pending.splice(i, 1); again = true; }
      }
    }
    output.push(box);
  }
  return output.sort((a, b) => a.y - b.y || a.x - b.x);
}

const distance = (a: number[], b: number[]) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;

/**
 * 同じ小さな位置で繰り返し起きる変化（読み込み表示、キャレットの点滅、時計）を、状態の境界から除く。
 * 同じ見た目に戻る（署名が繰り返す）ものだけを対象にし、文字が増えていく入力は除かない。
 */
function periodic(frames: ScreenFrame[]): { ignored: Set<string>; spots: { box: Box; startUs: number; endUs: number }[] } {
  type Cluster = { x: number; y: number; lastUs: number; members: { frame: number; box: number; signature?: number[] }[] };
  const clusters: Cluster[] = [];
  frames.forEach((frame, f) => frame.changed.forEach((box, b) => {
    if (box.width > 64 || box.height > 64) return;
    const at = centre(box);
    // 点滅・脈打つ印は間隔が不規則なことがある（数秒おき）。見た目が繰り返すかどうかで入力と区別する
    const found = clusters.find((c) => Math.abs(c.x - at.x) <= 10 && Math.abs(c.y - at.y) <= 10 && frame.timeUs - c.lastUs <= 3_000_000);
    const member = { frame: f, box: b, signature: frame.signatures?.[b] };
    if (found) { found.members.push(member); found.lastUs = frame.timeUs; }
    else clusters.push({ x: at.x, y: at.y, lastUs: frame.timeUs, members: [member] });
  }));
  const ignored = new Set<string>();
  const spots: { box: Box; startUs: number; endUs: number }[] = [];
  for (const { members } of clusters) {
    if (members.length < 4 || frames[members.at(-1)!.frame].timeUs - frames[members[0].frame].timeUs < 1_000_000) continue;
    const repeats = members.filter((m, i) => !m.signature || members.slice(0, i).some((o) => o.signature && distance(m.signature!, o.signature) < 10)).length;
    // 同じトグルを何度か押す操作は点滅ではない: 繰り返しが始まる前（1.5秒以内）に、カーソルが近くから動いてきてそこに止まったなら除かない
    // （近くからの移動の跡がない検出は、印をカーソルと取り違えたもの）
    const box = unionBox(members.map((m) => frames[m.frame].changed[m.box]));
    const startUs = frames[members[0].frame].timeUs;
    const pressed = frames.some((frame, i) => frame.cursor && frame.timeUs <= startUs && startUs - frame.timeUs <= 1_500_000
      && touches(frame.cursor, box, 8) && frames.slice(0, i).some((other) => other.cursor && frame.timeUs - other.timeUs <= 1_000_000
        && !touches(other.cursor, frame.cursor!, 4) && Math.hypot(other.cursor.x - frame.cursor!.x, other.cursor.y - frame.cursor!.y) <= 200));
    if (repeats >= members.length / 2 && !pressed) {
      for (const m of members) ignored.add(m.frame + ':' + m.box);
      spots.push({ box: unionBox(members.map((m) => frames[m.frame].changed[m.box])), startUs: frames[members[0].frame].timeUs, endUs: frames[members.at(-1)!.frame].timeUs });
    }
  }
  // 画面が変わって位置がずれた同じ印（回数が足りない短い区間）も、見た目と大きさが既知の印と同じなら除く
  const known = clusters.filter(({ members }) => members.some((m) => ignored.has(m.frame + ':' + m.box)))
    .flatMap(({ members }) => members.map((m) => ({ signature: m.signature, box: frames[m.frame].changed[m.box] })))
    .filter((k): k is { signature: number[]; box: Box } => !!k.signature);
  if (known.length) {
    for (const { members } of clusters) {
      if (members.length < 2 || members.some((m) => ignored.has(m.frame + ':' + m.box))) continue;
      const same = members.filter((m) => {
        const box = frames[m.frame].changed[m.box];
        // 位置がずれるとブロックの区切りに対する位置も変わるので、同じ場所での繰り返し（<10）より緩くする（実測 12〜23）
        return m.signature && known.some((k) => distance(m.signature!, k.signature) < 24
          && Math.abs(k.box.width - box.width) <= 16 && Math.abs(k.box.height - box.height) <= 16);
      }).length;
      if (same >= members.length / 2) {
        for (const m of members) ignored.add(m.frame + ':' + m.box);
        spots.push({ box: unionBox(members.map((m) => frames[m.frame].changed[m.box])), startUs: frames[members[0].frame].timeUs, endUs: frames[members.at(-1)!.frame].timeUs });
      }
    }
  }
  return { ignored, spots };
}

/**
 * 動き続ける領域（再生中の動画・広告・アニメーション）の変化を、状態の境界から除く。
 * 32px のマスごとに変化が続く区間を求め、2秒以上続く区間にあるマスを「動いている」とみなす。
 * 変化矩形の8割以上がその時点で動いているマスなら除く。画面の切り替えのように動画の外まで及ぶ変化は残る。
 * スクロール中のフレームは数えない（スクロールは操作として残す）。
 */
function animated(frames: ScreenFrame[]): Set<string> {
  const cell = 32;
  const minUs = 2_000_000;
  const cellsOf = (box: Box) => {
    const keys: string[] = [];
    for (let y = Math.floor(box.y / cell); y < Math.ceil((box.y + box.height) / cell); y++) {
      for (let x = Math.floor(box.x / cell); x < Math.ceil((box.x + box.width) / cell); x++) keys.push(x + ',' + y);
    }
    return keys;
  };
  // マスごとに、変化したフレームの番号を並べる
  const hits = new Map<string, number[]>();
  frames.forEach((frame, f) => {
    if (frame.scroll !== null) return;
    const seen = new Set(frame.changed.flatMap(cellsOf));
    for (const key of seen) {
      const list = hits.get(key);
      if (list) list.push(f); else hits.set(key, [f]);
    }
  });
  // 1秒までの途切れ（動画の静かな場面）は許して区間にまとめ、長い区間に入るフレームでそのマスを「動いている」とする
  const moving: Set<string>[] = frames.map(() => new Set());
  // 動き始めから1秒たったマス
  const settled: Set<string>[] = frames.map(() => new Set());
  for (const [key, list] of hits) {
    for (let start = 0; start < list.length;) {
      let end = start;
      while (end + 1 < list.length && frames[list[end + 1]!]!.timeUs - frames[list[end]!]!.timeUs <= 1_000_000) end++;
      const begin = frames[list[start]!]!.timeUs;
      if (frames[list[end]!]!.timeUs - begin >= minUs) {
        for (let f = list[start]!; f <= list[end]!; f++) {
          moving[f]!.add(key);
          if (frames[f]!.timeUs - begin >= 1_000_000) settled[f]!.add(key);
        }
      }
      start = end + 1;
    }
  }
  const ignored = new Set<string>();
  frames.forEach((frame, f) => {
    const cells = moving[f]!;
    if (frame.scroll !== null || !cells.size) return;
    // 動いているマスのつながりごとの外接矩形（動画の枠）。枠の中で一部だけ変わったフレームもまとめて除く
    const areas: Box[] = [];
    const left = new Set(cells);
    for (const seed of cells) {
      if (!left.delete(seed)) continue;
      const queue = [seed];
      let established = false;
      let [x0, y0] = seed.split(',').map(Number) as [number, number];
      let x1 = x0, y1 = y0;
      while (queue.length) {
        const key = queue.pop()!;
        if (settled[f]!.has(key)) established = true;
        const [cx, cy] = key.split(',').map(Number) as [number, number];
        x0 = Math.min(x0, cx); y0 = Math.min(y0, cy); x1 = Math.max(x1, cx); y1 = Math.max(y1, cy);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const key = (cx + dx) + ',' + (cy + dy);
          if (left.delete(key)) queue.push(key);
        }
      }
      // 1〜2マスの小さな点滅は periodic が扱う。ここでは動画ほどの大きさで、動き始めから1秒たったものだけを対象にする
      // （直前のホバーやクリックの変化が、同じ場所で始まった動きに吸収されないように）
      if (established && (x1 - x0 + 1) * (y1 - y0 + 1) >= 6) areas.push({ x: x0 * cell, y: y0 * cell, width: (x1 - x0 + 1) * cell, height: (y1 - y0 + 1) * cell });
    }
    if (!areas.length) return;
    frame.changed.forEach((box, b) => {
      const keys = cellsOf(box);
      const inside = keys.filter((key) => {
        const [cx, cy] = key.split(',').map(Number) as [number, number];
        return areas.some((area) => cx * cell >= area.x && cx * cell < area.x + area.width && cy * cell >= area.y && cy * cell < area.y + area.height);
      }).length;
      // 直前（1.5秒以内）にカーソルが止まった近くの変化は、動画の上のメニューやボタンを押した結果かもしれないので残す
      // （動画そのものほど大きな変化は対象外）
      const pointed = box.width <= 320 && box.height <= 240
        && frames.slice(0, f + 1).some((other) => other.cursor && frame.timeUs - other.timeUs <= 1_500_000 && touches(other.cursor, box, 32));
      if (keys.length && inside >= 0.8 * keys.length && !pointed) ignored.add(f + ':' + b);
    });
  });
  return ignored;
}

/** 入力欄ほどの小さな矩形か（文字が増える変化の候補）。 */
const typingSized = (box: Box) => box.height <= 64 && box.width <= 640;

/**
 * 単独の小さな変化が、直後のカーソルの移動元と重なるなら、それはカーソルの初出（ページ読み込み直後の表示など）であり、
 * 操作ではない。
 */
function markAppearingCursors(frames: ScreenFrame[]): ScreenFrame[] {
  const output = frames.slice();
  for (let i = 1; i < frames.length; i++) {
    const [box] = frames[i].changed;
    if (frames[i].changed.length !== 1 || box.width > 48 || box.height > 48) continue;
    for (let j = i + 1; j < frames.length && frames[j].timeUs - frames[i].timeUs <= 1_500_000; j++) {
      const from = frames[j].cursorFrom;
      if (from && touches(box, from, 24)) {
        output[i] = { ...frames[i], changed: [], changeRatio: 0, cursor: box };
        break;
      }
      if (frames[j].changed.length) break;
    }
  }
  return output;
}

/** クリックの位置。カーソルの矢印の先は、外接矩形の左上にある。 */
const hotspot = (box: Box) => ({ x: box.x + Math.min(2, box.width / 2), y: box.y + Math.min(2, box.height / 2) });

/** フレーム列から安定状態と遷移を作る（純粋関数）。 */
export function segmentScreen(input: ScreenFrame[], options: { stableMs?: number } = {}): {
  states: ScreenState[]; transitions: ScreenTransition[];
} {
  const stableUs = (options.stableMs ?? 300) * 1000;
  const marked = markAppearingCursors(input);
  const { ignored, spots } = periodic(marked);
  // 点滅する印（丸い点など）をカーソルの絵柄と取り違えたものは、カーソルとみなさない
  // ただし、直前（1秒以内）に近くから動いてきたカーソルは本物（キャレットの点滅のそばの入力欄を押した等）なので残す
  const arrived = (index: number) => {
    const cursor = marked[index]!.cursor!;
    for (let i = index - 1; i >= 0 && marked[index]!.timeUs - marked[i]!.timeUs <= 1_000_000; i--) {
      const previous = marked[i]!.cursor;
      if (previous && !touches(previous, cursor, 4) && Math.hypot(previous.x - cursor.x, previous.y - cursor.y) <= 200) return true;
    }
    return false;
  };
  const frames = spots.length ? marked.map((frame, index) => frame.cursor && spots.some((spot) => frame.timeUs >= spot.startUs - 1_500_000
    && frame.timeUs <= spot.endUs + 1_500_000 && touches(frame.cursor!, spot.box, 4)) && !arrived(index) ? { ...frame, cursor: null } : frame) : marked;
  for (const key of animated(frames)) ignored.add(key);
  const effective = frames.map((frame, f) => frame.changed.filter((_, b) => !ignored.has(f + ':' + b)));
  const active = effective.map((boxes, i) => i > 0 && boxes.length > 0);
  const states: ScreenState[] = [];
  const spans: { first: number; last: number }[] = [];
  for (let first = 0; first < frames.length;) {
    let last = first;
    while (last + 1 < frames.length && !active[last + 1]) last++;
    const next = last + 1 < frames.length ? frames[last + 1].timeUs : null;
    if (next === null || next - frames[first].timeUs >= stableUs) {
      states.push({ startUs: frames[first].timeUs, endUs: next ?? frames[last].timeUs, first: frames[first], last: frames[last] });
      spans.push({ first, last });
    }
    first = last + 1;
  }
  const transitions: ScreenTransition[] = [];
  let floor = -1;
  for (let s = 0; s + 1 < states.length; s++) {
    const from = spans[s].last + 1;
    const to = spans[s + 1].first;
    const indexes = Array.from({ length: to - from + 1 }, (_, i) => from + i).filter((i) => active[i]);
    // 直前の遷移がすでに使ったカーソルの位置は使わない。カーソルが動かないまま続く操作（入力、ダイアログ内の操作）にクリック位置はない。
    let cursor: Box | null = null;
    for (let i = from; i > floor && frames[from].timeUs - frames[i].timeUs <= 8_000_000; i--) {
      if (frames[i].cursor) { cursor = frames[i].cursor; break; }
    }
    floor = from;
    // 押す前にカーソルが通った所の小さな変化（ホバーの強調）で遷移が始まった場合は、遷移の中で止まったカーソルを使う。
    // 大きな変化（画面の切り替え）より前に止まったものに限る。
    if (!cursor) {
      const large = (i: number) => effective[i]!.some((box) => box.width > 160 || box.height > 96);
      let stop = -1;
      for (let i = from; i <= to && !large(i); i++) if (frames[i]!.cursor) stop = i;
      if (stop >= 0 && Array.from({ length: to - stop }, (_, k) => stop + 1 + k).some(large)) { cursor = frames[stop]!.cursor; floor = stop; }
    }
    // 入力: 入力欄ほどの小さな変化が2回以上続き、ほかの変化（枠の強調など）はその入力を含む範囲に収まる。
    const small = indexes.filter((i) => typingSized(unionBox(effective[i])));
    const typed = small.length ? unionBox(small.flatMap((i) => effective[i])) : null;
    // 入力中はふつうマウスを動かさない。入力欄から離れた所でカーソルが動いた変化は、ホバーの戻りなど
    const area = indexes.length ? unionBox(indexes.flatMap((i) => effective[i]!)) : null;
    const moved = Array.from({ length: to - from + 1 }, (_, k) => frames[from + k]!.cursor).some((box) => box && area && !touches(box, area, 64));
    const typing = small.length >= 2 && !!typed && typingSized(typed) && !moved && indexes.every((i) => {
      const box = unionBox(effective[i]);
      return small.includes(i) || box.width <= 640 && box.height <= 160 && within(typed, box, 24);
    });
    transitions.push({
      before: states[s].last, after: states[s + 1].first,
      startUs: frames[from].timeUs, endUs: frames[to].timeUs,
      changed: mergeBoxes((typing ? small : indexes).flatMap((i) => effective[i])),
      clickAt: cursor ? hotspot(cursor) : null, typing,
      scroll: indexes.length > 0 && indexes.every((i) => frames[i].scroll !== null),
    });
  }
  return { states, transitions: mergeTyping(transitions) };
}

/** 外側の矩形（余白つき）に、内側の矩形がほぼ収まるか。 */
const within = (inner: Box, outer: Box, margin: number) => inner.x >= outer.x - margin && inner.y >= outer.y - margin
  && inner.x + inner.width <= outer.x + outer.width + margin && inner.y + inner.height <= outer.y + outer.height + margin;

/**
 * 小さな矩形の中で続く変化（1文字ごとの入力）を1件にまとめる。
 * 入力欄をクリックした見た目の変化（枠の強調など）の直後に、その枠の中で入力が始まる場合も1件にまとめる。
 */
function mergeTyping(transitions: ScreenTransition[]): ScreenTransition[] {
  const output: ScreenTransition[] = [];
  for (const next of transitions) {
    const last = output.at(-1);
    const a = last && last.changed.length ? unionBox(last.changed) : null;
    const b = next.changed.length ? unionBox(next.changed) : null;
    const gap = last ? next.startUs - last.endUs : Infinity;
    if (last && a && b && !last.scroll && !next.scroll && typingSized(a) && typingSized(b) && typingSized(unionBox([a, b])) &&
        gap <= 2_000_000 && b.x >= a.x - 32 && b.x <= a.x + a.width + 64 &&
        Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y) >= 0.5 * Math.min(a.height, b.height)) {
      output[output.length - 1] = {
        ...last, after: next.after, endUs: next.endUs, changed: [unionBox([a, b])], typing: true,
        clickAt: last.clickAt ?? next.clickAt,
      };
    } else if (last && a && b && !last.scroll && !next.scroll && !last.typing && a.width <= 640 && a.height <= 160 &&
        (next.typing || typingSized(b)) && gap <= 3_000_000 && within(b, a, 16)) {
      output[output.length - 1] = {
        ...last, after: next.after, endUs: next.endUs, changed: next.changed, typing: true,
        clickAt: last.clickAt ?? next.clickAt,
      };
    } else if (last && last.clickAt && next.clickAt && b && !last.scroll && !next.scroll && !next.typing && b.width <= 96 && b.height <= 96 &&
        gap <= 1_500_000 && Math.hypot(last.clickAt.x - next.clickAt.x, last.clickAt.y - next.clickAt.y) <= 24) {
      // 同じ位置のまま続く小さな変化（押したボタンの見た目の戻りなど）は、前の操作の一部
      output[output.length - 1] = { ...last, after: next.after, endUs: next.endUs };
    } else {
      output.push(next);
    }
  }
  return output;
}
