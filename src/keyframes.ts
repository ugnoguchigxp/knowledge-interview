import type { KeyframeCause } from './contracts.js';
import {
  KEYFRAME_DEDUPE, KEYFRAME_EVENT, KEYFRAME_LIMITS, KEYFRAME_SETTLE,
} from './keyframe-tuning.js';
import type { FrameSample } from './media.js';

export type KeyframeCandidate = {
  pts: string;
  timeBase: string;
  timeUs: number;
  cause: KeyframeCause;
  textness: number;
  dhash: string;
  appearances: number[];
};

export type KeyframeSelection = {
  keyframes: KeyframeCandidate[];
  /** 区間の外に残す既存の場面画像（existing の添字）が、区間の中で再び映った時刻。 */
  reappearances: { existingIndex: number; timeUs: number }[];
  notices: string[];
};

export type KeyframeOptions = {
  /** 代表画像の重複排除・枚数制限の前に、検出した各変化を記録する。 */
  onChange?: (frame: FrameSample, cause: KeyframeCause) => void;
  durationUs: number;
  perMinute: number;
  max: number;
  /** 指定すると、この区間の内側だけで選ぶ。 */
  section?: { startUs: number; endUs: number } | null;
  /** 区間の外に残す場面画像。dHash だけで重複を除く。 */
  existing?: { timeUs: number; dhash?: string }[];
  /** 人が外した画像の時刻。前後0.5秒のフレームは選ばない。 */
  exclusions?: { timeUs: number }[];
};

const ZERO_HASH = '0'.repeat(16);
const SECOND_US = 1_000_000;
const MINUTE_US = 60 * SECOND_US;
const NIBBLE_BITS = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

/** ceil(分×1分あたりの枚数)。最小20枚、最大 max 枚。 */
export function keyframeLimit(durationUs: number, perMinute: number, max: number): number {
  const wanted = Math.ceil(durationUs / MINUTE_US * perMinute - 1e-9);
  return Math.max(0, Math.min(max, Math.max(KEYFRAME_LIMITS.minimum, wanted)));
}

/** 16進16文字のハッシュ同士のビット差。 */
export function hamming(a: string, b: string): number {
  let bits = 0;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) {
    const x = Number.parseInt(a[i] ?? '0', 16) ^ Number.parseInt(b[i] ?? '0', 16);
    bits += NIBBLE_BITS[(Number.isNaN(x) ? 15 : x) & 15];
  }
  return bits;
}

/** 96×54の2枚の画素の、24区画（4列×6行、24×9px）ごとの平均差分（0〜1）。 */
export function tileDifferences(a: Uint8Array, b: Uint8Array, width = 96, height = 54): number[] {
  const columns = 4;
  const rows = 6;
  const tileW = width / columns;
  const tileH = height / rows;
  const sums = Array<number>(columns * rows).fill(0);
  for (let y = 0; y < height; y++) {
    const row = Math.min(rows - 1, Math.floor(y / tileH)) * columns;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      sums[row + Math.min(columns - 1, Math.floor(x / tileW))] += Math.abs(a[i] - b[i]);
    }
  }
  return sums.map((sum) => sum / (tileW * tileH) / 255);
}

/** 2枚の画素の、区画ごとの平均差分の最大値（0〜1）。 */
export const directTileMax = (a: Uint8Array, b: Uint8Array): number => Math.max(...tileDifferences(a, b));

type Entry = {
  frame: FrameSample;
  cause: KeyframeCause;
  /** しきい値に対する変化の強さ（1以上、strengthCap まで）。順位付けに使う。 */
  strength: number;
  appearances: number[];
};

type Trigger = { cause: KeyframeCause; strength: number };

const textness = (frame: FrameSample) => frame.textness ?? 0;
const hashOf = (frame: FrameSample) => frame.dhash ?? ZERO_HASH;
const cap = (value: number) => Math.min(KEYFRAME_EVENT.strengthCap, Math.max(1, value));

