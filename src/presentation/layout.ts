/**
 * 描画したページでの読みやすさの検査（はみ出し・重なり・セーフエリア）。担当: render
 *
 * compose が書いた index.html を、HyperFrames を使わずに Playwright で開く。
 * 「その時刻に見える clip だけを数え、アニメーションを一時停止して時刻に合わせる」状態を自前で作り、DOM の矩形を調べる。
 * 可視の判定とアニメーションの時刻は HyperFrames と同じ規則にしてある。
 * - clip（data-start / data-duration）は、自分と先祖の clip の窓がすべて時刻を含むときだけ見える。
 * - アニメーションの時刻は、要素を含む最も近い clip（自分を含む）の開始を 0 とする。
 * - 場面の入場（enter-*）は、場面の頭 0.5 秒だけの動きなので、終わった状態で測る。
 */
import { chromium } from 'playwright';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { Problem, type Config } from '../config.js';
import type { LintIssue, PresentationBody, Timeline } from './contracts.js';
import { renderBrowserPath } from './render.js';
import { safeMargin } from './theme.js';

/** ページ内で見つけた問題。LintIssue にする前の形。 */
type Finding = {
  code: 'text-overflow' | 'overlay-overlap' | 'overlay-caption-overlap' | 'unsafe-area';
  sceneId: string; at: number; captionId?: string; overlayId?: string; otherId?: string; text?: string;
};

type PageResult = { findings: Finding[]; samples: number };

