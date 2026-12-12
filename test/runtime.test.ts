import assert from 'node:assert/strict';
import test, { after, afterEach, before } from 'node:test';
import { chromium, type Browser, type Page } from 'playwright';
import {
  askHuman, configureRuntime, confirmDestructive, DestructiveBlockedError, fillSecret, guardOrigins, HumanRequiredError,
  param, resetRuntime, SecretPolicyError, type RuntimeEvent,
} from '../runtime/ki-runtime.js';
import { testConfig } from './fixtures.js';
import { DEMO_ORIGIN, DEMO_PASSWORD, serveDemo } from './screen/demo.js';

const value = 'S3cret-Value-42';
let browser: Browser;
const events: RuntimeEvent[] = [];

before(async () => {
  browser = await chromium.launch({ executablePath: testConfig('/tmp/ki-runtime-test').chromium });
});
after(async () => { await browser.close(); });
afterEach(() => { resetRuntime(); events.length = 0; });

async function demoPage(): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await serveDemo(context);
  const page = await context.newPage();
  page.setDefaultTimeout(1500);
  await page.goto(DEMO_ORIGIN + '/login.html');
  return page;
}
const configure = (patch: Parameters<typeof configureRuntime>[0] = {}) => configureRuntime({
  headed: false, allowDestructive: false, humanTimeoutMs: 15_000, origins: [DEMO_ORIGIN], parameters: {},
  secrets: { PW: { origins: [DEMO_ORIGIN], passwordOnly: true } },
  resolveSecret: async (name) => (name === 'PW' ? value : null),
  onEvent: (event) => events.push(event), ...patch,
});

test('param reads runtime parameters and KI_PARAM_ variables, and rejects unset names', () => {
  configure({ parameters: { A: 'from-config' } });
  process.env.KI_PARAM_B = 'from-env';
  try {
    assert.equal(param('A'), 'from-config');
    assert.equal(param('B'), 'from-env');
    assert.throws(() => param('MISSING_ONE'), /KI_PARAM_MISSING_ONE/);
  } finally { delete process.env.KI_PARAM_B; }
});

test('fillSecret sets the value and reports only the name', async () => {
  configure({ resolveSecret: async () => DEMO_PASSWORD });
  const page = await demoPage();
  const field = page.getByLabel('パスワード', { exact: true });
  await fillSecret(field, 'PW');
  assert.equal(await field.inputValue(), DEMO_PASSWORD);
  assert.deepEqual(events, [{ type: 'secret-used', name: 'PW' }]);
  assert.ok(!JSON.stringify(events).includes(DEMO_PASSWORD));
  // 入力イベントが発火している（デモアプリはsubmit時に値を読む）
  await page.getByLabel('ユーザーID', { exact: true }).fill('sales01');
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await page.waitForURL(DEMO_ORIGIN + '/orders.html');
  await page.context().close();
});

test('fillSecret reads KI_SECRET_ variables when no resolver is set', async () => {
  configure({ resolveSecret: null });
  process.env.KI_SECRET_PW = value;
  const page = await demoPage();
  try {
    await fillSecret(page.getByLabel('パスワード', { exact: true }), 'PW');
    assert.equal(await page.getByLabel('パスワード', { exact: true }).inputValue(), value);
  } finally { delete process.env.KI_SECRET_PW; await page.context().close(); }
});

test('fillSecret rejects an unregistered name, another origin and non-password fields', async () => {
  configure();
  const page = await demoPage();
  const password = page.getByLabel('パスワード', { exact: true });
  await assert.rejects(fillSecret(password, 'OTHER'), (error: Error) => error instanceof SecretPolicyError && /OTHER/.test(error.message));

  configure({ secrets: { PW: { origins: ['http://elsewhere.ki.test'], passwordOnly: true } } });
  await assert.rejects(fillSecret(password, 'PW'), (error: Error) =>
    error instanceof SecretPolicyError && error.message.includes(DEMO_ORIGIN) && !error.message.includes(value));
  assert.equal(await password.inputValue(), '');

  configure();
  await assert.rejects(fillSecret(page.getByLabel('ユーザーID', { exact: true }), 'PW'), (error: Error) =>
    error instanceof SecretPolicyError && /パスワード欄/.test(error.message) && !error.message.includes(value));
  assert.equal(await page.getByLabel('ユーザーID', { exact: true }).inputValue(), '');

  // passwordOnly でなければ通常の入力欄にも入れられる
  configure({ secrets: { PW: { origins: [DEMO_ORIGIN], passwordOnly: false } } });
  await fillSecret(page.getByLabel('ユーザーID', { exact: true }), 'PW');
  assert.equal(await page.getByLabel('ユーザーID', { exact: true }).inputValue(), value);
  await page.context().close();
});

test('fillSecret failures never put the value into the error message', async () => {
  configure();
  const page = await demoPage();
  await page.evaluate(() => { document.getElementById('password')!.style.display = 'none'; });
  const failure = await fillSecret(page.getByLabel('パスワード', { exact: true }), 'PW').then(() => null, (error: Error) => error);
  assert.ok(failure, 'a hidden field cannot be filled');
  assert.ok(!failure.message.includes(value), failure.message);
  assert.ok(!(failure.stack ?? '').includes(value));
  assert.match(failure.message, /PW/);
  assert.ok(!JSON.stringify(events).includes(value));
  await page.context().close();
});

