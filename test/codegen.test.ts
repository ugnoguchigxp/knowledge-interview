import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { generateProject, generateSpec, lintScenario, locatorExpression, scenarioSlug, type CodegenOptions } from '../src/codegen.js';
import type { ScenarioBody, Step } from '../src/contracts.js';
import { conditionalEdit, deleteOrder, demoValues, editQuantity, login } from './screen/scenarios.js';
import { testConfig, temporary } from './fixtures.js';

const options: CodegenOptions = {
  scenarioId: 'sc-1', revisionId: 'rev-1', projectId: 'p-1', sourceName: '録画.mp4',
  secrets: [{ name: 'SALES_PASSWORD', kind: 'secret', origins: ['http://demo.ki.test'], passwordOnly: true }],
  audience: 'approved', generatedAt: '2026-12-12T00:00:00.000Z',
};
const runtimeFile = resolve(dirname(fileURLToPath(import.meta.url)), '../../runtime/ki-runtime.ts');
const withTime = (body: ScenarioBody): ScenarioBody => ({
  ...body, steps: body.steps.map((s, i) => ({ ...s, span: { startUs: 12_300_000 + i * 1_000_000, endUs: 13_000_000 + i * 1_000_000 } })),
});

test('locator semantics: priority, exact defaults, within and frame', () => {
  assert.equal(locatorExpression({ role: 'button', name: '保存' }), 'page.getByRole("button", { name: "保存", exact: true })');
  assert.equal(locatorExpression({ role: 'dialog' }), 'page.getByRole("dialog")');
  assert.equal(locatorExpression({ label: 'ID', text: 'x' }), 'page.getByLabel("ID", { exact: true })');
  assert.equal(locatorExpression({ placeholder: 'p', exact: false }), 'page.getByPlaceholder("p", { exact: false })');
  assert.equal(locatorExpression({ text: 't' }), 'page.getByText("t", { exact: false })');
  assert.equal(locatorExpression({ testId: 'save' }), 'page.getByTestId("save")');
  assert.equal(locatorExpression({ name: 'name only' }), null);
  assert.equal(locatorExpression({ box: [0, 0, 1, 1] }), null);
  assert.equal(
    locatorExpression({ frame: 'メモ', within: [{ role: 'row', name: 'A', exact: false }], role: 'button', name: '編集' }),
    'page.frameLocator("iframe[title=\\"メモ\\"]").getByRole("row", { name: "A", exact: false }).getByRole("button", { name: "編集", exact: true })',
  );
  assert.equal(locatorExpression({ within: [{}], text: 'a' }), null);
});

