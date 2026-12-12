/**
 * 解説動画の見た目の定義。数値は 1080p（高さ 1080px）を基準にし、compose.ts が高さに応じて拡縮する。
 * 色は白い文字に対してコントラスト比 4.5 以上になる濃さにそろえる。担当: render
 */
import type { Scene } from './contracts.js';

/** テーマの版。見た目を変えたら上げる（描画のキャッシュキーに含める）。 */
export const themeVersion = 1;

/** 基準にする高さ。 */
export const baseHeight = 1080;

/** 画面の端から文字を離す割合（セーフエリア）。 */
export const safeMargin = 0.05;

export const colors = {
  stage: '#05070d',
  slide: '#0b1220',
  text: '#ffffff',
  caption: 'rgba(0, 0, 0, 0.82)',
  glossary: 'rgba(255, 255, 255, 0.95)',
  glossaryText: '#101828',
  highlight: '#ffd60a',
  highlightText: '#111827',
  callout: '#ffffff',
  calloutText: '#101828',
  mask: '#000000',
  watermark: 'rgba(255, 255, 255, 0.26)',
  watermarkShadow: 'rgba(0, 0, 0, 0.35)',
} as const;

/** 文字の大きさ（px、1080p）。字幕 44 以上、注記 28 以上を保つ。 */
export const sizes = {
  caption: 46,
  captionLine: 1.5,
  note: 28,
  callout: 32,
  label: 30,
  glossary: 28,
  heading: 68,
  bullet: 44,
  title: 92,
  subtitle: 46,
  watermark: 120,
  blur: 44,
} as const;

/** 画面の配置（割合）。 */
export const layout = {
  captionSide: 0.08,
  captionBottom: 0.06,
  glossaryWidth: 0.3,
  glossaryTop: 0.06,
  pipWidth: 0.18,
  pipBottom: 0.24,
  transitionSeconds: 0.5,
} as const;

export type RoleStyle = { color: string; label: string };

const fallbackRole: RoleStyle = { color: '#475467', label: '' };
/** 知識の種類ごとの見せ方。安全=赤、注意=橙、判断基準=青。色は白い文字を載せる前提の濃い色。 */
const roles: Readonly<Record<string, RoleStyle>> = {
  安全: { color: '#b42318', label: '安全' },
  注意: { color: '#b54708', label: '注意' },
  判断基準: { color: '#175cd3', label: '判断基準' },
  手順: { color: '#067647', label: '手順' },
  トラブルシューティング: { color: '#5925dc', label: 'トラブル対応' },
  例外: { color: '#c11574', label: '例外' },
  設定値: { color: '#0e7090', label: '設定値' },
  構成部品: { color: '#344054', label: '構成部品' },
  経験: { color: '#6941c6', label: '経験' },
  品質: { color: '#4d7c0f', label: '品質' },
  感覚知: { color: '#be185d', label: '感覚知' },
  未解決質問: { color: '#475467', label: '未解決' },
  発話記録: { color: '#475467', label: '発話' },
};

export function roleStyle(role: Scene['role']): RoleStyle {
  return roles[role] ?? { ...fallbackRole, label: role };
}

/** 日本語フォントが渡されなかったときに使う、端末内のフォントだけの宣言（外部取得を避ける）。 */
export const localFontSources = [
  'Hiragino Sans W6', 'HiraginoSans-W6', 'Hiragino Kaku Gothic ProN W6', 'HiraginoKakuGothicProN-W6',
  'Hiragino Sans', 'Hiragino Kaku Gothic ProN',
  'Noto Sans CJK JP Bold', 'NotoSansCJKjp-Bold', 'Noto Sans CJK JP', 'Noto Sans JP',
  'Yu Gothic Bold', 'YuGothic-Bold', 'Yu Gothic', 'Meiryo', 'IPAexGothic', 'IPAPGothic',
] as const;
/** font が null のときの family 名。 */
export const fallbackFamily = 'KiLocalJapanese';
