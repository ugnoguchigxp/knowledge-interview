/**
 * 画面の遷移からステップ候補を作り、OCR・ナレーション・モデルで操作を推定し、裏付けを検査する。
 * 担当: coder C
 */
import { randomUUID } from 'node:crypto';
import { open, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Value } from 'typebox/value';
import { Problem, type Config } from './config.js';
import {
  expectationKinds, expectationSchema, stepSchema, targetCoreSchema, type Expectation, type Mode,
  type ProviderKind, type ScenarioBody, type ScreenSettings, type Segment, type Step, type Target,
} from './contracts.js';
import { containedPath, extractFrames, ffmpegBase, type FrameSample } from './media.js';
import { run } from './process.js';
import { localModel } from './providers.js';
import { looksMaskedText, looksSecretLabel, type Redactor } from './redact.js';
import { displaySize, sampleScreen, type Box, type ScreenFrame, type ScreenTransition } from './screen.js';
import type { Asset, StoredEvidence } from './store.js';

/** OCRの1行。boxは画像に対する0〜1の [x, y, width, height]。 */
export type OcrLine = { text: string; box: [number, number, number, number]; score: number };

const norm = (text: string) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, '');

/** 削除・送信・確定・購入・支払い・承認など、取り消しにくい操作を示す語。 */
export const destructivePattern = /削除|消去|送信|確定|購入|支払|決済|承認|却下|解約|発注|注文|\b(?:delete|remove|submit|confirm|purchase|pay|approve|reject|send|order|checkout)\b/i;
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

export type ScreenAnalysisInput = {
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
};

// ---------------------------------------------------------------------------
// 幾何
// ---------------------------------------------------------------------------

type NBox = { x: number; y: number; w: number; h: number };
const lineBox = (line: OcrLine): NBox => ({ x: line.box[0], y: line.box[1], w: line.box[2], h: line.box[3] });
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
  const [mx, my] = [Math.min(dx, box.w / 4), Math.min(dy, box.h / 4)];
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
    if (share(box, region) >= 0.5 || looksMaskedText(line.text)) continue;
    const middle = box.y + box.h / 2;
    const left = Math.abs(middle - (region.y + region.h / 2)) <= Math.max(region.h, 0.03) && box.x + box.w <= region.x + 0.01
      && region.x - (box.x + box.w) <= 0.35 ? region.x - (box.x + box.w) : Infinity;
    const above = box.y + box.h <= region.y + 0.01 && region.y - (box.y + box.h) <= Math.max(0.07, 2 * region.h)
      && box.x <= region.x + region.w && box.x + box.w >= region.x - 0.15 ? region.y - (box.y + box.h) : Infinity;
    const distance = Math.min(left, above);
    if (distance < (best?.distance ?? Infinity)) best = { line, distance };
  }
  return best?.line ?? null;
}

/** 入力値を読ませてはいけない場所: ●の連続、秘密情報らしいラベルの右または下の値。 */
function secretValueBoxes(lines: OcrLine[]): NBox[] {
  const boxes: NBox[] = [];
  for (const line of lines) {
    if (looksMaskedText(line.text)) boxes.push(lineBox(line));
    if (!looksSecretLabel(line.text) || line.text.length > 24) continue;
    const label = lineBox(line);
    for (const other of lines) {
      if (other === line || looksSecretLabel(other.text)) continue;
      const box = lineBox(other);
      const right = Math.abs(box.y + box.h / 2 - (label.y + label.h / 2)) <= label.h * 0.6
        && box.x >= label.x + label.w - 0.01 && box.x - (label.x + label.w) <= 0.3;
      const below = box.y >= label.y + label.h - 0.005 && box.y - (label.y + label.h) <= label.h * 1.2 && Math.abs(box.x - label.x) <= 0.08;
      if (right || below) boxes.push(box);
    }
  }
  return boxes;
}

