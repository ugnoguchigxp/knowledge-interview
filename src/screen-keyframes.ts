/**
 * 画面録画の場面画像（docs/keyframe-vision-plan.md「場面画像の選定 › 画面録画」「保存」）。
 *
 * 新しい変化の検出器は作らない。segmentScreen が mergeTyping で統合した遷移を基準に、各遷移の後の安定状態の
 * 最後のフレーム（と最初の状態）を候補にする。スクロールだけの遷移と、入力の途中の状態は除く。
 * 重複除去は、縮小画像の知覚ハッシュではなく、解析フレーム（横960px）のブロック平均どうしの直接差分で行う。
 */
import { randomUUID } from 'node:crypto';
import { open, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Problem, type Config } from './config.js';
import type { Keyframe, MediaInfo, ScreenSettings } from './contracts.js';
import { containedPath, extractFrames, ffmpegBase, type FrameSample } from './media.js';
import { run } from './process.js';
import { displaySize, type Box, type ScreenFrame, type ScreenSample, type ScreenTransition } from './screen.js';
import { BLOCK_DIFF, IMAGE_COMMAND, MERGE } from './screen-tuning.js';
import type { StoredEvidence } from './store/types.js';

// ---------------------------------------------------------------------------
// 条件（画面録画の場面画像に固有のもの。解析フレームの判定値は screen-tuning.ts を使う）
// ---------------------------------------------------------------------------

const KEYFRAME = {
  /** 場面画像の上限の最小値（枚）。実写と同じ規則（計画書「上限と優先順位」）。 */
  minLimit: 20,
  /** 1分あたりの密度の上限（枚）。任意の60秒の窓に入る枚数の上限。 */
  maxPerMinute: 8,
  /** 人が外した場面画像の前後で、場面画像にしない範囲（us）。計画書「根拠の削除」の±0.5秒。 */
  exclusionRadiusUs: 500_000,
  /**
   * 入力の途中の状態とみなす、次の入力の遷移までの間隔の上限（us）。入力の合間に一息ついた状態は、まだ入力の途中。
   * mergeTyping が1件にまとめる間隔（MERGE.typingGapUs）の1.5倍。まとめきれなかった入力（間隔がやや長い）を拾う。
   */
  midTypingGapUs: MERGE.typingGapUs * 1.5,
  /**
   * 同じ画面とみなす: ブロック平均の差（輝度）の上限。これ以上違うブロックが1つでもあれば別の画面。
   * segmentScreen が変化とみなす値（BLOCK_DIFF.meanDelta = 5）より厳しくし、「同じ」の誤判定（取りこぼし）より
   * 「別」の誤判定（同じ画面を2枚残す）を選ぶ。16px角（256画素）の平均は、同じ画面の符号化の雑音では1に届かない。
   * 一方、文字ラベルが変わると、字の線の量が違うので平均が数〜十数変わる。
   */
  sameBlockDelta: 3,
  /** カーソルの跡として比較から除く範囲の余白（px）。カーソルの矢印は検出した矩形より少し外へはみ出す。 */
  cursorMarginPx: BLOCK_DIFF.sizePx,
  /** 文字の多さ: 隣り合うブロックの平均がこれ以上違えば「輪郭がある」（輝度）。 */
  textEdgeDelta: 6,
  /** 文字の多さ: 輪郭のあるブロック境界の割合がこの値で1（飽和）。 */
  textEdgeSaturation: 0.35,
  /** 優先順位: 変化の大きさ（解析フレームに占める変化面積）がこの割合で最大の重み。 */
  strengthFullArea: 0.25,
  /** 優先順位: 変化の大きさの重みの下限。 */
  strengthFloor: 0.1,
  /** 優先順位: 文字の多さに関わらず与える基礎点（0〜1）。平坦な画面だけの動画でも順序が崩れないようにする。 */
  textBase: 0.25,
} as const;

export const SCREEN_KEYFRAME_REASON = '場面転換（画面状態）';

export type ScreenKeyframeCandidate = {
  pts: string; timeBase: string; timeUs: number;
  /** 同じとみなした再登場の時刻（timeUs を含まない、昇順）。 */
  appearances: number[];
  /** 文字の多さ（0〜1）。 */
  textness: number;
};

// ---------------------------------------------------------------------------
// 候補の選定
// ---------------------------------------------------------------------------

type Raw = { frame: ScreenFrame; index: number; strength: number; priority: number };
type Group = { raw: Raw; appearances: number[]; inSection: boolean };

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

