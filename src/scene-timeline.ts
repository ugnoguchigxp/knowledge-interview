import type { Evidence, SceneKind, Segment } from './contracts.js';

export const sceneLabels: Record<SceneKind, string> = {
  start: '冒頭', cut: '画面切替', state: '画面変化', typing: '入力後', scroll: 'スクロール後',
  overlay: '部分変化', gradual: '緩やかな変化',
};

export const lectureStates = { pending: '未確認', accepted: '確認済み', edited: '修正済み' };

export type SceneImage = Evidence & { scene: NonNullable<Evidence['scene']> };
export function isSceneImage<T extends Evidence>(entry: T): entry is T & SceneImage {
  return entry.kind === 'image' && !!entry.scene && !entry.parentId;
}

export type TimelineRow = { at: number; image: SceneImage; speech?: never } | { at: number; speech: Segment; image?: never };

/** 原本時刻で並べる。同時刻では画面を先に置き、無音時の画像や再登場も残す。 */
export function timelineRows(images: SceneImage[], segments: Segment[]): TimelineRow[] {
  return [
    ...images.map(image => ({ at: image.startUs, image })),
    ...segments.map(speech => ({ at: speech.startUs, speech })),
  ].sort((a, b) => a.at - b.at);
}
