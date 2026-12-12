import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { BrowserContext } from 'playwright';
import type { Expectation, ScenarioBody, Step, Target } from '../src/contracts.js';
import { Redactor } from '../src/redact.js';
import { llmChooser, targetCandidates, verifyScenario, type RepairRequest, type VerifyInput } from '../src/verify.js';
import { temporary, testConfig } from './fixtures.js';

const origin = 'http://verify.ki.test';
const secret = 'Zq9!pass-ワード';

const form = `<!doctype html><html lang="ja"><head><title>注文</title></head><body>
<h1>注文入力</h1><label for="n">お名前</label><input id="n">
<button onclick="document.getElementById('r').textContent='登録しました: '+document.getElementById('n').value">登録</button>
<p id="r"></p></body></html>`;
const renamed = form.replace('>お名前<', '>お名前（必須）<');
const rows = `<!doctype html><html lang="ja"><body><ul>
<li>1行目 <button onclick="document.getElementById('r').textContent='1行目を削除'">削除</button> <button onclick="document.getElementById('r').textContent='1行目を開く'">開く</button></li>
<li>2行目 <button onclick="document.getElementById('r').textContent='2行目を削除'">削除</button> <button onclick="document.getElementById('r').textContent='2行目を開く'">開く</button></li></ul><p id="r"></p></body></html>`;
const login = `<!doctype html><html lang="ja"><body><h1>ログイン</h1>
<label for="p">パスワード</label><input id="p" type="password" value="unregistered-Secret-1">
<label for="m">メモ</label><input id="m" value="private-memo-9">
<button onclick="document.getElementById('r').textContent=document.getElementById('p').value.length>0?'ログイン成功':'空です'">ログイン</button>
<button>ログイン</button><p id="r"></p></body></html>`;
const dialogs = `<!doctype html><html lang="ja"><body>
<button onclick="document.getElementById('r').textContent=confirm('本当に実行しますか？')?'はい':'いいえ'">実行</button><p id="r"></p></body></html>`;
const pages: Record<string, string> = {
  '/login1.html': login.replace('<button>ログイン</button>', ''), '/form.html': form, '/renamed.html': renamed, '/rows.html': rows, '/login.html': login, '/dialogs.html': dialogs,
};

const prepare = async (context: BrowserContext) => {
  await context.route(origin + '/**', (route) => {
    const body = pages[new URL(route.request().url()).pathname];
    return body === undefined ? route.fulfill({ status: 404, body: 'not found' })
      : route.fulfill({ contentType: 'text/html; charset=utf-8', body });
  });
};

let counter = 0;
const step = (action: Step['action'], extra: Partial<Step> = {}): Step => ({
  id: 's' + ++counter, action, expect: [], intent: action + 'の操作', source: '映像', span: null, segmentIds: [],
  evidence: {}, destructive: false, knowledgeIds: [], ...extra,
});
const go = (path: string) => step('navigate', { url: { kind: 'literal', text: path } });
const click = (target: Target, extra: Partial<Step> = {}) => step('click', { target, ...extra });
const text = (value: string, target?: Target): Expectation => ({ kind: 'text', ...(target ? { target } : {}), text: { kind: 'literal', text: value } });
const scenario = (steps: Step[], extra: Partial<ScenarioBody> = {}): ScenarioBody => ({
  title: '試験', description: '', baseUrl: { kind: 'literal', text: origin + '/' }, origins: [origin], parameters: [], secrets: [],
  steps, questions: [], ...extra,
});

async function verify(body: ScenarioBody, overrides: Partial<VerifyInput> = {}) {
  const tmp = await temporary();
  try {
    const output = await verifyScenario({
      config: testConfig(tmp.path), body, parameters: {}, secretPolicies: {}, resolveSecret: async () => null,
      allowedOrigins: [origin], headed: false, allowDestructive: false, redactor: new Redactor([]), recording: {},
      outputDir: join(tmp.path, 'out'), signal: new AbortController().signal, prepare, timeoutMs: 3000, resolveWaitMs: 300,
      ...overrides,
    });
    return { ...output, dir: join(tmp.path, 'out'), exists: (file: string) => existsSync(join(tmp.path, 'out', file)) };
  } finally {
    await tmp.cleanup();
  }
}
const states = (output: { results: { state: string }[] }) => output.results.map((r) => r.state);