/** ブラウザの中で実行する測定。外側の変数や関数を参照しない（Playwright が文字列にして送る）。 */
function measure(arg: { margin: number; minInterval: number }): PageResult {
  const root = document.getElementById('root')!;
  const width = root.clientWidth;
  const height = root.clientHeight;
  const findings: Finding[] = [];
  const seen = new Set<string>();
  const report = (finding: Finding) => {
    const key = [finding.code, finding.sceneId, finding.captionId, finding.overlayId, finding.otherId, finding.text].join('|');
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(finding);
  };

  type Win = { start: number; end: number };
  const windowOf = (el: Element): Win => {
    const start = Number(el.getAttribute('data-start'));
    return { start, end: start + Number(el.getAttribute('data-duration')) };
  };
  const contains = (win: Win, t: number) => t >= win.start - 1e-9 && t < win.end - 1e-9;
  /** 自分と先祖の clip の窓がすべて t を含むか。 */
  const active = (el: Element, t: number) => {
    for (let node: Element | null = el; node; node = node.parentElement) {
      if (node.hasAttribute('data-start') && !contains(windowOf(node), t)) return false;
    }
    return true;
  };

  const scenes = [...document.querySelectorAll('[data-ki-scene]')].map((el) => ({
    el, id: el.getAttribute('data-ki-scene') || '', win: windowOf(el),
    captions: [...el.querySelectorAll('[data-ki-caption]')],
    overlays: [...el.querySelectorAll('[data-ki-overlay]')],
    texts: [...el.querySelectorAll('[data-ki-text]')],
  }));

  // アニメーション: 場面の入場は終わった状態にし、それ以外は時刻に合わせる対象として集める。
  const timed: { animation: Animation; base: number; win: Win }[] = [];
  for (const animation of document.getAnimations()) {
    const target = (animation.effect as KeyframeEffect | null)?.target;
    if (!target) continue;
    animation.pause();
    const name = (animation as CSSAnimation).animationName || '';
    if (name.startsWith('enter-')) { animation.currentTime = 1e9; continue; }
    const clip = target.closest('[data-start]');
    if (!clip) continue;
    const win = windowOf(clip);
    timed.push({ animation, base: win.start, win });
  }

  // 見え方が変わる時刻（場面・字幕・注釈の開始と終了）の間の区間ごとに、中央の時刻で測る。
  const boundaries = new Set<number>();
  for (const el of document.querySelectorAll('[data-start]')) {
    if (el.hasAttribute('data-ki-watermark')) continue;
    const win = windowOf(el);
    boundaries.add(Number(win.start.toFixed(6)));
    boundaries.add(Number(win.end.toFixed(6)));
  }
  const edges = [...boundaries].sort((a, b) => a - b);
  const times: number[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    if (edges[i + 1]! - edges[i]! >= arg.minInterval) times.push((edges[i]! + edges[i + 1]!) / 2);
  }

  const rectOf = (el: Element) => { const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; };
  type Box = ReturnType<typeof rectOf>;
  const overlap = (a: Box, b: Box) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2 &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 2;
  const inside = (inner: Box, outer: Box, slack: number) => inner.left >= outer.left - slack && inner.top >= outer.top - slack &&
    inner.right <= outer.right + slack && inner.bottom <= outer.bottom + slack;
  /**
   * 行の高さが字体の高さ（ascent + descent）より低いとき、はみ出す分の半分（px）。
   * 文字の領域は行の上下に半分ずつはみ出し、scrollHeight には下側が数えられる。
   * Noto Sans CJK は 1.448em あるので line-height 1.25 でも 9px ほどはみ出すが、字そのものは枠の中にある。
   * 行が1本増える（行の高さ以上）ほどのはみ出しは、この分を足しても検出できる。
   */
  const leadingDeficit = (el: Element) => {
    const lineHeight = parseFloat(getComputedStyle(el).lineHeight);
    if (!Number.isFinite(lineHeight)) return 0;
    let content = 0;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) content = Math.max(content, rect.height);
    }
    return Math.max(0, (content - lineHeight) / 2);
  };
  const hiding = (kind: string | null) => kind === 'mask' || kind === 'blur';
  const safe: Box = { left: width * arg.margin, top: height * arg.margin, right: width * (1 - arg.margin), bottom: height * (1 - arg.margin) };

  for (const t of times) {
    const scene = scenes.find((entry) => contains(entry.win, t));
    if (!scene) continue;
    for (const entry of timed) {
      if (contains(entry.win, t)) entry.animation.currentTime = (t - entry.base) * 1000;
    }

    // 文字: はみ出しとセーフエリア
    for (const text of scene.texts) {
      if (!active(text, t)) continue;
      const owner = text.closest('[data-ki-caption]')?.getAttribute('data-ki-caption') ?? undefined;
      const overlayOwner = text.closest('[data-ki-overlay]')?.getAttribute('data-ki-overlay') ?? undefined;
      const kind = text.getAttribute('data-ki-text') || '';
      const base = { sceneId: scene.id, at: t, captionId: owner, overlayId: overlayOwner, text: kind } as const;
      const box = rectOf(text);
      const display = getComputedStyle(text).display;
      const scrolls = display !== 'inline' &&
        (text.scrollWidth > text.clientWidth + 1 || text.scrollHeight > text.clientHeight + 1 + leadingDeficit(text));
      const container = text.parentElement?.closest('[data-ki-fit],[data-ki-shape]');
      const outside = container ? !inside(box, rectOf(container), 1.5) : false;
      if (scrolls || outside) report({ code: 'text-overflow', ...base });
      if (!inside(box, safe, 1.5)) report({ code: 'unsafe-area', ...base });
    }

    // 字幕と注釈の重なり
    const captions = scene.captions.filter((el) => active(el, t)).map((el) => ({
      id: el.getAttribute('data-ki-caption') || '', box: rectOf(el.querySelector('[data-ki-text]') || el),
    }));
    const overlays = scene.overlays.filter((el) => active(el, t)).map((el) => {
      const shape = el.hasAttribute('data-ki-shape') ? el : el.querySelector('[data-ki-shape]') || el;
      return { id: el.getAttribute('data-ki-overlay') || '', kind: el.getAttribute('data-ki-kind'), box: rectOf(shape) };
    });
    for (let i = 0; i < overlays.length; i++) {
      const a = overlays[i]!;
      for (let j = i + 1; j < overlays.length; j++) {
        const b = overlays[j]!;
        if (hiding(a.kind) && hiding(b.kind)) continue;
        if (overlap(a.box, b.box)) report({ code: 'overlay-overlap', sceneId: scene.id, at: t, overlayId: a.id, otherId: b.id });
      }
      if (hiding(a.kind)) continue;
      for (const caption of captions) {
        if (overlap(a.box, caption.box)) {
          report({ code: 'overlay-caption-overlap', sceneId: scene.id, at: t, overlayId: a.id, captionId: caption.id });
        }
      }
    }
  }
  return { findings, samples: times.length };
}

