/**
 * 習得ループ: 分岐の追加質問、補足録画の取り込み、複数の実演からの一般化。
 * 担当: coder D
 */
import type { ScenarioBody, ScenarioParameter, Segment, Step, StepRunResult } from './contracts.js';

const maxQuestions = 25;
const clip = (text: string, limit: number) => {
  const chars = [...text.replace(/\s+/g, ' ').trim()];
  return chars.length > limit ? chars.slice(0, limit).join('') + '…' : chars.join('');
};
const unique = (items: string[]) => [...new Set(items)].slice(0, maxQuestions);

/** 条件を表す言い回し。「ならない」「ときどき」などは除く。 */
const conditionPattern = /(?:もし|[^。、\s]{1,30}?(?:なら(?:ば)?(?![なでびぬ])|の場合|場合は|場合、|とき(?!ど)|時は|ときは)|\bif\b)/iu;
const spanSlackUs = 2_000_000;

/** ナレーションの条件（〜なら、〜の場合、〜とき）で、対応するwhen・分岐がないものから質問を作る。 */
export function conditionQuestions(body: ScenarioBody, segments: readonly Segment[]): string[] {
  const guarded = body.steps.filter((step) => step.when);
  const out: string[] = [];
  for (const segment of segments) {
    const sentences = segment.text.normalize('NFKC').split(/(?<=[。.!?！？])/u).map((s) => s.trim()).filter(Boolean);
    for (const sentence of sentences) {
      if (!conditionPattern.test(sentence)) continue;
      const covered = guarded.some((step) => step.segmentIds.includes(segment.id)
        || (step.span && step.span.startUs - spanSlackUs <= segment.endUs && step.span.endUs + spanSlackUs >= segment.startUs));
      if (covered) continue;
      out.push('発話「' + clip(sentence, 40) + '」の条件に当たる場合の画面と操作を見せてください。');
    }
  }
  return unique(out);
}

/** 検証で現れた未知の状態（ダイアログ、エラー、空の結果、失敗）から質問を作る。 */
export function runQuestions(body: ScenarioBody, results: readonly StepRunResult[]): string[] {
  const steps = new Map(body.steps.map((step) => [step.id, step]));
  const out: string[] = [];
  for (const result of results) {
    const step = steps.get(result.stepId);
    const name = '「' + clip(step?.intent || step?.action || result.stepId, 40) + '」';
    if (result.state === 'failed') {
      out.push('ステップ' + name + 'の実行に失敗しました' + (result.message ? '（' + clip(result.message, 80) + '）' : '')
        + '。この場面で想定される画面の状態と操作を教えてください。');
    } else if (result.state === 'repair') {
      out.push('ステップ' + name + 'の要素が録画と異なる指定で見つかりました。画面の変更や、同じ名前の要素が複数ある理由を教えてください。');
    } else if (result.state === 'human') {
      out.push('ステップ' + name + 'は人の操作が必要でした。自動化できない理由と、代わりに用意できる手段（保存済みのログイン状態など）を教えてください。');
    } else if (result.beforeMatch !== null && result.beforeMatch < 0.3) {
      out.push('ステップ' + name + 'の前の画面が録画と大きく異なります。この操作の前に必要な準備や、画面が変わる条件を教えてください。');
    }
  }
  return unique(out);
}

/** 1つの値しか観測していないパラメータについて質問を作る。 */
export function parameterQuestions(body: ScenarioBody): string[] {
  return unique(body.parameters
    .filter((parameter) => parameter.kind === 'param' && parameter.example)
    .map((parameter) => 'パラメータ ' + parameter.name + '（' + clip(parameter.description, 40) + '）は「' + clip(parameter.example!, 40)
      + '」の1つしか観測していません。有効な値の範囲・形式と、例外（空欄、上限、特別な値）を教えてください。'));
}

const normalize = (text: string | undefined) => (text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const keyOf = (step: Step): string => {
  const target = step.target ?? step.resolved;
  const name = target?.name ?? target?.label ?? target?.text ?? target?.placeholder ?? target?.testId ?? target?.role
    ?? (step.url?.kind === 'literal' ? step.url.text : step.url?.name) ?? step.key ?? '';
  return step.action + '|' + normalize(name);
};

/** 操作の種類＋対象の名前でステップ列を整列する（Needleman–Wunsch）。 */
export function alignSteps(a: readonly Step[], b: readonly Step[]): { pairs: [number | null, number | null][]; score: number } {
  const match = 2;
  const mismatch = -3;
  const gap = -1;
  const ka = a.map(keyOf);
  const kb = b.map(keyOf);
  const grid = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = 1; i <= a.length; i++) grid[i][0] = i * gap;
  for (let j = 1; j <= b.length; j++) grid[0][j] = j * gap;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      grid[i][j] = Math.max(grid[i - 1][j - 1] + (ka[i - 1] === kb[j - 1] ? match : mismatch), grid[i - 1][j] + gap, grid[i][j - 1] + gap);
    }
  }
  const pairs: [number | null, number | null][] = [];
  let i = a.length;
  let j = b.length;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && grid[i][j] === grid[i - 1][j - 1] + (ka[i - 1] === kb[j - 1] ? match : mismatch)) {
      pairs.push([i - 1, j - 1]); i--; j--;
    } else if (i > 0 && grid[i][j] === grid[i - 1][j] + gap) { pairs.push([i - 1, null]); i--; }
    else { pairs.push([null, j - 1]); j--; }
  }
  return { pairs: pairs.reverse(), score: grid[a.length][b.length] };
}