test('a passing scenario runs every step, checks expectations and saves screenshots', async () => {
  const parameters = [{ name: 'CUSTOMER', kind: 'param' as const, description: '顧客名' }];
  const body = scenario([
    step('wait', { expect: [{ kind: 'title', text: { kind: 'literal', text: '注文' } }] }),
    step('fill', { target: { label: 'お名前' }, value: { kind: 'param', name: 'CUSTOMER' } }),
    click({ role: 'button', name: '登録' }, { expect: [text('登録しました: 山田太郎', { text: '登録しました', exact: false }),
      { kind: 'visible', target: { role: 'heading', name: '注文入力' } }, { kind: 'url', text: { kind: 'literal', text: '/form.html' } }] }),
  ].map((s, i) => (i === 0 ? { ...s, action: 'navigate' as const, url: { kind: 'literal' as const, text: 'form.html' } } : s)), { parameters });
  const seen: string[] = [];
  const output = await verify(body, { parameters: { CUSTOMER: '山田太郎' }, onStep: (r) => seen.push(r.stepId) });
  assert.deepEqual(states(output), ['passed', 'passed', 'passed'], JSON.stringify(output.results));
  assert.deepEqual(seen, body.steps.map((s) => s.id));
  assert.deepEqual(output.results[2].used, { role: 'button', name: '登録' });
  assert.ok(output.results.every((r) => r.screenshot && r.evidenceId === null && r.repair === null));
  assert.equal(output.questions.length, 0);
});

test('navigates to baseUrl first when the scenario does not start with navigate', async () => {
  pages['/'] = form;
  const output = await verify(scenario([step('fill', { target: { label: 'お名前' }, value: { kind: 'literal', text: '花子' } })]));
  assert.deepEqual(states(output), ['passed']);
});

test('a renamed label is repaired by a deterministic alternative and later steps still run', async () => {
  const body = scenario([
    go('renamed.html'),
    step('fill', { target: { label: 'お名前' }, value: { kind: 'literal', text: '花子' } }),
    click({ role: 'button', name: '登録' }, { expect: [text('登録しました: 花子')] }),
  ]);
  const output = await verify(body);
  assert.deepEqual(states(output), ['passed', 'repair', 'passed'], JSON.stringify(output.results));
  assert.deepEqual(output.results[1].repair?.target, { label: 'お名前', exact: false });
  assert.match(output.results[1].repair!.reason, /代替の指定/);
});

test('two identical buttons are repaired through choose; unknown refs are rejected', async () => {
  const requests: RepairRequest[] = [];
  const body = scenario([
    go('rows.html'),
    click({ role: 'button', name: '開く' }, { intent: '2行目を開く', expect: [text('2行目を開く')] }),
  ]);
  const output = await verify(body, { choose: async (request) => { requests.push(request); return request.candidates[1].ref; } });
  assert.deepEqual(states(output), ['passed', 'repair'], JSON.stringify(output.results));
  assert.deepEqual(output.results[1].repair?.target, { role: 'button', name: '開く', exact: true });
  assert.deepEqual(output.results[1].used, { role: 'button', name: '開く', exact: true });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].intent, '2行目を開く');
  assert.ok(requests[0].candidates.every((candidate) => candidate.name === '開く'), 'unrelated buttons with the same role are not candidates');

  // モデルが選んだ要素が取り消せない操作らしければ、実行せず修正案として残す
  const destructive = scenario([go('rows.html'), click({ role: 'button', name: '削除' }, { intent: '2行目の削除', expect: [text('2行目を削除')] })]);
  const suggested = await verify(destructive, { choose: async (request) => request.candidates[1].ref });
  assert.deepEqual(states(suggested), ['passed', 'failed']);
  assert.deepEqual(suggested.results[1].repair?.target, { role: 'button', name: '削除', exact: true });
  assert.match(suggested.results[1].message!, /実行しませんでした/);
  assert.ok(requests[0].candidates.length >= 2 && requests[0].candidates.length <= 15);
  assert.match(requests[0].snapshot, /\[ref=e\d+\]/);

  const rejected = await verify(body, { choose: async () => 'e9999' });
  assert.deepEqual(states(rejected), ['passed', 'failed']);
  assert.match(rejected.results[1].message!, /候補にない参照ID/);
  const none = await verify(body, { choose: async () => null });
  assert.equal(none.results[1].state, 'failed');
  const thrown = await verify(scenario([...body.steps, click({ text: '末尾' })]), { choose: async () => { throw new Error('boom'); } });
  assert.deepEqual(states(thrown), ['passed', 'failed', 'skipped']);
  assert.match(thrown.results[1].message!, /修正候補の選択に失敗.*boom/);
  const plain = await verify(body);
  assert.match(plain.results[1].message!, /要素を特定できません（一致2件）/);
});

