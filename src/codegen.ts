/**
 * シナリオ（OperationStepの列）からPlaywright Testのプロジェクトを決定的に生成する。
 * Webからも読み込むため、Node.jsのモジュールを import しない（純粋関数のみ）。
 *
 * 画面から読んだ文字列は、すべて JSON.stringify で文字列リテラルにするか、1行のコメントに整えてから出力する。
 * 生成コードのロケーターの意味は runtime 側（検証実行）と共通で、変更するときは両方をそろえる。
 */
import { resultModes, selectByLabel } from './scenario-parameters.js';
import { ktBlocker, unanswered } from './kt.js';
import type { Expectation, ScenarioBody, SecretInfo, Step, Target, TargetCore, TextValue } from './contracts.js';

export type GeneratedFile = { path: string; content: string };
export type CodegenOptions = {
  scenarioId: string;
  revisionId: string;
  projectId: string;
  /** 素材名（READMEとコメント用） */
  sourceName: string;
  /** 秘密情報の利用方針。originsが空ならシナリオのoriginsを使う */
  secrets: Pick<SecretInfo, 'name' | 'kind' | 'origins' | 'passwordOnly'>[];
  audience: 'review' | 'approved';
  generatedAt: string;
  /** 実行用の配布では端末内のサンプル値を含めない。 */
  scriptOnly?: boolean;
};

/** 文字列リテラル。行区切り文字（U+2028/2029）もエスケープし、生成物が行単位の道具で壊れないようにする。 */
const q = (value: string) => JSON.stringify(value).replace(/[\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16));
/** コメントや表に出す文字列。改行・行区切り文字を空白にし、コメントを閉じる記号を無害にする。 */
const oneLine = (value: unknown) => String(value ?? '')
  .replace(/[\r\n\u2028\u2029\u0085\v\f]+/g, ' ').replace(/\*\//g, '* /').replace(/\s+/g, ' ').trim();
const regexEscape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 生成コードの中で、実行時の値を正規表現に使うための式。 */
// biome-ignore lint/suspicious/noTemplateCurlyInString: 生成コードに埋め込む正規表現のソース文字列であり、テンプレートリテラルではない。
const runtimeRegexEscape = ".replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')";

/** 原本の時刻を mm:ss.mmm にする。 */
export function timecode(us: number): string {
  const ms = Math.max(0, Math.round(us / 1000));
  const pad = (n: number, width: number) => String(n).padStart(width, '0');
  return pad(Math.floor(ms / 60_000), 2) + ':' + pad(Math.floor(ms / 1000) % 60, 2) + '.' + pad(ms % 1000, 3);
}

/** ファイル名に使える英数字のスラッグ。作れなければ scenario。 */
export function scenarioSlug(title: string): string {
  const slug = title.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'scenario';
}

// ---------------------------------------------------------------------------
// ロケーター
// ---------------------------------------------------------------------------

function core(t: TargetCore): string | null {
  const exact = (fallback: boolean) => typeof t.exact === 'boolean' ? t.exact : fallback;
  if (t.role) {
    const options = t.name ? ', { name: ' + q(t.name) + ', exact: ' + exact(true) + ' }' : '';
    return 'getByRole(' + q(t.role) + options + ')';
  }
  if (t.label) return 'getByLabel(' + q(t.label) + ', { exact: ' + exact(true) + ' })';
  if (t.placeholder) return 'getByPlaceholder(' + q(t.placeholder) + ', { exact: ' + exact(true) + ' })';
  if (t.text) return 'getByText(' + q(t.text) + ', { exact: ' + exact(false) + ' })';
  if (t.testId) return 'getByTestId(' + q(t.testId) + ')';
  return null;
}

/**
 * 要素の指定をPlaywrightのロケーター式にする。指定できなければnull。
 * frame → within（順に） → 本体の順に絞り込む。座標（box）は使わない。
 */
export function locatorExpression(target: Target, root = 'page'): string | null {
  let expression = root;
  if (target.frame) expression += '.frameLocator(' + q('iframe[title=' + q(target.frame) + ']') + ')';
  for (const scope of target.within ?? []) {
    const part = core(scope);
    if (!part) return null;
    expression += '.' + part;
  }
  const own = core(target);
  return own ? expression + '.' + own : null;
}

// ---------------------------------------------------------------------------
// 点検
// ---------------------------------------------------------------------------

const targetActions = new Set(['click', 'dblclick', 'hover', 'check', 'uncheck', 'fill', 'select', 'upload']);
const stepTarget = (step: Step): Target | undefined => step.resolved ?? step.target;
type AnyValue = { kind: string; name?: string; text?: string; message?: string } | undefined;

const sensitiveNames = (body: ScenarioBody) => new Set(body.parameters.filter((p) => p.kind === 'sensitive').map((p) => p.name));

/** 相対パスをbaseUrlと結合する。baseUrlが実行時の値（param）なら null。 */
function literalUrl(body: ScenarioBody, url: TextValue | undefined): string | null {
  const base = body.baseUrl.kind === 'literal' ? body.baseUrl.text : null;
  if (!url) return base;
  if (url.kind !== 'literal') return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url.text)) return url.text;
  return base === null ? null : base.replace(/\/+$/, '') + '/' + url.text.replace(/^\/+/, '');
}
const originOf = (url: string) => { try { return new URL(url).origin; } catch { return null; } };

