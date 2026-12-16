import type { Expectation, ScenarioBody, Step, StepValue, Target, TextValue } from './contracts.js';
import { looksMaskedText, looksSecretLabel } from './field-safety.js';

/** 実行時に入力する値を、同じ欄に対する入力直後の照合にも使う。別の欄や別の条件は変えない。 */
export function setStepValue(step: Step, value: StepValue): Step {
  const old = step.value;
  if (value.kind === 'secret' || value.kind === 'human' || !old || old.kind === 'secret' || old.kind === 'human') {
    return { ...step, value };
  }
  const kind = step.action === 'fill' ? 'value' : step.action === 'select' ? 'selected' : null;
  const expect = step.expect.map(e => {
    const sameValue = old.kind === 'literal' ? e.text?.kind === 'literal' && e.text.text === old.text
      : e.text?.kind === 'param' && e.text.name === old.name;
    const sameTarget = e.target && [step.target, step.resolved].some(t => sameField(t, e.target));
    return kind === e.kind && sameTarget && sameValue ? { ...e, text: value } : e;
  });
  return { ...step, value, expect };
}

/** 宣言名を変えても参照先を維持する。通常のパラメータを秘密情報に結び直さない。 */
export function renameParameter(body: ScenarioBody, index: number, name: string): ScenarioBody {
  const old = body.parameters[index];
  if (!old || old.name === name) return body;
  const parameters = body.parameters.map((p, i) => i === index ? { ...p, name } : p);
  if (old.kind === 'sensitive' || body.parameters.some((p, i) => i !== index && p.name === old.name)) return { ...body, parameters };
  const rename = <T extends StepValue | undefined>(v: T): T =>
    v?.kind === 'param' && v.name === old.name ? { ...v, name } : v;
  const adjust = (e: Expectation): Expectation => ({
    ...e, ...(e.text && { text: rename<TextValue>(e.text) }),
    ...(e.result?.mode === old.name && { result: { ...e.result, mode: name } }),
  });
  return { ...body, parameters, baseUrl: rename(body.baseUrl), steps: body.steps.map(step => ({
    ...step, intent: step.intent.replaceAll('〈' + old.name + '〉', () => '〈' + name + '〉').slice(0, 500),
    ...(step.note && { note: step.note.replaceAll('〈' + old.name + '〉', () => '〈' + name + '〉').slice(0, 1000) }),
    ...(step.value && { value: rename(step.value) }), ...(step.url && { url: rename(step.url) }),
    ...(step.when && { when: adjust(step.when) }), expect: step.expect.map(adjust),
  })) };
}

export function resultModes(body: ScenarioBody) {
  const modes = new Set<string>();
  for (const step of body.steps) {
    if (step.review?.state === 'excluded') continue;
    for (const e of [...step.expect, step.when]) if (e?.kind === 'result' && e.result?.mode) modes.add(e.result.mode);
  }
  return modes;
}

export function updateInput(step: Step, patch: Pick<Step, 'target'> | Pick<Step, 'action'>): Step {
  const next = { ...step, ...patch };
  const from = step.action === 'fill' ? 'value' : 'selected';
  const to = next.action === 'fill' ? 'value' : 'selected';
  const field = next.resolved ?? next.target;
  const value = step.value;
  if (!field || value?.kind !== 'param' || !['fill', 'select'].includes(step.action) || !['fill', 'select'].includes(next.action)) return next;
  return { ...next, expect: step.expect.map(e =>
    e.kind === from && e.text?.kind === 'param' && e.text.name === value.name && sameField(e.target, step.resolved ?? step.target)
      ? { ...e, kind: to, target: field } : e) };
}

export function selectByLabel(step: Step) {
  const value = step.value;
  return value?.kind === 'param' && step.expect.some(e => e.kind === 'selected' && e.text?.kind === 'param' &&
    e.text.name === value.name && sameField(e.target, step.resolved ?? step.target));
}

function sameField(a?: Target, b?: Target) {
  // 画像上の矩形やプロパティの並びが変わっても、スコープの違う欄とは区別する。
  const keys = ['frame', 'within', 'role', 'name', 'exact', 'label', 'placeholder', 'text', 'testId'];
  return !!a && !!b && JSON.stringify(a, keys) === JSON.stringify(b, keys);
}

export function fieldLabel(step: Step) {
  const t = step.resolved ?? step.target;
  return t?.label || t?.name || t?.placeholder || t?.text || t?.testId || '';
}

export function parameterName(step: Step, taken: ReadonlySet<string>, fallback = 'VALUE'): string {
  const label = fieldLabel(step).normalize('NFKC').replace(/([a-z])([A-Z])/g, '$1_$2');
  let base = (label.match(/[A-Za-z0-9]+/g) ?? []).join('_').toUpperCase().slice(0, 50) || fallback;
  if (!/^[A-Z]/.test(base)) base = 'P_' + base;
  let name = base;
  for (let n = 2; taken.has(name); n++) name = base + '_' + n;
  return name;
}