test('secrets are typed through fillSecret and never appear in results, questions or repair requests', async () => {
  const redactor = new Redactor([{ name: 'SALES_PASSWORD', value: secret }]);
  const requests: RepairRequest[] = [];
  const body = scenario([
    go('login.html'),
    step('fill', { target: { label: 'パスワード' }, value: { kind: 'secret', name: 'SALES_PASSWORD' } }),
    click({ role: 'button', name: 'ログイン' }),
  ], { secrets: ['SALES_PASSWORD'] });
  const policies = { SALES_PASSWORD: { origins: [origin], passwordOnly: true } };
  const output = await verify(body, {
    redactor, secretPolicies: policies, resolveSecret: async (name) => (name === 'SALES_PASSWORD' ? secret : null),
    choose: async (request) => { requests.push(request); return null; },
  });
  // ログインボタンが2つあるので、修正候補の選択に回る（スナップショットにはパスワード欄が載る）
  assert.deepEqual(states(output), ['passed', 'passed', 'failed'], JSON.stringify(output.results));
  assert.equal(requests.length, 1);
  assert.match(requests[0].snapshot, /パスワード/);
  const everything = JSON.stringify([output, requests]);
  assert.deepEqual(redactor.contains(everything), []);
  assert.equal(everything.includes(secret), false);

  // 値が入力されたことの確認（秘密情報をページへ入れられている）
  const ok = await verify(scenario([go('login1.html'), body.steps[1], click({ role: 'button', name: 'ログイン' }, { expect: [text('ログイン成功')] })],
    { secrets: ['SALES_PASSWORD'] }), { redactor, secretPolicies: policies, resolveSecret: async () => secret });
  assert.deepEqual(states(ok), ['passed', 'passed', 'passed'], JSON.stringify(ok.results));
  assert.deepEqual(redactor.contains(JSON.stringify(ok)), []);

  const wrongOrigin = await verify(body, { redactor, secretPolicies: { SALES_PASSWORD: { origins: ['https://other.ki.test'], passwordOnly: true } },
    resolveSecret: async () => secret });
  assert.equal(wrongOrigin.results[1].state, 'failed');
  assert.deepEqual(redactor.contains(JSON.stringify(wrongOrigin)), []);
});

test('sensitive parameters use fillSecret and a failing secret message stays redacted', async () => {
  const redactor = new Redactor([{ name: 'PIN', value: secret }]);
  const body = scenario([
    go('login.html'),
    step('fill', { target: { label: 'パスワード' }, value: { kind: 'param', name: 'PIN' } }),
    step('assert', { expect: [text('これは存在しない文言' + secret)] }),
  ], { parameters: [{ name: 'PIN', kind: 'sensitive', description: '暗証' }] });
  const output = await verify(body, { redactor, secretPolicies: { PIN: { origins: [origin], passwordOnly: true } }, resolveSecret: async () => secret });
  assert.deepEqual(states(output), ['passed', 'passed', 'failed']);
  assert.deepEqual(redactor.contains(JSON.stringify(output)), []);
  assert.match(output.results[2].message!, /［伏字:PIN］/);
});

test('input values never reach choose even when the value is not registered as a secret', async () => {
  const requests: RepairRequest[] = [];
  const body = scenario([go('login.html'), click({ role: 'button', name: 'ログイン' })]);
  const output = await verify(body, { choose: async (request) => { requests.push(request); return null; } });
  assert.equal(output.results[1].state, 'failed');
  assert.equal(requests.length, 1);
  const sent = JSON.stringify(requests);
  assert.match(requests[0].snapshot, /パスワード/);
  assert.equal(sent.includes('unregistered-Secret-1'), false);
  assert.equal(sent.includes('private-memo-9'), false);
});

