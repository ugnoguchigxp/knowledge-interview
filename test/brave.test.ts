import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { McpTransportError, type McpSessionLaunch, type startMcpSession } from 'eumenes-interact/adapters/mcp/session';
import { createApi } from '../src/api.js';
import { bravePlan, requireLocalBrave } from '../src/brave/plan.js';
import { replayCode } from '../src/brave/replay.js';
import { verifyBrave } from '../src/brave/verify.js';
import { configuration } from '../src/config.js';
import type { ScenarioBody, Step } from '../src/contracts.js';
import { processClaim } from '../src/pipeline.js';
import { Store } from '../src/store.js';
import { temporary, testConfig } from './fixtures.js';

const origin = 'https://example.test';
const field = { placeholder: 'Find' };
const link = { role: 'link', name: 'Item', within: [{ role: 'group', name: 'Area' }] };
const param = { kind: 'param', name: 'ITEM' } as const;
const literal = (text: string) => ({ kind: 'literal', text } as const);
const step = (id: string, spec: Partial<Step>): Step => ({
  id, intent: 'PRIVATE_NOTE', action: 'assert', destructive: false, expect: [], evidence: {},
  source: '映像', span: null, segmentIds: [], knowledgeIds: [], ...spec,
});
const body: ScenarioBody = {
  title: 'Example', description: '', parameters: [{ ...param, description: '' }], baseUrl: literal(origin),
  secrets: [], questions: [], origins: [origin], steps: [
    step('one', { action: 'navigate', url: literal('/start'), when: { kind: 'hidden', target: field } }),
    step('two', { action: 'human', value: { kind: 'human', message: 'PRIVATE_LOGIN' },
      expect: [{ kind: 'url', text: literal('start') }, { kind: 'visible', target: field }] }),
    step('three', { action: 'fill', target: field, value: literal('Find'), expect: [{ kind: 'value', target: field, text: literal('Find') }] }),
    step('four', { action: 'press', target: field, key: 'Enter', expect: [{ kind: 'visible', target: link }] }),
    step('five', { action: 'click', target: link, expect: [{ kind: 'checked', target: { role: 'checkbox' } }] }),
    step('six', { action: 'fill', target: { role: 'textbox' }, value: param, expect: [{ kind: 'value', target: { role: 'textbox' }, text: param }] }),
    step('seven', { action: 'click', target: { role: 'button', name: 'Search' }, expect: [{ kind: 'visible', target: { role: 'table' } }] }),
    step('eight', { action: 'assert', expect: [{ kind: 'visible', target: { text: 'No data', exact: true } }] }),
  ],
};
const parameters = { ITEM: '"); throw new Error("bad"); //\n\u2028' };
const plan = bravePlan(body, parameters, [origin]);
const stepIds = body.steps.map(s => s.id);
test('Brave の起動前に接続先、秘密、操作と確認条件を全件検査する', () => {
  assert.throws(() => bravePlan(body, parameters, []));
  assert.throws(() => bravePlan(body, {}, [origin]));
  assert.throws(() => bravePlan({ ...body, secrets: ['SECRET'] }, parameters, [origin]));
  for (const bad of [{ action: 'press', key: 'Escape' }, { destructive: true }, { action: 'upload' },
    { action: 'human' }, { action: 'click', target: { role: 'button', name: 'Delete' } },
    { action: 'fill', value: { kind: 'secret', name: 'SECRET' }, target: field }] as Partial<Step>[]) {
    assert.throws(() => bravePlan({ ...body, steps: [...body.steps, step('bad', bad)] }, parameters, [origin]));
  }
  for (const url of ['https://user:password@example.test/', 'https://example.test.evil.invalid/', 'javascript:void(0)']) {
    assert.throws(() => bravePlan({ ...body, steps: [step('a', { action: 'navigate', url: literal(url) })] }, {}, [origin]));
  }
  const cfg = configuration({ KI_BRAVE_EXECUTABLE: '/test/Brave' });
  assert.throws(() => requireLocalBrave(cfg, true));
  assert.throws(() => requireLocalBrave({ ...cfg, tokens: new Map([['a', 'b']]) }, false));
  assert.doesNotMatch(JSON.stringify(plan), /PRIVATE/);
});