/** 文字の多さの代用値。ブロック平均が隣と違う（輪郭がある）境界の割合。ブロック平均しか持たないため画素の水平エッジ密度ではない。 */
function textnessOf(frame: ScreenFrame): number {
  const { thumb, grid } = frame;
  if (!thumb || !grid || thumb.length < grid * 2) return 0;
  const rows = Math.floor(thumb.length / grid);
  let edges = 0; let pairs = 0;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < grid; x++) {
      const here = thumb[y * grid + x]!;
      if (x + 1 < grid) { pairs++; if (Math.abs(here - thumb[y * grid + x + 1]!) >= KEYFRAME.textEdgeDelta) edges++; }
      if (y + 1 < rows) { pairs++; if (Math.abs(here - thumb[(y + 1) * grid + x]!) >= KEYFRAME.textEdgeDelta) edges++; }
    }
  }
  return pairs ? clamp01(edges / pairs / KEYFRAME.textEdgeSaturation) : 0;
}

/** カーソルの跡のブロック番号の集合。比較からこのブロックを除く。 */
function cursorBlocks(frames: ScreenFrame[], index: number): Set<number> {
  const frame = frames[index]!;
  const blocks = new Set<number>();
  const grid = frame.grid;
  if (!frame.thumb || !grid) return blocks;
  const rows = Math.floor(frame.thumb.length / grid);
  // 状態の最後のフレームでカーソルが動いたとは限らないので、直近にカーソルが検出されたフレームまで遡る
  let box: Box | null = null;
  for (let i = index; i >= 0 && !box; i--) box = frames[i]!.cursor;
  if (!box) return blocks;
  const size = BLOCK_DIFF.sizePx;
  const margin = KEYFRAME.cursorMarginPx;
  const x0 = Math.max(0, Math.floor((box.x - margin) / size)); const x1 = Math.min(grid - 1, Math.floor((box.x + box.width + margin) / size));
  const y0 = Math.max(0, Math.floor((box.y - margin) / size)); const y1 = Math.min(rows - 1, Math.floor((box.y + box.height + margin) / size));
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) blocks.add(y * grid + x);
  return blocks;
}

/**
 * 同じ画面か。ブロック平均の差が sameBlockDelta 以上のブロックが1つでもあれば別の画面。カーソルの跡は除く。
 *
 * 解析フレームの画素そのもの（960×540）は残っていない（4fpsで1時間なら7GB超になるため sampleScreen は保持しない）。
 * 残っているのは ScreenFrame.thumb、つまり16px角（256画素）のブロック平均（60×34）である。
 * 低解像度の知覚ハッシュ（9×8ブロックの大小比較など）とは違い、似た配置のフォームの区別に十分な精度がある:
 * - 比較は大小ではなく値の差で、60×34=2040ブロックのどれか1つでも3以上違えば別とする。
 *   ラベルや見出しの文字が変わると字の線の量が変わり、そのブロックの平均が数〜十数変わる。
 * - 判定の閾値は segmentScreen の変化判定（5）より厳しい。同じ画面の符号化の雑音は256画素の平均で1に届かない。
 * 残る限界: 変化したブロックの平均が3未満しか動かない差（線の量がほぼ同じ字への置き換えなど）は同じと判定する。
 * この場合は画素が必要で、thumb だけでは判別できない。誤って「別」にする方向の誤りは、同じ画面が2枚残るだけで安全側。
 */
function sameScreen(a: ScreenFrame, b: ScreenFrame, maskA: Set<number>, maskB: Set<number>): boolean {
  if (!a.thumb || !b.thumb || !a.grid || a.grid !== b.grid || a.thumb.length !== b.thumb.length) return false;
  for (let i = 0; i < a.thumb.length; i++) {
    if (maskA.has(i) || maskB.has(i)) continue;
    if (Math.abs(a.thumb[i]! - b.thumb[i]!) >= KEYFRAME.sameBlockDelta) return false;
  }
  return true;
}

const changedArea = (transition: ScreenTransition, sample: ScreenSample) =>
  transition.changed.reduce((sum, box) => sum + box.width * box.height, 0) / Math.max(1, sample.width * sample.height);

/**
 * 画面録画の場面画像の候補を選ぶ（純粋関数）。
 * 候補 = 最初の状態の最後のフレーム + スクロール以外の各遷移（mergeTyping 統合済み）の後の安定状態の最後のフレーム。
 * 入力の途中の状態は、次の遷移も入力で、その開始までの間隔が midTypingGapUs 以内のもの。
 */
