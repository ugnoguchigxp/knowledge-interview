import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { bravePlan } from '../src/brave/plan.js';
import { replayCode } from '../src/brave/replay.js';
import { generateProject, generateSpec, lintScenario, type CodegenOptions } from '../src/codegen.js';
import type { ScenarioBody, Step, TextValue } from '../src/contracts.js';
import { renameParameter, setStepValue } from '../src/scenario-parameters.js';

const origin = 'https://app.example.com';
const options: CodegenOptions = { scenarioId: 'scenario', revisionId: 'id', projectId: 'test', sourceName: 'example.mp4',
  audience: 'review', generatedAt: '2026-12-16', secrets: [], scriptOnly: true };
const ref = (name: string): TextValue => ({ kind: 'param', name });
const target = { role: 'textbox', name: 'Key' };
const baseStep: Step = { id: 'a', intent: 'Enter key', source: '映像', action: 'fill', span: null,
  target, expect: [], segmentIds: [], destructive: false, knowledgeIds: [], evidence: {} };
const body: ScenarioBody = { title: 'Lookup', description: '', baseUrl: ref('BASE_URL'), secrets: [], origins: [origin], questions: [],
  parameters: ['BASE_URL', 'INPUT_1', 'EXPECTED_RESULT'].map(name => ({ kind: 'param', name, description: '', example: 'private-example' })),
  steps: [
    { ...baseStep, id: 'start', action: 'navigate', url: { kind: 'literal', text: '/start' }, target: undefined },
    { ...baseStep, value: ref('INPUT_1'), expect: [{ kind: 'value', target, text: ref('INPUT_1') }] },
    { ...baseStep, id: 'end', action: 'assert', target: undefined, expect: [{ kind: 'result', target: { role: 'table' }, text: ref('INPUT_1'),
      result: { mode: 'EXPECTED_RESULT', emptyText: 'Nothing found' } }] },
  ] };
const edited = renameParameter(body, 1, 'TICKET_ID');

test('変数名の変更で全参照を更新し、実行用ZIPには例の値を残さない', () => {
  assert.equal(JSON.stringify(edited).includes('INPUT_1'), false);
  assert.deepEqual(lintScenario(edited, []), []);
  const files = generateProject(edited, options, 'runtime');
  assert.doesNotMatch(JSON.stringify(files), /private-example/);
  const env = files.find(f => f.path === '.env.example')!.content;
  assert.match(env, /^KI_PARAM_TICKET_ID=$/m);
  assert.match(env, /^KI_PARAM_EXPECTED_RESULT=$/m);
  const mode = renameParameter(edited, 2, 'RESULT');
  assert.equal(mode.steps[2].expect[0].result?.mode, 'RESULT');
  assert.equal(body.parameters[1].name, 'INPUT_1');
});

test('固定入力を変数に変えると同じ欄の同じ値の照合だけが追従する', () => {
  const value = { kind: 'literal', text: 'example' } as const;
  const current: Step = { ...baseStep, value, expect: [
    { kind: 'value', target, text: value }, { kind: 'value', target: { role: 'textbox', name: 'Other' }, text: value },
    { kind: 'value', target, text: { kind: 'literal', text: 'formatted' } },
  ] };
  const updated = setStepValue(current, ref('KEY'));
  assert.deepEqual(updated.expect.map(e => e.text), [ref('KEY'), value, current.expect[2].text]);
});

test('Brave は切り替え値の誤りや未設定を接続前に拒否し、結果表または0件表示を厳密に照合する', async () => {
  const inputs = { BASE_URL: origin, TICKET_ID: '000-A+9', EXPECTED_RESULT: 'match' };
  for (const patch of [{ EXPECTED_RESULT: 'either' }, { EXPECTED_RESULT: '' }, { TICKET_ID: '   ' }]) {
    assert.throws(() => bravePlan(edited, { ...inputs, ...patch }, [origin]));
  }
  for (const mode of ['match', 'empty']) {
    const plan = bravePlan(edited, { ...inputs, EXPECTED_RESULT: mode }, [origin]);
    const locate = (value: string, opts: { exact: boolean }) => {
      assert.equal(opts.exact, true);
      assert.equal(value, mode === 'match' ? inputs.TICKET_ID : 'Nothing found');
      const field = { isVisible: () => true, first: () => field };
      return field;
    };
    const calls: string[] = [];
    const page = { url: () => origin, isClosed: () => false,
      getByRole(role: string) { return { getByText: (...args: Parameters<typeof locate>) => { calls.push(role); return locate(...args); } }; },
      getByText: (...args: Parameters<typeof locate>) => { calls.push('page'); return locate(...args); },
      [Symbol.for('id')]: true };
    const runner = runInNewContext('(' + replayCode({ marker: 'id', origin, operation: plan.operations.at(-1)! }) + ')', { URL, setTimeout });
    assert.equal(await runner(page), 'passed');
    assert.deepEqual(calls, [mode === 'match' ? 'table' : 'page']);
  }
});