function fakePage() {
  const calls: string[] = [];
  let url = 'about:blank', value = '';
  const page = {
    url: () => url, isClosed: () => false, route() {},
    goto: (u: string) => { url = u; calls.push('goto'); },
    locator: () => page, getByPlaceholder: () => page, getByText: () => page,
    getByRole: (role: string) => { calls.push(role); return page; },
    isHidden: () => url === 'about:blank', isVisible: () => url !== 'about:blank',
    waitFor() {}, count: () => 1, isChecked: () => true, evaluate: () => true,
    press: (k: string) => calls.push(k), click: () => calls.push('click'),
    fill: (v: string) => { calls.push('fill'); value = v; }, inputValue: () => value,
  };
  return { page, calls };
}

const execute = (code: string, page: object) => runInNewContext('(' + code + ')', { URL, setTimeout })(page);
test('固定コードで新規タブだけを操作し、スコープ、文字列、期待条件、離脱を区別する', async () => {
  const { page, calls } = fakePage();
  const snippets = plan.operations.map(operation => replayCode({ marker: 'test', origin, operation }));
  for (const code of snippets) assert.equal(await execute(code, page), 'passed');
  assert.equal(page.inputValue(), parameters.ITEM);
  assert.deepEqual(calls.filter(c => ['goto', 'fill', 'Enter', 'click'].includes(c)), ['goto', 'fill', 'Enter', 'click', 'fill', 'click']);
  assert.match(calls.join('/'), /group\/link/);
  const other = fakePage().page;
  other.goto(origin);
  assert.equal(await execute(snippets[0], other), 'tab');
  assert.equal(await execute(snippets[5], other), 'tab');
  page.goto('https://other.test');
  assert.equal(await execute(snippets[5], page), 'origin');
});

function bridge(options: { selected?: string; failAt?: number; disconnect?: boolean; wrongTab?: boolean; timeout?: boolean } = {}) {
  const { page, calls } = fakePage();
  let launch: McpSessionLaunch | undefined, closed = false, index = 0;
  const result = (text: string) => ({ content: [{ type: 'text', text: '### Result\n' + text + '\n### Page\n- Page Title: PRIVATE_PAGE' }] });
  const start: typeof startMcpSession = spec => {
    launch = spec;
    return {
      async request(method, payload) {
        if (method === 'initialize') return {};
        const { name, arguments: args } = payload as { name: string; arguments: { action: string; code: string } };
        if (name === 'browser_tabs') {
          if (options.timeout) throw new McpTransportError('timeout', true);
          const tab = '[PRIVATE_TITLE](' + (options.selected ?? origin) + ')';
          if (args.action === 'list') return result('- 0: (current) ' + tab);
          if (args.action === 'new') return result('- 0: ' + tab + '\n- 1: (current) [](' + (options.wrongTab ? origin : 'about:blank') + ')');
        }
        assert.equal(name, 'browser_run_code_unsafe');
        if (options.disconnect) throw new Error('PRIVATE_ERROR');
        const status = ++index === options.failAt ? 'expectation' : await execute(args.code, page);
        return result(JSON.stringify(status));
      },
      notify() {}, exited: () => closed, onExit() {}, async close() { closed = true; },
    };
  };
  return { start, calls, launch: () => launch!, closed: () => closed, count: () => index };
}

test('MCP 接続先の誤り、新規タブの取り違え、応答不能とキャンセルで再試行しない', async () => {
  const setup = { executable: '/test/Brave', plan, stepIds, signal: new AbortController().signal, beforeStep() {} };
  for (const wrong of [bridge({ selected: 'https://unrelated.test' }), bridge({ wrongTab: true })]) {
    await assert.rejects(verifyBrave({ ...setup, start: wrong.start }), /Brave/);
    assert.equal(wrong.closed(), true);
    assert.equal(wrong.calls.length, 0);
  }
  const waiting = bridge({ timeout: true });
  await assert.rejects(verifyBrave({ ...setup, start: waiting.start }), /4分/);
  assert.equal(waiting.closed(), true);
  const empty = bridge({ selected: 'about:blank' });
  const verified = await verifyBrave({ ...setup, start: empty.start });
  assert.ok(verified.every(r => r.state === 'passed'));
  const b = bridge({ disconnect: true });
  const failed = await verifyBrave({ ...setup, start: b.start });
  assert.deepEqual(failed.map(r => r.state), ['failed', ...Array(7).fill('skipped')]);
  assert.doesNotMatch(JSON.stringify(failed), /PRIVATE/);
  assert.equal(b.closed(), true);
  const controller = new AbortController();
  const cancelled = bridge();
  await assert.rejects(verifyBrave({ ...setup, signal: controller.signal, start: cancelled.start,
    beforeStep(i) { if (i === 1) controller.abort(); } }), { name: 'AbortError' });
  assert.equal(cancelled.closed(), true);
  assert.equal(cancelled.count(), 1);
});