export function screenKeyframes(sample: ScreenSample, options: {
  durationUs: number; perMinute: number; max: number;
  section?: { startUs: number; endUs: number } | null; exclusions?: { timeUs: number }[];
}): { keyframes: ScreenKeyframeCandidate[]; notices: string[] } {
  const notices: string[] = [];
  const indexOf = new Map(sample.frames.map((frame, i) => [frame.pts, i] as const));
  const stateAfter = (frame: ScreenFrame) => sample.states.find((state) => state.first === frame || state.first.pts === frame.pts);

  // --- 候補（時刻順） ---
  const raws: Raw[] = [];
  const add = (frame: ScreenFrame, strength: number) => {
    const index = indexOf.get(frame.pts) ?? -1;
    const textness = textnessOf(frame);
    raws.push({ frame, index, strength, priority: (KEYFRAME.textBase + (1 - KEYFRAME.textBase) * textness) * strength });
  };
  const initial = sample.states[0];
  if (initial) add(initial.last, 1);
  const { transitions } = sample;
  for (const [i, transition] of transitions.entries()) {
    if (transition.scroll) continue;
    const next = transitions[i + 1];
    if (transition.typing && next?.typing && !next.scroll && next.startUs - transition.endUs <= KEYFRAME.midTypingGapUs) continue;
    const state = stateAfter(transition.after);
    if (!state) continue;
    const strength = Math.min(1, Math.max(KEYFRAME.strengthFloor, changedArea(transition, sample) / KEYFRAME.strengthFullArea));
    add(state.last, strength);
  }
  raws.sort((a, b) => a.frame.timeUs - b.frame.timeUs);
  // 同じフレームが2つの遷移から候補になることはないが、念のため時刻の重複は除く
  const unique = raws.filter((raw, i) => i === 0 || raw.frame.pts !== raws[i - 1]!.frame.pts);

  // --- 重複除去: その動画ですでに採った全部の場面画像と比べる（区間の外の候補も照合の相手にする） ---
  const section = options.section ?? null;
  const inside = (timeUs: number) => !section || timeUs >= section.startUs && timeUs <= section.endUs;
  const groups: Group[] = [];
  const masks = new Map<Raw, Set<number>>();
  const maskOf = (raw: Raw) => {
    let mask = masks.get(raw);
    if (!mask) { mask = raw.index >= 0 ? cursorBlocks(sample.frames, raw.index) : new Set<number>(); masks.set(raw, mask); }
    return mask;
  };
  for (const raw of unique) {
    const same = groups.find((group) => sameScreen(group.raw.frame, raw.frame, maskOf(group.raw), maskOf(raw)));
    if (same) { same.appearances.push(raw.frame.timeUs); continue; }
    groups.push({ raw, appearances: [], inSection: inside(raw.frame.timeUs) });
  }
  let kept = groups.filter((group) => group.inSection);

  // --- 人が外した場面画像（出現の時刻のどれかが±0.5秒に入るものは作らない） ---
  const exclusions = options.exclusions ?? [];
  if (exclusions.length) {
    const before = kept.length;
    kept = kept.filter((group) => ![group.raw.frame.timeUs, ...group.appearances]
      .some((timeUs) => exclusions.some((exclusion) => Math.abs(exclusion.timeUs - timeUs) <= KEYFRAME.exclusionRadiusUs)));
    if (kept.length < before) notices.push('削除済みの場面画像と同じ時刻の画面 ' + (before - kept.length) + ' 件は、場面画像にしませんでした。');
  }

  // --- 上限と密度（優先度の低いものから外す） ---
  const spanUs = section ? Math.max(0, section.endUs - section.startUs) : options.durationUs;
  const limit = Math.min(options.max, Math.max(KEYFRAME.minLimit, Math.ceil(spanUs / 60_000_000 * options.perMinute)));
  const ranked = [...kept].sort((a, b) => b.raw.priority - a.raw.priority || a.raw.frame.timeUs - b.raw.frame.timeUs);
  const chosen: Group[] = [];
  let overLimit = 0; let overDensity = 0;
  const window = 60_000_000;
  for (const group of ranked) {
    if (chosen.length >= limit) { overLimit++; continue; }
    const times = [...chosen, group].map((entry) => entry.raw.frame.timeUs).sort((a, b) => a - b);
    const crowded = times.some((start, i) => {
      let count = 0;
      for (let k = i; k < times.length && times[k]! - start < window; k++) count++;
      return count > KEYFRAME.maxPerMinute;
    });
    if (crowded) { overDensity++; continue; }
    chosen.push(group);
  }
  if (overLimit) notices.push('場面画像が上限（' + limit + '枚）を超えたため、優先度の低い画面 ' + overLimit + ' 件を除きました。');
  if (overDensity) notices.push('場面画像が1分あたり' + KEYFRAME.maxPerMinute + '枚を超える区間があったため、優先度の低い画面 ' + overDensity + ' 件を除きました。');
  chosen.sort((a, b) => a.raw.frame.timeUs - b.raw.frame.timeUs);
  return {
    keyframes: chosen.map((group) => ({
      pts: group.raw.frame.pts, timeBase: group.raw.frame.timeBase, timeUs: group.raw.frame.timeUs,
      appearances: [...group.appearances].sort((a, b) => a - b), textness: Math.round(textnessOf(group.raw.frame) * 1000) / 1000,
    })),
    notices,
  };
}

