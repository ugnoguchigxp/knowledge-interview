/** 構成データから HyperFrames の Composition（index.html・CSS）を生成する。担当: render */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Problem } from '../config.js';
import type {
  Caption, ComposeInput, ComposeResult, Overlay, Rect, RectKeyframe, ResolvedMedia, Scene,
} from './contracts.js';
import {
  baseHeight, colors, fallbackFamily, layout, localFontSources, roleStyle, safeMargin, sizes, themeVersion,
} from './theme.js';

export { themeVersion };

const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/** 本文・属性値のHTMLエスケープ。構成データ由来の文字列は必ずこれを通す。 */
export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => escapes[c]!);

const num = (value: number, digits = 4) => String(Number(value.toFixed(digits)));
const secs = (us: number) => num(us / 1e6, 6);

/** 素材は Composition からの相対パスだけで参照する。http(s)、file:、絶対パス、上位への参照は受け付けない。 */
function mediaUrl(file: string): string {
  const unsafe = !file || /^[a-z][a-z0-9+.-]*:/i.test(file) || file.startsWith('/') || file.includes('\\') ||
    file.includes('//') || file.split('/').some((part) => part === '..' || part === '.' || part === '');
  if (unsafe) throw new Problem(422, '素材のファイル参照が不正です（Compositionからの相対パスだけ使えます）。');
  return file.split('/').map(encodeURIComponent).join('/');
}

const videoExtension = /\.(mp4|m4v|mov|webm|mkv)$/i;

/** 時刻%を整え、先頭と末尾を 0% / 100% に補う。同じ位置が続いたら後のものを採る。 */
function keyframePercents<T>(frames: readonly { atUs: number; value: T }[], durationUs: number) {
  const sorted = [...frames].sort((a, b) => a.atUs - b.atUs).map((frame) => ({
    percent: Math.min(100, Math.max(0, (frame.atUs / durationUs) * 100)), value: frame.value,
  }));
  if (sorted[0]!.percent > 0) sorted.unshift({ percent: 0, value: sorted[0]!.value });
  if (sorted[sorted.length - 1]!.percent < 100) sorted.push({ percent: 100, value: sorted[sorted.length - 1]!.value });
  const merged: typeof sorted = [];
  for (const entry of sorted) {
    const percent = Number(entry.percent.toFixed(4));
    if (merged.length && merged[merged.length - 1]!.percent === percent) merged[merged.length - 1] = { ...entry, percent };
    else merged.push({ ...entry, percent });
  }
  return merged;
}

class Style {
  readonly rules: string[] = [];
  add(rule: string) { this.rules.push(rule); }
}

type Context = {
  input: ComposeInput; style: Style; k: number; width: number; height: number;
  px: (value: number) => string;
};

const rectCss = (rect: Rect) =>
  `left:${num(rect[0] * 100)}%;top:${num(rect[1] * 100)}%;width:${num(rect[2] * 100)}%;height:${num(rect[3] * 100)}%`;

/**
 * CSSアニメーション。HyperFrames は、要素を含む最も近い clip（自分自身を含む）の開始時刻を 0 として
 * アニメーションをシークする（実測）。そのため、場面の clip の中の要素は場面の先頭が 0、
 * 注釈（自身が clip）は注釈の開始が 0 になる。遅延にはその 0 から見た開始のずれを入れる。
 */
const animation = (name: string, durationS: string, delayS: string, easing = 'linear') =>
  `animation:${name} ${durationS}s ${easing} ${delayS}s both`;

/** 映像のうち view の範囲を、出力のフレームいっぱいに見せる変換。変換の原点は左上。 */
function viewTransform(view: Rect, media: { width: number; height: number } | undefined, width: number, height: number): string {
  // 素材は枠の中に収まる（contain）ので、素材が実際に占める範囲を求める。
  const aspect = media && media.width > 0 && media.height > 0 ? media.width / media.height : width / height;
  const displayW = Math.min(width, height * aspect);
  const displayH = Math.min(height, width / aspect);
  const offsetX = (width - displayW) / 2;
  const offsetY = (height - displayH) / 2;
  const w = Math.max(view[2], 0.01);
  const h = Math.max(view[3], 0.01);
  const scale = Math.min(width / (w * displayW), height / (h * displayH));
  const centerX = offsetX + (view[0] + w / 2) * displayW;
  const centerY = offsetY + (view[1] + h / 2) * displayH;
  return `translate(${num(width / 2 - centerX * scale, 2)}px,${num(height / 2 - centerY * scale, 2)}px) scale(${num(scale, 5)})`;
}

