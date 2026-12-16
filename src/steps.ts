/**
 * 画面の遷移からステップ候補を作り、OCR・ナレーション・モデルで操作を推定し、裏付けを検査する。
 * 担当: coder C
 */
import { randomUUID } from 'node:crypto';
import { open, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Value } from 'typebox/value';
import { destructivePattern } from './operation-safety.js';
export { destructivePattern } from './operation-safety.js';
import { Problem, type Config } from './config.js';
import {
  recordingExpectations, expectationSchema, stepSchema, targetCoreSchema, type Expectation, type Keyframe, type Mode,
  type NavigationEntry, type ProviderKind, type ScenarioBody, type ScreenSettings, type Segment, type Step, type Target,
} from './contracts.js';
import { containedPath, extractFrames, ffmpegBase, type FrameSample } from './media.js';
import { run } from './process.js';
import { localModel } from './providers.js';
import { looksMaskedText, looksSecretLabel, type Redactor } from './redact.js';
import { displaySize, sampleScreen, type Box, type ScreenFrame, type ScreenTransition } from './screen.js';
import {
  ASSEMBLY, BUTTON_LIKE, EFFECT_TARGET, GEOMETRY, IMAGE_COMMAND, LABEL, MODEL_INPUT, NEAREST_LINE, NEW_TEXT, ROW_OF, RULES,
  SECRET_LAYOUT, TEXT_COMPARE, TYPED_AT_CLICK,
} from './screen-tuning.js';
import { cleanUrl, urlAt } from './navigation.js';
import { extractScreenKeyframes, screenKeyframes } from './screen-keyframes.js';
import { ocrChunkSize } from './keyframe-reading.js';
import type { Asset, StoredEvidence } from './store.js';

/** OCRの1行。boxは画像に対する0〜1の [x, y, width, height]。 */
export type OcrLine = { text: string; box: [number, number, number, number]; score: number };

const norm = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

const mutating = new Set(['click', 'dblclick', 'press', 'select', 'check', 'uncheck', 'dialog']);

/** S6: モデルや規則の推定を、前後画像のOCRと接続先で検査する。満たさなければ source を '未確認' にする。 */
export function groundStep(step: Step, before: OcrLine[], after: OcrLine[], origins: readonly string[]): Step {
  const seenBefore = norm(before.map((line) => line.text).join(''));
  const seenAfter = norm(after.map((line) => line.text).join(''));
  const reasons: string[] = [];
  const quote = (text: string) => '「' + text.slice(0, 40) + '」';
  const missing = (text: string | undefined, haystack: string) => !!text && !haystack.includes(norm(text));
  const claims = (target: Target | undefined) => [target?.name, target?.label, target?.text, target?.placeholder]
    .filter((text): text is string => !!text);

  for (const text of [...claims(step.target), ...(step.target?.within ?? []).flatMap((core) => claims(core))]) {
    if (missing(text, seenBefore)) reasons.push('対象' + quote(text) + 'が操作前の画面の文字に見つかりません。');
  }
  if (step.action === 'fill' && step.value?.kind === 'literal' && step.value.text && missing(step.value.text, seenAfter)) {
    reasons.push('入力した値が操作後の画面の文字に見つかりません。');
  }
  for (const expectation of step.expect) {
    const side = expectation.kind === 'hidden' ? seenBefore : seenAfter;
    if (expectation.kind === 'url' || expectation.kind === 'title') continue;
    const texts = [...claims(expectation.target), ...(expectation.text?.kind === 'literal' ? [expectation.text.text] : [])];
    for (const text of texts) {
      if (missing(text, side)) {
        reasons.push('期待する文字' + quote(text) + 'が操作' + (expectation.kind === 'hidden' ? '前' : '後') + 'の画面に見つかりません。');
      }
    }
  }
  if (step.url?.kind === 'literal' && /^[a-z][a-z0-9+.-]*:/i.test(step.url.text)) {
    let origin = '';
    try { origin = new URL(step.url.text).origin; } catch { /* 不正なURLは接続先に含まれない */ }
    if (!origin || !origins.includes(origin)) reasons.push('遷移先が接続先（origins）に含まれていません。');
  }
  const words = [...claims(step.target), step.intent].join(' ');
  const destructive = step.destructive || mutating.has(step.action) && destructivePattern.test(words);
  const note = [step.note, ...reasons].filter(Boolean).join(' ').slice(0, 1000);
  return {
    ...step, destructive, ...(note ? { note } : {}),
    source: reasons.length ? '未確認' : step.source,
  };
}

/** 冒頭・末尾と各時間帯の代表を先に確保し、空いた枠は残りの変化に分配する。 */
export function selectTransitions<T extends Pick<ScreenTransition, 'startUs' | 'typing' | 'clickAt'>>(rows: T[], limit: number): T[] {
  if (rows.length <= limit) return rows;
  if (limit < 2) return rows.slice(0, Math.max(0, limit));
  const selected = new Set([0, rows.length - 1]);
  const buckets = new Map<number, number>();
  const duration = rows.at(-1)!.startUs - rows[0].startUs + 1;
  const rank = (i: number) => Number(rows[i].typing) * 2 + Number(!!rows[i].clickAt);
  if (limit > 2) {
    for (let i = 1; i < rows.length - 1; i++) {
      const bucket = Math.floor((rows[i].startUs - rows[0].startUs) / duration * (limit - 2));
      const current = buckets.get(bucket);
      if (current === undefined || rank(i) > rank(current)) buckets.set(bucket, i);
    }
  }
  for (const index of buckets.values()) selected.add(index);
  const rest = rows.map((_, i) => i).filter(i => !selected.has(i));
  const room = limit - selected.size;
  for (let i = 0; i < room; i++) selected.add(rest[Math.floor((i + 0.5) * rest.length / room)]);
  return rows.filter((_, i) => selected.has(i));
}

export type ScreenAnalysisInput = {
  /** 同じ解析で時系列画像を作る場合はサンプリング結果を共有する。 */
  sample?: import('./screen.js').ScreenSample;
  config: Config;
  asset: Asset;
  settings: ScreenSettings;
  /** 原本のパス */
  original: string;
  /** 伏字済みの発話 */
  segments: Segment[];
  mode: Mode;
  directory: string;
  prefix: string;
  signal: AbortSignal;
  notices: string[];
  redactor: Redactor;
  /** プロジェクトに登録された秘密情報の名前（パスワード欄の候補に使う） */
  secretNames: readonly string[];
  existing: StoredEvidence[];
  /** ホスト外Providerを使う前に呼ぶ。許可がなければ例外 */
  authorize: (origin: string, kind: ProviderKind) => void;
  /** 画像の文字読み取り。省略時は config.python と config.ocrModel のローカルモデル。試験で差し替える。 */
  ocr?: (paths: string[]) => Promise<OcrLine[][]>;
  /** 手順だけを抽出するときは既存の場面画像を変更しない。 */
  skipKeyframes?: boolean;
  /** 区間を指定した再解析。手順と場面画像をこの区間から選ぶ。 */
  section?: { startUs: number; endUs: number } | null;
};

// ---------------------------------------------------------------------------
// 幾何
// ---------------------------------------------------------------------------

export type NBox = { x: number; y: number; w: number; h: number };
const lineBox = (line: OcrLine): NBox => ({ x: line.box[0], y: line.box[1], w: line.box[2], h: line.box[3] });
const boxesOverlap = (a: NBox, b: NBox) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const clamp = (value: number) => Math.min(1, Math.max(0, value));
const meets = (a: NBox, b: NBox, margin = 0) => a.x < b.x + b.w + margin && b.x < a.x + a.w + margin
  && a.y < b.y + b.h + margin && b.y < a.y + a.h + margin;
/** 2つの矩形の重なりが、小さい方の面積に占める割合。 */
const share = (a: NBox, b: NBox) => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h / Math.max(1e-9, Math.min(a.w * a.h, b.w * b.h)) : 0;
};
const unit = (value: number) => Math.round(clamp(value) * 10000) / 10000;
const tuple = (box: NBox): [number, number, number, number] => [unit(box.x), unit(box.y), unit(Math.min(box.w, 1 - box.x)), unit(Math.min(box.h, 1 - box.y))];

/** 矩形を内側へ縮める（各辺、最大でも大きさの1/4まで）。 */
const shrink = (box: NBox, dx: number, dy: number): NBox => {
  const [mx, my] = [Math.min(dx, box.w * GEOMETRY.shrinkMaxFraction), Math.min(dy, box.h * GEOMETRY.shrinkMaxFraction)];
  return { x: box.x + mx, y: box.y + my, w: box.w - 2 * mx, h: box.h - 2 * my };
};