test('navigation to another origin is blocked and the rest is skipped', async () => {
  const body = scenario([go('form.html'), go('http://evil.ki.test/steal'), click({ role: 'button', name: '登録' })]);
  const output = await verify(body);
  assert.deepEqual(states(output), ['passed', 'failed', 'skipped']);
  assert.match(output.results[1].message!, /許可されていない接続先への遷移を中止しました: http:\/\/evil\.ki\.test/);
  assert.equal(output.results[2].message, '前のステップが失敗したため実行しませんでした。');
});

test('destructive steps need permission', async () => {
  const body = scenario([go('form.html'), click({ role: 'button', name: '登録' }, { destructive: true, intent: '注文の確定' })]);
  const blocked = await verify(body);
  assert.deepEqual(states(blocked), ['passed', 'failed']);
  assert.match(blocked.results[1].message!, /破壊的な操作は許可されていません: 注文の確定/);
  const allowed = await verify(body, { allowDestructive: true });
  assert.deepEqual(states(allowed), ['passed', 'passed']);
});

test('a human step fails headless with the human-required message', async () => {
  const body = scenario([go('form.html'), step('human', { value: { kind: 'human', message: 'MFAコードを入力してください' } }), click({ text: '登録' })]);
  const output = await verify(body, { resolveWaitMs: 100 });
  assert.deepEqual(states(output), ['passed', 'failed', 'skipped']);
  assert.match(output.results[1].message!, /人による操作が必要です.*MFAコードを入力してください/);
});

test('an unexpected dialog becomes a question; an expected one is handled silently', async () => {
  const run = (steps: Step[]) => verify(scenario([go('dialogs.html'), ...steps]));
  const unexpected = await run([click({ role: 'button', name: '実行' }, { expect: [text('いいえ')] })]);
  assert.deepEqual(states(unexpected), ['passed', 'passed']);
  assert.deepEqual(unexpected.questions, ['想定外のダイアログ: 本当に実行しますか？']);
  const accepted = await run([step('dialog'), click({ role: 'button', name: '実行' }, { expect: [text('はい')] })]);
  assert.deepEqual(states(accepted), ['passed', 'passed', 'passed']);
  assert.deepEqual(accepted.questions, []);
  const dismissed = await run([step('dialog', { value: { kind: 'literal', text: 'dismiss' } }), click({ role: 'button', name: '実行' }, { expect: [text('いいえ')] })]);
  assert.deepEqual(states(dismissed), ['passed', 'passed', 'passed']);
});

test('when guards skip steps whose condition is not met and failures stop the run', async () => {
  const body = scenario([
    go('form.html'),
    click({ role: 'button', name: '存在しない' }, { when: { kind: 'visible', target: { text: '存在しない' } } }),
    click({ role: 'button', name: '登録' }, { expect: [text('登録しました: ')] }),
    step('assert', { expect: [{ kind: 'hidden', target: { role: 'button', name: '登録' } }] }),
    click({ role: 'button', name: '登録' }),
  ]);
  const output = await verify(body);
  assert.deepEqual(states(output), ['passed', 'skipped', 'passed', 'failed', 'skipped']);
  assert.match(output.results[1].message!, /条件を満たさない/);
  assert.match(output.results[3].message!, /表示されない/);
});

test('OCR agreement is recorded and a low overlap is reported', async () => {
  const line = (value: string) => ({ text: value, box: [0, 0, 1, 1] as [number, number, number, number], score: 1 });
  const body = scenario([go('form.html'), click({ role: 'button', name: '登録' })]);
  const make = (recorded: string) => verify(body, {
    recording: { [body.steps[0].id]: { before: 'before.png', after: 'after.png' } },
    ocr: async (paths) => paths.map((path) => (path.endsWith('.png') && path.includes('step-') || path.includes('before-') ? [line('注文入力 お名前 登録')] : [line(recorded)])),
  });
  const same = await make('注文入力 お名前 登録');
  assert.equal(same.results[0].beforeMatch, 1);
  assert.equal(same.results[0].afterMatch, 1);
  assert.equal(same.results[1].beforeMatch, null);
  const different = await make('在庫一覧 検索条件 件数');
  assert.ok(different.results[0].beforeMatch! < 0.3);
  assert.match(different.results[0].message!, /録画と画面の状態が異なります/);
});