test('spec shape: steps, timecodes, secrets, destructive, when and fixme', () => {
  const body = withTime(editQuantity());
  const spec = generateSpec(body, options);
  assert.match(spec, /^import \{ test, expect \} from '@playwright\/test';\nimport \{ askHuman, confirmDestructive, fillSecret, guardOrigins, param \} from '\.\.\/ki-runtime';/);
  assert.match(spec, /await guardOrigins\(page\.context\(\)\);/);
  assert.match(spec, /await test\.step\("ログイン画面を開く（原本 00:12\.300）"/);
  assert.match(spec, /await page\.goto\("http:\/\/demo\.ki\.test\/login\.html"\);/);
  assert.match(spec, /fill\(param\("SALES_USER"\)\)/);
  assert.match(spec, /await fillSecret\(page\.getByLabel\("パスワード", \{ exact: true \}\), "SALES_PASSWORD"\);/);
  assert.match(spec, /toHaveURL\(new RegExp\("\/orders\\\\\.html"\)\)/);
  assert.match(spec, /\/\/ 知識: K-1/);
  assert.match(spec, /toContainText\("保存しました"\)/);
  assert.ok(!spec.includes('demo-pass-1'));

  const destructive = generateSpec({
    ...body,
    steps: [
      { ...body.steps[0]!, destructive: true, action: 'click', target: { role: 'button', name: '削除' }, when: { kind: 'visible', target: { text: '確認' } } },
      { ...body.steps[1]!, action: 'human', value: { kind: 'human', message: 'コードを入力' }, expect: [] },
      { ...body.steps[2]!, action: 'dialog', value: { kind: 'literal', text: 'dismiss' } },
      { ...body.steps[3]!, action: 'click', target: undefined },
    ],
  }, options);
  assert.match(destructive, /if \(await page\.getByText\("確認", \{ exact: false \}\)\.isVisible\(\)\) \{\n\s+await confirmDestructive\(page, "ログイン画面を開く"\);\n\s+await page\.getByRole\("button", \{ name: "削除", exact: true \}\)\.click\(\);/);
  assert.match(destructive, /await askHuman\(page, \{\n\s+id: "user", message: "コードを入力",\n\s+confirm: true,/);
  assert.match(destructive, /page\.once\('dialog', \(dialog\) => dialog\.dismiss\(\)\);/);
  assert.match(destructive, /test\.fixme\(true, "要素を特定できません: ステップ4（原本 00:15\.300）"\);/);
});

test('navigate url forms, sensitive parameters and human expectations', () => {
  const body = login();
  const make = (patch: Partial<Step>): ScenarioBody => ({ ...body, steps: [{ ...body.steps[0]!, ...patch }] });
  const relative = (url: Step['url'], baseUrl: ScenarioBody['baseUrl']) => generateSpec({ ...make({ url }), baseUrl }, options);
  assert.match(relative({ kind: 'literal', text: 'login' }, { kind: 'literal', text: 'http://a.test/' }), /goto\("http:\/\/a\.test\/login"\)/);
  assert.match(relative({ kind: 'literal', text: 'https://b.test/x' }, { kind: 'param', name: 'BASE_URL' }), /goto\("https:\/\/b\.test\/x"\)/);
  assert.match(relative({ kind: 'literal', text: '/x' }, { kind: 'param', name: 'BASE_URL' }), /goto\(param\("BASE_URL"\)\.replace\(\/\\\/\+\$\/, ''\) \+ "\/x"\)/);
  assert.match(relative({ kind: 'param', name: 'PAGE' }, { kind: 'param', name: 'BASE_URL' }), /goto\(new URL\(param\("PAGE"\), param\("BASE_URL"\)\)\.href\)/);
  assert.match(relative(undefined, { kind: 'param', name: 'BASE_URL' }), /goto\(param\("BASE_URL"\)\)/);

  const sensitive = generateSpec({ ...body, steps: [{ ...body.steps[1]!, value: { kind: 'param', name: 'SALES_PASSWORD' } }] }, options);
  assert.match(sensitive, /fillSecret\(.*"SALES_PASSWORD"\)/);
  const human = generateSpec(make({ action: 'human', value: { kind: 'human', message: 'MFA' }, expect: [{ kind: 'url', text: { kind: 'literal', text: '/home' } }] }), options);
  assert.match(human, /done: async \(\) => \{\n\s+await expect\(page\)\.toHaveURL\(new RegExp\("\/home"\)\);/);
  assert.ok(!/confirm: true/.test(human));
});

test('lintScenario reports secrets in expectations, undeclared and unregistered names, unknown steps and origins', () => {
  assert.deepEqual(lintScenario(editQuantity(), ['SALES_PASSWORD']), []);
  const body = editQuantity();
  const bad: ScenarioBody = {
    ...body, origins: [], secrets: [],
    parameters: body.parameters.filter((p) => p.name !== 'SALES_USER'),
    steps: [
      { ...body.steps[0]!, source: '未確認', url: { kind: 'literal', text: 'https://evil.test/x' } },
      { ...body.steps[1]!, target: { name: '名前だけ' } },
      { ...body.steps[2]!, expect: [{ kind: 'text', text: { kind: 'secret', name: 'LEAKED' } as never }], when: { kind: 'text', text: { kind: 'secret', name: 'LEAKED' } as never } },
      { ...body.steps[3]!, value: { kind: 'secret', name: 'UNDECLARED' }, action: 'fill' },
    ],
  };
  const problems = lintScenario({ ...bad, origins: ['http://demo.ki.test'] }, []).join('\n');
  assert.match(problems, /根拠が未確認/);
  assert.match(problems, /evil\.test.*接続先/);
  assert.match(problems, /操作する要素を特定できません/);
  assert.match(problems, /秘密情報 LEAKED は使えません/);
  assert.match(problems, /パラメータ SALES_USER が parameters に宣言されていません/);
  assert.match(problems, /秘密情報 UNDECLARED が secrets に宣言されていません/);
  assert.match(problems, /秘密情報 SALES_PASSWORD がプロジェクトに登録されていません/);
  assert.match(lintScenario(bad, ['SALES_PASSWORD']).join('\n'), /接続先（origins）が1件もありません/);

  const spec = generateSpec(bad, options);
  assert.ok(!spec.includes('LEAKED'), 'a secret in an expectation is never generated');
});

test('project files: config, env example, README, package and slug', () => {
  const body = withTime(editQuantity());
  const runtime = '// runtime\n';
  const files = generateProject(body, options, runtime);
  assert.deepEqual(files.map((f) => f.path).sort(), [
    '.env.example', '.gitignore', 'README.md', 'ki-runtime.ts', 'ki.config.json', 'package.json', 'playwright.config.ts', 'tests/scenario.spec.ts',
  ]);
  const file = (path: string) => files.find((f) => f.path === path)!.content;
  assert.equal(file('ki-runtime.ts'), runtime);
  assert.deepEqual(JSON.parse(file('ki.config.json')), {
    project: 'p-1', origins: ['http://demo.ki.test'],
    secrets: { SALES_PASSWORD: { origins: ['http://demo.ki.test'], passwordOnly: true } },
  });
  const env = file('.env.example');
  assert.match(env, /# 例: sales01\nKI_PARAM_SALES_USER=\n/);
  assert.match(env, /\nKI_SECRET_SALES_PASSWORD=\n/);
  assert.ok(!/KI_PARAM_SALES_PASSWORD/.test(env));
  const readme = file('README.md');
  for (const heading of ['## 実行方法', '## 環境変数', '## 人に依頼するステップ', '## 破壊的な操作を含むステップ', '## 原本との対応']) {
    assert.ok(readme.includes(heading), heading);
  }
  assert.match(readme, /npm i -D @playwright\/test/);
  assert.match(readme, /\| 1 \| 00:12\.300 \| 映像 \| navigate \| ログイン画面を開く \|/);
  const config = file('playwright.config.ts');
  assert.match(config, /testDir: '\.\/tests'/);
  assert.match(config, /headless: process\.env\.KI_HEADED !== '1'/);
  assert.match(config, /workers: 1/);
  assert.equal(JSON.parse(file('package.json')).devDependencies['@playwright/test'], '1.65.2');
  assert.match(file('.gitignore'), /\.env/);
  assert.equal(scenarioSlug('Order Edit / 2026!'), 'order-edit-2026');
  assert.equal(scenarioSlug('日本語だけ'), 'scenario');
});

// ---------------------------------------------------------------------------
// コード注入の無害化
// ---------------------------------------------------------------------------

const payloads = [
  '"); globalThis.__pwned = 1; ("',
  "'); globalThis.__pwned = 1; ('",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: 生成コードへの注入を試す入力として、意図的に ${} を含める。
  '`${globalThis.__pwned = 1}`',
  '*/ globalThis.__pwned = 1; /*',
  '\nglobalThis.__pwned = 1;\n',
  '\r\n}); globalThis.__pwned = 1; test.step("',
  'a\u2028globalThis.__pwned = 1;\u2029b',
  '\\"); globalThis.__pwned = 1; //',
];

/** 生成したspecを、記録用のスタブで実行する。注入された文は __pwned を立てる。 */
async function execute(spec: string) {
  const calls: string[] = [];
  const recorder = (path: string): unknown => new Proxy(() => {}, {
    get: (_t, key) => (key === 'then' ? undefined : recorder(path + '.' + String(key))),
    apply: (_t, _this, args: unknown[]) => { calls.push(path + '(' + args.filter((a) => typeof a === 'string').join('\u0000') + ')'); return recorder(path + '()'); },
  });
  const page = recorder('page');
  const stepRunner = { step: async (_title: string, body: () => Promise<void>) => { calls.push('step:' + _title); await body(); }, fixme: () => undefined };
  const testFn = Object.assign(async (title: string, body: (fixtures: { page: unknown }) => Promise<void>) => { calls.push('test:' + title); await body({ page }); }, stepRunner);
  const runtime = {
    askHuman: async (_page: unknown, request: { message: string }) => { calls.push('askHuman:' + request.message); },
    confirmDestructive: async (_page: unknown, label: string) => { calls.push('confirm:' + label); },
    fillSecret: async (_loc: unknown, name: string) => { calls.push('secret:' + name); },
    guardOrigins: async () => undefined,
    param: (name: string) => 'value-of-' + name,
  };
  const source = spec.replace(/^import .*$/gm, '');
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (...args: string[]) => (...values: unknown[]) => Promise<void>;
  const compiled = new AsyncFunction('test', 'expect', 'askHuman', 'confirmDestructive', 'fillSecret', 'guardOrigins', 'param', source);
  const expectStub = () => recorder('expect');
  await compiled(testFn, expectStub, runtime.askHuman, runtime.confirmDestructive, runtime.fillSecret, runtime.guardOrigins, runtime.param);
  return calls;
}

test('screen-derived strings cannot break out of literals or comments', async () => {
  delete (globalThis as { __pwned?: number }).__pwned;
  const base = editQuantity();
  for (const payload of payloads) {
    const body: ScenarioBody = {
      ...base, title: payload, description: payload,
      steps: [
        { ...base.steps[0]!, intent: payload, note: payload, knowledgeIds: [payload], url: { kind: 'literal', text: payload }, destructive: true },
        { ...base.steps[1]!, intent: payload, target: { label: payload, within: [{ role: 'row', name: payload, exact: false }], frame: payload },
          value: { kind: 'literal', text: payload }, when: { kind: 'text', text: { kind: 'literal', text: payload } },
          expect: [{ kind: 'url', text: { kind: 'literal', text: payload } }, { kind: 'text', target: { text: payload }, text: { kind: 'literal', text: payload } }] },
        { ...base.steps[3]!, action: 'human', value: { kind: 'human', message: payload }, expect: [] },
        { ...base.steps[4]!, intent: payload, target: { role: 'button', name: payload }, resolved: { testId: payload, placeholder: payload } },
      ],
    };
    const spec = generateSpec(body, { ...options, sourceName: payload, scenarioId: payload, revisionId: payload, generatedAt: payload });
    const calls = await execute(spec);
    assert.equal((globalThis as { __pwned?: number }).__pwned, undefined, 'injected statement ran for ' + JSON.stringify(payload));
    // 文字列は引数としてそのまま渡る
    assert.ok(calls.some((c) => c.includes(payload)), 'payload is data: ' + JSON.stringify(payload));
    for (const line of spec.split(/\r\n|[\r\n\u2028\u2029]/)) {
      const code = line.trim();
      assert.ok(!/^globalThis\.__pwned/.test(code), 'no injected line: ' + JSON.stringify(line));
      if (code.startsWith('//')) assert.ok(!code.includes('*/'));
    }
    // .env.example の説明は1行のコメントのままで、設定の行を増やせない
    const env = generateProject(body, options, '').find((f) => f.path === '.env.example')!.content;
    assert.ok(env.split('\n').every((line) => line === '' || line.startsWith('#') || /^KI_(PARAM|SECRET)_[A-Z_]+=$/.test(line)), env);
  }
});

// ---------------------------------------------------------------------------
// 生成物を本物のPlaywright Testで実行する
// ---------------------------------------------------------------------------

function runPlaywright(cwd: string, config: string, env: NodeJS.ProcessEnv) {
  const cli = resolve('node_modules/@playwright/test/cli.js');
  return new Promise<{ code: number | null; output: string }>((done) => {
    const child = spawn(process.execPath, [cli, 'test', '--config', config], { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('close', (code) => done({ code, output }));
  });
}

/**
 * 生成物は変更せず、試験用に node_modules/@playwright/test を薄い中継に差し替えて、
 * 全ページへデモアプリの配信を足す。本物のライブラリは絶対パスで読む。
 */
async function installDemoShim(project: string, chromium: string | undefined) {
  const shim = join(project, 'node_modules/@playwright/test');
  await mkdir(shim, { recursive: true });
  const real = resolve('node_modules/@playwright/test/index.js');
  const demo = pathToFileURL(resolve(dirname(fileURLToPath(import.meta.url)), 'screen/demo.js')).href;
  await writeFile(join(shim, 'package.json'), JSON.stringify({ name: '@playwright/test', main: 'index.js' }));
  await writeFile(join(shim, 'index.js'), [
    `const real = require(${JSON.stringify(real)});`,
    'const test = real.test.extend({',
    '  _demo: [async ({ context }, use) => {',
    `    const { serveDemo } = await import(${JSON.stringify(demo)});`,
    '    await serveDemo(context);',
    '    await use();',
    '  }, { auto: true }],',
    '});',
    'module.exports = { ...real, test };',
  ].join('\n'));
  await writeFile(join(project, 'e2e.config.ts'), [
    "import base from './playwright.config';",
    'export default { ...base, use: { ...base.use, launchOptions: { executablePath: ' + JSON.stringify(chromium) + ' } } };',
  ].join('\n'));
}

async function generated(t: test.TestContext, body: ScenarioBody) {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const project = await mkdtemp(join(tmpdir(), 'ki-gen-'));
  t.after(() => rm(project, { recursive: true, force: true }));
  const runtime = await readFile(runtimeFile, 'utf8').catch(() => readFile(resolve('runtime/ki-runtime.ts'), 'utf8'));
  for (const file of generateProject(body, options, runtime)) {
    await mkdir(dirname(join(project, file.path)), { recursive: true });
    await writeFile(join(project, file.path), file.content);
  }
  await installDemoShim(project, config.chromium);
  return { project, config: join(project, 'e2e.config.ts') };
}
const demoEnv = { KI_PARAM_SALES_USER: demoValues.SALES_USER, KI_SECRET_SALES_PASSWORD: demoValues.SALES_PASSWORD };

test('generated project runs green under Playwright Test against the demo app', { timeout: 180_000 }, async (t) => {
  const { project, config } = await generated(t, editQuantity());
  const green = await runPlaywright(project, config, demoEnv);
  assert.equal(green.code, 0, green.output);
  assert.match(green.output, /1 passed/);
  assert.ok(!green.output.includes(demoValues.SALES_PASSWORD!), 'the secret value never reaches the reporter output');

  // 秘密情報が未設定なら画面なしでは失敗し、値は出ない
  const missing = await runPlaywright(project, config, { ...demoEnv, KI_SECRET_SALES_PASSWORD: '' });
  assert.notEqual(missing.code, 0);
  assert.match(missing.output, /人による操作が必要です（secret-SALES_PASSWORD）/);
});

test('generated dialog, destructive and conditional steps behave under Playwright Test', { timeout: 180_000 }, async (t) => {
  const removal = await generated(t, deleteOrder());
  const blocked = await runPlaywright(removal.project, removal.config, demoEnv);
  assert.notEqual(blocked.code, 0);
  assert.match(blocked.output, /破壊的な操作は許可されていません/);
  const allowed = await runPlaywright(removal.project, removal.config, { ...demoEnv, KI_ALLOW_DESTRUCTIVE: '1' });
  assert.equal(allowed.code, 0, allowed.output);

  // 要素を特定できないステップは、そこで test.fixme になり、失敗にはならない
  const unresolved = login();
  const fixme = await generated(t, { ...unresolved, steps: [...unresolved.steps, { ...unresolved.steps[3]!, id: 'blind', target: { name: '名前だけ' }, expect: [] }] });
  const skipped = await runPlaywright(fixme.project, fixme.config, demoEnv);
  assert.equal(skipped.code, 0, skipped.output);
  assert.match(skipped.output, /1 skipped/);

  const conditional = await generated(t, conditionalEdit());
  const result = await runPlaywright(conditional.project, conditional.config, demoEnv);
  assert.equal(result.code, 0, result.output);
});