// ---------------------------------------------------------------------------
// 切り出しと保存
// ---------------------------------------------------------------------------

/**
 * 画像を最新の秘密情報で塗りつぶす（その場で上書き）。保存してはならない画像には false を返す。
 * OCRを1回の呼び出しで済ませられるよう、新しい画像をまとめて渡す。結果は images と同じ順。
 */
export type ScreenImageMasker = (images: { path: string; timeUs: number }[]) => Promise<boolean[]>;

/** 1枚ずつ判定する関数を ScreenImageMasker にする（順に呼ぶ）。 */
export const maskEach = (each: (absolutePath: string, timeUs: number) => Promise<boolean>): ScreenImageMasker =>
  async (images) => {
    const result: boolean[] = [];
    for (const image of images) result.push(await each(image.path, image.timeUs));
    return result;
  };

const ffmpegImage = (config: Config, input: string, filter: string, output: string, signal: AbortSignal) =>
  run(config.ffmpeg, [...ffmpegBase, '-protocol_whitelist', 'file', '-i', input, '-vf', filter, '-frames:v', '1', '-update', '1', output],
    { signal, timeoutMs: IMAGE_COMMAND.timeoutMs });

/** PNGの幅と高さが一致するか（IHDRを読む）。共有範囲を変えた後の画像は使い回さない。 */
async function sameSize(path: string, size: { width: number; height: number }) {
  const handle = await open(path, 'r').catch(() => null);
  if (!handle) return false;
  try {
    const header = Buffer.alloc(24);
    const { bytesRead } = await handle.read(header, 0, 24, 0);
    return bytesRead === 24 && header.readUInt32BE(16) === size.width && header.readUInt32BE(20) === size.height;
  } finally { await handle.close(); }
}

/**
 * 候補のフレームを原本から切り出し、共有範囲で切り抜いて保存する。
 * - 同じPTSで同じ大きさの既存の image 証拠があれば、理由を問わず使い回す（新しい証拠は作らない）。
 *   使い回す画像も mask を通して、その場で塗り直す。
 * - 新しい画像は、保存する前に mask を通す。mask が false を返した画像は削除し、場面画像にしない。
 *   途中で失敗・中断しても、マスクしていない画像を残さない。
 * evidence は新しく作った分だけ。keyframes は使い回しを含む全部（cause は 'state'）。
 */