/** 変化領域が秘密情報の入力か。●の表示、または秘密情報らしいラベルが手がかり。 */
function secretInput(region: NBox, before: OcrLine[], after: OcrLine[]): { label: string | null } | null {
  const lines = [...before, ...after];
  const masked = lines.some((line) => looksMaskedText(line.text) && meets(lineBox(line), region, 0.01));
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

const newLines = (context: Context) => context.after.filter((line) => meets(lineBox(line), context.region, 0.01)
  && norm(line.text).length >= 2 && !context.before.some((other) => norm(other.text) === norm(line.text)));

/**
 * 操作後に現れた文字のうち、確認に向く見出し・通知。入力欄らしい横長の行と、画面内に複数ある文字
 * （Playwrightで1つに決まらない）は除き、大きな文字のうち最も上にあるものを選ぶ。
 */
function headline(context: Context): OcrLine | undefined {
  const texts = context.after.map((line) => norm(line.text));
  const unique = newLines(context).filter((line) => line.box[2] <= 0.4 && /[\p{L}]{2}/u.test(line.text) && texts.filter((text) => text.includes(norm(line.text))).length === 1);
  const tallest = Math.max(0, ...unique.map((line) => line.box[3]));
  return unique.filter((line) => line.box[3] >= 0.75 * tallest).sort((a, b) => a.box[1] - b.box[1])[0];
}

/** ボタンらしい小さな文字か。 */
const buttonLike = (line: OcrLine) => line.box[2] <= 0.3 && line.box[3] <= 0.1 && line.text.length <= 24;

/**
 * 同じ文字が画面に複数あるとき（表の各行の「編集」など）、同じ行の左端のセルの文字で行を指定する。
 */
function rowOf(line: OcrLine, lines: OcrLine[]): { role: string; name: string; exact: boolean } | undefined {
  if (lines.filter((other) => norm(other.text) === norm(line.text)).length < 2) return undefined;
  const [, y, , h] = line.box;
  const left = lines.filter((other) => other !== line && other.box[0] + other.box[2] <= line.box[0] + 0.005
    && Math.abs(other.box[1] + other.box[3] / 2 - (y + h / 2)) <= 0.6 * Math.max(h, other.box[3]) && norm(other.text).length >= 2)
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
  const found = context.before.filter((line) => buttonLike(line) && norm(line.text).length >= 2 && norm(line.text).length <= 12
    && !after.includes(norm(line.text)) && fresh.some((text) => text.includes(norm(line.text)) && text !== norm(line.text)));
  return new Set(found.map((line) => norm(line.text))).size === 1 ? found[0] : undefined;
}

function nearestLine(context: Context): OcrLine | null {
  if (!context.click) return null;
  const { x, y } = context.click;
  let best: { line: OcrLine; distance: number } | null = null;
  for (const line of context.before) {
    if (looksMaskedText(line.text)) continue;
    const [bx, by, bw, bh] = line.box;
    const dx = Math.max(bx - x, 0, x - (bx + bw)) * context.aspect;
    const dy = Math.max(by - y, 0, y - (by + bh));
    const distance = Math.hypot(dx, dy);
    if (distance < (best?.distance ?? Infinity)) best = { line, distance };
  }
  return best && best.distance <= 0.04 ? best.line : null;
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
  const inputShaped = !!box && box.height <= 64 && box.width >= 2 * box.height;
  const regionBox = tuple(region);
  const base = { expect: [] as Expectation[], source: '推定' as Step['source'] };
  const label = nearestLabel([...before, ...after], context.core);
  const here = (line: OcrLine) => share(lineBox(line), context.core) >= 0.3;
  const typed = after.filter((line) => here(line) && norm(line.text) !== norm(label?.text ?? '')
    && !before.some((other) => here(other) && norm(other.text) === norm(line.text)))
    .sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0]);
  const clickedInside = !!context.click && meets({ x: context.click.x, y: context.click.y, w: 0, h: 0 }, region, 0.02);
  // 1回しか変化が見えなかった入力: クリックがなく、ごく小さな範囲に新しい文字が現れた
  const smallTyped = !context.click && !transition.scroll && region.w * region.h < 0.03 && !!label
    && (typed.length > 0 || region.w * region.h < 0.01 && after.some((line) => share(lineBox(line), context.core) >= 0.5
      && line.box[2] >= 2 * line.box[3] && norm(line.text) !== norm(label.text)));
  if (transition.typing || smallTyped || inputShaped && !transition.scroll && (!clickedInside || typed.length > 0)) {
    const secret = secretInput(region, before, after);
    const name = secret ? (secret.label ?? label?.text ?? null) : label?.text ?? null;
    const target: Target = name ? { label: name.slice(0, 200), box: regionBox } : { role: 'textbox', box: regionBox };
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
    const line = nearestLine(context);
    if (line) return clicked(line);
    // 文字を読み取れていて、対象の文字も文字の変化もない小さな変化（クリックの波紋の名残など）は操作に数えない
    if (before.length + after.length > 0 && !expected && region.w * region.h < 0.05) return null;
    const { x, y } = context.click;
    return { ...base, action: 'click', expect, source: '未確認', intent: intentOf(context, ''),
      target: { box: tuple({ x: x - 0.02, y: y - 0.02, w: 0.04, h: 0.04 }) },
      note: '録画の画面から押した対象の文字を読み取れませんでした。' };
  }
  const effect = effectTarget(context);
  if (effect) return clicked(effect, 'クリック位置が録画に写っていないため、操作後に現れた文言から対象を推定しました。');
  if (region.w * region.h >= 0.5) {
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
        !(expectationKinds as readonly string[]).includes(entry.kind) || Object.keys(entry).some((key) => key !== 'kind' && key !== 'text')) return null;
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