const textNames: Record<string, string> = {
  caption: '字幕', overlay: '注釈の文字', glossary: '用語の注記', heading: 'スライドの見出し', bullet: 'スライドの項目',
  title: 'タイトル', subtitle: 'サブタイトル', role: '種類の表示',
};

function toIssue(finding: Finding, chapterOf: ReadonlyMap<string, string>): LintIssue {
  const where = `場面 ${finding.sceneId}（${finding.at.toFixed(2)}秒）`;
  const base = {
    sceneId: finding.sceneId,
    ...(chapterOf.has(finding.sceneId) ? { chapterId: chapterOf.get(finding.sceneId)! } : {}),
    ...(finding.captionId ? { captionId: finding.captionId } : {}),
    ...(finding.overlayId ? { overlayId: finding.overlayId } : {}),
  };
  const name = textNames[finding.text || ''] || '文字';
  switch (finding.code) {
    case 'text-overflow':
      return { level: 'error', code: finding.code, ...base, message: `${where}：${name}が枠に収まっていません。短くするか、枠を広げてください。` };
    case 'unsafe-area':
      return { level: 'warning', code: finding.code, ...base, message: `${where}：${name}が画面の端（5%以内）にかかっています。` };
    case 'overlay-overlap':
      return { level: 'warning', code: finding.code, ...base, message: `${where}：注釈 ${finding.overlayId} と ${finding.otherId} が重なっています。` };
    case 'overlay-caption-overlap':
      return { level: 'warning', code: finding.code, ...base, message: `${where}：注釈 ${finding.overlayId} が字幕 ${finding.captionId} の帯と重なっています。` };
  }
}

/**
 * projectDir/index.html を開いて、はみ出し・重なり・セーフエリアを調べる。
 * body は検査の対象を絞らず、場面の章を引くために使う（HTMLが正）。
 */
export async function checkLayout(config: Config, projectDir: string, body: PresentationBody, timeline: Timeline,
  signal: AbortSignal): Promise<LintIssue[]> {
  signal.throwIfAborted();
  const executablePath = renderBrowserPath(config) ?? config.chromium;
  if (!executablePath) throw new Problem(503, '読みやすさの検査に使うブラウザが見つかりません。KI_RENDER_BROWSER を指定してください。');
  const chapterOf = new Map<string, string>();
  for (const chapter of body.chapters) for (const scene of chapter.scenes) chapterOf.set(scene.id, chapter.id);
  for (const scene of timeline.scenes) if (!chapterOf.has(scene.sceneId)) chapterOf.set(scene.sceneId, scene.chapterId);

  const browser = await chromium.launch({ executablePath, headless: true, timeout: 30_000 }).catch(() => {
    throw new Problem(503, '読みやすさの検査のためにブラウザを起動できません。');
  });
  const timer = setTimeout(() => { void browser.close().catch(() => {}); }, 5 * 60_000);
  timer.unref();
  const abort = () => { void browser.close().catch(() => {}); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, serviceWorkers: 'block', javaScriptEnabled: true });
    // 外部へは一切通信しない。ローカルのファイルだけ読み、重い映像と画像は読まない（寸法は CSS で決まる）。
    await context.route('**/*', (route) => {
      const request = route.request();
      const type = request.resourceType();
      if (!request.url().startsWith('file:') || type === 'media' || type === 'image') return route.abort();
      return route.continue();
    });
    const page = await context.newPage();
    await page.goto(pathToFileURL(join(projectDir, 'index.html')).href, { waitUntil: 'load', timeout: 30_000 });
    await page.evaluate(() => document.fonts.ready.then(() => true));
    const size = await page.evaluate(() => {
      const root = document.getElementById('root')!;
      return { width: root.clientWidth, height: root.clientHeight };
    });
    await page.setViewportSize({ width: size.width, height: size.height });
    const result = await page.evaluate(measure, { margin: safeMargin, minInterval: 0.5 / timeline.fps });
    signal.throwIfAborted();
    return result.findings.map((finding) => toIssue(finding, chapterOf));
  } catch (error) {
    if (signal.aborted) throw signal.reason instanceof Error ? signal.reason : new DOMException('中止', 'AbortError');
    throw error;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    await browser.close().catch(() => {});
  }
}