test('fillSecret without a value fails headless and asks a person when headed', async () => {
  configure({ resolveSecret: null });
  const page = await demoPage();
  const field = page.getByLabel('パスワード', { exact: true });
  await assert.rejects(fillSecret(field, 'PW'), (error: Error) => error instanceof HumanRequiredError && error.id === 'secret-PW');

  configure({ resolveSecret: null, headed: true });
  const pending = fillSecret(field, 'PW');
  await page.getByRole('alertdialog').waitFor();
  await field.fill('typed-by-a-person');
  await pending;
  assert.ok(events.some((event) => event.type === 'human-done' && event.id === 'secret-PW' && !event.skipped));
  assert.equal(await page.getByRole('alertdialog').count(), 0, 'the banner is removed');
  await page.context().close();
});

test('askHuman skips when done is satisfied, and fails headless otherwise', async () => {
  configure();
  const page = await demoPage();
  await askHuman(page, { id: 'mfa', message: 'コード', done: async () => { await page.getByLabel('ユーザーID', { exact: true }).waitFor(); } });
  assert.deepEqual(events, [{ type: 'human-done', id: 'mfa', skipped: true }]);

  await assert.rejects(
    askHuman(page, { id: 'mfa', message: 'コードを入力', done: async () => { throw new Error('not yet'); } }),
    (error: Error) => error instanceof HumanRequiredError && error.id === 'mfa' && /コードを入力/.test(error.message),
  );
  await page.context().close();
});

test('askHuman confirm waits for the button and never auto-skips without done', async () => {
  const page = await demoPage();
  configure();
  // 画面なし: done がなければ飛ばせず失敗する。confirm でも done が満たされていれば従来どおり飛ばす。
  await assert.rejects(askHuman(page, { id: 'check', message: '確認', confirm: true }), HumanRequiredError);
  await assert.rejects(askHuman(page, { id: 'check', message: '確認', confirm: true, done: async () => { throw new Error('no'); } }), HumanRequiredError);
  await askHuman(page, { id: 'ok', message: '確認', confirm: true, done: async () => undefined });
  assert.ok(events.some((event) => event.type === 'human-done' && event.id === 'ok' && event.skipped));

  // 画面あり: 「続行」だけで完了し、done の結果は待たない
  configure({ headed: true });
  for (const request of [{ id: 'press-a' }, { id: 'press-b', done: async () => { throw new Error('never'); } }]) {
    const pending = askHuman(page, { ...request, message: '画面を確認して続行', confirm: true });
    const banner = page.getByRole('alertdialog');
    await banner.getByRole('button', { name: '続行' }).click();
    await pending;
    assert.ok(events.some((event) => event.type === 'human-done' && event.id === request.id && !event.skipped));
  }
  // 同じ id を続けて依頼しても、新しい依頼に応答する
  const again = askHuman(page, { id: 'press-a', message: 'もう一度', confirm: true });
  await page.getByRole('alertdialog').getByRole('button', { name: '続行' }).click();
  await again;
  await page.context().close();
});

test('confirmDestructive is blocked headless, allowed by configuration, and asks when headed', async () => {
  configure();
  const page = await demoPage();
  await assert.rejects(confirmDestructive(page, '受注を削除する'), (error: Error) =>
    error instanceof DestructiveBlockedError && /受注を削除する/.test(error.message));
  assert.deepEqual(events.at(-1), { type: 'destructive', label: '受注を削除する', allowed: false });

  configure({ allowDestructive: true });
  await confirmDestructive(page, '受注を削除する');
  assert.deepEqual(events.at(-1), { type: 'destructive', label: '受注を削除する', allowed: true });

  configure({ headed: true });
  const run = confirmDestructive(page, '送信する');
  await page.getByRole('alertdialog').getByRole('button', { name: '実行', exact: true }).click();
  await run;
  const stop = confirmDestructive(page, '送信する');
  const stopped = assert.rejects(stop, DestructiveBlockedError);
  await page.getByRole('alertdialog').getByRole('button', { name: '中止', exact: true }).click();
  await stopped;
  await page.context().close();
});

test('guardOrigins blocks top-level navigation to other origins', async () => {
  configure();
  const context = await browser.newContext();
  await serveDemo(context);
  await guardOrigins(context);
  const page = await context.newPage();
  await page.goto(DEMO_ORIGIN + '/login.html');
  await assert.rejects(page.goto('http://other.ki.test/x'), /ERR_BLOCKED_BY_CLIENT/);
  assert.deepEqual(events.filter((event) => event.type === 'origin-blocked'), [{ type: 'origin-blocked', origin: 'http://other.ki.test', topLevel: true }]);
  // 許可した接続先へは遷移でき、iframeや同一接続先の画面は止まらない
  const next = await context.newPage();
  await next.goto(DEMO_ORIGIN + '/login.html');
  await next.getByLabel('ユーザーID', { exact: true }).fill('sales01');
  assert.equal(await next.getByLabel('ユーザーID', { exact: true }).inputValue(), 'sales01');
  await context.close();
});