function viewStyle(context: Context, index: number, scene: Scene, sceneUs: number): string {
  const { visual } = scene;
  if (visual.kind !== 'clip' && visual.kind !== 'still') return '';
  const keyframes = visual.view;
  if (!keyframes?.length) return '';
  const media = context.input.media.scenes[scene.id]?.visual;
  const transform = (rect: Rect) => viewTransform(rect, media, context.width, context.height);
  const id = `#v${index}`;
  if (keyframes.length === 1) return `${id}{transform:${transform(keyframes[0]!.value)}}`;
  const frames = keyframePercents<Rect>(keyframes, sceneUs)
    .map((frame) => `${num(frame.percent)}%{transform:${transform(frame.value)}}`).join('');
  return `@keyframes view${index}{${frames}}${id}{${animation('view' + index, secs(sceneUs), '0')}}`;
}

function overlayStyle(index: number, j: number, overlay: Overlay, sceneUs: number): string {
  const id = `#o${index}_${j}`;
  if (overlay.area.length === 1) return `${id}{${rectCss(overlay.area[0]!.value)}}`;
  const frames = keyframePercents<Rect>(overlay.area as RectKeyframe[], sceneUs)
    .map((frame) => `${num(frame.percent)}%{${rectCss(frame.value)}}`).join('');
  return `@keyframes ov${index}_${j}{${frames}}${id}{${animation(`ov${index}_${j}`, secs(sceneUs), overlay.startUs > 0 ? '-' + secs(overlay.startUs) : '0')}}`;
}

const attrs = (values: Record<string, string | number | undefined>) =>
  Object.entries(values).filter(([, v]) => v !== undefined).map(([k, v]) => ` ${k}="${escapeHtml(String(v))}"`).join('');

function overlayHtml(context: Context, index: number, j: number, overlay: Overlay, sceneStartUs: number, sceneUs: number): string {
  context.style.add(overlayStyle(index, j, overlay, sceneUs));
  const start = sceneStartUs + overlay.startUs;
  const duration = Math.max(0, Math.min(overlay.endUs, sceneUs) - overlay.startUs);
  const text = overlay.text ? escapeHtml(overlay.text) : '';
  const label = (cls: string) => text ? `<span class="ov-text ${cls}" data-ki-text="overlay">${text}</span>` : '';
  const head = attrs({
    id: `o${index}_${j}`, class: `clip ov ov-${overlay.kind}`, 'data-start': secs(start), 'data-duration': secs(duration),
    'data-track-index': 2, 'data-ki-overlay': overlay.id, 'data-ki-kind': overlay.kind,
  });
  switch (overlay.kind) {
    case 'arrow': {
      const row = `<div class="arrow-row" data-ki-shape="${escapeHtml(overlay.id)}">${label('arrow-text')}` +
        '<svg class="arrow-svg" viewBox="0 0 200 120" aria-hidden="true"><polygon points="4,40 110,40 110,6 196,60 110,114 110,80 4,80"/></svg></div>';
      return `<div${head}>${row}</div>`;
    }
    case 'callout':
      return `<div${head} data-ki-shape="${escapeHtml(overlay.id)}">${label('callout-text')}</div>`;
    case 'box':
    case 'mask':
    case 'blur':
      return `<div${head} data-ki-shape="${escapeHtml(overlay.id)}">${label(overlay.kind + '-text')}</div>`;
  }
}

function captionHtml(index: number, j: number, caption: Caption, sceneStartUs: number): string {
  const duration = Math.max(0, caption.endUs - caption.startUs);
  return `<div${attrs({
    id: `c${index}_${j}`, class: 'clip caption', 'data-start': secs(sceneStartUs + caption.startUs), 'data-duration': secs(duration),
    'data-track-index': 3, 'data-ki-caption': caption.id,
  })}><span class="caption-text" data-ki-text="caption" data-ki-shape="caption:${escapeHtml(caption.id)}">${escapeHtml(caption.text)}</span></div>`;
}