function union(boxes: Box[]): Box {
  const x0 = Math.min(...boxes.map((b) => b.x)); const y0 = Math.min(...boxes.map((b) => b.y));
  const x1 = Math.max(...boxes.map((b) => b.x + b.width)); const y1 = Math.max(...boxes.map((b) => b.y + b.height));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

// ---------------------------------------------------------------------------
// 秘密情報
// ---------------------------------------------------------------------------

/** 変化領域の左または上にあるラベル行。 */
function nearestLabel(lines: OcrLine[], region: NBox): OcrLine | null {
  let best: { line: OcrLine; distance: number } | null = null;
  for (const line of lines) {
    const box = lineBox(line);
    if (share(box, region) >= LABEL.maxOverlapShare || looksMaskedText(line.text)) continue;
    const middle = box.y + box.h / 2;
    const left = Math.abs(middle - (region.y + region.h / 2)) <= Math.max(region.h, LABEL.leftRowMinTolerance) && box.x + box.w <= region.x + LABEL.leftEdgeSlack
      && region.x - (box.x + box.w) <= LABEL.leftMaxGap ? region.x - (box.x + box.w) : Infinity;
    const above = box.y + box.h <= region.y + LABEL.aboveEdgeSlack && region.y - (box.y + box.h) <= Math.max(LABEL.aboveMinGap, LABEL.aboveHeightFactor * region.h)
      && box.x <= region.x + region.w && box.x + box.w >= region.x - LABEL.aboveLeftSlack ? region.y - (box.y + box.h) : Infinity;
    const distance = Math.min(left, above);
    if (distance < (best?.distance ?? Infinity)) best = { line, distance };
  }
  return best?.line ?? null;
}

/** OCRの応答の行から、文字と矩形（0〜1）が正しいものだけを取り出す。 */
export function cleanOcrLines(lines: unknown): OcrLine[] {
  return (Array.isArray(lines) ? lines as OcrLine[] : []).filter((line) => typeof line?.text === 'string' && line.text.trim()
    && Array.isArray(line.box) && line.box.length === 4 && line.box.every(Number.isFinite))
    .map((line): OcrLine => ({ ...line, box: tuple({ x: line.box[0], y: line.box[1], w: line.box[2], h: line.box[3] }) }));
}

/** 登録済みの秘密情報に一致した行（隣り合う2行で一致する場合は両方）の矩形。 */
export function matchedSecretBoxes(lines: OcrLine[], redactor: Redactor): NBox[] {
  const paint: NBox[] = [];
  const hits = lines.map((line) => redactor.contains(line.text).length > 0);
  lines.forEach((line, k) => {
    const pair = k + 1 < lines.length && redactor.contains(line.text + lines[k + 1].text).length + redactor.contains(line.text + ' ' + lines[k + 1].text).length > 0;
    if (hits[k] || pair && !hits[k + 1]) paint.push(lineBox(line));
    if (pair && !hits[k + 1]) paint.push(lineBox(lines[k + 1]));
  });
  return paint;
}

/** 入力値を読ませてはいけない場所: ●の連続、秘密情報らしいラベルの右または下の値。 */
export function secretValueBoxes(lines: OcrLine[]): NBox[] {
  const boxes: NBox[] = [];
  for (const line of lines) {
    if (looksMaskedText(line.text)) boxes.push(lineBox(line));
    if (!looksSecretLabel(line.text) || line.text.length > SECRET_LAYOUT.maxLabelChars) continue;
    const label = lineBox(line);
    for (const other of lines) {
      if (other === line || looksSecretLabel(other.text)) continue;
      const box = lineBox(other);
      const right = Math.abs(box.y + box.h / 2 - (label.y + label.h / 2)) <= label.h * SECRET_LAYOUT.rightRowTolerance
        && box.x >= label.x + label.w - SECRET_LAYOUT.rightEdgeSlack && box.x - (label.x + label.w) <= SECRET_LAYOUT.rightMaxGap;
      const below = box.y >= label.y + label.h - SECRET_LAYOUT.belowEdgeSlack && box.y - (label.y + label.h) <= label.h * SECRET_LAYOUT.belowMaxGapFactor
        && Math.abs(box.x - label.x) <= SECRET_LAYOUT.belowLeftTolerance;
      if (right || below) boxes.push(box);
    }
  }
  return boxes;
}

/** 変化領域が秘密情報の入力か。●の表示、または秘密情報らしいラベルが手がかり。 */
function secretInput(region: NBox, before: OcrLine[], after: OcrLine[]): { label: string | null } | null {
  const lines = [...before, ...after];
  const masked = lines.some((line) => looksMaskedText(line.text) && meets(lineBox(line), region, SECRET_LAYOUT.maskedMargin));
  const inside = lines.find((line) => looksSecretLabel(line.text) && meets(lineBox(line), region));
  const label = nearestLabel(lines, region);
  if (masked || inside || label && looksSecretLabel(label.text)) {
    return { label: (label && looksSecretLabel(label.text) ? label : inside ?? label)?.text ?? null };
  }
  return null;
}

// ---------------------------------------------------------------------------
// 推定
// ---------------------------------------------------------------------------

type Context = {
  transition: ScreenTransition;
  /** 解析フレームに対する0〜1の変化範囲、クリック位置 */
  region: NBox; click: { x: number; y: number } | null;
  /** 変化範囲から、ブロック単位の余分（最大8px）を内側へ削った範囲。ラベルや入力済みの文字との位置関係に使う */
  core: NBox;
  before: OcrLine[]; after: OcrLine[];
  narration: Segment[];
  /** 解析フレームの縦横比（距離を揃える） */
  aspect: number;
  /** 録画の最初の遷移か */
  first: boolean;
};

const newLines = (context: Context) => context.after.filter((line) => meets(lineBox(line), context.region, NEW_TEXT.regionMargin)
  && norm(line.text).length >= NEW_TEXT.minChars && !context.before.some((other) => norm(other.text) === norm(line.text)));

/** ロゴや図を文字として読んだらしい行（文字の間に引用符や縦線が挟まる「DYouTube"P」など）は確認に使わない。 */
const plausible = (text: string) => !/[\p{L}\p{N}]["'`´|\\][\p{L}\p{N}]/u.test(text.replace(/(\p{L})'(s|t|re|ll|ve|d|m)\b/gu, '$1$2'));

/**
 * 操作後に現れた文字のうち、確認に向く見出し・通知。入力欄らしい横長の行と、画面内に複数ある文字
 * （Playwrightで1つに決まらない）は除き、大きな文字のうち最も上にあるものを選ぶ。
 */
function headline(context: Context): OcrLine | undefined {
  const texts = context.after.map((line) => norm(line.text));
  const unique = newLines(context).filter((line) => line.box[2] <= NEW_TEXT.headlineMaxWidth && /[\p{L}]{2}/u.test(line.text) && plausible(line.text) && texts.filter((text) => text.includes(norm(line.text))).length === 1);
  const tallest = Math.max(0, ...unique.map((line) => line.box[3]));
  return unique.filter((line) => line.box[3] >= NEW_TEXT.headlineMinHeightShare * tallest).sort((a, b) => a.box[1] - b.box[1])[0];
}

/** ボタンらしい小さな文字か。 */
const buttonLike = (line: OcrLine) => line.box[2] <= BUTTON_LIKE.maxWidth && line.box[3] <= BUTTON_LIKE.maxHeight && line.text.length <= BUTTON_LIKE.maxChars;

/**
 * 同じ文字が画面に複数あるとき（表の各行の「編集」など）、同じ行の左端のセルの文字で行を指定する。
 */
function rowOf(line: OcrLine, lines: OcrLine[]): { role: string; name: string; exact: boolean } | undefined {
  if (lines.filter((other) => norm(other.text) === norm(line.text)).length < ROW_OF.minDuplicates) return undefined;
  const [, y, , h] = line.box;
  const left = lines.filter((other) => other !== line && other.box[0] + other.box[2] <= line.box[0] + ROW_OF.leftEdgeSlack
    && Math.abs(other.box[1] + other.box[3] / 2 - (y + h / 2)) <= ROW_OF.rowTolerance * Math.max(h, other.box[3]) && norm(other.text).length >= ROW_OF.minCellChars)
    .sort((a, b) => a.box[0] - b.box[0])[0];
  return left ? { role: 'row', name: left.text.slice(0, 200), exact: false } : undefined;
}

/**
 * 押した位置が録画に写っていないとき（ダイアログの中など）、操作前にあった短い文字のうち、操作後に消え、
 * その文字を含む文言が新しく現れたもの（「保存」と「保存しました」）を押した対象と推定する。1つに決まる場合だけ。
 */
function effectTarget(context: Context): OcrLine | undefined {
  const after = context.after.map((line) => norm(line.text));
  const fresh = newLines(context).map((line) => norm(line.text));
  const found = context.before.filter((line) => buttonLike(line) && norm(line.text).length >= EFFECT_TARGET.minChars && norm(line.text).length <= EFFECT_TARGET.maxChars
    && !after.includes(norm(line.text)) && fresh.some((text) => text.includes(norm(line.text)) && text !== norm(line.text)));
  return new Set(found.map((line) => norm(line.text))).size === 1 ? found[0] : undefined;
}

/** 1文字だけの英数字・記号（アイコンの読み取り）。漢字・かな1文字のボタンは名前として使う。 */
const iconLike = (text: string) => {
  const chars = [...norm(text)];
  return chars.length <= BUTTON_LIKE.iconMaxChars && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text);
};

function nearestLine(context: Context): OcrLine | null {
  if (!context.click) return null;
  const { x, y } = context.click;
  let best: { line: OcrLine; distance: number } | null = null;
  for (const line of context.before) {
    // アイコン（虫眼鏡を「Q」「9」と読む等）の1文字は名前にしない。位置の指定として残し、検証時に今の画面の要素で決める
    if (looksMaskedText(line.text) || iconLike(line.text)) continue;
    const [bx, by, bw, bh] = line.box;
    const dx = Math.max(bx - x, 0, x - (bx + bw)) * context.aspect;
    // 縦のずれを重く見る。リンクやボタンは文字より横に広く、押した行の文字の方が、近くの別の行の文字より確か
    const dy = NEAREST_LINE.verticalWeight * Math.max(by - y, 0, y - (by + bh));
    const distance = Math.hypot(dx, dy);
    if (distance < (best?.distance ?? Infinity)) best = { line, distance };
  }
  return best && best.distance <= NEAREST_LINE.maxDistance ? best.line : null;
}

/**
 * 操作前の文字の半分以上が操作後に見えない（画面が切り替わった）か。
 * 同じ文字か、ほぼ同じ位置の似た文字（OCRの揺れ「8 ログイン」「& ログイン」）が残っていれば、残ったとみなす。
 */
function replaced(before: OcrLine[], after: OcrLine[]): boolean {
  const remaining = new Set(after.map((line) => norm(line.text)));
  const centre = (line: OcrLine) => [line.box[0] + line.box[2] / 2, line.box[1] + line.box[3] / 2] as const;
  const kept = before.filter((line) => remaining.has(norm(line.text)) || after.some((other) => {
    const [[ax, ay], [bx, by]] = [centre(line), centre(other)];
    return Math.abs(ax - bx) <= TEXT_COMPARE.sameSpotTolerance && Math.abs(ay - by) <= TEXT_COMPARE.sameSpotTolerance && alike(line.text, other.text);
  }));
  return kept.length < TEXT_COMPARE.keptFraction * before.length;
}

/** 文字の半分以上が共通する（同じ文言の読み違いとみなす）。 */
function alike(a: string, b: string): boolean {
  const [x, y] = [[...norm(a)], [...norm(b)]];
  if (!x.length || !y.length) return false;
  return x.filter((char) => y.includes(char)).length >= TEXT_COMPARE.alikeFraction * Math.max(x.length, y.length);
}

/**
 * 入力欄をクリックして入力した: クリックした行に新しい文字が現れ、そこにあった文字（placeholder）が消えた。
 * 入力候補の一覧が同時に開く検索欄では変化が大きく、入力の連続変化として切り出せないため、文字の位置で判定する。
 * ボタンの文言の切り替え（「フォロー」→「フォロー中」）は、新旧の文字の一方が他方を含むので除く。
 */
function typedAtClick(context: Context): { text: string; placeholder: OcrLine | null; line: OcrLine } | null {
  const { click, before, after, region } = context;
  if (!click || context.transition.scroll) return null;
  // 画面が切り替わった（操作前の文字の半分以上が消えた）なら入力ではない。文字が少ない画面では面積で判断する
  if (before.length >= TEXT_COMPARE.minLinesForReplaced ? replaced(before, after) : region.w * region.h >= TEXT_COMPARE.switchedArea) return null;
  const row = (line: OcrLine) => click.y >= line.box[1] - TYPED_AT_CLICK.rowSlack && click.y <= line.box[1] + line.box[3] + TYPED_AT_CLICK.rowSlack;
  const known = new Set(before.map((line) => norm(line.text)));
  const line = after.filter((candidate) => row(candidate) && !known.has(norm(candidate.text)) && norm(candidate.text).length >= TYPED_AT_CLICK.minChars
    && !looksMaskedText(candidate.text) && candidate.box[2] <= TYPED_AT_CLICK.maxWidth && candidate.box[3] <= TYPED_AT_CLICK.maxHeight
    && click.x >= candidate.box[0] - TYPED_AT_CLICK.clickLeftSlack && click.x <= candidate.box[0] + candidate.box[2] + TYPED_AT_CLICK.clickRightSlack)
    .sort((a, b) => Math.abs(a.box[0] + a.box[2] / 2 - click.x) - Math.abs(b.box[0] + b.box[2] / 2 - click.x))[0];
  if (!line) return null;
  const overlaps = (other: OcrLine) => other.box[0] < line.box[0] + line.box[2] && line.box[0] < other.box[0] + other.box[2];
  const gone = new Set(after.map((other) => norm(other.text)));
  const previous = before.filter((other) => row(other) && overlaps(other));
  const placeholder = previous.find((other) => !gone.has(norm(other.text))) ?? null;
  // 同じ場所の文字が残っている（入力ではない表示の更新）、または文言の切り替え
  if (previous.length && !placeholder) return null;
  if (placeholder && (norm(line.text).includes(norm(placeholder.text)) || norm(placeholder.text).includes(norm(line.text)))) return null;
  // 押したボタンの見た目が変わって読み違えた（「検索」→「検褱」）: 新旧の文字の半分以上が共通
  if (placeholder && alike(placeholder.text, line.text)) return null;
  let text = line.text.trim();
  // 入力欄の左のアイコン（虫眼鏡など）を1文字として読んだもの
  const icon = /^(\S)\s+(.{2,})$/u.exec(text);
  if (icon && placeholder && line.box[0] < placeholder.box[0] - TYPED_AT_CLICK.iconLeftSlack) text = icon[2]!;
  return { text, placeholder, line };
}

const shortText = (text: string) => [...text.trim()].slice(0, 200).join('');

function intentOf(context: Context, fallback: string): string {
  const { startUs } = context.transition;
  const gap = (s: Segment) => s.startUs <= startUs && s.endUs >= startUs ? 0 : Math.min(Math.abs(s.startUs - startUs), Math.abs(s.endUs - startUs));
  const nearest = [...context.narration].filter((s) => s.text.trim()).sort((a, b) => gap(a) - gap(b) || b.startUs - a.startUs)[0];
  return nearest ? shortText(nearest.text) : fallback;
}

type Names = { secret: (label: string | null) => string };

/** 規則による推定（Fastモード、モデルが使えない場合、秘密情報の入力）。 */
function inferByRules(context: Context, names: Names, redactor: Redactor): Omit<Step, 'id' | 'evidence' | 'segmentIds' | 'knowledgeIds' | 'span' | 'destructive'> | null {
  const { transition, region, before, after } = context;
  const box = transition.changed.length ? union(transition.changed) : null;
  const inputShaped = !!box && box.height <= RULES.inputMaxHeightPx && box.width >= RULES.inputMinAspect * box.height;
  const regionBox = tuple(region);
  const base = { expect: [] as Expectation[], source: '推定' as Step['source'] };
  const label = nearestLabel([...before, ...after], context.core);
  const here = (line: OcrLine) => share(lineBox(line), context.core) >= RULES.hereOverlapShare;
  // 同じ場所の文字の読み違い（押したボタンの見た目の変化で「検索」→「検褱」）は入力した文字に数えない
  const typed = after.filter((line) => here(line) && norm(line.text) !== norm(label?.text ?? '')
    && !before.some((other) => here(other) && (norm(other.text) === norm(line.text) || share(lineBox(other), lineBox(line)) >= RULES.misreadOverlapShare && alike(other.text, line.text))))
    .sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
  const clickedInside = !!context.click && meets({ x: context.click.x, y: context.click.y, w: 0, h: 0 }, region, RULES.clickInsideMargin);
  // 1回しか変化が見えなかった入力: クリックがなく、ごく小さな範囲に新しい文字が現れた
  const smallTyped = !context.click && !transition.scroll && region.w * region.h < RULES.smallTypedArea && !!label
    && (typed.length > 0 || region.w * region.h < RULES.smallTypedBlankArea && after.some((line) => share(lineBox(line), context.core) >= RULES.smallTypedOverlapShare
      && line.box[2] >= RULES.smallTypedMinAspect * line.box[3] && norm(line.text) !== norm(label.text)));
  if (transition.typing || smallTyped || inputShaped && !transition.scroll && (!clickedInside || typed.length > 0)) {
    const secret = secretInput(region, before, after);
    // 入力欄の中にあって入力とともに消えた文字は placeholder。離れたラベルより確かな手がかりなので優先する
    const remaining = new Set(after.map((line) => norm(line.text)));
    const placeholder = secret ? undefined : before.find((line) => here(line) && !remaining.has(norm(line.text)) && !looksMaskedText(line.text)
      && !iconLike(line.text) && !typed.some((entry) => alike(entry.text, line.text)));
    const name = secret ? (secret.label ?? label?.text ?? null) : placeholder?.text ?? label?.text ?? null;
    const target: Target = placeholder ? { placeholder: placeholder.text.slice(0, 200), box: regionBox }
      : name ? { label: name.slice(0, 200), box: regionBox } : { role: 'textbox', box: regionBox };
    if (secret) {
      return { ...base, action: 'fill', target, value: { kind: 'secret', name: names.secret(secret.label) },
        intent: intentOf(context, name ? '「' + name + '」を入力する' : '秘密情報を入力する'), note: '値は録画から読み取っていません。' };
    }
    const text = typed.map((line) => line.text).join(' ').trim();
    // 入力欄の名前も入力された文字も分からない変化は、操作として説明できない
    if (!name && !text && before.length + after.length > 0) return null;
    const intent = intentOf(context, name ? '「' + name + '」に入力する' : '入力する');
    if (!text) {
      return { ...base, action: 'fill', target, source: '未確認', intent,
        value: { kind: 'human', message: (name ? '「' + name + '」' : '入力欄') + 'に入力する値を指定してください。' },
        note: '録画の画面から入力値を読み取れませんでした。' };
    }
    const hit = redactor.contains(text)[0] ?? markedSecret(text);
    return { ...base, action: 'fill', target, intent,
      value: hit ? { kind: 'secret', name: hit } : { kind: 'literal', text: text.slice(0, 2000) } };
  }
  const clickTyped = typedAtClick(context);
  if (clickTyped) {
    const { text, placeholder, line } = clickTyped;
    // パスワード欄なら、読めた文字があっても値にしない（入力経路と同じ扱い）
    const secret = secretInput(region, before, after)
      ?? (placeholder && looksSecretLabel(placeholder.text) ? { label: placeholder.text } : null)
      ?? (label && looksSecretLabel(label.text) ? { label: label.text } : null);
    if (secret) {
      const name = secret.label ?? placeholder?.text ?? label?.text ?? null;
      const target: Target = placeholder ? { placeholder: placeholder.text.slice(0, 200), box: tuple(lineBox(line)) }
        : name ? { label: name.slice(0, 200), box: tuple(lineBox(line)) } : { role: 'textbox', box: tuple(lineBox(line)) };
      return { ...base, action: 'fill', target, value: { kind: 'secret', name: names.secret(secret.label) },
        intent: intentOf(context, name ? '「' + name + '」を入力する' : '秘密情報を入力する'), note: '値は録画から読み取っていません。' };
    }
    const name = placeholder?.text ?? label?.text ?? null;
    const box = tuple(placeholder ? { x: Math.min(line.box[0], placeholder.box[0]), y: line.box[1], w: Math.max(line.box[0] + line.box[2], placeholder.box[0] + placeholder.box[2]) - Math.min(line.box[0], placeholder.box[0]), h: line.box[3] } : lineBox(line));
    const target: Target = placeholder ? { placeholder: placeholder.text.slice(0, 200), box } : label ? { label: label.text.slice(0, 200), box } : { role: 'textbox', box };
    const hit = redactor.contains(text)[0] ?? markedSecret(text);
    return { ...base, action: 'fill', target, intent: intentOf(context, name ? '「' + name + '」に入力する' : '入力する'),
      value: hit ? { kind: 'secret', name: hit } : { kind: 'literal', text: text.slice(0, 2000) } };
  }
  const expected = headline(context);
  const expect: Expectation[] = expected ? [{ kind: 'visible', target: { text: expected.text.slice(0, 200) } }] : [];
  const clicked = (line: OcrLine, note?: string): ReturnType<typeof inferByRules> => {
    const [x, y, w, h] = line.box;
    const within = rowOf(line, before);
    return { ...base, action: 'click', expect, intent: intentOf(context, '「' + line.text.slice(0, 40) + '」をクリックする'),
      target: { ...(buttonLike(line) ? { role: 'button', name: line.text.slice(0, 200) } : { text: line.text.slice(0, 200) }),
        ...(within ? { within: [within] } : {}), box: tuple({ x, y, w, h }) }, ...(note ? { note } : {}) };
  };
  if (context.click) {
    // 押した位置から離れた所の小さな変化で、文字も変わらない（カーソルが動き出した跡、キャレットなど）は操作ではない。
    // チェックボックスのように押した所そのものが変わる場合は残す
    const away = !meets({ x: context.click.x, y: context.click.y, w: 0, h: 0 }, region, RULES.awayMargin);
    if (away && region.w * region.h < RULES.awayMaxArea && !newLines(context).length) return null;
    const line = nearestLine(context);
    if (line) return clicked(line);
    // 文字を読み取れていて、対象の文字も文字の変化もない小さな変化（クリックの波紋の名残など）は操作に数えない
    if (before.length + after.length > 0 && !expected && region.w * region.h < RULES.rippleMaxArea) return null;
    const { x, y } = context.click;
    return { ...base, action: 'click', expect, source: '未確認', intent: intentOf(context, ''),
      target: { box: tuple({ x: x - RULES.blindClickRadius, y: y - RULES.blindClickRadius, w: 2 * RULES.blindClickRadius, h: 2 * RULES.blindClickRadius }) },
      note: '録画の画面から押した対象の文字を読み取れませんでした。' };
  }
  // 画面全体が切り替わったときは、文言の出入りが多く「押した対象」を文言から推定できない
  const switched = region.w * region.h >= TEXT_COMPARE.switchedArea && (before.length < TEXT_COMPARE.minLinesForReplaced || replaced(before, after));
  const effect = switched ? undefined : effectTarget(context);
  if (effect) return clicked(effect, 'クリック位置が録画に写っていないため、操作後に現れた文言から対象を推定しました。');
  if (region.w * region.h >= TEXT_COMPARE.switchedArea) {
    if (context.first) {
      return { ...base, action: 'navigate', expect, source: '未確認', intent: intentOf(context, '画面を開く'),
        note: '録画の最初に画面が表示されました。開くURLは録画から読み取れません。' };
    }
    return { ...base, action: 'wait', expect, intent: intentOf(context, '画面が切り替わるのを待つ'), note: '画面全体が切り替わりました。' };
  }
  if (expected) return { ...base, action: 'assert', expect, intent: intentOf(context, '表示を確認する') };
  return null;
}

// ---------------------------------------------------------------------------
// モデルの出力
// ---------------------------------------------------------------------------

const modelActions = new Set(['click', 'dblclick', 'fill', 'press', 'select', 'check', 'uncheck', 'hover', 'assert', 'wait']);
const targetKeys = ['role', 'name', 'label', 'placeholder', 'text'] as const;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** モデルの1件分の出力を検査し、stepSchemaの部品に合うものだけ返す。nullの項目は省く。 */
export function parseModelStep(raw: unknown, redactor: Redactor): Pick<Step, 'action' | 'target' | 'value' | 'key' | 'expect' | 'intent'> | null {
  if (!isRecord(raw) || Object.keys(raw).some((key) => !['action', 'target', 'value', 'key', 'expect', 'intent'].includes(key))) return null;
  const action = raw.action;
  if (typeof action !== 'string' || !modelActions.has(action) || !Value.Check(stepSchema.properties.action, action)) return null;
  let target: Target | undefined;
  if (raw.target !== undefined && raw.target !== null) {
    if (!isRecord(raw.target)) return null;
    const core = Object.fromEntries(Object.entries(raw.target).filter(([, value]) => value !== null && value !== ''));
    if (!Value.Check(targetCoreSchema, core) || Object.keys(core).some((key) => !(targetKeys as readonly string[]).includes(key))) return null;
    if (Object.keys(core).length) target = core;
  }
  const expect: Expectation[] = [];
  if (!Array.isArray(raw.expect) || raw.expect.length > 5) return null;
  for (const entry of raw.expect) {
    if (!isRecord(entry) || typeof entry.text !== 'string' || !entry.text.trim() || typeof entry.kind !== 'string' ||
        !(recordingExpectations as readonly string[]).includes(entry.kind) || Object.keys(entry).some((key) => key !== 'kind' && key !== 'text')) return null;
    const text = redactor.text(entry.text.trim()).slice(0, 200);
    const expectation = entry.kind === 'visible' || entry.kind === 'hidden'
      ? { kind: entry.kind, target: { text } } : { kind: entry.kind, text: { kind: 'literal', text } };
    if (!Value.Check(expectationSchema, expectation)) return null;
    expect.push(expectation as Expectation);
  }
  if (typeof raw.intent !== 'string' || !Value.Check(stepSchema.properties.intent, raw.intent)) return null;
  let value: Step['value'];
  if (action === 'fill' || action === 'select') {
    if (typeof raw.value !== 'string' || !raw.value) return null;
    const hit = redactor.contains(raw.value)[0] ?? markedSecret(raw.value);
    value = hit ? { kind: 'secret', name: hit } : { kind: 'literal', text: raw.value };
    if (!Value.Check(stepSchema.properties.value!, value)) return null;
  } else if (raw.value !== null && raw.value !== undefined && raw.value !== '') return null;
  let key: string | undefined;
  if (action === 'press') {
    if (typeof raw.key !== 'string' || !Value.Check(stepSchema.properties.key!, raw.key)) return null;
    key = raw.key;
  } else if (raw.key !== undefined && raw.key !== null) return null;
  if (action !== 'wait' && action !== 'assert' && !target) return null;
  return { action: action as Step['action'], ...(target ? { target } : {}), ...(value ? { value } : {}), ...(key ? { key } : {}),
    expect, intent: redactor.text(raw.intent) };
}

// ---------------------------------------------------------------------------
// 画像
// ---------------------------------------------------------------------------

export const ffmpegImage = (config: Config, input: string, filter: string, output: string, signal: AbortSignal) =>
  run(config.ffmpeg, [...ffmpegBase, '-protocol_whitelist', 'file', '-i', input, '-vf', filter,
    '-frames:v', '1', '-update', '1', output], { signal, timeoutMs: IMAGE_COMMAND.timeoutMs });

/** 伏字済みの文字に含まれる秘密情報の名前（［伏字:NAME］）。OCRの文字は保存前に伏字になっている。 */
function markedSecret(text: string): string | undefined {
  return text.match(/［伏字:([A-Z][A-Z0-9_]{0,63})］/)?.[1];
}

/** PNGの幅と高さが一致するか（IHDRを読む）。 */
async function sameSize(path: string, size: { width: number; height: number }) {
  const handle = await open(path, 'r').catch(() => null);
  if (!handle) return false;
  try {
    const header = Buffer.alloc(24);
    const { bytesRead } = await handle.read(header, 0, 24, 0);
    return bytesRead === 24 && header.readUInt32BE(16) === size.width && header.readUInt32BE(20) === size.height;
  } finally { await handle.close(); }
}

export function boxFilter(boxes: NBox[], width: number, height: number, pad: number) {
  // 塗る領域は件数で打ち切らない（秘密の入力欄が末尾にあっても塗る）。重なりの多い場合は外接矩形にまとめる
  if (boxes.length > SECRET_LAYOUT.maxPaintBoxes) {
    const x0 = Math.min(...boxes.map((b) => b.x)); const y0 = Math.min(...boxes.map((b) => b.y));
    const x1 = Math.max(...boxes.map((b) => b.x + b.w)); const y1 = Math.max(...boxes.map((b) => b.y + b.h));
    boxes = [{ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }];
  }
  return [...new Map(boxes.map((box) => {
    const x = Math.max(0, Math.floor(box.x * width) - pad); const y = Math.max(0, Math.floor(box.y * height) - pad);
    const w = Math.min(width - x, Math.ceil(box.w * width) + 2 * pad); const h = Math.min(height - y, Math.ceil(box.h * height) + 2 * pad);
    const text = `drawbox=x=${x}:y=${y}:w=${Math.max(1, w)}:h=${Math.max(1, h)}:color=black:t=fill`;
    return [text, text] as const;
  })).values()].join(',');
}

type Shot = {
  side: 'before' | 'after'; frame: ScreenFrame; reason: string; file: string;
  temp: string | null; reused: StoredEvidence | null;
  lines: OcrLine[]; paint: NBox[];
};

const reasons = { before: '操作前の画面', after: '操作後の画面' } as const;

type Draft = { context: Context; step: NonNullable<ReturnType<typeof inferByRules>>; pair: Shot[]; index: number };

/** 画面録画を解析し、ステップの証拠画像と、シナリオの下書きを返す。 */
/**
 * URLの記録をステップに反映する。録画にはURLが写らないため、開くURL、接続先、遷移後のURLの確認は別に受け取った記録から作る。
 *
 * - 録画の開始時に表示していたURLを、最初の navigate の遷移先にする。最初が navigate でなければ、開く手順を先頭に加える。
 * - 手順の間にURLが変わったら、その手順に url の期待（パスの部分一致）を加える。待機だけの手順でURLが変わった場合は、
 *   アドレスバーやブックマークからの移動かもしれないため、注記で人に確認を求める（操作は変えない）。
 */
export function applyNavigation(steps: Step[], navigation: readonly NavigationEntry[]): { steps: Step[]; origins: string[]; startUrl: string | null } {
  if (!navigation.length || !steps.length) return { steps, origins: [], startUrl: null };
  let origins = [...new Set(navigation.map((entry) => new URL(entry.url).origin))].filter((origin) => origin.length <= 200);
  // 録画の開始時のURL。ページの読み込みは映像に先に現れ、遷移の確定（記録の時刻）が遅れることがあるため、
  // 最初の操作（navigate 以外）より前にある記録の先頭を開始のURLとする
  const firstSpan = steps.find((step) => step.span)?.span;
  const firstAction = steps.find((step) => step.span && step.action !== 'navigate')?.span;
  const startUrl = urlAt(navigation, firstSpan?.startUs ?? 0)
    ?? (navigation[0]!.atUs < (firstAction?.startUs ?? Infinity) ? navigation[0]!.url : null);
  const base = startUrl ? new URL(startUrl).origin : origins[0] ?? new URL(navigation[0]!.url).origin;
  // 開始の接続先を先頭にする（件数の上限で切るときに残す）
  origins = [base, ...origins.filter((origin) => origin !== base)];
  const relative = (url: string) => { const parsed = new URL(url); return parsed.origin === base ? parsed.pathname : parsed.origin + parsed.pathname; };
  let result = steps.map((step) => ({ ...step, expect: [...step.expect] }));
  if (startUrl) {
    const first = result[0]!;
    const note = 'URLの記録から、録画の開始時に表示していた ' + startUrl + ' を開きます。';
    if (first.action === 'navigate') {
      if (!first.url) result[0] = { ...first, url: { kind: 'literal', text: relative(startUrl) }, source: first.source === '未確認' ? '推定' : first.source, note };
    } else if (first.action !== 'human' || result.length > 1) {
      result.unshift({
        id: 'st-000', action: 'navigate', url: { kind: 'literal', text: relative(startUrl) }, expect: [], intent: '画面を開く', source: '推定',
        span: null, segmentIds: [], evidence: {}, destructive: false, knowledgeIds: [], note,
      });
    }
  }
  for (let index = 0; index < result.length; index++) {
    const step = result[index]!;
    if (!step.span || step.action === 'navigate') continue;
    const next = result.slice(index + 1).find((entry) => entry.span)?.span;
    const end = next ? next.startUs : step.span.endUs + ASSEMBLY.navigationAfterUs;
    const before = urlAt(navigation, step.span.startUs);
    const after = urlAt(navigation, end);
    if (!after || after === before) continue;
    const path = relative(after);
    // パスが「/」だけの部分一致は何にでも当てはまる
    const text = path === '/' ? (new URL(after).origin === base ? null : after) : path;
    if (!text || step.expect.length >= 5 || step.expect.some((entry) => entry.kind === 'url')) continue;
    const moved = step.action === 'wait'
      ? 'この間にURLが ' + after + ' に変わりました。アドレスバーやブックマークからの移動であれば、操作を「移動」に変えてください。'
      : '';
    result[index] = { ...step, expect: [...step.expect, { kind: 'url', text: { kind: 'literal', text } }],
      ...(moved ? { note: (step.note ? step.note + ' ' : '') + moved } : {}) };
  }
  result = result.map((step, index) => ({ ...step, id: 'st-' + String(index + 1).padStart(3, '0') }));
  return { steps: result, origins, startUrl };
}

/** 画面の上端（アドレスバー）に写ったURLらしい文字。録画の解像度やウィンドウの範囲によっては読めない。 */
export function addressBarUrl(lines: readonly OcrLine[]): string | null {
  for (const line of [...lines].filter((entry) => entry.box[1] < GEOMETRY.addressBarMaxY).sort((a, b) => a.box[1] - b.box[1])) {
    const text = line.text.normalize('NFKC').trim();
    const match = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(\/\S*)?$/i.exec(text);
    if (!match) continue;
    const url = cleanUrl((/^https?:/i.test(text) ? '' : 'https://') + text);
    if (url) return url;
  }
  return null;
}

export async function analyzeScreen(input: ScreenAnalysisInput): Promise<{
  evidence: StoredEvidence[]; body: ScenarioBody;
  /** 場面画像。keyframeEvidence はそのために新しく作った画像（手順の画像とは別に返す） */
  keyframes: Keyframe[]; keyframeEvidence: StoredEvidence[];
}> {
  const { config, asset, settings, original, segments, mode, directory, prefix, signal, notices, redactor, secretNames, existing } = input;
  const info = asset.info;
  const video = info.video;
  if (!video) throw new Problem(422, '映像トラックがありません。');
  const sample = input.sample ?? await sampleScreen(config, original, info, settings, signal);
  signal.throwIfAborted();
  const imageSize = sample.roi ?? displaySize(video);
  const toUnit = (box: Box): NBox => ({ x: clamp(box.x / sample.width), y: clamp(box.y / sample.height),
    w: clamp(box.width / sample.width), h: clamp(box.height / sample.height) });

  const section = input.section;
  const inRange = sample.transitions.filter(t => !section || (t.startUs < section.endUs && t.endUs >= section.startUs));
  const candidates = inRange.filter(t => !t.scroll);
  if (candidates.length < inRange.length) notices.push('スクロールだけの画面変化 ' + (inRange.length - candidates.length) + ' 件は手順に含めませんでした。');
  const transitions = selectTransitions(candidates, ASSEMBLY.maxTransitions);
  if (candidates.length > transitions.length) {
    notices.push('画面変化 ' + candidates.length + ' 件から対象区間全体にわたって ' + transitions.length + ' 件を選びました。省略された操作を確認してください。');
  }
  const temporary: string[] = [];
  const evidence: StoredEvidence[] = [];
  try {
    // --- 前後の画像を原本から切り出す（既存の同じPTS・理由の画像は使い回す） ---
    const known = new Map(existing.filter((entry) => entry.kind === 'image' && entry.pts !== null && entry.parentId === null)
      .map((entry) => [entry.pts + '|' + entry.reason, entry]));
    const shots: Shot[][] = [];
    for (const [index, transition] of transitions.entries()) {
      const label = String(index + 1).padStart(3, '0');
      const pair: Shot[] = [];
      for (const side of ['before', 'after'] as const) {
        const frame = transition[side];
        const found = known.get(frame.pts + '|' + reasons[side]);
        // 共有範囲を変えた後の画像は使い回さない（切り出しの大きさで判定）
        const reused = found && await sameSize(containedPath(directory, found.path), imageSize) ? found : null;
        const file = prefix + '-step-' + label + '-' + side + '.png';
        pair.push({ side, frame, reason: reasons[side], file, temp: reused ? null : prefix + '-step-' + label + '-' + side + '.tmp.png',
          reused, lines: [], paint: [] });
      }
      shots.push(pair);
    }
    const flat = shots.flat();
    const wanted = [...new Map(flat.filter((shot) => !shot.reused).map((shot) => [shot.frame.pts, shot.frame])).values()]
      .sort((a, b) => a.timeUs - b.timeUs);
    const rawPath = (i: number) => prefix + '-screen-raw-' + String(i).padStart(4, '0') + '.png';
    const samples: FrameSample[] = wanted.map((frame) => ({ pts: frame.pts, timeBase: frame.timeBase, timeUs: frame.timeUs, quality: 0, change: 0 }));
    temporary.push(...wanted.map((_, i) => rawPath(i)));
    await extractFrames(config, original, info, samples, join(directory, prefix + '-screen-raw-%04d.png'), signal);
    const cropFilter = sample.roi ? 'crop=' + sample.roi.width + ':' + sample.roi.height + ':' + sample.roi.x + ':' + sample.roi.y : 'null';
    for (const shot of flat) {
      if (!shot.temp) continue;
      const raw = rawPath(wanted.findIndex((frame) => frame.pts === shot.frame.pts));
      if (!(await stat(containedPath(directory, raw)).catch(() => null))?.size) throw new Problem(422, '原本フレームの抽出を確認できません。');
      temporary.push(shot.temp);
      await ffmpegImage(config, containedPath(directory, raw), cropFilter, containedPath(directory, shot.temp), signal);
    }
    signal.throwIfAborted();

    // --- 文字の読み取り。伏字は、画像を保存・モデルへ渡す前にここで決める ---
    const ocr = input.ocr ?? (config.python && config.ocrModel ? async (paths: string[]) => {
      const result = await localModel(config, 'ocr-lines', config.ocrModel!, { paths }, signal);
      if (!Array.isArray(result) || result.length !== paths.length) throw new Problem(502, '文字読み取りの応答形式が一致しません。');
      return result as OcrLine[][];
    } : undefined);
    let readable = false;
    if (ocr && flat.length) {
      try {
        const results = await ocr(flat.map((shot) => containedPath(directory, shot.temp ?? shot.reused!.path)));
        flat.forEach((shot, i) => {
          const raw = cleanOcrLines(results[i]);
          shot.paint.push(...matchedSecretBoxes(raw, redactor));
          shot.paint.push(...secretValueBoxes(raw));
          shot.lines = raw.map((line) => ({ text: redactor.text(line.text).slice(0, 300), box: line.box,
            score: Number.isFinite(line.score) ? line.score : 0 }));
        });
        readable = true;
      } catch (error) {
        if (signal.aborted) throw error;
        notices.push('画面内の文字を読み取れませんでした。');
      }
    } else if (!ocr) {
      notices.push('文字の読み取りモデルが未設定のため、操作の対象と入力値は画面の文字から特定できません。');
    }
    const hideImages = !redactor.empty && !readable;
    if (hideImages) notices.push('登録済みの秘密情報があるため、文字を読み取れない状態では画面画像を保存せず、操作の推定は映像の変化と発話だけで行いました。');
    signal.throwIfAborted();

    // --- 規則による推定 ---
    const aspect = sample.width / sample.height;
    const registered = [...secretNames];
    const named = new Map<string, string>();
    let generic = 0;
    let passwords = 0;
    const names: Names = {
      secret(label) {
        const key = norm(label ?? '');
        let name = named.get(key);
        if (!name) {
          const passwordLike = !!label && /パスワード|ぱすわーど|暗証|password|passcode|\bpin\b/i.test(label.normalize('NFKC'));
          name = passwordLike ? (registered.length === 1 ? registered[0] : ++passwords === 1 ? 'PASSWORD' : 'PASSWORD_' + passwords)
            : 'SECRET_' + ++generic;
          named.set(key, name);
        }
        return name;
      },
    };
    const drafts: Draft[] = [];
    let dropped = 0;
    for (const [index, transition] of transitions.entries()) {
      const pair = shots[index];
      const region = toUnit(transition.changed.length ? union(transition.changed) : { x: 0, y: 0, width: sample.width, height: sample.height });
      const [beforeLines, afterLines] = [pair[0].lines, pair[1].lines];
      const context: Context = {
        transition, region, core: shrink(region, GEOMETRY.coreInsetPx / sample.width, GEOMETRY.coreInsetPx / sample.height), aspect, before: beforeLines, after: afterLines, first: index === 0,
        click: transition.clickAt ? { x: clamp(transition.clickAt.x / sample.width), y: clamp(transition.clickAt.y / sample.height) } : null,
        narration: segments.filter((s) => s.endUs > transition.startUs - ASSEMBLY.narrationBeforeUs && s.startUs < transition.endUs + ASSEMBLY.narrationAfterUs),
      };
      const step = inferByRules(context, names, redactor);
      if (!step) { dropped++; continue; }
      if (step.value?.kind === 'secret') for (const shot of pair) shot.paint.push({ ...region, x: region.x - SECRET_LAYOUT.paintMargin, y: region.y - SECRET_LAYOUT.paintMargin, w: region.w + 2 * SECRET_LAYOUT.paintMargin, h: region.h + 2 * SECRET_LAYOUT.paintMargin });
      drafts.push({ context, step, pair, index });
    }
    if (dropped) notices.push('操作として説明できない画面変化 ' + dropped + ' 件を手順に含めませんでした。');
    const keep = new Set(drafts.flatMap((draft) => draft.pair));

    // --- 画像の確定（秘密情報の領域を塗りつぶして保存）。不要な一時画像は消す ---
    const records = new Map<Shot, StoredEvidence>();
    for (const shot of flat) {
      if (!keep.has(shot) || hideImages) continue;
      const paint = boxFilter(shot.paint, imageSize.width, imageSize.height, SECRET_LAYOUT.paintPadPx);
      if (shot.reused) {
        // 以前の画像に、今回の照合で塗るべき領域がなければそのまま使う。あれば塗り直した新しい画像にする
        if (!paint) { records.set(shot, shot.reused); continue; }
        // 同じ名前に上書きすることがあるため、一時ファイルを経由する
        const painted = shot.file + '.paint.png';
        temporary.push(painted);
        await ffmpegImage(config, containedPath(directory, shot.reused.path), paint, containedPath(directory, painted), signal);
        await rename(containedPath(directory, painted), containedPath(directory, shot.file));
      } else if (paint) await ffmpegImage(config, containedPath(directory, shot.temp!), paint, containedPath(directory, shot.file), signal);
      else await rename(containedPath(directory, shot.temp!), containedPath(directory, shot.file));
      const record: StoredEvidence = {
        id: randomUUID(), assetId: asset.id, kind: 'image', path: shot.file, pts: shot.frame.pts, timeBase: shot.frame.timeBase,
        startUs: shot.frame.timeUs, endUs: null, reason: shot.reason, parentId: null, streamIndex: video.index,
      };
      records.set(shot, record);
      evidence.push(record);
    }

    // --- 場面画像（画面の状態ごとに1枚）。保存の前に、手順の画像と同じ規則で塗りつぶす ---
    // 秘密情報の入力欄は、入力の後、次に画面全体が切り替わるまでのすべての場面画像で塗る。
    const secretSpans: { startUs: number; endUs: number; box: NBox }[] = [];
    for (const [i, draft] of drafts.entries()) {
      if (draft.step.value?.kind !== 'secret') continue;
      const next = drafts.slice(i + 1).find(({ step }) => step.action === 'navigate' || !!step.note?.includes('画面全体が切り替わりました'));
      const margin = SECRET_LAYOUT.paintMargin;
      const region = draft.context.region;
      secretSpans.push({ startUs: draft.context.transition.startUs, endUs: next ? next.context.transition.startUs : Number.POSITIVE_INFINITY,
        box: { x: region.x - margin, y: region.y - margin, w: region.w + 2 * margin, h: region.h + 2 * margin } });
    }
    const keyframeText = new Map<string, string>();
    const selection = input.skipKeyframes ? { keyframes: [], notices: [] } : screenKeyframes(sample, { durationUs: info.durationUs, perMinute: config.keyframePerMinute, max: config.keyframeMax,
      section: input.section ?? null, exclusions: asset.keyframeExclusions ?? [] });
    notices.push(...selection.notices);
    const scenes = await extractScreenKeyframes({
      config, original, info, roi: sample.roi, assetId: asset.id, candidates: selection.keyframes, directory, prefix,
      existing: [...evidence, ...existing], signal,
      mask: async (images) => {
        if (hideImages) return images.map(() => false);
        let lines: OcrLine[][] | null = null;
        if (ocr) {
          // 1回の呼び出しが打ち切り時間に収まるよう、20枚ずつ読む。1つでも失敗したら読めなかったものとして扱う。
          try {
            const read: OcrLine[][] = [];
            for (let start = 0; start < images.length; start += ocrChunkSize) {
              const chunk = images.slice(start, start + ocrChunkSize);
              const result = await ocr(chunk.map((image) => image.path));
              if (!Array.isArray(result) || result.length !== chunk.length) throw new Problem(502, '文字読み取りの応答形式が一致しません。');
              read.push(...result.map(cleanOcrLines));
            }
            lines = read;
          } catch (error) { if (signal.aborted) throw error; }
        }
        // 秘密情報があるのに文字を読めなければ保存しない
        if (!lines && !redactor.empty) return images.map(() => false);
        for (const [index, image] of images.entries()) {
          const raw = lines?.[index] ?? [];
          const paint = [...matchedSecretBoxes(raw, redactor), ...secretValueBoxes(raw),
            ...secretSpans.filter((span) => image.timeUs >= span.startUs && image.timeUs < span.endUs).map((span) => span.box)];
          const filter = boxFilter(paint, imageSize.width, imageSize.height, SECRET_LAYOUT.paintPadPx);
          if (filter) {
            const painted = image.path + '.paint.png';
            temporary.push(painted);
            await ffmpegImage(config, image.path, filter, painted, signal);
            await rename(painted, image.path);
          }
          const masked = new Set(paint.length ? raw.filter((line) => paint.some((box) => boxesOverlap(lineBox(line), box))) : []);
          const text = raw.filter((line) => !masked.has(line)).map((line) => line.text).join(' ');
          if (lines) keyframeText.set(image.path, redactor.text(text).slice(0, 500));
        }
        return images.map(() => true);
      },
    });
    notices.push(...scenes.notices);
    const keyframeEvidence = scenes.evidence;
    const pathOf = new Map([...existing, ...evidence, ...keyframeEvidence].map((entry) => [entry.id, containedPath(directory, entry.path)]));
    const keyframes: Keyframe[] = scenes.keyframes.map((keyframe) => {
      const text = keyframeText.get(pathOf.get(keyframe.evidenceId) ?? '');
      const before = (asset.keyframes ?? []).find((entry) => entry.evidenceId === keyframe.evidenceId);
      return { ...keyframe, ...(text !== undefined ? { ocr: text } : before?.ocr ? { ocr: before.ocr } : {}) };
    });

    // --- モデルによる推定（秘密情報の入力は規則だけで扱う） ---
    const modelSteps = new Map<number, NonNullable<ReturnType<typeof parseModelStep>>>();
    if (mode !== 'Fast' && config.python && config.visionModel) {
      const targets = drafts.filter((draft) => draft.step.value?.kind !== 'secret' && draft.pair.every((shot) => records.has(shot)));
      if (targets.length) {
        try {
          const requests = [];
          for (const draft of targets) {
            const { context, pair, index } = draft;
            const [width, height] = [imageSize.width, imageSize.height];
            const outline = (box: NBox, color: string, thickness: number | 'fill') => `drawbox=x=${Math.floor(box.x * width)}:y=${Math.floor(box.y * height)}:w=${Math.max(MODEL_INPUT.minOutlinePx, Math.ceil(box.w * width))}:h=${Math.max(MODEL_INPUT.minOutlinePx, Math.ceil(box.h * height))}:color=${color}:t=${thickness}`;
            const { crossHalfWidth, crossHalfThickness, crossVerticalHalfWidth, crossVerticalHalfHeight } = MODEL_INPUT;
            const marks = [outline(context.region, 'red', MODEL_INPUT.regionOutlinePx), ...(context.click ? [
              outline({ x: context.click.x - crossHalfWidth, y: context.click.y - crossHalfThickness, w: 2 * crossHalfWidth, h: 2 * crossHalfThickness }, 'red', 'fill'),
              outline({ x: context.click.x - crossVerticalHalfWidth, y: context.click.y - crossVerticalHalfHeight, w: 2 * crossVerticalHalfWidth, h: 2 * crossVerticalHalfHeight }, 'red', 'fill')] : [])].join(',');
            const paths: string[] = [];
            for (const shot of pair) {
              const out = prefix + '-step-' + String(index + 1).padStart(3, '0') + '-' + shot.side + '.model.png';
              temporary.push(out);
              await ffmpegImage(config, containedPath(directory, records.get(shot)!.path), marks + ",scale='min(" + MODEL_INPUT.maxImageWidthPx + ",iw)':-2", containedPath(directory, out), signal);
              paths.push(containedPath(directory, out));
            }
            const near = [...context.before, ...context.after].filter((line) => meets(lineBox(line), context.region, MODEL_INPUT.nearRegionMargin)
              || context.click !== null && Math.hypot((line.box[0] - context.click.x) * aspect, line.box[1] - context.click.y) < MODEL_INPUT.nearClickDistance);
            requests.push({ before: paths[0], after: paths[1], ocr: [...new Set(near.map((line) => line.text.slice(0, MODEL_INPUT.maxOcrChars)))].slice(0, MODEL_INPUT.maxOcrLines),
              narration: context.narration.map((s) => s.text.slice(0, MODEL_INPUT.maxNarrationChars)).slice(0, MODEL_INPUT.maxNarrations) });
          }
          const results = await localModel(config, 'screen-step', config.visionModel, { requests }, signal);
          if (!Array.isArray(results) || results.length !== targets.length) throw new Problem(502, '操作推定の応答形式が一致しません。');
          let invalid = 0;
          targets.forEach((draft, i) => {
            const parsed = parseModelStep(results[i], redactor);
            if (parsed) modelSteps.set(draft.index, parsed); else invalid++;
          });
          if (invalid) notices.push('モデルの出力を確認できなかった ' + invalid + ' 件の手順は、規則で推定しました。');
        } catch (error) {
          if (signal.aborted) throw error;
          notices.push('操作の推定モデルを使えなかったため、規則で推定しました。');
        }
      }
    } else if (mode !== 'Fast') {
      notices.push('操作の推定モデルが未設定のため、規則で推定しました。');
    }

    // --- ステップとシナリオ ---
    // 接続先は操作を許す範囲なので、ページ本文に書かれたURLからは作らない。画面の上端（アドレスバー）に写ったものだけを候補にする
    const origins = new Set<string>();
    for (const line of flat.flatMap((shot) => shot.lines).filter((entry) => entry.box[1] < GEOMETRY.addressBarMaxY)) {
      for (const match of line.text.normalize('NFKC').matchAll(/https?:\/\/[^\s/?#"'<>()（）、。]+/gi)) {
        try { origins.add(new URL(match[0]).origin); } catch { /* 読み取りの誤りは無視する */ }
      }
    }
    const originList = [...origins].filter((origin) => /^https?:\/\/[^/\s?#]+$/.test(origin) && origin.length <= 200).slice(0, ASSEMBLY.maxOrigins);
    const assemble = (draft: Draft, content: Draft['step']): Step | null => {
      const { context, pair } = draft;
      const [before, after] = pair.map((shot) => records.get(shot)?.id);
      const candidate: Step = {
        ...content, id: 'st-000',
        span: { startUs: Math.round(context.transition.startUs), endUs: Math.round(Math.max(context.transition.endUs, context.transition.startUs)) },
        segmentIds: [...new Set(context.narration.map((s) => s.id))].slice(0, 20),
        evidence: { ...(before ? { before } : {}), ...(after ? { after } : {}) },
        destructive: false, knowledgeIds: [],
      };
      return Value.Check(stepSchema, candidate) ? groundStep(candidate, context.before, context.after, originList) : null;
    };
    const steps: Step[] = [];
    let excluded = 0;
    for (const draft of drafts) {
      const { context } = draft;
      const modelled = modelSteps.get(draft.index);
      let step: Step | null = null;
      if (modelled) {
        let target = modelled.target;
        if (target) {
          const wanted = norm(target.name ?? target.text ?? target.label ?? '');
          const line = wanted ? [...context.before, ...context.after].find((entry) => norm(entry.text).length >= ASSEMBLY.modelTargetMinChars
            && (norm(entry.text).includes(wanted) || wanted.includes(norm(entry.text)))) : undefined;
          target = { ...target, box: line ? tuple(lineBox(line)) : tuple(context.region) };
        }
        step = assemble(draft, { ...modelled, ...(target ? { target } : {}), source: '映像' });
      }
      step ??= assemble(draft, draft.step);
      if (!step) { excluded++; continue; }
      const last = steps.at(-1);
      // 押してから少し遅れて画面が切り替わった（クリックの効果）。切り替えの待ちは押した操作に含める
      if (step && last && step.action === 'wait' && last.action === 'click' && last.span && step.span
        && step.span.startUs - last.span.endUs <= ASSEMBLY.clickWaitGapUs) {
        steps[steps.length - 1] = {
          ...last, span: { startUs: last.span.startUs, endUs: step.span.endUs },
          expect: step.expect.length ? step.expect : last.expect,
          evidence: { ...(last.evidence.before ? { before: last.evidence.before } : {}), ...(step.evidence.after ? { after: step.evidence.after } : {}) },
          segmentIds: [...new Set([...last.segmentIds, ...step.segmentIds])].slice(0, 20),
        };
        continue;
      }
      // 入力欄を押してから入力した: 押した操作は入力に含める（fill が入力欄を選ぶ）
      const clickBox = last?.target?.box;
      const fillBox = step?.target?.box;
      const fieldName = (target: Target | undefined) => norm(target?.placeholder ?? target?.label ?? target?.name ?? target?.text ?? '');
      const sameField = !fieldName(last?.target) || fieldName(last?.target) === fieldName(step?.target);
      if (step && last && step.action === 'fill' && last.action === 'click' && sameField && clickBox && fillBox && last.span && step.span
        && step.span.startUs - last.span.endUs <= ASSEMBLY.fieldClickGapUs
        && clickBox[0] + clickBox[2] / 2 >= fillBox[0] - ASSEMBLY.fieldMargin && clickBox[0] + clickBox[2] / 2 <= fillBox[0] + fillBox[2] + ASSEMBLY.fieldMargin
        && clickBox[1] + clickBox[3] / 2 >= fillBox[1] - ASSEMBLY.fieldMargin && clickBox[1] + clickBox[3] / 2 <= fillBox[1] + fillBox[3] + ASSEMBLY.fieldMargin) {
        steps[steps.length - 1] = { ...step, id: last.id, span: { startUs: last.span.startUs, endUs: step.span.endUs },
          evidence: { ...(last.evidence.before ? { before: last.evidence.before } : {}), ...(step.evidence.after ? { after: step.evidence.after } : {}) },
          segmentIds: [...new Set([...last.segmentIds, ...step.segmentIds])].slice(0, 20) };
        continue;
      }
      // 入力の直後、入力欄の中で名前の分からないクリック（候補の一覧の更新など）は、入力の続き
      const box = step?.target?.box;
      const lastBox = last?.target?.box;
      if (step && last && step.action === 'click' && last.action === 'fill' && box && lastBox && last.span && step.span
        && !(step.target!.role || step.target!.name || step.target!.label || step.target!.text || step.target!.placeholder || step.target!.testId)
        && step.span.startUs - last.span.endUs <= ASSEMBLY.suggestClickGapUs
        && box[0] + box[2] / 2 >= lastBox[0] - ASSEMBLY.suggestMargin && box[0] + box[2] / 2 <= lastBox[0] + lastBox[2] + ASSEMBLY.suggestMargin
        && box[1] + box[3] / 2 >= lastBox[1] - ASSEMBLY.suggestMargin && box[1] + box[3] / 2 <= lastBox[1] + lastBox[3] + ASSEMBLY.suggestMargin) {
        steps[steps.length - 1] = { ...last, span: { startUs: last.span.startUs, endUs: step.span.endUs } };
        continue;
      }
      if (step) steps.push({ ...step, id: 'st-' + String(steps.length + 1).padStart(3, '0') });
    }
    if (excluded) notices.push('形式を確認できない手順 ' + excluded + ' 件を除外しました。');
    if (!steps.length) {
      notices.push('操作として扱える画面の変化を検出できませんでした。');
      steps.push({
        id: 'st-001', action: 'human', value: { kind: 'human', message: 'この録画から操作を検出できませんでした。手順を追加してください。' },
        expect: [], intent: '', source: '未確認', span: null, segmentIds: [], evidence: {}, destructive: false, knowledgeIds: [],
      });
    }
    // URLの記録（録画とは別に受け取る）。登録済みの秘密情報を含むURLは使わない
    let hidden = 0;
    const navigation = (settings.navigation ?? []).filter((entry) => {
      const clean = cleanUrl(entry.url);
      if (clean && redactor.text(clean) === clean) return true;
      hidden++;
      return false;
    });
    if (hidden) notices.push('秘密情報を含むか、使えない形のURLの記録 ' + hidden + ' 件は使いませんでした。');
    const applied = applyNavigation(steps, navigation);
    steps.splice(0, steps.length, ...applied.steps);
    // URLの記録があれば、接続先は記録から作る（文字の読み取りより確か）。接続先は操作を許す範囲なので、増やしたことを人に確認する
    if (applied.origins.length) {
      originList.splice(0, originList.length, ...applied.origins.slice(0, ASSEMBLY.maxOrigins));
      if (applied.origins.length > ASSEMBLY.maxOrigins) notices.push('URLの記録の接続先が' + ASSEMBLY.maxOrigins + '件を超えたため、先頭の' + ASSEMBLY.maxOrigins + '件だけを接続先にしました。');
    }
    const firstLines = drafts[0] ? [...drafts[0].context.before, ...drafts[0].context.after] : [];
    const seen = applied.startUrl ? null : addressBarUrl(firstLines);
    if (seen && steps[0]?.action === 'navigate' && !steps[0].url) {
      steps[0] = { ...steps[0], note: (steps[0].note ? steps[0].note + ' ' : '') + '画面の上端に「' + seen + '」と写っています（文字の読み取り）。正しいか確認してください。' };
    }
    const secrets = [...new Set(steps.flatMap((step) => step.value?.kind === 'secret' ? [step.value.name] : []))].sort();
    const questions: string[] = [];
    if (!originList.length) questions.push('接続先（origins）を設定してください。');
    if (applied.origins.length > 1) {
      questions.push(('URLの記録から接続先を ' + Math.min(ASSEMBLY.maxOrigins, applied.origins.length) + ' 件設定しました（' + originList.join('、')
        + '）。ログインや決済の外部サービスなど、検証で操作を許してよい接続先だけが残っているか確認してください。').slice(0, 500));
    }
    if (secrets.some((name) => !registered.includes(name))) {
      questions.push('録画で値を読み取れない入力があります。保管庫に秘密情報を登録し、対応する名前を確認してください（' + secrets.filter((name) => !registered.includes(name)).join('、') + '）。');
    }
    if (steps.some((step) => step.action === 'navigate' && !step.url)) {
      questions.push('録画からはURLを読み取れません。最初に開いた画面のURLを、画面録画の設定の「URLの記録」に入れて解析し直すか、'
        + '最初の手順の遷移先（baseUrlからの相対パスでもよい）に指定してください。');
    }
    const unconfirmed = steps.filter((step) => step.source === '未確認').length;
    if (unconfirmed) questions.push('録画や画面の文字から裏付けを確認できなかった手順が ' + unconfirmed + ' 件あります。内容を確認してください。');
    return {
      evidence, keyframes, keyframeEvidence,
      body: {
        title: (asset.name + ' の操作').slice(0, 160),
        description: '画面録画「' + asset.name.slice(0, 100) + '」から推定した操作手順の下書きです。実行前に内容を確認してください。',
        baseUrl: { kind: 'param', name: 'BASE_URL' },
        origins: originList,
        parameters: [{ name: 'BASE_URL', kind: 'param', description: '操作する画面の基準URL（例 https://example.com）',
          ...(applied.startUrl ? { example: new URL(applied.startUrl).origin } : originList[0] ? { example: originList[0] }
            : seen ? { example: new URL(seen).origin } : {}) }],
        secrets, steps, questions,
      },
    };
  } finally {
    await Promise.all(temporary.map((file) => rm(containedPath(directory, file), { force: true })));
  }
}