/** シナリオの問題点（secretのexpect利用、未定義のパラメータ・秘密情報、未確認のステップ等）。空なら生成できる。 */
export function lintScenario(body: ScenarioBody, secretNames: readonly string[]): string[] {
  const problems: string[] = [];
  const add = (message: string) => { if (!problems.includes(message)) problems.push(message); };
  const registered = new Set(secretNames);
  const sensitive = sensitiveNames(body);
  const declaredParams = new Set(body.parameters.map((p) => p.name));
  const declaredSecrets = new Set([...body.secrets, ...sensitive]);

  const blocked = ktBlocker(body);
  if (blocked) add(blocked);
  if (body.origins.length === 0) add('接続先（origins）が1件もありません。');
  for (const name of declaredSecrets) {
    if (!registered.has(name)) add('秘密情報 ' + name + ' がプロジェクトに登録されていません。');
  }
  const useParam = (where: string, name: string | undefined, allowSensitive: boolean) => {
    if (!name) return;
    if (!declaredParams.has(name)) add(where + ': パラメータ ' + name + ' が parameters に宣言されていません。');
    else if (sensitive.has(name) && !allowSensitive) add(where + ': 機密パラメータ ' + name + ' は入力欄への入力以外には使えません。');
  };
  const useText = (where: string, value: AnyValue) => {
    if (!value) return;
    if (value.kind === 'secret') add(where + ': 秘密情報 ' + value.name + ' は使えません（fill の値にだけ使えます）。');
    else if (value.kind === 'param') useParam(where, value.name, false);
  };
  if (body.baseUrl.kind === 'param') useParam('baseUrl', body.baseUrl.name, false);

  body.steps.forEach((step, index) => {
    const where = 'ステップ' + (index + 1) + '（' + oneLine(step.id) + '）';
    if (step.source === '未確認') add(where + ': 根拠が未確認です。画面と発話で確認してください。');
    if (step.value?.kind === 'secret') {
      if (!declaredSecrets.has(step.value.name)) add(where + ': 秘密情報 ' + step.value.name + ' が secrets に宣言されていません。');
      if (step.action !== 'fill') add(where + ': 秘密情報は fill の値にだけ使えます。');
    } else if (step.value?.kind === 'param') {
      useParam(where, step.value.name, step.action === 'fill');
    }
    useText(where, step.url);
    for (const e of [...step.expect, ...(step.when ? [step.when] : [])]) {
      useText(where, e.text);
      if (e.kind === 'exactText' && e.text?.kind === 'literal' && !e.text.text.trim()) add(where + ' 完全一致で確認する文字を指定してください。');
      if (e.kind === 'result') {
        if (!e.result?.emptyText.trim()) add(where + ': 0件の場合に表示される文言を指定してください。');
        if (!e.result?.mode) add(where + ': 検索結果の期待値を切り替えるパラメータが必要です。');
        else useParam(where, e.result.mode, false);
      }
      if (!['url', 'text', 'title', 'exactText'].includes(e.kind)) {
        if (!e.target || !locatorExpression(e.target)) add(where + ': 期待状態・条件の要素を特定できません。');
      } else if (e.target && !locatorExpression(e.target)) {
        add(where + ': 期待状態・条件の要素を特定できません。');
      }
      if (!['visible', 'hidden', 'checked', 'unchecked'].includes(e.kind) && !e.text) add(where + ': 期待状態に比べる文字がありません。');
    }
    if (targetActions.has(step.action)) {
      const target = stepTarget(step);
      if (!target || !locatorExpression(target)) {
        add(where + ': 操作する要素を特定できません（role・label・placeholder・text・testId のいずれかが必要です）。');
      }
    }
    if (['fill', 'select', 'upload'].includes(step.action) && !step.value) add(where + ': ' + step.action + ' には値が必要です。');
    if (step.action === 'upload' && step.value?.kind === 'literal'
      && (/^([/\\~]|[A-Za-z]:)/.test(step.value.text) || step.value.text.split(/[/\\]/).includes('..'))) {
      add(where + ': 添付するファイルは、生成したテストのフォルダからの相対パスにしてください（絶対パスと .. は使えません）。');
    }
    if (step.action === 'press' && !step.key) add(where + ': press にはキーが必要です。');
    if (step.action === 'navigate') {
      const url = literalUrl(body, step.url);
      const origin = url ? originOf(url) : null;
      if (url && !origin) add(where + ': 遷移先のURLが正しくありません。');
      else if (origin && body.origins.length > 0 && !body.origins.map(originOf).includes(origin)) {
        add(where + ': 遷移先 ' + origin + ' が接続先（origins）に含まれていません。');
      }
    }
  });
  return problems;
}