test('同じ Playwright スクリプトが複数の受付番号を加工せず入力・照合する。誤った期待モードでは操作しない', async () => {
  const script = generateSpec(edited, options).replace(/^import .*$/gm, '');
  for (const [ticketId, mode] of [['00001-A*', 'match'], ['ZZ"\\/42', 'match'], ['0000', 'empty'], ['AB', 'any']]) {
    const params: Record<string, string> = { TICKET_ID: ticketId, BASE_URL: origin, EXPECTED_RESULT: mode };
    const calls: string[] = [];
    const field = { fill: (s: string) => calls.push('fill=' + s), first() { return field; },
      getByText: (s: string) => { calls.push('table=' + s); return field; } };
    const page = { context: () => ({}), goto: (u: string) => calls.push('url=' + u), getByRole: () => field,
      getByText: (s: string) => { calls.push('page=' + s); return field; } };
    const entry = Object.assign(async (_title: string, fn: (arg: unknown) => Promise<void>) => fn({ page }),
      { step: async (_label: string, fn: () => Promise<void>) => fn() });
    const invoke = () => runInNewContext(script, { test: entry, guardOrigins() {}, param: (name: string) => params[name],
      expect: () => ({ toHaveValue: (s: string) => calls.push('assert=' + s), toBeVisible() {} }) });
    if (mode === 'any') { await assert.rejects(invoke(), /match/); assert.deepEqual(calls, []); continue; }
    await invoke();
    assert.deepEqual(calls, ['url=' + origin + '/start', 'fill=' + ticketId, 'assert=' + ticketId,
      mode === 'empty' ? 'page=Nothing found' : 'table=' + ticketId]);
  }
});

test('実行用ZIPの Brave コマンドは設定だけを検査でき、実際の入力例を含めない', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { run } = await import('../src/process.js');
  const { addBraveRunner } = await import('../src/brave/export.js');
  const dir = await mkdtemp(join(tmpdir(), 'ki-portable-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = generateProject(edited, options, 'runtime');
  await addBraveRunner(files, edited);
  const file = (path: string) => files.find(f => f.path === path)!.content;
  const pkg = JSON.parse(file('package.json'));
  assert.equal(pkg.scripts.brave, 'node brave.mjs');
  assert.equal(pkg.devDependencies['@playwright/mcp'], '0.0.83');
  assert.doesNotMatch(file('brave.json'), /private-example|evidence/);
  assert.doesNotMatch(file('brave.mjs'), /KI_PROVIDER_KEY|OPENAI_API_KEY|\/Users\//);
  for (const name of ['brave.json', 'ki.config.json', 'brave.mjs']) await writeFile(join(dir, name), file(name));
  const args = [join(dir, 'brave.mjs'), '--check'];
  const env = { KI_PARAM_BASE_URL: origin, KI_PARAM_TICKET_ID: '0000-private-test', KI_PARAM_EXPECTED_RESULT: 'match' };
  const result = await run(process.execPath, args, { env });
  assert.match(result.stdout.toString(), /手順数 3/);
  assert.doesNotMatch(result.stdout.toString(), /private-test/);
  await assert.rejects(run(process.execPath, args, { env: { ...env, KI_PARAM_TICKET_ID: '' } }));
  await assert.rejects(run(process.execPath, args, { env: { ...env, KI_PARAM_EXPECTED_RESULT: 'any' } }));
  await assert.rejects(run(process.execPath, args, { env: { ...env, KI_PARAM_BASE_URL: 'https://unapproved.invalid' } }));
});