/** 優先度（小さいほど先に外す）。補完 → 緩やかな変化 → それ以外の textness×強さの順。 */
function priority(entry: Entry): [number, number, number] {
  const tier = entry.cause === 'fallback' ? 0 : entry.cause === 'gradual' ? 1 : 2;
  return [tier, (textness(entry.frame) + KEYFRAME_LIMITS.rankTextnessFloor) * entry.strength, -entry.frame.timeUs];
}

function lowerPriority(a: Entry, b: Entry): boolean {
  const left = priority(a);
  const right = priority(b);
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return left[i] < right[i];
  return false;
}

export function selectKeyframes(frames: FrameSample[], options: KeyframeOptions): KeyframeSelection {
  const notices: string[] = [];
  const reappearances: { existingIndex: number; timeUs: number }[] = [];
  const existing = options.existing ?? [];
  const exclusions = options.exclusions ?? [];
  const section = options.section ?? null;
  const sorted = frames.slice().sort((a, b) => a.timeUs - b.timeUs);
  const inRange = (timeUs: number) => !section || (timeUs >= section.startUs && timeUs <= section.endUs);
  const excluded = (timeUs: number) => exclusions.some((e) =>
    Math.abs(e.timeUs - timeUs) <= KEYFRAME_LIMITS.exclusionRadiusSeconds * SECOND_US);
  const settleUs = KEYFRAME_SETTLE.windowSeconds * SECOND_US;
  const directLimit = KEYFRAME_EVENT.overlayTile * KEYFRAME_DEDUPE.directTileFraction;
  const entries: Entry[] = [];
  // 区画ごとの差分（直前のサンプルとの）。画素があれば24区画、なければ tileMax だけの1区画。
  const indexOf = new Map<FrameSample, number>();
  const tilesOf = new Map<FrameSample, number[]>();
  for (const [index, frame] of sorted.entries()) {
    indexOf.set(frame, index);
    const before = sorted[index - 1];
    tilesOf.set(frame, before?.pixels && frame.pixels ? tileDifferences(before.pixels, frame.pixels) : [frame.tileMax ?? 0]);
  }

  /** 選んだ全場面画像（と区間の外の既存）と同じか。同じなら、その場面画像に再登場の時刻を足す。 */
  const merge = (frame: FrameSample): boolean => {
    let best: Entry | null = null;
    let bestDistance = Infinity;
    for (const entry of entries) {
      const distance = hamming(hashOf(frame), hashOf(entry.frame));
      if (distance > KEYFRAME_DEDUPE.hamming || distance >= bestDistance) continue;
      if (frame.pixels && entry.frame.pixels && directTileMax(frame.pixels, entry.frame.pixels) >= directLimit) continue;
      best = entry;
      bestDistance = distance;
    }
    if (best) {
      const times = [best.frame.timeUs, ...best.appearances];
      const gap = KEYFRAME_DEDUPE.appearanceGapSeconds * SECOND_US;
      if (!times.some((t) => Math.abs(t - frame.timeUs) < gap)) {
        best.appearances.push(frame.timeUs);
        best.appearances.sort((a, b) => a - b);
      }
      return true;
    }
    let existingIndex = -1;
    bestDistance = Infinity;
    for (const [index, item] of existing.entries()) {
      if (!item.dhash) continue;
      const distance = hamming(hashOf(frame), item.dhash);
      if (distance <= KEYFRAME_DEDUPE.hamming && distance < bestDistance) { existingIndex = index; bestDistance = distance; }
    }
    if (existingIndex < 0) return false;
    if (!reappearances.some((r) => r.existingIndex === existingIndex && Math.abs(r.timeUs - frame.timeUs) < KEYFRAME_DEDUPE.appearanceGapSeconds * SECOND_US)
      && Math.abs(existing[existingIndex].timeUs - frame.timeUs) >= KEYFRAME_DEDUPE.appearanceGapSeconds * SECOND_US) {
      reappearances.push({ existingIndex, timeUs: frame.timeUs });
    }
    return true;
  };

  const place = (frame: FrameSample, cause: KeyframeCause, strength: number) => {
    if (excluded(frame.timeUs)) return;
    if (merge(frame)) return;
    entries.push({ frame, cause, strength: cap(strength), appearances: [] });
  };

  const rangeFrames = sorted.filter((frame) => inRange(frame.timeUs));

  // 1. 変化イベント → 安定待ち → 重複除去
  let lastHash: string | null = null;
  let i = 0;
  while (i < rangeFrames.length) {
    const frame = rangeFrames[i];
    const trigger = i === 0 ? { cause: 'cut' as const, strength: 1 } : classify(frame, lastHash);
    if (!trigger) { i++; continue; }
    const { index, windowEnd, calm } = settle(rangeFrames, i, settleUs);
    const chosen = rangeFrames[index];
    options.onChange?.(chosen, trigger.cause);
    place(chosen, trigger.cause, trigger.strength);
    lastHash = hashOf(chosen);
    // 落ち着いて採れたときはその次から、落ち着かなかったときは窓の終わりまで読み飛ばす。
    i = (calm ? index : windowEnd) + 1;
  }

  // 2. 補完：20秒間に1枚もなければ、その区間で最も鮮明なフレームを採る
  if (rangeFrames.length) {
    const gap = KEYFRAME_LIMITS.fallbackGapSeconds * SECOND_US;
    const from = KEYFRAME_LIMITS.fallbackFromSeconds * SECOND_US;
    const startUs = section ? section.startUs : rangeFrames[0].timeUs;
    const endUs = section ? Math.min(section.endUs, options.durationUs) : Math.min(options.durationUs, rangeFrames[rangeFrames.length - 1].timeUs);
    let cursor = startUs;
    for (;;) {
      const anchors = [
        ...entries.flatMap((entry) => [entry.frame.timeUs, ...entry.appearances]),
        ...reappearances.map((r) => r.timeUs),
        ...existing.map((e) => e.timeUs),
      ].filter((t) => t > cursor);
      const next = anchors.length ? Math.min(...anchors) : Infinity;
      const limit = Math.min(next, endUs);
      if (limit - cursor <= gap) {
        if (next >= endUs) break;
        cursor = next;
        continue;
      }
      const span = rangeFrames.filter((frame) =>
        frame.timeUs > cursor + from && frame.timeUs <= cursor + gap && !excluded(frame.timeUs));
      if (!span.length) { cursor += gap; continue; }
      let best = span[0];
      for (const frame of span) if (frame.quality > best.quality) best = frame;
      place(best, 'fallback', 1);
      cursor = best.timeUs;
    }
  }

  // 3. 上限と密度
  const fixed = existing.map((e) => e.timeUs);
  const limit = keyframeLimit(options.durationUs, options.perMinute, options.max);
  const dropped = { fallback: 0, gradual: 0, other: 0 };
  const drop = (entry: Entry) => {
    entries.splice(entries.indexOf(entry), 1);
    dropped[entry.cause === 'fallback' ? 'fallback' : entry.cause === 'gradual' ? 'gradual' : 'other']++;
  };
  const density = KEYFRAME_LIMITS.maxPerMinute;
  for (;;) {
    const times = [...fixed, ...entries.map((entry) => entry.frame.timeUs)].sort((a, b) => a - b);
    let violated: number | null = null;
    for (let s = 0; s + density < times.length; s++) {
      if (times[s + density] - times[s] < MINUTE_US) { violated = times[s]; break; }
    }
    if (violated === null) break;
    const inside = entries.filter((entry) => entry.frame.timeUs >= violated && entry.frame.timeUs - violated < MINUTE_US);
    if (!inside.length) break;
    drop(inside.reduce((low, entry) => lowerPriority(entry, low) ? entry : low));
  }
  const budget = Math.max(0, limit - existing.length);
  while (entries.length > budget) {
    drop(entries.reduce((low, entry) => lowerPriority(entry, low) ? entry : low));
  }
  const total = dropped.fallback + dropped.gradual + dropped.other;
  if (dropped.fallback) {
    notices.push('場面画像の上限（長さに応じて最大' + limit + '枚、1分あたり' + density + '枚まで）のため、補完で採った画像'
      + dropped.fallback + '枚を外しました。長い素材では20秒ごとの補完が残らないことがあります。');
  }
  if (total - dropped.fallback) {
    notices.push('場面画像の上限のため、優先度の低い画像' + (total - dropped.fallback) + '枚を外しました。');
  }

  const keyframes = entries
    .sort((a, b) => a.frame.timeUs - b.frame.timeUs)
    .map((entry): KeyframeCandidate => ({
      pts: entry.frame.pts, timeBase: entry.frame.timeBase, timeUs: entry.frame.timeUs, cause: entry.cause,
      textness: textness(entry.frame), dhash: hashOf(entry.frame), appearances: entry.appearances.slice(),
    }));
  reappearances.sort((a, b) => a.timeUs - b.timeUs || a.existingIndex - b.existingIndex);
  return { keyframes, reappearances, notices };

  function classify(frame: FrameSample, previousHash: string | null): Trigger | null {
    const global = frame.global ?? 0;
    if (global >= KEYFRAME_EVENT.cutGlobal) return { cause: 'cut', strength: global / KEYFRAME_EVENT.cutGlobal };
    // 区画ごとに、直前の数サンプルでの変わり方（中央値）の数倍を超えた区画があれば部分変化とする。
    // 動き続ける区画（人物・カメラ）に隠れて、静かな区画での文字の入れ替わりを見逃さないため。
    const at = indexOf.get(frame) ?? 0;
    const current = tilesOf.get(frame) ?? [];
    let strength = 0;
    for (const [k, value] of current.entries()) {
      const recent: number[] = [];
      for (let j = Math.max(0, at - KEYFRAME_EVENT.overlayBaselineSamples); j < at; j++) {
        const earlier = tilesOf.get(sorted[j])?.[k];
        if (earlier !== undefined) recent.push(earlier);
      }
      recent.sort((a, b) => a - b);
      const baseline = recent.length ? recent[Math.floor(recent.length / 2)] : 0;
      const threshold = Math.max(KEYFRAME_EVENT.overlayTile, baseline * KEYFRAME_EVENT.overlayBaselineFactor);
      if (value >= threshold) strength = Math.max(strength, value / threshold);
    }
    if (strength > 0) return { cause: 'overlay', strength };
    if (previousHash !== null) {
      const distance = hamming(hashOf(frame), previousHash);
      if (distance >= KEYFRAME_EVENT.gradualHamming) return { cause: 'gradual', strength: distance / KEYFRAME_EVENT.gradualHamming };
    }
    return null;
  }
}

/**
 * 変化の後で、連続 calmSamples サンプルの区画差分が小さくなった最初のフレームの位置を返す。
 * 窓の中で落ち着かなければ、窓の中で quality×(textness+下駄) が最も高いフレームを返す。
 */
function settle(frames: FrameSample[], start: number, windowUs: number): { index: number; windowEnd: number; calm: boolean } {
  let windowEnd = start;
  while (windowEnd + 1 < frames.length && frames[windowEnd + 1].timeUs - frames[start].timeUs <= windowUs) windowEnd++;
  for (let k = start; k <= windowEnd; k++) {
    let calm = true;
    for (let n = 1; n <= KEYFRAME_SETTLE.calmSamples; n++) {
      const next = frames[k + n];
      if (next && (next.tileMax ?? 0) >= KEYFRAME_SETTLE.calmTile) { calm = false; break; }
    }
    if (calm) return { index: k, windowEnd, calm: true };
  }
  let best = start;
  let bestScore = -1;
  for (let k = start; k <= windowEnd; k++) {
    const score = frames[k].quality * (textness(frames[k]) + KEYFRAME_SETTLE.textnessFloor);
    if (score > bestScore) { best = k; bestScore = score; }
  }
  return { index: best, windowEnd, calm: false };
}
