import assert from 'node:assert/strict';
import test from 'node:test';
import { Value } from 'typebox/value';
import { chromium, type Page } from 'playwright';
import { stepSchema } from '../src/contracts.js';
import { eventsToSteps, normalizeEvent, recorderScript, type RecordedEvent } from '../src/recorder.js';
import { temporary, testConfig } from './fixtures.js';

const password = 'S3cr3t!Pass-漢字';
const origin = 'http://rec.ki.test';
const pages: Record<string, string> = {
  '/form': `<!doctype html><meta charset=utf-8><title>入力</title>
<form action="/done" method="get">
  <label for=uid>ユーザーID</label><input id=uid name=uid>
  <label for=pw>パスワード</label><input id=pw type=password>
  <label for=otp>認証コード</label><input id=otp>
  <label><input type=checkbox id=agree> 同意する</label>
  <select aria-label="部署"><option>営業</option><option>開発</option></select>
  <button type=submit>保存</button>
</form>
<a href="/next">次へ</a>`,
  '/done': '<!doctype html><meta charset=utf-8><title>完了</title><button>削除</button>',
  '/next': '<!doctype html><meta charset=utf-8><title>次</title><p>次のページ</p>',
};

async function eventually(check: () => boolean, what: string) {
  for (let i = 0; i < 100; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 50)); }
  assert.fail('timeout: ' + what);
}

test('recorder captures events without secret values and converts them to valid steps', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  const browser = await chromium.launch({ executablePath: config.chromium });
  t.after(async () => { await browser.close(); await temp.cleanup(); });
  const context = await browser.newContext({ locale: 'ja-JP' });
  await context.route(origin + '/**', (route) => {
    const body = pages[new URL(route.request().url()).pathname];
    return body ? route.fulfill({ contentType: 'text/html; charset=utf-8', body }) : route.fulfill({ status: 404, body: '' });
  });
  const start = Date.now();
  const events: RecordedEvent[] = [];
  await context.exposeBinding('__kiRecord', ({ frame, page }, raw: unknown) => {
    if (frame !== page.mainFrame()) return;
    const event = normalizeEvent(raw, start);
    if (event) events.push(event);
  });
  await context.addInitScript(recorderScript);
  const page: Page = await context.newPage();
  const settle = async () => { await page.evaluate('window.__kiFlush()'); await page.waitForTimeout(150); };

  await page.goto(origin + '/form');
  await page.getByLabel('ユーザーID').click();
  await page.getByLabel('ユーザーID').fill('taro');
  await page.getByLabel('パスワード').click();
  await page.getByLabel('パスワード').pressSequentially(password);
  await page.getByLabel('認証コード').fill('123456');
  await page.getByLabel('同意する').check();
  await page.getByLabel('部署').selectOption('開発');
  await settle();
  await page.getByLabel('ユーザーID').press('Enter');
  await page.waitForURL(origin + '/done?uid=taro');
  await page.getByRole('button', { name: '削除' }).click();
  await page.goto(origin + '/form');
  await page.getByRole('link', { name: '次へ' }).click();
  await page.waitForURL(origin + '/next');
  await settle();
  await page.waitForTimeout(1600); // 直後の遷移はリダイレクトとして扱われる
  await page.goto(origin + '/form');
  await eventually(() => events.filter((e) => e.type === 'navigate').length >= 5, 'navigations');
  await settle();

  const json = JSON.stringify(events);
  assert.equal(json.includes(password), false, 'password never appears in events');
  assert.equal(json.includes('123456'), false, 'value of a field labelled as a code is not recorded either');
  const typedPassword = events.filter((e) => e.inputType === 'password' && (e.type === 'input' || e.type === 'change'));
  assert.ok(typedPassword.length > 0);
  assert.ok(typedPassword.every((e) => e.secret === true && e.value === undefined));
  assert.ok(events.some((e) => e.type === 'input' && e.label === 'ユーザーID' && e.value === 'taro' && e.role === 'textbox'));
  assert.ok(events.some((e) => e.type === 'click' && e.role === 'checkbox' && e.checked === true));
  assert.ok(events.some((e) => e.type === 'change' && e.inputType === 'select' && e.value === '開発'));
  assert.ok(events.some((e) => e.type === 'keydown' && e.key === 'Enter' && e.role === 'textbox'));
  assert.ok(events.some((e) => e.type === 'submit' && e.name === '保存'));
  assert.ok(events.some((e) => e.type === 'click' && e.role === 'link' && e.name === '次へ'));
  assert.ok(events.every((e, i) => i === 0 || e.t >= 0));

  const steps = eventsToSteps(events, { offsetUs: 1_000_000 });
  for (const step of steps) assert.ok(Value.Check(stepSchema, step), JSON.stringify([...Value.Errors(stepSchema, step)].slice(0, 2)));
  assert.equal(JSON.stringify(steps).includes(password), false);
  assert.deepEqual(steps.map((s) => s.id).slice(0, 3), ['rec-001', 'rec-002', 'rec-003']);
  assert.equal(steps[0].action, 'navigate');
  const fill = steps.find((s) => s.action === 'fill' && s.target?.name === 'ユーザーID');
  assert.deepEqual(fill?.value, { kind: 'literal', text: 'taro' });
  assert.equal(steps.filter((s) => s.action === 'fill' && s.target?.name === 'ユーザーID').length, 1, 'click and input merge into one fill');
  assert.deepEqual(steps.find((s) => s.action === 'fill' && s.target?.label === 'パスワード')?.value, { kind: 'secret', name: 'PASSWORD' });
  assert.deepEqual(steps.find((s) => s.action === 'fill' && s.target?.name === '認証コード')?.value, { kind: 'secret', name: 'OTP_CODE' });
  assert.ok(steps.some((s) => s.action === 'check' && s.target?.role === 'checkbox'));
  assert.deepEqual(steps.find((s) => s.action === 'select')?.value, { kind: 'literal', text: '開発' });
  const press = steps.find((s) => s.action === 'press');
  assert.equal(press?.key, 'Enter');
  // クエリ（トークンが入りやすい）は記録しない
  assert.deepEqual(press?.expect, [{ kind: 'url', text: { kind: 'literal', text: '/done' } }]);
  assert.equal(JSON.stringify(steps).includes('uid=taro'), false);
  assert.equal(steps.find((s) => s.action === 'click' && s.target?.name === '削除')?.destructive, true);
  assert.equal(steps.find((s) => s.action === 'click' && s.target?.name === '次へ')?.expect[0]?.text?.kind, 'literal');
  assert.ok(steps.filter((s) => s.action === 'navigate').length >= 2);
  assert.ok(steps[0].span!.startUs >= 1_000_000);
});