function visualHtml(index: number, scene: Scene, media: ResolvedMedia['scenes'][string] | undefined,
  start: number, durationUs: number): string {
  const { visual } = scene;
  if (visual.kind === 'title') {
    return `<div class="title-block" data-ki-fit="title"><h1 class="title-main" data-ki-text="title">${escapeHtml(visual.title)}</h1>` +
      (visual.subtitle ? `<p class="title-sub" data-ki-text="subtitle">${escapeHtml(visual.subtitle)}</p>` : '') + '</div>';
  }
  if (visual.kind === 'slide') {
    const items = visual.bullets.map((bullet) => `<li data-ki-text="bullet">${escapeHtml(bullet)}</li>`).join('');
    return `<div class="slide-block" data-ki-fit="slide"><h1 class="slide-heading" data-ki-text="heading">${escapeHtml(visual.heading)}</h1>` +
      (items ? `<ul class="slide-list">${items}</ul>` : '') + '</div>';
  }
  const resolved = media?.visual;
  if (!resolved) throw new Problem(422, `場面 ${scene.id} の映像の素材が用意されていません。`);
  const src = escapeHtml(mediaUrl(resolved.file));
  if (resolved.kind === 'video') {
    // 再生速度は素材の用意（assets.ts の setpts）で適用済み。ここで重ねて指定しない。
    const rate = '';
    return `<div id="v${index}" class="view"><video${attrs({
      id: `m${index}`, class: 'clip media', src: mediaUrl(resolved.file), 'data-start': secs(start), 'data-duration': secs(durationUs),
      'data-track-index': 1, 'data-volume': 0,
    })}${rate} muted playsinline></video></div>`;
  }
  return `<div id="v${index}" class="view"><img class="media" src="${src}" alt=""></div>`;
}

function pipHtml(index: number, scene: Scene, media: ResolvedMedia['scenes'][string] | undefined, start: number, durationUs: number): string {
  const pip = media?.pip;
  if (!scene.pip || !pip) return '';
  const src = mediaUrl(pip.file);
  const timing = { 'data-start': secs(start), 'data-duration': secs(durationUs), 'data-track-index': 5 };
  const element = videoExtension.test(pip.file)
    ? `<video${attrs({ id: `p${index}`, class: 'clip pip-media', src, ...timing, 'data-volume': 0 })} muted playsinline></video>`
    : `<img${attrs({ id: `p${index}`, class: 'pip-media', src, alt: '' })}>`;
  return `<div class="pip" data-ki-pip="${escapeHtml(scene.pip.participantId)}"><div class="pip-frame${pip.blur ? ' pip-blur' : ''}"><div class="pip-inner">${element}</div></div></div>`;
}

function glossaryHtml(scene: Scene): string {
  if (!scene.glossary.length) return '';
  const items = scene.glossary.map((entry) =>
    `<div class="glossary-item" data-ki-text="glossary"><b>${escapeHtml(entry.term)}</b>：${escapeHtml(entry.note)}</div>`).join('');
  return `<div class="glossary" data-ki-fit="glossary">${items}</div>`;
}

function fontCss(media: ResolvedMedia): { family: string; css: string } {
  const sanitize = (value: string) => value.replace(/[^\p{L}\p{N} _-]/gu, '').trim();
  if (media.font) {
    const family = sanitize(media.font.family) || fallbackFamily;
    return { family, css: `@font-face{font-family:"${family}";src:url("${mediaUrl(media.font.file)}");font-weight:100 900}` };
  }
  // フォントが渡されないときも、端末内のフォントだけを指す宣言を置く（HyperFramesが外部のフォントを取りに行かないため）。
  const sources = localFontSources.map((name) => `local("${name}")`).join(',');
  return { family: fallbackFamily, css: `@font-face{font-family:"${fallbackFamily}";src:${sources};font-weight:100 900}` };
}

