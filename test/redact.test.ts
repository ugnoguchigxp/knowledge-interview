import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { temporary, testConfig } from './fixtures.js';
import { Redactor, looksMaskedText, looksSecretLabel, redactionMark, sanitizeAriaJson, sanitizeAriaSnapshot } from '../src/redact.js';

const secret = 'Pa$$w0rd/漢字+x';
const redactor = new Redactor([{ name: 'SALES_PASSWORD', value: secret }, { name: 'SHORT', value: 'ab' }]);
const mark = redactionMark('SALES_PASSWORD');

test('registered values are removed in raw and encoded forms', () => {
  const encodedForms = [
    secret, encodeURIComponent(secret), JSON.stringify({ p: secret }), secret.replace('$', '&#36;'),
    Buffer.from(secret).toString('base64'), Buffer.from('user:' + secret).toString('base64'),
    Buffer.from('ab' + secret + 'zz').toString('base64'), Buffer.from(secret).toString('base64url'),
  ];
  for (const form of encodedForms.filter((f) => !f.includes('&#36;'))) {
    const out = redactor.text('before ' + form + ' after');
    assert.equal(redactor.contains(out).length, 0, form);
    assert.ok(out.includes('［伏字:SALES_PASSWORD］'), form);
  }
  assert.deepEqual(redactor.contains(Buffer.from('x=' + encodeURIComponent(secret))), ['SALES_PASSWORD']);
  assert.equal(redactor.text('ab cd'), 'ab cd', 'values shorter than the minimum are ignored');
  assert.equal(redactor.text('Ｐａ＄＄ｗ０ｒｄ/漢字+x'), mark, 'full-width forms are matched after NFKC');
  const nested = redactor.json({ a: [{ [secret]: secret }], n: 1 });
  assert.equal(JSON.stringify(nested).includes(secret), false);
  const { segments, redacted } = redactor.segments([
    { id: 's1', startUs: 0, endUs: 1, text: 'パスワードは' + secret + 'です', words: [{ text: secret, startUs: 0, endUs: 1 }] },
    { id: 's2', startUs: 1, endUs: 2, text: '保存します' },
  ]);
  assert.deepEqual(redacted, ['s1']);
  assert.equal(segments[0].words, undefined);
  assert.equal(segments[1].text, '保存します');
  assert.equal(redactor.message(new Error('failed with ' + secret)), 'failed with ' + mark);
});

test('aria snapshots lose every input value, including unregistered passwords', () => {
  const yaml = [
    '- generic [ref=e1]:',
    '  - textbox "ユーザーID" [ref=e3] [box=88,11,153,21]: taro',
    '  - textbox "パスワード" [ref=e5]: unregistered-Secret',
    '  - textbox "メモ" [ref=e6]:',
    '    - text: multi line secret',
    '  - button "保存" [ref=e7]',
    '  - text: 保存しました',
  ].join('\n');
  const clean = sanitizeAriaSnapshot(yaml);
  assert.equal(/taro|unregistered|multi line/.test(clean), false, clean);
  assert.ok(clean.includes('- textbox "パスワード" [ref=e5]'));
  assert.ok(clean.includes('- button "保存" [ref=e7]'));
  assert.ok(clean.includes('- text: 保存しました'));
  const json = sanitizeAriaJson([{ role: 'generic', children: [{ role: 'textbox', name: 'パスワード', text: 'zzz' }, 'visible'] }]);
  assert.equal(JSON.stringify(json).includes('zzz'), false);
  assert.ok(JSON.stringify(json).includes('visible'));
});

test('aria snapshots lose values even when the accessible name forces a quoted YAML key', async (t) => {
  const quoted = [
    "- 'textbox \"Note: weird \\\"name\\\"\" [ref=e5] [box=1,2,3,4]': BVALUE22",
    "- 'textbox \"Memo: here\" [ref=e6]':",
    '  - text: hunter2-in-textarea',
    "- 'button \"Save: now\" [ref=e7]'",
    "- 'textbox \"Unclosed: x [ref=e8]: UNCLOSED-VALUE",
  ].join('\n');
  const cleanQuoted = sanitizeAriaSnapshot(quoted);
  assert.equal(/BVALUE22|hunter2|UNCLOSED-VALUE/.test(cleanQuoted), false, cleanQuoted);
  assert.ok(cleanQuoted.includes("'button \"Save: now\" [ref=e7]'"));

  // 実際の Playwright の出力でも確かめる
  const temp = await temporary();
  t.after(temp.cleanup);
  const browser = await chromium.launch({ executablePath: testConfig(temp.path).chromium });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<label>Password: (min: 8) <input type="password" value="pw-VALUE-1234"></label>'
    + '<label>Memo: here <textarea>hunter2-in-textarea</textarea></label><label for="n">Name "x": y</label><input id="n" value="NAME-VALUE-77">');
  const snapshot = await page.ariaSnapshot({ mode: 'ai', boxes: true });
  assert.match(snapshot, /pw-VALUE-1234|hunter2|NAME-VALUE-77/, 'the raw snapshot exposes values (the reason for sanitizing)');
  const clean = sanitizeAriaSnapshot(snapshot);
  assert.equal(/pw-VALUE-1234|hunter2|NAME-VALUE-77/.test(clean), false, clean);
});

test('secret-looking labels and masked values are recognized', () => {
  assert.ok(looksSecretLabel('パスワード'));
  assert.ok(looksSecretLabel('API Key'));
  assert.ok(looksSecretLabel('ワンタイムパスワード'));
  assert.equal(looksSecretLabel('ユーザー名'), false);
  assert.ok(looksMaskedText('●●●●●●'));
  assert.ok(looksMaskedText('＊＊＊＊'));
  assert.equal(looksMaskedText('●●'), false);
  assert.equal(looksMaskedText('abc●●●'), false);
});