test('eventsToSteps converts hand-written events', () => {
  const at = (t: number, e: Partial<RecordedEvent> & Pick<RecordedEvent, 'type'>): RecordedEvent => ({ t, url: 'https://app.test/login', ...e });
  const user = { role: 'textbox', name: 'ユーザーID', label: 'ユーザーID', inputType: 'text' };
  const pw = { label: 'パスワード', name: 'パスワード', inputType: 'password', secret: true };
  const events: RecordedEvent[] = [
    at(0, { type: 'navigate' }),
    at(1000, { type: 'click', ...user }),
    at(1500, { type: 'input', ...user, value: 't' }),
    at(1700, { type: 'input', ...user, value: 'ta' }),
    at(2000, { type: 'change', ...user, value: 'taro' }),
    at(2500, { type: 'click', ...pw }),
    at(2600, { type: 'input', ...pw }),
    at(3000, { type: 'change', ...pw }),
    at(3200, { type: 'click', role: 'checkbox', name: '同意', inputType: 'checkbox', checked: true }),
    at(3300, { type: 'click', role: 'checkbox', name: '同意', inputType: 'checkbox', checked: false }),
    at(3500, { type: 'keydown', ...pw, key: 'Enter' }),
    at(3510, { type: 'submit', role: 'button', name: '送信' }),
    at(3800, { type: 'navigate', url: 'https://app.test/home?x=1' }),
    at(4000, { type: 'navigate', url: 'https://app.test/home?x=1#top' }),
    at(9000, { type: 'navigate', url: 'https://app.test/other' }),
    at(9500, { type: 'dblclick', role: 'row', name: '山田' }),
    at(9400, { type: 'click', role: 'row', name: '山田' }),
    at(9450, { type: 'click', role: 'row', name: '山田' }),
    at(9600, { type: 'click', text: '説明' }),
    at(9700, { type: 'click' }),
  ];
  // dblclick の前の2回のクリックは統合されるよう、時刻順に並べる
  events.sort((a, b) => a.t - b.t);
  const steps = eventsToSteps(events);
  for (const step of steps) assert.ok(Value.Check(stepSchema, step), JSON.stringify([...Value.Errors(stepSchema, step)].slice(0, 2)));
  assert.deepEqual(steps.map((s) => s.action), ['navigate', 'fill', 'fill', 'check', 'uncheck', 'press', 'navigate', 'dblclick', 'click', 'human']);
  assert.deepEqual(steps[1].target, { role: 'textbox', name: 'ユーザーID' });
  assert.deepEqual(steps[1].value, { kind: 'literal', text: 'taro' });
  assert.deepEqual(steps[1].span, { startUs: 1_000_000, endUs: 2_500_000 });
  assert.deepEqual(steps[2].target, { label: 'パスワード' });
  assert.deepEqual(steps[2].value, { kind: 'secret', name: 'PASSWORD' });
  assert.equal(steps[5].destructive, true, 'Enter that submits a 送信 button');
  assert.deepEqual(steps[5].expect, [{ kind: 'url', text: { kind: 'literal', text: '/home' } }]);
  assert.deepEqual(steps[6].url, { kind: 'literal', text: 'https://app.test/other' });
  assert.deepEqual(steps[8].target, { text: '説明' });
  assert.equal(steps[9].value?.kind, 'human');
  assert.equal(steps.at(-1)!.span!.endUs - steps.at(-1)!.span!.startUs, 500_000);
});

test('normalizeEvent drops secret values even when the page reports them', () => {
  const leaked = normalizeEvent({ t: 1500, type: 'input', url: 'https://x.test/', role: 'textbox', label: 'パスワード', value: 'oops' }, 1000);
  assert.deepEqual(leaked, { t: 500, type: 'input', url: 'https://x.test/', role: 'textbox', label: 'パスワード', secret: true });
  assert.equal(normalizeEvent({ t: 1, type: 'bogus' }, 0), null);
  assert.equal(normalizeEvent('x', 0), null);
});