// ---------------------------------------------------------------------------
// 生成
// ---------------------------------------------------------------------------

const textExpression = (value: AnyValue): string | null =>
  value?.kind === 'literal' ? q(value.text ?? '') : value?.kind === 'param' ? 'param(' + q(value.name ?? '') + ')' : null;

function resultExpression(e: Expectation, scope: string | null, text: string | null) {
  if (!scope || !text || !e.result?.mode || !e.result.emptyText.trim()) return null;
  return '(param(' + q(e.result.mode) + ') === "empty" ? page.getByText(' + q(e.result.emptyText) +
    ', { exact: true }) : ' + scope + '.getByText(' + text + ', { exact: true }).first())';
}

/** 実行する条件の式（when）。 */
function condition(when: Expectation): string | null {
  const text = textExpression(when.text);
  const located = when.target ? locatorExpression(when.target) : null;
  if (when.target && !located) return null;
  switch (when.kind) {
    case 'exactText': return text ? 'await ' + (located ?? 'page') + '.getByText(' + text + ', { exact: true }).isVisible()' : null;
    case 'result': {
      const expression = resultExpression(when, located, text);
      return expression ? 'await ' + expression + '.isVisible()' : null;
    }
    case 'visible': return located ? 'await ' + located + '.isVisible()' : null;
    case 'hidden': return located ? 'await ' + located + '.isHidden()' : null;
    case 'checked': case 'unchecked': return located ? 'await ' + located + '.isChecked() === ' + (when.kind === 'checked') : null;
    case 'value': return located && text ? 'await ' + located + '.inputValue() === ' + text : null;
    case 'selected': return located && text ? 'await ' + located + ".locator('option:checked').evaluate(o => Reflect.get(o, 'label')) === " + text : null;
    case 'text': return text ? "(await " + (located ?? "page.locator('body')") + ".allTextContents()).join('').includes(" + text + ')' : null;
    case 'url': return text ? 'page.url().includes(' + text + ')' : null;
    case 'title': return text ? '(await page.title()).includes(' + text + ')' : null;
  }
}

