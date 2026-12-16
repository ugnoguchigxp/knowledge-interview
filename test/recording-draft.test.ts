import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import test from 'node:test';
import { Value } from 'typebox/value';
import { bravePlan } from '../src/brave/plan.js';
import { replayCode } from '../src/brave/replay.js';
import { generateProject, generateSpec, lintScenario } from '../src/codegen.js';
import { scenarioSchema, type ScenarioBody, type Step } from '../src/contracts.js';
import { answerStep, ktBlocker, operationRange } from '../src/kt.js';
import { ktScenario } from '../src/kt-extract.js';
import { generalize } from '../src/learning.js';
import { recordingDraft } from '../src/playwright-draft/recording.js';
import { parameterizeInputs, renameParameter, selectByLabel, updateInput } from '../src/scenario-parameters.js';

const origin = 'https://test.invalid';
const startUrl = origin + '/lookup';
const range = { startUs: 0, endUs: 15e6 };
const literal = (text: string) => ({ kind: 'literal', text } as const);
const param = (name: string) => ({ kind: 'param', name } as const);
const opts = { audience: 'review' as const, sourceName: 'test.mp4', generatedAt: '', scenarioId: 's', revisionId: 'v', projectId: 'p',
  secrets: [], scriptOnly: true };
function screen(...rows: Partial<Step>[]): ScenarioBody {
  return { title: 'Test', description: '', origins: [], baseUrl: literal(''), questions: [], secrets: [], parameters: [],
    steps: rows.map((row, i) => ({ id: 's' + i, action: 'fill', intent: '', span: { startUs: i * 1e6, endUs: (i + 1) * 1e6 },
      source: '映像', segmentIds: [], knowledgeIds: [], destructive: false, evidence: {}, expect: [], ...row })) };
}
const text = '001-Test+[]';
const field = { label: 'Booking Code' };
const example = screen(
  { target: field, value: literal(text), intent: text + ' を入力', expect: [{ kind: 'value', target: field, text: literal(text) }] },
  { action: 'select', target: { role: 'combobox', name: 'Region' }, value: literal('north-east') },
  { action: 'click', target: { role: 'button', name: 'Search' } },
  { action: 'assert', expect: [{ kind: 'visible', target: { text } }, { kind: 'text', target: { role: 'status' }, text: literal('north-east') }] },
);

test('別の録画区間では保存した手順の時刻だけを再利用できる', () => {
  const body = screen({ action: 'human' }, { target: field }, { action: 'click' },
    { action: 'wait', review: { state: 'excluded', kind: 'operation', prompt: '除外' } });
  assert.deepEqual(operationRange(body, 15e6), { startUs: 1e6, endUs: 3e6 });
  assert.equal(operationRange(recordingDraft(body, range), range.endUs), undefined);
  assert.deepEqual(operationRange(recordingDraft(body, { startUs: 1e6, endUs: 5e6 }), 4e6), { startUs: 1e6, endUs: 4e6 });
});