test('API からワーカーまで Brave だけを使い、期待不一致を残し、画面や原文を返さない', async t => {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_VAULT: 'memory', KI_BRAVE_EXECUTABLE: '/test/Brave', KI_PROVIDER_KEY: 'PRIVATE_KEY' });
  const store = new Store(config);
  const app = createApi(config, store, join(temp.path, 'no-web'));
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const project = store.createProject('local', { name: 'demo' });
  const id = randomUUID();
  const asset = store.registerAsset(project.id, 'local', id, { name: 'test.mp4', path: 'sample.mp4', size: 12, sha256: 'hash',
    info: { originUs: 0, durationUs: 1000000, format: 'mp4', audio: null, video: null } }, 'Fast', 'screen');
  store.cancel(asset.job.id);
  const item = store.saveScenario(id, 'local', { base: null, transcriptId: null, body });
  const enqueue = (extra = {}) => app.inject({ method: 'POST', url: '/api/scenarios/' + item.id + '/verify',
    payload: { revision: item.draftId, parameters, browser: 'brave', headed: false, allowDestructive: false, ...extra } });
  assert.equal((await enqueue()).statusCode, 422);
  store.setVerifyOrigins(project.id, 'local', [origin]);
  assert.equal((await enqueue({ allowDestructive: true })).statusCode, 422);
  assert.equal((await enqueue({ browser: 'chrome' })).statusCode, 400);
  const job = await enqueue();
  assert.equal(job.statusCode, 202, job.payload);
  const claim = store.claim()!;
  assert.equal(claim.target?.browser, 'brave');
  const b = bridge({ failAt: 8 });
  await processClaim(config, store, claim, { startBridge: b.start });
  assert.equal(store.job(claim.id).state, 'succeeded');
  assert.equal(b.closed(), true);
  assert.equal(b.count(), 8);
  const spec = b.launch();
  assert.ok(spec.args.includes('--extension') && spec.args.includes('--no-webmcp'));
  assert.equal(spec.args[spec.args.indexOf('--snapshot-mode') + 1], 'none');
  assert.equal(spec.env.PLAYWRIGHT_MCP_EXECUTABLE_PATH, config.brave);
  assert.ok(!('KI_PROVIDER_KEY' in spec.env) && !('OPENAI_API_KEY' in spec.env));
  assert.equal(existsSync(spec.cwd), false);
  const runs = store.scenarioRuns(item.id);
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].results.map(r => r.state), [...Array(7).fill('passed'), 'failed']);
  assert.ok(runs[0].results.every(r => !r.evidenceId && !r.repair && !r.used));
  assert.deepEqual(runs[0].questions, []);
  assert.doesNotMatch(JSON.stringify(runs), /PRIVATE/);
  assert.equal(store.evidence(id).length, 0);
});

test('期待条件の実際の不一致を近い表示で通さず、許可サイト以外への遷移や AI 送信を遮断する', async () => {
  const { page } = fakePage();
  type Route = { request: () => object; abort(): void; continue(): void };
  let filter: ((route: Route) => Promise<void>) | undefined;
  const mounted = { ...page, route: (_pattern: string, check: typeof filter) => { filter = check; } };
  const first = replayCode({ marker: 'site', origin, operation: plan.operations[0] });
  assert.equal(await execute(first, mounted), 'passed');
  async function request(url: string, type: string) {
    let verdict = 'unknown';
    await filter!({ request: () => ({ url: () => url, method: () => 'GET', resourceType: () => type, isNavigationRequest: () => type === 'document' }),
      abort() { verdict = 'blocked'; }, continue() { verdict = 'allowed'; } });
    return verdict;
  }
  assert.equal(await request(origin + '/search', 'document'), 'allowed');
  assert.equal(await request('https://outside.example/', 'document'), 'blocked');
  assert.equal(await request('https://api.openai.com/', 'image'), 'blocked');
  assert.equal(await request('https://chatgpt.com/', 'script'), 'blocked');
  page.isVisible = () => false;
  const last = replayCode({ marker: 'site', origin, operation: plan.operations[7] });
  let now = 0;
  const runner = runInNewContext('(' + last + ')', { URL, setTimeout, Date: { now: () => { now += 30_000; return now; } } });
  assert.equal(await runner(mounted), 'expectation');
});