/** 期待状態の文。作れなければ理由の文字列。 */
function expectation(e: Expectation): { code: string } | { problem: string } {
  const text = textExpression(e.text);
  if (e.text && !text) return { problem: '期待状態に秘密情報は使えません' };
  const located = e.target ? locatorExpression(e.target) : null;
  if (e.target && !located) return { problem: '期待状態の要素を特定できません' };
  switch (e.kind) {
    case 'exactText': return text ? { code: 'await expect(' + (located ?? 'page') + '.getByText(' + text + ', { exact: true })).toBeVisible();' }
      : { problem: '完全一致で確認する文字を指定してください' };
    case 'result': {
      const expression = resultExpression(e, located, text);
      return expression ? { code: 'await expect(' + expression + ').toBeVisible();' } : { problem: '検索結果の照合に必要な設定がありません' };
    }
    case 'checked': case 'unchecked':
      return located ? { code: 'await expect(' + located + ').toBeChecked({ checked: ' + (e.kind === 'checked') + ' });' }
        : { problem: 'チェック欄を特定できません' };
    case 'value': case 'selected':
      if (!located || !text) return { problem: '照合する欄と値が必要です' };
      return { code: 'await expect(' + located + (e.kind === 'selected'
        ? ".locator('option:checked')).toHaveJSProperty('label', " : ').toHaveValue(') + text + ');' };
    case 'visible':
    case 'hidden':
      if (!located) return { problem: '期待状態の要素を特定できません' };
      return { code: 'await expect(' + located + (e.kind === 'visible' ? ').toBeVisible();' : ').toBeHidden();') };
    case 'text':
      return text ? { code: 'await expect(' + (located ?? "page.locator('body')") + ').toContainText(' + text + ');' }
        : { problem: '期待状態に比べる文字がありません' };
    case 'url':
    case 'title': {
      if (!text) return { problem: '期待状態に比べる文字がありません' };
      const pattern = e.text?.kind === 'literal' ? q(regexEscape(e.text.text)) : text + runtimeRegexEscape;
      return { code: 'await expect(page).' + (e.kind === 'url' ? 'toHaveURL' : 'toHaveTitle') + '(new RegExp(' + pattern + '));' };
    }
  }
}

/** navigateの遷移先の式。 */
function urlExpression(body: ScenarioBody, url: TextValue | undefined): string {
  const literal = literalUrl(body, url);
  if (literal !== null) return q(literal);
  const base = body.baseUrl.kind === 'param' ? 'param(' + q(body.baseUrl.name) + ')' : q(body.baseUrl.text);
  if (!url) return base;
  if (url.kind === 'param') return 'new URL(param(' + q(url.name) + '), ' + base + ').href';
  return base + ".replace(/\\/+$/, '') + " + q('/' + url.text.replace(/^\/+/, ''));
}

type Built = { lines: string[]; problems: string[] };