export async function extractScreenKeyframes(input: {
  config: Config; original: string; info: MediaInfo; roi: ScreenSettings['roi']; assetId: string;
  candidates: ScreenKeyframeCandidate[]; directory: string; prefix: string; existing: StoredEvidence[];
  mask: ScreenImageMasker; signal: AbortSignal;
}): Promise<{ evidence: StoredEvidence[]; keyframes: Keyframe[]; notices: string[] }> {
  const { config, original, info, roi, assetId, directory, prefix, existing, mask, signal } = input;
  const video = info.video;
  if (!video) throw new Problem(422, '映像トラックがありません。');
  const notices: string[] = [];
  const candidates = [...input.candidates].sort((a, b) => a.timeUs - b.timeUs);
  const size = roi ?? displaySize(video);
  const cropFilter = roi ? 'crop=' + roi.width + ':' + roi.height + ':' + roi.x + ':' + roi.y : 'null';
  const images = existing.filter((entry) => entry.kind === 'image' && entry.pts !== null && entry.parentId === null);

  const reused = new Map<ScreenKeyframeCandidate, StoredEvidence>();
  for (const candidate of candidates) {
    for (const found of images.filter((entry) => entry.pts === candidate.pts)) {
      if (await sameSize(containedPath(directory, found.path), size)) { reused.set(candidate, found); break; }
    }
  }
  const fresh = candidates.filter((candidate) => !reused.has(candidate));
  const temporary: string[] = [];
  const created: string[] = [];
  const evidence: StoredEvidence[] = [];
  const evidenceOf = new Map<ScreenKeyframeCandidate, StoredEvidence>(reused);
  let unreadable = 0; let rejected = 0;
  try {
    const rawPath = (i: number) => prefix + '-scene-raw-' + String(i).padStart(4, '0') + '.png';
    if (fresh.length) {
      const samples: FrameSample[] = fresh.map((candidate) => ({
        pts: candidate.pts, timeBase: candidate.timeBase, timeUs: candidate.timeUs, quality: 0, change: 0,
      }));
      temporary.push(...fresh.map((_, i) => rawPath(i)));
      await extractFrames(config, original, info, samples, join(directory, prefix + '-scene-raw-%04d.png'), signal);
    }
    const cropped: { candidate: ScreenKeyframeCandidate; file: string; target: string }[] = [];
    for (const [i, candidate] of fresh.entries()) {
      signal.throwIfAborted();
      const raw = containedPath(directory, rawPath(i));
      if (!(await stat(raw).catch(() => null))?.size) { unreadable++; continue; }
      const file = prefix + '-scene-' + String(i + 1).padStart(3, '0') + '.png';
      const target = containedPath(directory, file);
      // 切り出した直後からマスクが済むまでは「作った画像」として扱い、失敗したら必ず消す
      created.push(target);
      await ffmpegImage(config, raw, cropFilter, target, signal);
      cropped.push({ candidate, file, target });
    }
    signal.throwIfAborted();
    // 使い回す画像も、今の秘密情報で塗り直す（保存後に登録された秘密情報を反映する）。拒否されたら場面画像にしない。
    const kept = [...reused.entries()];
    const all = [...cropped.map(({ candidate, target }) => ({ path: target, timeUs: candidate.timeUs })),
      ...kept.map(([candidate, entry]) => ({ path: containedPath(directory, entry.path), timeUs: candidate.timeUs }))];
    const verdicts = all.length ? await mask(all) : [];
    if (verdicts.length !== all.length) throw new Problem(500, '場面画像のマスクの結果が画像の数と一致しません。');
    signal.throwIfAborted();
    for (const [index, [candidate]] of kept.entries()) {
      if (!verdicts[cropped.length + index]) { evidenceOf.delete(candidate); rejected++; }
    }
    for (const [index, { candidate, file, target }] of cropped.entries()) {
      if (!verdicts[index]) {
        await rm(target, { force: true });
        created.splice(created.indexOf(target), 1);
        rejected++;
        continue;
      }
      const record: StoredEvidence = {
        id: randomUUID(), assetId, kind: 'image', path: file, pts: candidate.pts, timeBase: candidate.timeBase,
        startUs: candidate.timeUs, endUs: null, reason: SCREEN_KEYFRAME_REASON, parentId: null, streamIndex: video.index,
      };
      evidence.push(record);
      evidenceOf.set(candidate, record);
    }
  } catch (error) {
    // マスクの済んでいない画像（と、済んだが証拠として返せなくなった画像）を残さない
    await Promise.all(created.map((path) => rm(path, { force: true }).catch(() => undefined)));
    throw error;
  } finally {
    await Promise.all(temporary.map((name) => rm(containedPath(directory, name), { force: true }).catch(() => undefined)));
  }
  if (unreadable) notices.push('原本フレームを取り出せなかった場面画像 ' + unreadable + ' 枚は保存しませんでした。');
  if (rejected) notices.push('秘密情報を塗りつぶして保存できなかった場面画像 ' + rejected + ' 枚は保存しませんでした。');
  const keyframes: Keyframe[] = candidates.flatMap((candidate) => {
    const record = evidenceOf.get(candidate);
    return record ? [{
      evidenceId: record.id, pts: candidate.pts, timeUs: candidate.timeUs, appearances: [...candidate.appearances],
      cause: 'state' as const, textness: candidate.textness,
    }] : [];
  });
  return { evidence, keyframes, notices };
}