function baseCss(context: Context, family: string): string {
  const { px, width, height } = context;
  const margin = safeMargin * 100;
  const clipBox = 'position:absolute;margin:0;box-sizing:border-box';
  return [
    `html,body{margin:0;padding:0;background:#000;overflow:hidden}`,
    `#root{position:relative;width:${width}px;height:${height}px;overflow:hidden;background:${colors.stage};isolation:isolate;` +
      `font-family:"${family}";color:${colors.text};line-break:strict;overflow-wrap:anywhere;word-break:normal;-webkit-font-smoothing:antialiased}`,
    `#root *{box-sizing:border-box;font-family:inherit}`,
    `#root .scene{${clipBox};left:0;top:0;right:auto;bottom:auto;width:${width}px;height:${height}px;overflow:hidden;background:${colors.stage}}`,
    `#root .scene[data-ki-bg="slide"]{background:${colors.slide}}`,
    `#root .view{position:absolute;left:0;top:0;width:${width}px;height:${height}px;transform-origin:0 0;z-index:1}`,
    `#root .media{position:absolute;left:0;top:0;width:100%;height:100%;object-fit:contain;display:block}`,
    // 注釈
    `#root .ov{${clipBox};right:auto;bottom:auto;z-index:20}`,
    `#root .ov-box{border:${px(6)} solid ${colors.highlight};box-shadow:0 0 0 ${px(2)} rgba(0,0,0,.65)}`,
    `#root .ov-mask{background:${colors.mask}}`,
    `#root .ov-blur{backdrop-filter:blur(${px(sizes.blur)});-webkit-backdrop-filter:blur(${px(sizes.blur)});background:rgba(128,128,128,.18)}`,
    `#root .ov-callout{background:${colors.callout};color:${colors.calloutText};border:${px(4)} solid ${colors.highlight};border-radius:${px(16)};` +
      `display:flex;align-items:center;justify-content:center;padding:${px(8)} ${px(20)};text-align:center;font-weight:700;font-size:${px(sizes.callout)};line-height:1.35}`,
    `#root .ov-callout::after{content:"";position:absolute;left:${px(40)};bottom:${px(-22)};border-style:solid;border-width:${px(22)} ${px(18)} 0 ${px(18)};` +
      `border-color:${colors.callout} transparent transparent transparent}`,
    `#root .ov-text{display:inline-block;font-size:${px(sizes.note)};line-height:1.3;font-weight:700}`,
    `#root .box-text{position:absolute;left:0;top:0;background:${colors.highlight};color:${colors.highlightText};padding:${px(2)} ${px(12)};max-width:100%}`,
    `#root .mask-text,#root .blur-text{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);color:#fff;text-shadow:0 0 ${px(6)} #000;text-align:center;max-width:100%}`,
    `#root .callout-text{font-size:${px(sizes.callout)}}`,
    `#root .arrow-row{position:absolute;left:50%;top:50%;transform:translate(-100%,-50%);display:flex;align-items:center;gap:${px(10)};white-space:nowrap}`,
    `#root .arrow-svg{width:${px(150)};height:${px(90)};flex:none;fill:${colors.highlight};stroke:#000;stroke-width:5px;stroke-linejoin:round;filter:drop-shadow(0 0 ${px(3)} rgba(0,0,0,.6))}`,
    `#root .arrow-text{background:${colors.highlight};color:${colors.highlightText};padding:${px(2)} ${px(12)}}`,
    // 字幕
    `#root .caption{${clipBox};left:${layout.captionSide * 100}%;right:${layout.captionSide * 100}%;bottom:${layout.captionBottom * 100}%;top:auto;` +
      `width:auto;height:auto;text-align:center;z-index:50}`,
    `#root .caption-text{display:inline-block;max-width:100%;max-height:${px(sizes.caption * sizes.captionLine * 2 + 28)};overflow:hidden;` +
      `padding:${px(14)} ${px(28)};background:${colors.caption};border-radius:${px(12)};font-size:${px(sizes.caption)};line-height:${sizes.captionLine};font-weight:700;white-space:pre-line}`,
    // 用語の注記・種類の帯・ワイプ
    `#root .glossary{position:absolute;right:${margin}%;top:${layout.glossaryTop * 100}%;width:${layout.glossaryWidth * 100}%;z-index:30;display:flex;flex-direction:column;gap:${px(8)}}`,
    `#root .glossary-item{background:${colors.glossary};color:${colors.glossaryText};padding:${px(8)} ${px(16)};border-radius:${px(10)};font-size:${px(sizes.glossary)};line-height:1.4}`,
    `#root .role{position:absolute;left:0;top:0;bottom:0;width:${px(14)};z-index:35}`,
    `#root .role-label{position:absolute;left:${margin + 0.5}%;top:${margin + 0.5}%;z-index:35;padding:${px(4)} ${px(18)};border-radius:${px(8)};` +
      `font-size:${px(sizes.label)};line-height:1.4;font-weight:700;color:#fff}`,
    `#root .pip{position:absolute;right:${margin}%;bottom:${layout.pipBottom * 100}%;width:${layout.pipWidth * 100}%;aspect-ratio:16/9;z-index:25}`,
    `#root .pip-frame{position:absolute;inset:0;overflow:hidden;border:${px(4)} solid #fff;border-radius:${px(12)};background:#000}`,
    `#root .pip-inner{position:absolute;inset:0}`,
    `#root .pip-blur .pip-inner{filter:blur(${px(18)})}`,
    `#root .pip-media{position:absolute;left:0;top:0;width:100%;height:100%;object-fit:cover}`,
    // スライドとタイトル
    `#root .slide-block{position:absolute;left:8%;right:8%;top:14%;bottom:12%;z-index:2;display:flex;flex-direction:column;gap:${px(36)}}`,
    `#root .slide-heading{margin:0;font-size:${px(sizes.heading)};line-height:1.25;font-weight:800}`,
    `#root .slide-list{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:${px(20)}}`,
    `#root .slide-list li{position:relative;padding-left:${px(44)};font-size:${px(sizes.bullet)};line-height:1.4}`,
    `#root .slide-list li::before{content:"";position:absolute;left:0;top:${px(18)};width:${px(20)};height:${px(20)};border-radius:${px(4)};background:var(--role)}`,
    `#root .title-block{position:absolute;left:10%;right:10%;top:20%;bottom:20%;z-index:2;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;gap:${px(32)}}`,
    `#root .title-main{margin:0;font-size:${px(sizes.title)};line-height:1.25;font-weight:800}`,
    `#root .title-sub{margin:0;font-size:${px(sizes.subtitle)};line-height:1.4;color:#d0d5dd}`,
    // 透かし
    `#root .watermark{${clipBox};left:0;top:0;right:auto;bottom:auto;width:${width}px;height:${height}px;overflow:hidden;z-index:100;pointer-events:none}`,
    `#root .wm-grid{position:absolute;left:-30%;top:-30%;width:160%;height:160%;transform:rotate(-20deg);display:flex;flex-direction:column;justify-content:space-around}`,
    `#root .wm-row{display:flex;justify-content:space-around;white-space:nowrap;font-weight:800;color:${colors.watermark};text-shadow:0 0 ${px(8)} ${colors.watermarkShadow}}`,
  ].join('\n');
}