test('録画の開始URLと複数の入力、選択、結果照合から値を含まないコードを作る', () => {
  const body = recordingDraft(example, range, startUrl);
  assert(Value.Check(scenarioSchema, body));
  assert.deepEqual(lintScenario(body, []), []);
  assert.deepEqual(body.parameters.map(p => p.name), ['BASE_URL', 'BOOKING_CODE', 'REGION']);
  assert.deepEqual(body.steps[0].url, literal('/lookup'));
  assert.deepEqual(body.steps[1].expect, [{ kind: 'value', target: field, text: param('BOOKING_CODE') }]);
  assert.deepEqual(body.steps[2].expect[0].text, param('REGION'));
  assert.equal(body.steps[2].expect[0].kind, 'selected');
  assert.deepEqual(body.steps[4].expect[0], { kind: 'exactText', text: param('BOOKING_CODE') });
  assert.deepEqual(body.steps[4].expect[1].text, param('REGION'));
  assert.deepEqual(parameterizeInputs(body), body);
  assert.deepEqual(example.steps[0].value, literal(text));
  const files = generateProject(body, opts, '');
  assert(!JSON.stringify(files).includes(text) && !JSON.stringify(files).includes('north-east'));
  const code = generateSpec(renameParameter(body, 1, 'KEY'), opts);
  assert.match(code, /selectOption\(\{ label: param\("REGION"\)/);
  assert.match(code, /getByText\(param\("KEY"\), \{ exact: true \}\)/);
  assert.doesNotMatch(code, /test\.(skip|fixme)|BOOKING_CODE/);
  const next = answerStep(body, 'kt-start', { action: 'url', text: 'https://other.invalid/next' });
  assert.deepEqual(next.origins, ['https://other.invalid']);
  assert.deepEqual(next.steps[0].url, literal('/next'));
  assert.deepEqual(next.steps.slice(1), body.steps.slice(1));
});

test('同じ実例、同名欄、機密欄、既存の変数と空欄消去を混同しない', () => {
  const item = { target: field, value: literal('same') };
  const raw = screen(item, item, { target: { label: '部署' }, value: literal('n/a') },
    { target: { label: '名前' }, value: literal('') }, { target: field, value: param('KEEP') },
    { target: { label: 'Password' }, value: literal('DO-NOT-EXPORT') },
    { target: field, value: { kind: 'secret', name: 'VAULT' } },
    { action: 'assert', expect: [{ kind: 'visible', target: { text: 'same' } }] });
  raw.parameters = [{ ...param('KEEP'), description: '' }];
  raw.secrets = ['VAULT'];
  const b = parameterizeInputs(raw, ['BOOKING_CODE']);
  assert.deepEqual(b.parameters.map(p => p.name), ['KEEP', 'BOOKING_CODE_2', 'BOOKING_CODE_3', 'INPUT_3']);
  assert.deepEqual(b.steps[3].value, literal(''));
  assert.deepEqual(b.steps[4].value, param('KEEP'));
  assert.equal(b.steps[5].review?.state, 'open');
  assert.equal(b.steps[6].value?.kind, 'secret');
  assert.equal(b.steps[7].review?.state, 'open');
  assert.deepEqual(b.steps[7].expect, []);
  const chosen = answerStep(b, 's7', { action: 'expectParam', parameter: 'BOOKING_CODE_3' });
  assert.deepEqual(chosen.steps[7].expect, [{ kind: 'exactText', text: param('BOOKING_CODE_3') }]);
  assert.doesNotMatch(generateSpec(chosen, opts), /"same"/);
  assert.doesNotMatch(generateSpec(b, opts), /DO-NOT-EXPORT/);
  assert.match(generateSpec(b, opts), /test\.skip/);
});

test('完了が映っていないときは実行を保留し、前の入力を結果に指定できる', () => {
  const draft = recordingDraft(screen({ target: { label: '図書番号' }, value: literal('123') }), range);
  assert.match(ktBlocker(draft)!, /2 件/);
  const entered = answerStep(draft, 'kt-start', { action: 'url', text: startUrl });
  assert.match(ktBlocker(entered)!, /1 件/);
  assert.throws(() => answerStep(entered, 'kt-finish', { action: 'expectParam', parameter: 'BASE_URL' }));
  const ready = answerStep(entered, 'kt-finish', { action: 'expectParam', parameter: 'INPUT_1' });
  assert.equal(ktBlocker(ready), null);
  assert.deepEqual(lintScenario(ready, []), []);
  assert.equal(ready.steps.at(-1)?.expect[0].kind, 'exactText');
  assert.throws(() => answerStep(ready, 'kt-start', { action: 'url', text: origin + '//other.invalid' }));
});

test('KT は入力候補の対象、根拠、確認待ちを残し、同じ表示名の別の欄を落とさない', () => {
  const b = ktScenario({ screen: example, segments: [], durationUs: range.endUs, items: [], evidence: [], startUrl,
    project: { name: '予約', learners: '', goal: '' } });
  const s = b.steps[1];
  assert.deepEqual(s.value, param('BOOKING_CODE'));
  assert.equal(s.review?.state, 'open');
  const accepted = answerStep(b, s.id, { action: 'fill', text: 'Booking Code', parameter: 'BOOKING_CODE' });
  assert.deepEqual(accepted.steps[1].expect, s.expect);
  assert.deepEqual(accepted.steps[1].evidence, s.evidence);
  assert.equal(accepted.steps[1].review?.state, 'answered');
  const selected = answerStep(accepted, 's1', { action: 'accept' });
  assert.deepEqual(selected.steps[2].target, example.steps[1].target);
  assert.equal(selected.steps[2].expect[0].kind, 'selected');
  assert(ktBlocker(selected));
});

test('複数実演で異なる選択値を変数にし、選択後の一致条件も保つ', () => {
  const target = { label: 'Office' };
  const demo = (v: string) => screen({ action: 'select', target, value: literal(v), expect: [{ kind: 'selected', target, text: literal(v) }] });
  const { body } = generalize([demo('A'), demo('B')]);
  assert.deepEqual(body.steps[0].value, param('OFFICE'));
  assert.deepEqual(body.steps[0].expect[0].text, param('OFFICE'));
});

test('生成済みコードを異なる2組の入力で再生し、Brave も選択と結果に同じ値を使う', async () => {
  const body = recordingDraft(example, range, startUrl);
  const code = generateSpec(body, opts).replace(/^import .*$/gm, '');
  for (const [booking, region] of [['0001', '西'], ['0+["-x', 'north/2']]) {
    const params: Record<string, string> = { BASE_URL: origin, BOOKING_CODE: booking, REGION: region };
    const plan = bravePlan(body, params, [origin]);
    const calls: string[] = [];
    const page = {
      context: () => ({}), goto: (s: string) => calls.push(s), url: () => origin, isClosed: () => false,
      [Symbol.for('record')]: true, getByLabel: () => page, getByRole: () => page, locator: () => page,
      getByText: (value: string, options: { exact: boolean }) => { assert(options.exact); calls.push('get ' + value); return page; },
      click() { calls.push('click'); }, fill: (v: string) => calls.push('fill ' + v),
      selectOption: (p: {label: string}) => calls.push('option ' + p.label), inputValue: () => booking,
      waitFor() {}, count: () => 1, isVisible: () => true, innerText: () => region,
      evaluate: (_: unknown, action?: string) => action ? true : region,
    };
    const test = Object.assign(async (_: string, fn: (arg: unknown) => Promise<void>) => fn({ page }),
      { step: async (_: string, fn: () => Promise<void>) => fn() });
    await runInNewContext(code, { test, guardOrigins() {}, param: (name: string) => params[name], expect: () => ({
      toHaveValue: (v: string) => assert.equal(v, booking), toHaveJSProperty: (_: string, v: string) => assert.equal(v, region),
      toBeVisible() {}, toContainText: (v: string) => assert.equal(v, region),
    }) });
    const actions = ['fill ' + booking, 'option ' + region, 'click', 'get ' + booking];
    assert.deepEqual(calls.splice(0), [startUrl, ...actions]);
    for (const operation of plan.operations.slice(1)) {
      const fn = runInNewContext('(' + replayCode({ marker: 'record', origin, operation }) + ')', { URL, setTimeout });
      assert.equal(await fn(page), 'passed');
    }
    assert.deepEqual(calls, actions);
  }
});

test('KT の回答で変数名を直すと、既存の照合と入力後に指定した完了条件も更新する', () => {
  const body = ktScenario({ screen: example, segments: [], durationUs: range.endUs, items: [], evidence: [],
    project: { name: '予約', learners: '', goal: '' }, reserved: ['REGION'] });
  assert.deepEqual(body.parameters.map(p => p.name), ['BOOKING_CODE', 'REGION_2']);
  const done = answerStep(body, 'kt-finish', { action: 'expectParam', parameter: 'BOOKING_CODE' });
  const next = answerStep(done, 's0', { action: 'fill', text: 'Booking Code', parameter: 'Ticket' });
  assert.deepEqual(next.parameters.map(p => p.name), ['TICKET', 'REGION_2']);
  assert.deepEqual(next.steps[1].expect[0].text, param('TICKET'));
  assert.deepEqual(next.steps.at(-1)?.expect[0].text, param('TICKET'));
  assert.throws(() => answerStep(done, 's0', { action: 'fill', text: 'PIN', parameter: 'LOGIN' }), /保管庫/);
  const sensitive = screen({ target: field, value: param('TOKEN') });
  sensitive.parameters = [{ kind: 'sensitive', name: 'TOKEN', description: '' }];
  const hidden = ktScenario({ screen: sensitive, segments: [], durationUs: range.endUs, items: [], evidence: [],
    project: { name: '予約', learners: '', goal: '' } });
  assert.equal(hidden.steps[1].action, 'human');
  assert.equal(hidden.parameters.length, 0);
});

test('操作と対象の変更を入力欄の照合にも反映し、別の欄の照合を保持する', () => {
  const input = recordingDraft(example, range, startUrl).steps[1];
  const extra = { kind: 'value' as const, target: { label: 'Other' }, text: param('BOOKING_CODE') };
  const target = { label: 'Branch' };
  const changed = updateInput(updateInput({ ...input, expect: [...input.expect, extra] }, { action: 'select' }), { target });
  assert(selectByLabel(changed));
  assert.deepEqual(changed.expect, [{ kind: 'selected', target, text: param('BOOKING_CODE') }, extra]);
  assert.deepEqual(updateInput(changed, { action: 'fill' }).expect, [{ kind: 'value', target, text: param('BOOKING_CODE') }, extra]);
  const many = parameterizeInputs(screen(...Array.from({ length: 51 }, (_, i) =>
    ({ target: { label: 'Shipping Address' }, value: literal('Demo-' + i) }))));
  assert.equal(many.parameters.length, 50);
  assert.equal(many.steps[50].review?.state, 'open');
  assert.doesNotMatch(generateSpec(many, opts), /Demo-50/);
});

test('Brave はチェック状態を照合し、対象外の手順を飛ばし、未確認・非対応の操作では接続しない', async () => {
  const target = { role: 'checkbox', name: 'Include archived' };
  const body = recordingDraft(screen(
    { action: 'check', target, expect: [{ kind: 'checked', target }] },
    { action: 'click', target: { text: 'Other' }, source: '未確認' },
    { action: 'uncheck', target, expect: [{ kind: 'unchecked', target }] },
    { action: 'assert', expect: [{ kind: 'visible', target: { text: 'Done' } }] },
  ), range, startUrl);
  const plan = (b: ScenarioBody) => bravePlan(b, { BASE_URL: origin }, [origin]);
  assert.throws(() => plan(body), /確認して/);
  const ready = answerStep(body, 's1', { action: 'exclude' });
  const ops = plan(ready).operations.slice(1, 4);
  assert.deepEqual(ops.map(o => o.action), ['check', 'skip', 'uncheck']);
  let checked = false;
  const calls: string[] = [];
  const page = {
    [Symbol.for('box')]: true, url: () => origin, isClosed: () => false, getByRole: () => page,
    waitFor() {}, count: () => 1, evaluate: () => true,
    check() { calls.push('check'); checked = true; }, uncheck() { calls.push('uncheck'); checked = false; },
    isChecked: () => checked,
  };
  for (const operation of ops) {
    const fn = runInNewContext('(' + replayCode({ marker: 'box', origin, operation }) + ')', { URL, setTimeout });
    assert.equal(await fn(page), operation.action === 'skip' ? 'skipped' : 'passed');
  }
  assert.deepEqual(calls, ['check', 'uncheck']);
  ready.steps[3].target = { ...target, role: 'radio' };
  assert.throws(() => plan(ready), /Brave で実行できない/);
});
