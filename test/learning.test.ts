import assert from 'node:assert/strict';
import test from 'node:test';
import type { ScenarioBody, Segment, Step, StepRunResult, Target } from '../src/contracts.js';
import { alignSteps, conditionQuestions, generalize, mergeSupplement, parameterQuestions, runQuestions } from '../src/learning.js';

const step = (id: string, action: Step['action'], target?: Target, extra: Partial<Step> = {}): Step => ({
  id, action, ...(target ? { target } : {}), expect: [], intent: id + 'の操作', source: '映像', span: null, segmentIds: [],
  evidence: {}, destructive: false, knowledgeIds: [], ...extra,
});
const body = (steps: Step[], extra: Partial<ScenarioBody> = {}): ScenarioBody => ({
  title: '試験', description: '', baseUrl: { kind: 'literal', text: 'http://verify.ki.test/' }, origins: [], parameters: [], secrets: [],
  steps, questions: [], ...extra,
});
const fill = (id: string, label: string, text: string) => step(id, 'fill', { label }, { value: { kind: 'literal', text } });
const click = (id: string, name: string, extra: Partial<Step> = {}) => step(id, 'click', { role: 'button', name }, extra);
const segment = (id: string, text: string, startUs = 0): Segment => ({ id, startUs, endUs: startUs + 1_000_000, text });
const result = (stepId: string, state: StepRunResult['state'], extra: Partial<StepRunResult> = {}): StepRunResult => ({
  stepId, state, beforeMatch: null, afterMatch: null, used: null, repair: null, message: null, evidenceId: null, elapsedMs: 1, ...extra,
});

test('conditionQuestions asks about narrated conditions without a when', () => {
  const scenario = body([click('s1', '検索'), click('s2', '削除', { when: { kind: 'visible', target: { text: '在庫あり' } }, segmentIds: ['g2'] })]);
  const questions = conditionQuestions(scenario, [
    segment('g1', '在庫が0の場合は発注画面に進みます。そうでなければ続けます。'),
    segment('g2', '在庫ありなら削除します。', 5_000_000),
    segment('g3', '保存ボタンを押します。ときどき遅いです。', 9_000_000),
    segment('g4', 'if the stock is empty, go back.', 20_000_000),
  ]);
  assert.equal(questions.length, 2);
  assert.match(questions[0], /在庫が0の場合は発注画面に進みます。/);
  assert.match(questions[1], /if the stock is empty/);
  assert.ok(questions.every((q) => q.length < 500));
});

test('runQuestions turns failures, repairs and human steps into questions', () => {
  const scenario = body([click('s1', '保存'), click('s2', '送信'), click('s3', '確認'), click('s4', '戻る')]);
  const questions = runQuestions(scenario, [
    result('s1', 'passed'),
    result('s2', 'failed', { message: '要素を特定できません' }),
    result('s3', 'repair'),
    result('s4', 'passed', { beforeMatch: 0.1 }),
    result('s5', 'skipped'),
  ]);
  assert.equal(questions.length, 3);
  assert.match(questions[0], /s2の操作.*失敗.*要素を特定できません/);
  assert.match(questions[1], /s3の操作/);
  assert.match(questions[2], /s4の操作.*録画と大きく異なります/);
});

test('parameterQuestions asks for the range of single-example parameters only', () => {
  const questions = parameterQuestions(body([click('s1', '保存')], { parameters: [
    { name: 'ITEM_CODE', kind: 'param', description: '品目コード', example: 'A-100' },
    { name: 'NOTE', kind: 'param', description: 'メモ' },
    { name: 'PASS', kind: 'sensitive', description: '暗証' },
  ] }));
  assert.equal(questions.length, 1);
  assert.match(questions[0], /ITEM_CODE.*A-100.*範囲/);
});