function action(body: ScenarioBody, step: Step, sensitive: Set<string>): Built {
  const lines: string[] = [];
  const problems: string[] = [];
  const target = stepTarget(step);
  const located = target ? locatorExpression(target) : null;
  const value = step.value as AnyValue;
  const block = (reason: string) => { problems.push(reason); };
  const needTarget = (): string | null => {
    if (!located) block('要素を特定できません');
    return located;
  };
  switch (step.action) {
    case 'navigate':
      lines.push('await page.goto(' + urlExpression(body, step.url) + ');');
      break;
    case 'click': case 'dblclick': case 'hover': case 'check': case 'uncheck': {
      const loc = needTarget();
      if (loc) lines.push('await ' + loc + '.' + step.action + '();');
      break;
    }
    case 'fill': {
      const loc = needTarget();
      if (!loc) break;
      if (value?.kind === 'literal') lines.push('await ' + loc + '.fill(' + q(value.text ?? '') + ');');
      else if (value?.kind === 'secret' || (value?.kind === 'param' && sensitive.has(value.name ?? ''))) {
        lines.push('await fillSecret(' + loc + ', ' + q(value.name ?? '') + ');');
      } else if (value?.kind === 'param') lines.push('await ' + loc + '.fill(param(' + q(value.name ?? '') + '));');
      else if (value?.kind === 'human') {
        lines.push('await askHuman(page, {', '  id: ' + q(step.id) + ', message: ' + q(value.message ?? ''),
          '  target: ' + loc + ',', '  done: async () => { await expect(' + loc + ').not.toBeEmpty(); },', '});');
      } else block('入力する値がありません');
      break;
    }
    case 'select': case 'upload': {
      const loc = needTarget();
      if (!loc) break;
      const text = value?.kind === 'literal' || value?.kind === 'param' ? textExpression(value) : null;
      if (!text) block('値が指定されていないか、使えない種別です');
      else if (value?.kind === 'param' && sensitive.has(value.name ?? '')) block('機密パラメータは入力欄への入力以外には使えません');
      else if (step.action === 'select' && selectByLabel(step)) {
        lines.push('await ' + loc + '.selectOption({ label: ' + text + ' });');
      } else lines.push('await ' + loc + (step.action === 'select' ? '.selectOption(' : '.setInputFiles(') + text + ');');
      break;
    }
    case 'press':
      if (!step.key) block('キーがありません');
      else lines.push('await ' + (located ? located + '.press(' : 'page.keyboard.press(') + q(step.key) + ');');
      break;
    case 'dialog':
      lines.push('// ダイアログへの応答を先に登録するため、開く操作より前のステップに置く。',
        "page.once('dialog', (dialog) => dialog." + (value?.kind === 'literal' && value.text === 'dismiss' ? 'dismiss' : 'accept') + '());');
      break;
    case 'wait': case 'assert':
      if (step.expect.length === 0) lines.push('// 待機する状態の指定がありません（Playwrightの自動待機に任せる）。');
      break;
    case 'human': {
      const message = value?.kind === 'human' ? value.message ?? '' : step.intent;
      const checks: string[] = [];
      for (const e of step.expect) {
        const built = expectation(e);
        if ('code' in built) checks.push('  ' + built.code); else block(built.problem);
      }
      lines.push('await askHuman(page, {', '  id: ' + q(step.id) + ', message: ' + q(message) + ',');
      if (checks.length === 0) lines.push('  confirm: true,');
      else lines.push('  done: async () => {', ...checks.map((c) => '  ' + c), '  },');
      lines.push('});');
      // 期待状態は done に含めたので、後続の確認では出力しない。
      return { lines, problems };
    }
  }
  return { lines, problems };
}

function renderStep(body: ScenarioBody, step: Step, index: number, sensitive: Set<string>): string[] {
  const number = index + 1;
  if (step.review?.state === 'excluded') return ['  // 実行対象外　' + oneLine(step.intent) + (step.span ? '　' + timecode(step.span.startUs) : '')];
  const time = step.span ? timecode(step.span.startUs) : null;
  const title = (oneLine(step.intent) || step.action + ' ' + oneLine(step.id)) + (time ? '（原本 ' + time + '）' : '');
  const comments: string[] = [];
  if (step.intent) comments.push('// 目的: ' + oneLine(step.intent));
  if (step.knowledgeIds.length) comments.push('// 知識: ' + step.knowledgeIds.map(oneLine).join(', '));
  if (step.note) comments.push('// 注記: ' + oneLine(step.note));
  if (step.review && unanswered(step)) comments.push('// 確認待ち　' + oneLine(step.review.prompt));

  const problems: string[] = [];
  let guard: string | null = null;
  if (step.when) {
    guard = condition(step.when);
    if (step.when.text && step.when.text.kind !== 'literal' && step.when.text.kind !== 'param') problems.push('条件に秘密情報は使えません');
    else if (!guard) problems.push('実行条件を作れません');
  }
  const body_: string[] = [];
  if (step.destructive) body_.push('await confirmDestructive(page, ' + q(step.intent || step.id) + ');');
  const built = action(body, step, sensitive);
  problems.push(...built.problems);
  body_.push(...built.lines);
  if (step.action !== 'human') {
    for (const e of step.expect) {
      const result = expectation(e);
      if ('code' in result) body_.push(result.code); else problems.push(result.problem);
    }
  }

  const inner: string[] = [];
  if (problems.length > 0) {
    inner.push('test.fixme(true, ' + q(problems[0] + ': ステップ' + number + (time ? '（原本 ' + time + '）' : '')) + ');');
    for (const problem of problems.slice(1)) inner.push('// 要確認: ' + oneLine(problem));
  } else if (guard) {
    inner.push('if (' + guard + ') {', ...body_.map((l) => '  ' + l), '}');
  } else {
    inner.push(...body_);
  }
  return ['  await test.step(' + q(title) + ', async () => {', ...[...comments, ...inner].map((l) => '    ' + l), '  });'];
}

