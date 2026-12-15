import { resultModes } from '../../../src/scenario-parameters.js';
import type { Evidence, Segment, TextValue } from '../../../src/contracts.js';
import type {
  Expectation, ScenarioBody, ScenarioItem, ScenarioParameter, Step, StepValue, Target,
} from '../client.js';
import { nameRule, type ActionName, type Edit } from './shared.js';

export function newId() {
  return 's' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);
}

export function makeStep(action: ActionName, at: number | null, evidence: Evidence[], segments: Segment[]): Step {
  const images = evidence.filter((entry) => entry.kind === 'image').sort((a, b) => a.startUs - b.startUs);
  const before = at === null ? undefined : [...images].reverse().find((entry) => entry.startUs <= at);
  const after = at === null ? undefined : images.find((entry) => entry.startUs > at);
  const near = at === null ? [] : segments.filter((s) => s.startUs <= at + 2e6 && s.endUs >= at - 2e6).slice(0, 3);
  return {
    id: newId(), action, expect: [], intent: '', source: '映像',
    span: at === null ? null : { startUs: Math.round(at), endUs: Math.round(at) },
    segmentIds: near.map((s) => s.id),
    evidence: { ...(before ? { before: before.id } : {}), ...(after ? { after: after.id } : {}) },
    destructive: false, knowledgeIds: [],
    ...(action === 'navigate' ? { url: { kind: 'literal', text: '/' } as TextValue } : {}),
    ...(action === 'human' ? { value: { kind: 'human', message: 'この操作を人が行ってください' } as StepValue } : {}),
  };
}

export function minimalBody(at: number, evidence: Evidence[], segments: Segment[]): ScenarioBody {
  return {
    title: '新しい操作手順', description: '', baseUrl: { kind: 'literal', text: '' }, origins: [], parameters: [],
    secrets: [], steps: [makeStep('navigate', at, evidence, segments)], questions: [],
  };
}

export function cleanCore<T extends Record<string, unknown>>(target: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(target)) {
    if (value === undefined || value === '' || (Array.isArray(value) && !value.length && key === 'within')) continue;
    out[key] = value;
  }
  return out as T;
}
export function cleanTarget(target: Target | undefined): Target | undefined {
  if (!target) return undefined;
  const cleaned = cleanCore(target);
  return Object.keys(cleaned).length ? cleaned : undefined;
}
export function cleanExpectation(entry: Expectation): Expectation {
  const { target, ...rest } = entry;
  const next = cleanTarget(target);
  return next ? { ...rest, target: next } : rest;
}
export function cleanStep(step: Step): Step {
  const { target, when, note, key, ...rest } = step;
  const next: Step = { ...rest, expect: step.expect.map(cleanExpectation), intent: step.intent.trim() };
  const cleanedTarget = cleanTarget(target);
  if (cleanedTarget) next.target = cleanedTarget;
  if (when) next.when = cleanExpectation(when);
  if (note?.trim()) next.note = note;
  if (key?.trim()) next.key = key.trim();
  return next;
}
export function cleanBody(body: ScenarioBody): ScenarioBody {
  return {
    ...body,
    title: body.title.trim(),
    origins: [...new Set(body.origins.map((entry) => entry.trim()).filter(Boolean))],
    parameters: body.parameters.map(({ example, ...rest }) => rest.kind === 'sensitive' || !example ? rest : { ...rest, example }),
    secrets: [...new Set(body.secrets.map((entry) => entry.trim()).filter(Boolean))],
    steps: body.steps.map(cleanStep),
    questions: body.questions.map((entry) => entry.trim()).filter(Boolean),
  };
}

/** 使っている名前を宣言に足す（削除はしない）。 */
export function reconcile(body: ScenarioBody): ScenarioBody {
  const params = new Set(body.parameters.map((entry) => entry.name));
  const secrets = new Set(body.secrets);
  const addParams: ScenarioParameter[] = [];
  const addSecrets: string[] = [];
  const param = (value: TextValue | StepValue | undefined) => {
    if (value?.kind === 'param' && nameRule.test(value.name) && !params.has(value.name)) {
      params.add(value.name);
      addParams.push({ name: value.name, kind: 'param', description: '' });
    }
    if (value?.kind === 'secret' && nameRule.test(value.name) && !secrets.has(value.name)) {
      secrets.add(value.name);
      addSecrets.push(value.name);
    }
  };
  param(body.baseUrl);
  for (const name of resultModes(body)) param({ kind: 'param', name });
  for (const step of body.steps) {
    param(step.value);
    param(step.url);
    for (const entry of step.expect) param(entry.text);
    param(step.when?.text);
  }
  if (!addParams.length && !addSecrets.length) return body;
  return { ...body, parameters: [...body.parameters, ...addParams], secrets: [...body.secrets, ...addSecrets] };
}

export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
export const fresh = (item: ScenarioItem): Edit => ({
  id: item.id, base: item.draftId, transcriptId: item.draft.transcriptId, body: item.draft.body, dirty: false,
});

export function describeCore(core: Record<string, unknown>) {
  return Object.entries(core).filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => key + '=' + String(value)).join(' ');
}