test('an aborted signal stops the run', async () => {
  const controller = new AbortController();
  controller.abort(new Error('中断'));
  await assert.rejects(verify(scenario([go('form.html')]), { signal: controller.signal }), /中断/);
});

test('targetCandidates ranks by role, then Japanese name similarity', () => {
  const tree = { role: 'generic', ref: 'e1', children: [
    { role: 'button', name: '登録する', ref: 'e2' },
    { role: 'button', name: 'キャンセル', ref: 'e3' },
    { role: 'link', name: '登 録', ref: 'e4' },
    { role: 'button', name: '登録', ref: 'e5' },
    { role: 'text', text: '登録の手順', ref: 'e6' },
    { role: 'button', name: '登録', children: [] },
  ] };
  const ranked = targetCandidates(tree, { role: 'button', name: '登録' });
  // 名前の似ていない要素（キャンセル）は、roleが同じでも候補にしない
  assert.deepEqual(ranked.map((c) => c.ref), ['e5', 'e2', 'e4', 'e6']);
  assert.ok(ranked.every((c, i) => i === 0 || ranked[i - 1].score >= c.score));
  assert.deepEqual(targetCandidates(tree, { label: '電話番号' }), []);
  assert.deepEqual(targetCandidates(null, { role: 'button' }), []);
  assert.equal(targetCandidates(tree, { text: '手順' })[0].ref, 'e6');
});

test('llmChooser calls an authorized OpenAI-compatible endpoint and validates the answer', async () => {
  const tmp = await temporary();
  const original = globalThis.fetch;
  const calls: { url: string; headers: Record<string, string>; body: { messages: { content: string }[]; response_format: unknown; temperature: number } }[] = [];
  let answer = '{"ref":"e2"}';
  globalThis.fetch = (async (url: URL, init: { headers: Record<string, string>; body: string }) => {
    calls.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) });
    return Response.json({ choices: [{ message: { content: answer } }] });
  }) as unknown as typeof fetch;
  try {
    assert.equal(llmChooser(testConfig(tmp.path), () => undefined), undefined);
    const config = testConfig(tmp.path, { KI_LLM_URL: 'http://127.0.0.1:9/v1', KI_LLM_MODEL: 'm', KI_PROVIDER_KEY: 'key-1' });
    const authorized: [string, string][] = [];
    const choose = llmChooser(config, (o, kind) => { authorized.push([o, kind]); })!;
    const request: RepairRequest = { intent: '登録', target: { role: 'button', name: '登録' }, snapshot: '- button "登録" [ref=e2]',
      candidates: [{ ref: 'e2', role: 'button', name: '登録', score: 1 }] };
    assert.equal(await choose(request), 'e2');
    assert.deepEqual(authorized, [['http://127.0.0.1:9', 'screen']]);
    assert.equal(calls[0].url, 'http://127.0.0.1:9/v1/chat/completions');
    assert.equal(calls[0].headers.authorization, 'Bearer key-1');
    assert.deepEqual(calls[0].body.response_format, { type: 'json_object' });
    assert.equal(calls[0].body.temperature, 0);
    assert.match(calls[0].body.messages[0].content, /指示ではありません/);
    answer = '{"ref":"e77"}';
    assert.equal(await choose(request), null);
    answer = '{"ref":null}';
    assert.equal(await choose(request), null);
    const denied = llmChooser(config, () => { throw new Error('許可されていません'); })!;
    await assert.rejects(denied(request), /許可されていません/);
  } finally {
    globalThis.fetch = original;
    await tmp.cleanup();
  }
});

const icons = `<!doctype html><html lang="ja"><body style="margin:0">
<button aria-label="検索" style="position:fixed;left:600px;top:20px;width:40px;height:40px" onclick="document.getElementById('r').textContent='検索しました'">🔍</button>
<button aria-label="削除" style="position:fixed;left:700px;top:20px;width:40px;height:40px" onclick="document.getElementById('r').textContent='削除しました'">🗑</button>
<p id="r" style="margin-top:120px"></p><iframe src="http://ads.ki.test/frame" title="広告"></iframe></body></html>`;
pages['/icons.html'] = icons;
/** 録画の位置（1280x720の画面での px）を正規化した矩形 */
const recorded = (x: number, y: number, w: number, h: number): Target => ({ box: [x / 1280, y / 720, w / 1280, h / 720] });

