import type { Expectation, ScenarioBody, Step, StepValue, TextValue } from './contracts.js';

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
    const sameTarget = e.target && [step.target, step.resolved].some(t => JSON.stringify(t) === JSON.stringify(e.target));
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
    ...step, ...(step.value && { value: rename(step.value) }), ...(step.url && { url: rename(step.url) }),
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