test('alignSteps pairs equal action and target name and keeps order', () => {
  const a = [click('a1', '検索'), click('a2', '追加'), click('a3', '保存')];
  const b = [click('b1', '検索'), click('b2', '保存'), click('b3', '閉じる')];
  const { pairs, score } = alignSteps(a, b);
  assert.deepEqual(pairs, [[0, 0], [1, null], [2, 1], [null, 2]]);
  assert.equal(score, 2 + -1 + 2 - 1);
  assert.deepEqual(alignSteps(a, a).pairs, [[0, 0], [1, 1], [2, 2]]);
  assert.deepEqual(alignSteps([], b).pairs, [[null, 0], [null, 1], [null, 2]]);
  assert.deepEqual(alignSteps(a, b), alignSteps(a, b), 'deterministic');
  // 名前の表記ゆれ（全角・空白）は同じ対象として扱う
  assert.deepEqual(alignSteps([click('x', '保 存')], [click('y', '保存')]).pairs, [[0, 0]]);
});

test('generalize turns differing fills into parameters and marks partial steps optional', () => {
  const demo1 = body([fill('f1', 'Item Code', 'A-100'), fill('f2', '備考', '急ぎ'), click('c1', '登録')]);
  const demo2 = body([fill('g1', 'Item Code', 'B-200'), fill('g2', '備考', '急ぎ'), click('g3', '警告を閉じる'), click('g4', '登録')]);
  const demo3 = body([fill('h1', 'Item Code', 'C-300'), fill('h2', '備考', '急ぎ'), click('h3', '登録')]);
  const out = generalize([demo1, demo2, demo3]);
  assert.deepEqual(out.parameters.map((p) => p.name), ['ITEM_CODE']);
  assert.equal(out.parameters[0].example, 'A-100');
  const steps = out.body.steps;
  assert.deepEqual(steps[0].value, { kind: 'param', name: 'ITEM_CODE' });
  assert.deepEqual(steps[1].value, { kind: 'literal', text: '急ぎ' });
  assert.deepEqual(steps.map((s) => s.id), ['f1', 'f2', 'g3', 'c1']);
  assert.deepEqual(out.optionalStepIds, ['g3']);
  assert.deepEqual(steps[2].when, { kind: 'visible', target: { role: 'button', name: '警告を閉じる' } });
  assert.equal(out.body.parameters.length, 1);
  assert.equal(demo1.steps[0].value?.kind, 'literal', 'input is not mutated');
  // 名前を導けないラベルと重複
  const dup = generalize([body([fill('a', 'メモ', '1'), fill('b', '備考', '1')]), body([fill('a', 'メモ', '2'), fill('b', '備考', '2')])]);
  assert.deepEqual(dup.parameters.map((p) => p.name), ['VALUE', 'VALUE_2']);
  assert.ok(dup.parameters.every((p) => /^[A-Z][A-Z0-9_]{0,63}$/.test(p.name)));
});

test('generalize with one demo changes nothing', () => {
  const demo = body([fill('a', 'メモ', '1')]);
  const out = generalize([demo]);
  assert.deepEqual(out.body, demo);
  assert.deepEqual(out.optionalStepIds, []);
});

test('mergeSupplement inserts unmatched steps at the aligned position with a when', () => {
  const parent = body([click('p1', '検索'), click('p2', '登録')], { parameters: [{ name: 'A', kind: 'param', description: 'a' }] });
  const supplement = body([
    click('p1', '検索'), click('p2', '在庫0の注意を閉じる', { source: '発話' }),
    fill('p3', '発注数', '5'), click('p4', '登録'),
  ]);
  const merged = mergeSupplement(parent, supplement);
  assert.deepEqual(merged.steps.map((s) => s.target?.name ?? s.target?.label), ['検索', '在庫0の注意を閉じる', '発注数', '登録']);
  assert.deepEqual(merged.steps.map((s) => s.id), ['p1', 'p2_2', 'p3', 'p2']);
  assert.equal(merged.steps[1].note, '補足録画から追加');
  assert.equal(merged.steps[1].source, '発話');
  assert.deepEqual(merged.steps[1].when, { kind: 'visible', target: { role: 'button', name: '在庫0の注意を閉じる' } });
  assert.equal(merged.steps[0], parent.steps[0]);
  assert.equal(parent.steps.length, 2);
});