/** 選択は画面に表示される名前で確認する。既存の検証や書式変換された期待値は保持する。 */
export function withFieldCheck(step: Step): Step {
  const target = step.resolved ?? step.target;
  const kind = step.action === 'fill' ? 'value' : step.action === 'select' ? 'selected' : undefined;
  if (!kind || !target || step.value?.kind !== 'param' || step.expect.length >= 5 ||
      step.expect.some(e => e.kind === kind && sameField(e.target, target))) return step;
  return { ...step, expect: [...step.expect, { kind, target, text: step.value }] };
}

/** 画面の検出結果から実行時の変数を作る。録画中の文字列を初期値にはしない。 */
export function parameterizeInputs(body: ScenarioBody, reserved: readonly string[] = []): ScenarioBody {
  const parameters = [...body.parameters];
  const taken = new Set([...reserved, ...body.secrets, ...parameters.map(p => p.name), ...resultModes(body), 'BASE_URL']);
  const samples = new Map<string, string | null>();
  const examples = new Map<string, string>();
  let inputs = 0, selections = 0;
  const steps = body.steps.map(step => {
    if (step.review?.state === 'excluded' || (step.action !== 'fill' && step.action !== 'select') ||
        step.value?.kind !== 'literal' || step.value.text === '') return step;
    const raw = step.value.text;
    const label = fieldLabel(step);
    const sensitive = looksSecretLabel(label) || looksMaskedText(raw) || raw.includes('［伏字:');
    if (sensitive || parameters.length >= 50) {
      const prompt = sensitive ? '秘密情報の可能性があります。保管庫または人による入力を指定してください。'
        : '変数が50件に達しました。録画を分けるか、同じ値を使う欄を指定してください。';
      return { ...step, source: '未確認' as const, value: { kind: 'human' as const, message: prompt },
        intent: prompt, expect: [], review: { kind: 'operation' as const, state: 'open' as const, prompt } };
    }
    const fallback = step.action === 'fill' ? 'INPUT_' + ++inputs : 'CHOICE_' + ++selections;
    const name = parameterName(step, taken, fallback);
    taken.add(name);
    parameters.push({ name, kind: 'param', description: (label || '手順 ' + step.id) +
      (step.action === 'fill' ? ' の入力値' : ' の選択肢（表示名）') });
    // 同じ実例が別の欄にもあるときは、どちらの入力に由来するか決めつけない。
    samples.set(raw, samples.has(raw) ? null : name);
    examples.set(name, raw);
    return withFieldCheck(setStepValue(step, { kind: 'param', name }));
  });
  if (!samples.size) return { ...body, steps };
  const seen = new Map<string, string | null>();
  const bind = (e: Expectation): Expectation => {
    if (['text', 'exactText', 'result'].includes(e.kind) && e.text?.kind === 'literal') {
      const name = seen.get(e.text.text);
      if (name) return { ...e, text: { kind: 'param', name } };
    }
    const t = e.target;
    if (e.kind === 'visible' && t?.text && !t.role && !t.label && !t.placeholder && !t.testId && !t.frame) {
      const name = seen.get(t.text);
      const scope = t.within?.at(-1);
      if (name) return { kind: 'exactText', text: { kind: 'param', name },
        ...(scope && { target: { ...scope, ...(t.within!.length > 1 && { within: t.within!.slice(0, -1) }) } }) };
    }
    return e;
  };
  // 元の文字列だけを置換し、変数名自体を次の入力値として置き換えない。
  const pattern = new RegExp([...samples.keys()].sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  const annotate = (s: string) => s.replace(pattern, sample => '〈' + (samples.get(sample) ?? '入力値') + '〉');
  return { ...body, parameters, steps: steps.map(step => {
    const when = step.when && bind(step.when);
    if (step.value?.kind === 'param') {
      const sample = examples.get(step.value.name);
      if (sample) seen.set(sample, seen.has(sample) ? null : step.value.name);
    }
    // 結果の表示だけを確認する手順では、複数の欄に同じ値がある場合に実例を固定しない。
    const single = step.expect.length === 1 ? step.expect[0] : undefined;
    const text = single?.kind === 'visible' ? single.target?.text
      : single?.kind === 'exactText' && single.text?.kind === 'literal' ? single.text.text : undefined;
    if (text && seen.get(text) === null && !step.when && !step.review && ['assert', 'wait'].includes(step.action)) {
      const prompt = '同じ値を複数の欄に入力しています。どの変数の表示を確認しますか？';
      return { ...step, action: 'human' as const, source: '未確認' as const, intent: '結果に表示される入力値の確認',
        value: { kind: 'human' as const, message: prompt }, expect: [], review: { kind: 'operation' as const, state: 'open' as const, prompt } };
    }
    return { ...step, intent: annotate(step.intent).slice(0, 500), ...(step.note && { note: annotate(step.note).slice(0, 1000) }),
      ...(when && { when }), expect: step.expect.map(bind) };
  }) };
}
