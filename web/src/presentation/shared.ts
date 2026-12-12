import type { overlayKinds, transitions } from '../../../src/presentation/contracts.js';
import type { PresentationItem, PresentationOp, Rect, RenderJob, RenderQuality, Visual } from '../presentation-client.js';

export const statusLabel = { draft: '下書き', approved: '承認済み', needs_review: '要再確認' } as const;
export const statusClass = (status: PresentationItem['status']) => status === 'approved' ? 'good' : status === 'needs_review' ? 'warn' : '';
export const renderStateLabel: Record<RenderJob['state'], string> = {
  queued: '待機中', running: '描画中', succeeded: '完了', failed: '失敗', cancelled: 'キャンセル済み',
};
export const overlayLabel: Record<(typeof overlayKinds)[number], string> = {
  box: '枠', arrow: '矢印', callout: '吹き出し', mask: '塗りつぶし', blur: 'ぼかし',
};
export const transitionLabel: Record<(typeof transitions)[number], string> = { cut: 'カット', fade: 'フェード', slide: 'スライド' };
export const visualLabel: Record<Visual['kind'], string> = { clip: '動画クリップ', still: '静止画（証拠）', slide: 'スライド', title: 'タイトル' };
export const qualityLabel: Record<RenderQuality, string> = { draft: '低（確認用）', standard: '標準', high: '高' };
export const checkLabel = { people: '人物の映り込みを確認した', mask: 'マスク・ぼかしを確認した' } as const;

/** exec: 版を変える操作・時間のかかる操作を1つずつ実行する（実行中は他の操作を止める）。 */
export type Exec = <T>(task: () => Promise<T>, done?: string) => Promise<T | undefined>;
export type Apply = (ops: PresentationOp[], done: string) => Promise<PresentationItem | undefined>;
export const percent = (value: number) => String(Math.round(value * 1000) / 10);
export const problemLines = (message: string) => message.split(/\n|；|;/u).map((line) => line.trim()).filter(Boolean);

export function sameJson(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export const boxStyle = (rect: Rect) => ({
  left: rect[0] * 100 + '%', top: rect[1] * 100 + '%', width: rect[2] * 100 + '%', height: rect[3] * 100 + '%',
});