const ffmpegImage = (config: Config, input: string, filter: string, output: string, signal: AbortSignal) =>
  run(config.ffmpeg, [...ffmpegBase, '-protocol_whitelist', 'file', '-i', input, '-vf', filter,
    '-frames:v', '1', '-update', '1', output], { signal, timeoutMs: 120_000 });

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

function boxFilter(boxes: NBox[], width: number, height: number, pad: number) {
  // 塗る領域は件数で打ち切らない（秘密の入力欄が末尾にあっても塗る）。重なりの多い場合は外接矩形にまとめる
  if (boxes.length > 200) {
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
export async function analyzeScreen(input: ScreenAnalysisInput): Promise<{ evidence: StoredEvidence[]; body: ScenarioBody }> {
  const { config, asset, settings, original, segments, mode, directory, prefix, signal, notices, redactor, secretNames, existing } = input;
  const info = asset.info;
  const video = info.video;
  if (!video) throw new Problem(422, '映像トラックがありません。');
  const sample = await sampleScreen(config, original, info, settings, signal);
  signal.throwIfAborted();
  const imageSize = sample.roi ?? displaySize(video);
  const toUnit = (box: Box): NBox => ({ x: clamp(box.x / sample.width), y: clamp(box.y / sample.height),
    w: clamp(box.width / sample.width), h: clamp(box.height / sample.height) });

  let transitions = sample.transitions.filter((transition) => !transition.scroll);
  if (transitions.length < sample.transitions.length) notices.push('スクロールだけの画面変化 ' + (sample.transitions.length - transitions.length) + ' 件は手順に含めませんでした。');
  if (transitions.length > 300) {
    notices.push('画面の変化が300件を超えたため、先頭の300件だけを手順にしました。');
    transitions = transitions.slice(0, 300);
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
          const raw = (Array.isArray(results[i]) ? results[i] : []).filter((line) => typeof line?.text === 'string' && line.text.trim()
            && Array.isArray(line.box) && line.box.length === 4 && line.box.every(Number.isFinite))
            .map((line): OcrLine => ({ ...line, box: tuple({ x: line.box[0], y: line.box[1], w: line.box[2], h: line.box[3] }) }));
          const hits = raw.map((line) => redactor.contains(line.text).length > 0);
          raw.forEach((line, k) => {
            const pair = k + 1 < raw.length && redactor.contains(line.text + raw[k + 1].text).length + redactor.contains(line.text + ' ' + raw[k + 1].text).length > 0;
            if (hits[k] || pair && !hits[k + 1]) shot.paint.push(lineBox(line));
            if (pair && !hits[k + 1]) shot.paint.push(lineBox(raw[k + 1]));
          });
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
        transition, region, core: shrink(region, 8 / sample.width, 8 / sample.height), aspect, before: beforeLines, after: afterLines, first: index === 0,
        click: transition.clickAt ? { x: clamp(transition.clickAt.x / sample.width), y: clamp(transition.clickAt.y / sample.height) } : null,
        narration: segments.filter((s) => s.endUs > transition.startUs - 8_000_000 && s.startUs < transition.endUs + 4_000_000),
      };
      const step = inferByRules(context, names, redactor);
      if (!step) { dropped++; continue; }
      if (step.value?.kind === 'secret') for (const shot of pair) shot.paint.push({ ...region, x: region.x - 0.004, y: region.y - 0.004, w: region.w + 0.008, h: region.h + 0.008 });
      drafts.push({ context, step, pair, index });
    }
    if (dropped) notices.push('操作として説明できない画面変化 ' + dropped + ' 件を手順に含めませんでした。');
    const keep = new Set(drafts.flatMap((draft) => draft.pair));

    // --- 画像の確定（秘密情報の領域を塗りつぶして保存）。不要な一時画像は消す ---
    const records = new Map<Shot, StoredEvidence>();
    for (const shot of flat) {
      if (!keep.has(shot) || hideImages) continue;
      const paint = boxFilter(shot.paint, imageSize.width, imageSize.height, 4);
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
            const outline = (box: NBox, color: string, thickness: number | 'fill') => `drawbox=x=${Math.floor(box.x * width)}:y=${Math.floor(box.y * height)}:w=${Math.max(2, Math.ceil(box.w * width))}:h=${Math.max(2, Math.ceil(box.h * height))}:color=${color}:t=${thickness}`;
            const marks = [outline(context.region, 'red', 4), ...(context.click ? [
              outline({ x: context.click.x - 0.012, y: context.click.y - 0.0015, w: 0.024, h: 0.003 }, 'red', 'fill'),
              outline({ x: context.click.x - 0.0008, y: context.click.y - 0.02, w: 0.0016, h: 0.04 }, 'red', 'fill')] : [])].join(',');
            const paths: string[] = [];
            for (const shot of pair) {
              const out = prefix + '-step-' + String(index + 1).padStart(3, '0') + '-' + shot.side + '.model.png';
              temporary.push(out);
              await ffmpegImage(config, containedPath(directory, records.get(shot)!.path), marks + ",scale='min(1280,iw)':-2", containedPath(directory, out), signal);
              paths.push(containedPath(directory, out));
            }
            const near = [...context.before, ...context.after].filter((line) => meets(lineBox(line), context.region, 0.08)
              || context.click !== null && Math.hypot((line.box[0] - context.click.x) * aspect, line.box[1] - context.click.y) < 0.15);
            requests.push({ before: paths[0], after: paths[1], ocr: [...new Set(near.map((line) => line.text.slice(0, 100)))].slice(0, 24),
              narration: context.narration.map((s) => s.text.slice(0, 300)).slice(0, 6) });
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
    const origins = new Set<string>();
    for (const line of flat.flatMap((shot) => shot.lines)) {
      for (const match of line.text.normalize('NFKC').matchAll(/https?:\/\/[^\s/?#"'<>()（）、。]+/gi)) {
        try { origins.add(new URL(match[0]).origin); } catch { /* 読み取りの誤りは無視する */ }
      }
    }
    const originList = [...origins].filter((origin) => /^https?:\/\/[^/\s?#]+$/.test(origin) && origin.length <= 200).slice(0, 10);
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
    for (const draft of drafts) {
      const { context } = draft;
      const modelled = modelSteps.get(draft.index);
      let step: Step | null = null;
      if (modelled) {
        let target = modelled.target;
        if (target) {
          const wanted = norm(target.name ?? target.text ?? target.label ?? '');
          const line = wanted ? [...context.before, ...context.after].find((entry) => norm(entry.text).length >= 2
            && (norm(entry.text).includes(wanted) || wanted.includes(norm(entry.text)))) : undefined;
          target = { ...target, box: line ? tuple(lineBox(line)) : tuple(context.region) };
        }
        step = assemble(draft, { ...modelled, ...(target ? { target } : {}), source: '映像' });
      }
      step ??= assemble(draft, draft.step);
      if (step) steps.push({ ...step, id: 'st-' + String(steps.length + 1).padStart(3, '0') });
    }
    if (steps.length < drafts.length) notices.push('形式を確認できない手順 ' + (drafts.length - steps.length) + ' 件を除外しました。');
    if (!steps.length) {
      notices.push('操作として扱える画面の変化を検出できませんでした。');
      steps.push({
        id: 'st-001', action: 'human', value: { kind: 'human', message: 'この録画から操作を検出できませんでした。手順を追加してください。' },
        expect: [], intent: '', source: '未確認', span: null, segmentIds: [], evidence: {}, destructive: false, knowledgeIds: [],
      });
    }
    const secrets = [...new Set(steps.flatMap((step) => step.value?.kind === 'secret' ? [step.value.name] : []))].sort();
    const questions: string[] = [];
    if (!originList.length) questions.push('接続先（origins）を設定してください。');
    if (secrets.some((name) => !registered.includes(name))) {
      questions.push('録画で値を読み取れない入力があります。保管庫に秘密情報を登録し、対応する名前を確認してください（' + secrets.filter((name) => !registered.includes(name)).join('、') + '）。');
    }
    if (steps.some((step) => step.action === 'navigate' && !step.url)) questions.push('最初に開く画面のURL（baseUrlからの相対パスでもよい）を指定してください。');
    const unconfirmed = steps.filter((step) => step.source === '未確認').length;
    if (unconfirmed) questions.push('録画や画面の文字から裏付けを確認できなかった手順が ' + unconfirmed + ' 件あります。内容を確認してください。');
    return {
      evidence,
      body: {
        title: (asset.name + ' の操作').slice(0, 160),
        description: '画面録画「' + asset.name.slice(0, 100) + '」から推定した操作手順の下書きです。実行前に内容を確認してください。',
        baseUrl: { kind: 'param', name: 'BASE_URL' },
        origins: originList,
        parameters: [{ name: 'BASE_URL', kind: 'param', description: '操作する画面の基準URL（例 https://example.com）',
          ...(originList[0] ? { example: originList[0] } : {}) }],
        secrets, steps, questions,
      },
    };
  } finally {
    await Promise.all(temporary.map((file) => rm(containedPath(directory, file), { force: true })));
  }
}