function watermarkHtml(context: Context, text: string, totalUs: number): string {
  const length = Math.max(1, [...text].length);
  const font = context.k * Math.min(sizes.watermark, Math.max(48, 1000 / length));
  const spans = (offset: boolean) => `<div class="wm-row" style="font-size:${num(font, 2)}px${offset ? ';padding-left:' + num(font * 2, 2) + 'px' : ''}"><span>${escapeHtml(text)}</span><span>${escapeHtml(text)}</span></div>`;
  return `<div${attrs({ id: 'wm', class: 'clip watermark', 'data-start': 0, 'data-duration': secs(totalUs), 'data-track-index': 9, 'data-ki-watermark': '1' })}>` +
    `<div class="wm-grid">${[false, true, false, true, false].map(spans).join('')}</div></div>`;
}

function check(input: ComposeInput) {
  const { timeline, body } = input;
  if (!(timeline.frames > 0) || !(timeline.totalUs > 0)) throw new Problem(422, '動画の長さが 0 です。');
  const placed = new Map(timeline.scenes.map((scene) => [scene.sceneId, scene]));
  for (const chapter of body.chapters) {
    for (const scene of chapter.scenes) {
      if (!placed.has(scene.id)) throw new Problem(422, `場面 ${scene.id} が配置（timeline）にありません。`);
    }
  }
}