const visibleWhen = (step: Step): Step['when'] => {
  const target = step.target ?? step.resolved;
  return target ? { kind: 'visible', target } : undefined;
};

/** 追加するステップのIDが既存と衝突しないようにする。 */
function freshId(id: string, taken: Set<string>): string {
  if (!taken.has(id)) return id;
  for (let n = 2; ; n++) if (!taken.has(id + '_' + n)) return id + '_' + n;
}

function referencedNames(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) for (const item of value) referencedNames(item, out);
  else if (value && typeof value === 'object') {
    const entry = value as { kind?: unknown; name?: unknown };
    if ((entry.kind === 'param' || entry.kind === 'secret') && typeof entry.name === 'string') out.add(entry.name);
    for (const item of Object.values(entry)) referencedNames(item, out);
  }
  return out;
}

function parameterName(step: Step, taken: Set<string>): string {
  const target = step.target ?? step.resolved;
  const label = target?.label ?? target?.name ?? target?.placeholder ?? target?.text ?? '';
  let base = (label.normalize('NFKC').match(/[A-Za-z0-9]+/g) ?? []).join('_').toUpperCase().slice(0, 50);
  if (!base) base = 'VALUE';
  if (!/^[A-Z]/.test(base)) base = 'P_' + base;
  let name = base;
  for (let n = 2; taken.has(name); n++) name = base + '_' + n;
  return name;
}

/** 複数の実演から、パラメータ候補・定数・条件付きステップの候補を作る。採用は人が行う。 */
export function generalize(demos: readonly ScenarioBody[]): {
  body: ScenarioBody; parameters: ScenarioParameter[]; optionalStepIds: string[];
} {
  const base = structuredClone(demos[0]);
  let steps: Step[] = base.steps;
  const presence = new Map<string, number>(steps.map((step) => [step.id, 1]));
  const observed = new Map<string, string[]>();
  const literal = (step: Step) => (step.action === 'fill' && step.value?.kind === 'literal' ? step.value.text : null);
  for (const step of steps) { const value = literal(step); if (value !== null) observed.set(step.id, [value]); }
  const taken = new Set(steps.map((step) => step.id));

  for (const demo of demos.slice(1)) {
    const { pairs } = alignSteps(steps, demo.steps);
    const merged: Step[] = [];
    for (const [i, j] of pairs) {
      if (i !== null && j !== null) {
        const step = steps[i];
        presence.set(step.id, (presence.get(step.id) ?? 1) + 1);
        const value = literal(demo.steps[j]);
        if (value !== null && observed.has(step.id)) observed.get(step.id)!.push(value);
        merged.push(step);
      } else if (i !== null) merged.push(steps[i]);
      else if (j !== null) {
        const added = structuredClone(demo.steps[j]);
        added.id = freshId(added.id, taken);
        taken.add(added.id);
        presence.set(added.id, 1);
        const value = literal(added);
        if (value !== null) observed.set(added.id, [value]);
        merged.push(added);
      }
    }
    steps = merged;
  }

  const names = new Set(base.parameters.map((p) => p.name));
  const created: ScenarioParameter[] = [];
  const optionalStepIds: string[] = [];
  steps = steps.map((step) => {
    let next = step;
    const values = observed.get(step.id);
    if (values && new Set(values).size > 1) {
      const name = parameterName(step, names);
      names.add(name);
      created.push({ name, kind: 'param', description: (step.target?.label ?? step.target?.name ?? step.intent ?? name).slice(0, 100) + 'の入力値（実演ごとに異なる）',
        example: values[0].slice(0, 200) });
      next = { ...next, value: { kind: 'param', name } };
    }
    if ((presence.get(step.id) ?? 1) < demos.length) {
      optionalStepIds.push(step.id);
      if (!next.when) { const when = visibleWhen(next); if (when) next = { ...next, when }; }
    }
    return next;
  });
  return { body: { ...base, parameters: [...base.parameters, ...created], steps }, parameters: created, optionalStepIds };
}

/** 補足録画のシナリオを親に差分として取り込み、親にないステップをwhen付きの候補にする。 */
export function mergeSupplement(parent: ScenarioBody, supplement: ScenarioBody): ScenarioBody {
  const { pairs } = alignSteps(parent.steps, supplement.steps);
  const taken = new Set(parent.steps.map((step) => step.id));
  const steps: Step[] = [];
  const added: Step[] = [];
  for (const [i, j] of pairs) {
    if (i !== null) { steps.push(parent.steps[i]); continue; }
    const step = structuredClone(supplement.steps[j!]);
    step.id = freshId(step.id, taken);
    taken.add(step.id);
    if (!step.when) { const when = visibleWhen(step); if (when) step.when = when; }
    step.note = '補足録画から追加';
    steps.push(step);
    added.push(step);
  }
  const used = referencedNames(added);
  const known = new Set(parent.parameters.map((p) => p.name));
  return {
    ...parent,
    parameters: [...parent.parameters, ...supplement.parameters.filter((p) => used.has(p.name) && !known.has(p.name))],
    secrets: [...parent.secrets, ...supplement.secrets.filter((name) => used.has(name) && !parent.secrets.includes(name))],
    steps,
  };
}