/** tests/<slug>.spec.ts の本文。 */
export function generateSpec(body: ScenarioBody, options: CodegenOptions): string {
  const sensitive = sensitiveNames(body);
  const blocked = ktBlocker(body);
  const lines = [
    "import { test, expect } from '@playwright/test';",
    "import { askHuman, confirmDestructive, fillSecret, guardOrigins, param } from '../ki-runtime';",
    '',
    '// Knowledge Interview が生成したシナリオです。手順を直すときは、アプリ側でシナリオを編集して再生成してください。',
    '// 素材: ' + oneLine(options.sourceName) + ' / シナリオ: ' + oneLine(options.scenarioId) + ' / 版: ' + oneLine(options.revisionId)
      + ' / ' + (options.audience === 'approved' ? '承認済み' : 'レビュー用（未承認）') + ' / 生成: ' + oneLine(options.generatedAt),
    ...(blocked ? ['// ' + blocked] : []),
    ...(body.description ? ['// 概要: ' + oneLine(body.description)] : []),
    '',
    (blocked ? 'test.skip(' : 'test(') + q(body.title) + ', async ({ page }) => {',
    '  await guardOrigins(page.context());',
  ];
  const modes = resultModes(body);
  const inputs = new Set<string>();
  for (const step of body.steps) {
    if (step.review?.state === 'excluded') continue;
    if (body.recordingRange?.method === 'recording' && !step.when && step.value?.kind === 'param' && !sensitive.has(step.value.name)) {
      inputs.add(step.value.name);
    }
    for (const e of [...step.expect, ...(step.when ? [step.when] : [])]) {
      if (e.kind !== 'result' && e.kind !== 'exactText') continue;
      if (e.text?.kind === 'param') inputs.add(e.text.name);
    }
  }
  for (const name of modes) {
    lines.push('  if (!["match", "empty"].includes(param(' + q(name) + '))) throw new Error(' +
      q('KI_PARAM_' + name + ' に match または empty を指定してください。') + ');');
  }
  for (const name of inputs) {
    lines.push('  if (!param(' + q(name) + ').trim()) throw new Error(' + q('KI_PARAM_' + name + ' を指定してください。') + ');');
  }
  body.steps.forEach((step, index) => { lines.push('', ...renderStep(body, step, index, sensitive)); });
  lines.push('});', '');
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// プロジェクト一式
// ---------------------------------------------------------------------------

const tableCell = (value: unknown) => oneLine(value).replace(/\|/g, '\\|') || '-';

function readme(body: ScenarioBody, options: CodegenOptions, slug: string, secretNames: string[]): string {
  const sensitive = sensitiveNames(body);
  const params = body.parameters.filter((p) => p.kind === 'param');
  const blocked = ktBlocker(body);
  const rows = body.steps.map((step, i) => '| ' + (i + 1) + ' | ' + (step.span ? timecode(step.span.startUs) : '-') + ' | ' + step.source
    + ' | ' + step.action + ' | ' + tableCell(step.intent) + ' |');
  const humans = body.steps.map((s, i) => ({ s, n: i + 1 })).filter(({ s }) => s.action === 'human' || s.value?.kind === 'human');
  const destructive = body.steps.map((s, i) => ({ s, n: i + 1 })).filter(({ s }) => s.destructive);
  const list = (items: { s: Step; n: number }[]) => items.length ? items.map(({ s, n }) =>
    '- ステップ' + n + (s.span ? '（原本 ' + timecode(s.span.startUs) + '）' : '') + ': ' + oneLine(s.intent || s.id)).join('\n') : '- なし';
  return [
    '# ' + oneLine(body.title),
    '',
    oneLine(body.description),
    '',
    '素材「' + oneLine(options.sourceName) + '」の画面操作から Knowledge Interview が生成したPlaywright Testのプロジェクトです。'
      + (options.audience === 'approved'
        ? '承認済みの版から作っています。'
        : 'レビュー用（未承認）の版から作っています。承認前の手順を含むため、検証用の環境でだけ実行してください。'),
    '',
    ...(blocked ? ['## KT の確認待ち', '', blocked + ' この版はテストをスキップします。アプリで回答し、保存した版を再出力してください。', '',
      ...body.steps.flatMap((s, i) => s.review && unanswered(s)
        ? ['- ステップ ' + (i + 1) + (s.span ? '（' + timecode(s.span.startUs) + '）' : '') + '　' + oneLine(s.review.prompt)] : []), ''] : []),
    '## 実行方法',
    '',
    '```sh',
    'npm i -D @playwright/test',
    'cp .env.example .env   # 値を入れる（.env は git に入れない）',
    'npx playwright test',
    'KI_HEADED=1 npx playwright test   # 画面を表示して実行（人への依頼ステップに必要）',
    '```',
    '',
    '操作を許す接続先は `ki.config.json` の `origins` に限られます。それ以外への遷移は止まります。',
    '',
    '## 環境変数',
    '',
    ...[...resultModes(body)].flatMap(name => [
      '`KI_PARAM_' + name + '` に `match` を指定すると、結果の中に指定した値が表示されることを完全一致で確認します。' +
      '`empty` を指定すると、0件を示す表示と照合します。期待値はテストの前に選んでください。', '',
    ]),
    '| 名前 | 内容 |',
    '| --- | --- |',
    ...params.map((p) => '| `KI_PARAM_' + p.name + '` | ' + tableCell(p.description) + (p.example ? '（例: ' + tableCell(p.example) + '）' : '') + ' |'),
    ...secretNames.map((name) => '| `KI_SECRET_' + name + '` | 秘密情報。OSの資格情報ストア（サービス名 `knowledge-interview/<project>`）からも読めます。未設定で画面表示なら入力を依頼します。 |'),
    '| `KI_HEADED` | `1` で画面を表示して実行します。 |',
    '| `KI_ALLOW_DESTRUCTIVE` | `1` で、削除・送信などの確認を省いて実行します。CIでは明示したときだけ使ってください。 |',
    '',
    '## 人に依頼するステップ',
    '',
    '多要素認証やCAPTCHAなどは、画面表示で実行し、案内の「続行」を押してください。画面なしの実行では失敗します。',
    '',
    list(humans),
    '',
    '## 破壊的な操作を含むステップ',
    '',
    '実行前に確認を求めます。本番環境では実行しないでください。',
    '',
    list(destructive),
    '',
    '## 原本との対応',
    '',
    '| 番号 | 原本の時刻 | 根拠 | 操作 | 目的 |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '## 前提',
    '',
    '- 検証環境のデータが録画時と異なると、要素が見つからないことがあります。データの準備は利用者が行ってください。',
    '- 座標によるクリックは生成しません。要素を特定できないステップは `test.fixme` になります。',
    ...(sensitive.size ? ['- 秘密情報の値はこのプロジェクトに含まれません。'] : []),
    '',
    '生成: ' + oneLine(options.generatedAt) + ' / スペック: `tests/' + slug + '.spec.ts`',
    '',
  ].join('\n');
}

/**
 * プロジェクト一式。spec、ki-runtime.ts（runtimeSourceをそのまま）、playwright.config.ts、ki.config.json、
 * .env.example、README.md、package.json、.gitignore を返す。証拠画像は呼び出し側が追加する。
 */
export function generateProject(body: ScenarioBody, options: CodegenOptions, runtimeSource: string): GeneratedFile[] {
  if (options.scriptOnly) body = { ...body, parameters: body.parameters.map(({ example: _example, ...p }) => p) };
  const slug = scenarioSlug(body.title);
  const policies = new Map(options.secrets.map((s) => [s.name, s]));
  const names = [...new Set([...body.secrets, ...sensitiveNames(body)])];
  const secrets = Object.fromEntries(names.map((name) => {
    const policy = policies.get(name);
    return [name, {
      origins: policy && policy.origins.length > 0 ? policy.origins : body.origins,
      passwordOnly: policy ? policy.passwordOnly : true,
    }];
  }));
  const config = { project: options.projectId, origins: body.origins, secrets };

  const sensitive = sensitiveNames(body);
  const envLines = ['# パラメータ（KI_PARAM_<名前>）'];
  const paramNames = new Set<string>();
  const params = body.parameters.filter((p) => p.kind === 'param');
  if (body.baseUrl.kind === 'param' && !params.some((p) => p.name === (body.baseUrl as { name: string }).name)) {
    envLines.push('KI_PARAM_' + body.baseUrl.name + '=');
    paramNames.add(body.baseUrl.name);
  }
  const modes = resultModes(body);
  for (const p of params) {
    if (paramNames.has(p.name)) continue;
    paramNames.add(p.name);
    if (p.description) envLines.push('# ' + oneLine(p.description));
    if (modes.has(p.name)) envLines.push('# match（指定した値がある）または empty（0件）');
    if (p.example) envLines.push('# 例: ' + oneLine(p.example));
    envLines.push('KI_PARAM_' + p.name + '=');
  }
  envLines.push('', '# 秘密情報（KI_SECRET_<名前>）。値はここに書かず、実行時に環境変数か資格情報ストアから渡す。');
  for (const name of names) {
    const description = body.parameters.find((p) => p.name === name && sensitive.has(name))?.description;
    if (description) envLines.push('# ' + oneLine(description));
    envLines.push('KI_SECRET_' + name + '=');
  }

  const playwrightConfig = [
    "import { join } from 'node:path';",
    "import { defineConfig } from '@playwright/test';",
    '',
    '// .env があれば読み込む（すでにある環境変数は上書きしない）。',
    "try { process.loadEnvFile(join(__dirname, '.env')); } catch { /* なければ環境変数だけを使う */ }",
    "process.env.KI_RUNTIME_CONFIG ??= join(__dirname, 'ki.config.json');",
    '',
    'export default defineConfig({',
    "  testDir: './tests',",
    '  timeout: 15 * 60_000,',
    '  expect: { timeout: 10_000 },',
    '  workers: 1,',
    '  fullyParallel: false,',
    '  retries: 0,',
    "  reporter: [['list']],",
    '  use: {',
    "    headless: process.env.KI_HEADED !== '1',",
    "    trace: 'off',",
    "    video: 'off',",
    "    screenshot: 'off',",
    '  },',
    '});',
    '',
  ].join('\n');

  const packageJson = {
    name: slug, private: true, scripts: { test: 'playwright test' },
    devDependencies: { '@playwright/test': '1.65.2' },
    optionalDependencies: { '@napi-rs/keyring': '^2.1.2' },
  };
  return [
    { path: 'tests/' + slug + '.spec.ts', content: generateSpec(body, options) },
    { path: 'ki-runtime.ts', content: runtimeSource },
    { path: 'playwright.config.ts', content: playwrightConfig },
    { path: 'ki.config.json', content: JSON.stringify(config, null, 2) + '\n' },
    { path: '.env.example', content: envLines.join('\n') + '\n' },
    { path: 'README.md', content: readme(body, options, slug, names) },
    { path: 'package.json', content: JSON.stringify(packageJson, null, 2) + '\n' },
    { path: '.gitignore', content: 'node_modules\ntest-results\nplaywright-report\n.auth\n.env\n' },
  ];
}