/** Composition の HTML を組み立てる（ファイルには書かない）。 */
export function composeHtml(input: ComposeInput): string {
  check(input);
  const { body, timeline, media, watermark } = input;
  const { width, height } = body.settings;
  const k = height / baseHeight;
  const context: Context = { input, style: new Style(), k, width, height, px: (value) => num(value * k, 2) + 'px' };
  const { family, css: fontFace } = fontCss(media);
  const placed = new Map(timeline.scenes.map((scene) => [scene.sceneId, scene]));

  const scenes: string[] = [];
  let index = 0;
  for (const chapter of body.chapters) {
    for (const scene of chapter.scenes) {
      const place = placed.get(scene.id)!;
      const durationUs = place.endUs - place.startUs;
      const durationS = secs(durationUs);
      const startS = secs(place.startUs);
      const resolved = media.scenes[scene.id];
      const role = roleStyle(scene.role);
      const bg = scene.visual.kind === 'slide' || scene.visual.kind === 'title' ? 'slide' : 'media';
      const parts: string[] = [];
      parts.push(visualHtml(index, scene, resolved, place.startUs, durationUs));
      const view = viewStyle(context, index, scene, durationUs);
      if (view) context.style.add(view);
      scene.overlays.forEach((overlay, j) => { parts.push(overlayHtml(context, index, j, overlay, place.startUs, durationUs)); });
      parts.push(pipHtml(index, scene, resolved, place.startUs, durationUs));
      parts.push(glossaryHtml(scene));
      if (scene.visual.kind !== 'title') {
        parts.push(`<div class="role" style="background:${role.color}"></div>` +
          `<div class="role-label" style="background:${role.color}" data-ki-text="role">${escapeHtml(role.label)}</div>`);
      }
      scene.captions.forEach((caption, j) => { parts.push(captionHtml(index, j, caption, place.startUs)); });

      const transitionS = secs(Math.min(layout.transitionSeconds * 1e6, durationUs));
      if (scene.transition === 'fade') context.style.add(`#s${index}{${animation('enter-fade', transitionS, '0')}}`);
      if (scene.transition === 'slide') context.style.add(`#s${index}{${animation('enter-slide', transitionS, '0', 'cubic-bezier(.22,.61,.36,1)')}}`);
      scenes.push(`<div${attrs({
        id: `s${index}`, class: 'clip scene', 'data-start': startS, 'data-duration': durationS, 'data-track-index': 0,
        'data-ki-scene': scene.id, 'data-ki-chapter': chapter.id, 'data-ki-role': scene.role, 'data-ki-bg': bg,
      })} style="--role:${role.color}">\n${parts.filter(Boolean).join('\n')}\n</div>`);
      index++;
    }
  }

  const keyframes = `@keyframes enter-fade{from{opacity:0}to{opacity:1}}` +
    `@keyframes enter-slide{from{transform:translateX(${width}px)}to{transform:translateX(0)}}`;
  const total = secs(timeline.totalUs);
  const html = `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=${width}, height=${height}">
<title>${escapeHtml(body.title)}</title>
<style>
${fontFace}
${baseCss(context, family)}
${keyframes}
${context.style.rules.join('\n')}
</style>
</head>
<body>
<div id="root" data-composition-id="presentation" data-start="0" data-duration="${total}" data-width="${width}" data-height="${height}">
${scenes.join('\n')}
${watermark ? watermarkHtml(context, watermark, timeline.totalUs) : ''}
</div>
</body>
</html>
`;
  return html;
}

/** dir に index.html を書く（素材は ResolvedMedia が dir/media に置いたものを相対参照する）。 */
export async function composeProject(dir: string, input: ComposeInput): Promise<ComposeResult> {
  const html = composeHtml(input);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'index.html'), html, 'utf8');
  return { entry: 'index.html', frames: input.timeline.frames, durationUs: input.timeline.totalUs };
}
