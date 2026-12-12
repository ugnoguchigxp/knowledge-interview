/** 時刻とフレームの変換、場面の配置、キーフレームの補間（純粋関数）。担当: domain */
import type { PresentationBody, Rect, RectKeyframe, Timeline } from './contracts.js';

const million = 1_000_000n;

function checkFps(fps: number): bigint {
  if (!Number.isInteger(fps) || fps <= 0) throw new RangeError('fps は正の整数で指定してください。');
  return BigInt(fps);
}

/** 0 に向かわず負の無限大へ丸める整数除法。 */
function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return (a % b !== 0n && (a < 0n) !== (b < 0n)) ? q - 1n : q;
}

/** マイクロ秒 → フレーム番号（切り捨て、BigIntで計算）。 */
export function usToFrame(us: number, fps: number): number {
  const rate = checkFps(fps);
  return Number(floorDiv(BigInt(Math.trunc(us)) * rate, million));
}

/** フレーム番号 → そのフレームの開始時刻（マイクロ秒、切り上げ）。 */
export function frameToUs(frame: number, fps: number): number {
  const rate = checkFps(fps);
  return Number(-floorDiv(-BigInt(Math.trunc(frame)) * million, rate));
}

/** マイクロ秒 → フレーム数（切り上げ）。場面の尺をフレーム境界へ揃えるのに使う。 */
function usToFrameCeil(us: number, fps: number): number {
  const rate = checkFps(fps);
  return Number(-floorDiv(-BigInt(Math.trunc(us)) * rate, million));
}

/** 章・場面を先頭から順に、フレーム境界に揃えて並べる。 */
export function buildTimeline(body: PresentationBody): Timeline {
  const fps = body.settings.fps;
  const timeline: Timeline = { fps, totalUs: 0, frames: 0, chapters: [], scenes: [] };
  let cursor = 0;
  for (const chapter of body.chapters) {
    const chapterStart = cursor;
    for (const scene of chapter.scenes) {
      const end = cursor + Math.max(1, usToFrameCeil(scene.durationUs, fps));
      timeline.scenes.push({ sceneId: scene.id, chapterId: chapter.id, startUs: frameToUs(cursor, fps), endUs: frameToUs(end, fps) });
      cursor = end;
    }
    timeline.chapters.push({ id: chapter.id, title: chapter.title, startUs: frameToUs(chapterStart, fps), endUs: frameToUs(cursor, fps) });
  }
  timeline.frames = cursor;
  timeline.totalUs = frameToUs(cursor, fps);
  return timeline;
}

/** キーフレームを線形補間した矩形。範囲外は端の値。atUs の昇順でなくても並べ替えて扱う。 */
export function interpolateRect(keyframes: readonly RectKeyframe[], atUs: number): Rect {
  if (!keyframes.length) return [0, 0, 1, 1];
  const sorted = [...keyframes].sort((a, b) => a.atUs - b.atUs);
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  if (atUs <= first.atUs) return [...first.value];
  if (atUs >= last.atUs) return [...last.value];
  for (let index = 1; index < sorted.length; index++) {
    const next = sorted[index]!;
    if (atUs > next.atUs) continue;
    const previous = sorted[index - 1]!;
    if (next.atUs === atUs) return [...next.value];
    const ratio = (atUs - previous.atUs) / (next.atUs - previous.atUs);
    const mix = (i: 0 | 1 | 2 | 3) => previous.value[i] + (next.value[i] - previous.value[i]) * ratio;
    return [mix(0), mix(1), mix(2), mix(3)];
  }
  return [...last.value];
}