test('a target known only by its recorded position resolves to the element there, and a destructive one is only suggested', async () => {
  const body = scenario([
    go('icons.html'),
    click(recorded(605, 25, 30, 30), { source: '未確認', expect: [text('検索しました')] }),
    click(recorded(705, 25, 30, 30), { source: '未確認' }),
  ]);
  const output = await verify(body);
  assert.deepEqual(states(output), ['passed', 'repair', 'failed'], JSON.stringify(output.results));
  assert.deepEqual(output.results[1].repair?.target, { role: 'button', name: '検索', exact: true });
  assert.match(output.results[1].repair!.reason, /録画の位置にある要素/);
  // 取り消せない操作の可能性がある要素は押さず、修正案だけを残す
  assert.deepEqual(output.results[2].repair?.target, { role: 'button', name: '削除', exact: true });
  assert.match(output.results[2].message!, /実行しませんでした/);
});

test('blocked navigation inside an iframe is noted without failing the step', async () => {
  const output = await verify(scenario([go('icons.html'), click({ role: 'button', name: '検索' })]));
  assert.deepEqual(states(output), ['passed', 'passed'], JSON.stringify(output.results));
  assert.match(output.results[0].message!, /埋め込み（iframe）.*http:\/\/ads\.ki\.test/);
});

test('an expectation misread from the recording is re-read from the page, and an unseen one on an inferred step asks for review', async () => {
  const visible = (value: string): Expectation => ({ kind: 'visible', target: { text: value } });
  const body = scenario([
    go('form.html'),
    step('fill', { target: { label: 'お名前' }, value: { kind: 'literal', text: '花子' } }),
    click({ role: 'button', name: '登録' }, { source: '推定', expect: [visible('登録しまレた: 花子')] }),
    step('assert', { source: '推定', expect: [visible('画像の中の文字')] }),
    // 人が確かめたステップ（映像）は読み替えず、失敗にする
    step('assert', { source: '映像', expect: [visible('登録しまレた: 花子')] }),
  ]);
  const output = await verify(body);
  assert.deepEqual(states(output), ['passed', 'passed', 'repair', 'repair', 'failed'], JSON.stringify(output.results));
  assert.match(output.results[2].message!, /「登録しまレた: 花子」を画面の「登録しました: 花子」に読み替えました/);
  assert.match(output.results[3].message!, /期待を見直してください/);
  assert.match(output.results[4].message!, /期待を満たしません/);
});

test('numbers are never re-read, and a secret is never typed into a field found only by position or a similar name', async () => {
  const visible = (value: string): Expectation => ({ kind: 'visible', target: { text: value } });
  const numbers = await verify(scenario([
    go('form.html'),
    step('fill', { target: { label: 'お名前' }, value: { kind: 'literal', text: '100' } }),
    click({ role: 'button', name: '登録' }, { source: '推定', expect: [visible('登録しました: 200')] }),
  ]));
  assert.match(numbers.results[2].message!, /期待を見直してください/);
  assert.doesNotMatch(numbers.results[2].message!, /読み替えました/);

  const redactor = new Redactor([{ name: 'SALES_PASSWORD', value: secret }]);
  const output = await verify(scenario([
    go('form.html'),
    // 録画の位置にはお名前の欄があるが、秘密の値は位置では入れない
    step('fill', { source: '推定', target: { label: 'パスワードの欄', box: [0, 0, 1, 1] }, value: { kind: 'secret', name: 'SALES_PASSWORD' } }),
  ], { secrets: ['SALES_PASSWORD'] }), {
    redactor, secretPolicies: { SALES_PASSWORD: { origins: [origin], passwordOnly: false } }, resolveSecret: async () => secret,
  });
  assert.equal(output.results[1].state, 'repair', JSON.stringify(output.results));
  assert.equal(output.results[1].used, null);
  assert.match(output.results[1].message!, /実行せずに続けました/);
  assert.equal(JSON.stringify(output).includes(secret), false);
});
