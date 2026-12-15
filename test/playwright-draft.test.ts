import assert from 'node:assert/strict';
import test from 'node:test';
import { generateSpec, lintScenario } from '../src/codegen.js';
import { decision, DraftSession } from '../src/playwright-draft/session.js';
import { candidatesFor } from '../src/playwright-draft/screen.js';
import { promptFor, type Request } from '../src/playwright-draft/model.js';
import { Redactor } from '../src/redact.js';
import type { StoredEvidence } from '../src/store.js';
import { chromium } from 'playwright';
import { configuration } from '../src/config.js';

const redactor = new Redactor([{ name: 'KEY', value: 'sensitive-hidden' }]);
const candidates = candidatesFor([
  { role: 'textbox', name: '検索', value: 'secret-input', text: 'secret-input', children: [{ role: 'text', text: 'secret-input' }] },
  { role: 'row', name: 'A', children: [{ role: 'button', name: '詳細' }] },
  { role: 'button', name: '一括削除' },
  { role: 'button', name: 'sensitive-hidden' },
  { role: 'textbox', name: 'パスワード' },
  { role: 'combobox', name: '種類', children: [{ role: 'option', name: '甲', selected: true }, { role: 'option', name: '乙' }] },
], redactor);
const frames: StoredEvidence[] = [0, 1].map(n => ({ id: 'frame-' + n, assetId: 'a', kind: 'image', path: 'x.webp',
  startUs: n * 1e6, endUs: null, pts: String(n), timeBase: '1/1', parentId: null, reason: '原本' }));
const req: Request = { frames, live: { candidates, image: Buffer.alloc(0) }, goal: '種類を選ぶ', speech: '説明', history: [], last: true };

test('モデルには入力値や秘密の候補を渡さず、行を指定し、危険な操作は許可しない', () => {
  assert.doesNotMatch(promptFor(req), /secret-input|sensitive-hidden|パスワード/);
  assert.equal(candidates[2].target.within?.[0].name, 'A');
  assert.equal(candidates[2].action, 'click');
  assert.equal(candidates[3].action, undefined);
  assert.equal(candidates[4].action, 'select');
  for (const row of [{ ref: 'e4' }, { ref: 'e99' }, { frame: 9 }, { action: 'navigate' }, { action: 'done', frame: 1 },
    { action: 'select', ref: 'e5', option: '丙' }, { action: 'select', ref: 'e5', option: '甲' }]) {
    assert.throws(() => decision({ action: 'click', frame: 2, ref: 'e3', ...row }, req));
  }
  assert.equal(decision({ action: 'select', ref: 'e5', frame: 2, option: '乙' }, req).kind, 'act');
  assert.throws(() => decision({ action: 'click', frame: 1, ref: 'e3' }, { ...req, frames: frames.slice(-1) }));
});

test('曖昧な操作は未実行、遅れて表示される結果を待ち、同一の結果表示を成功と見なさない', { timeout: 30_000 }, async t => {
  const browser = await chromium.launch({ executablePath: configuration().chromium });
  t.after(() => browser.close());
  for (const variant of ['duplicate', 'unchanged', 'mismatch', 'submit', 'match']) {
    const page = await browser.newPage();
    await page.setContent('<h1>一覧</h1><form><button type="' + (variant === 'submit' ? 'submit' : 'button') +
      '" onclick="setTimeout(() => document.querySelector(\'output\').textContent=\'表示しました\', ' +
      (variant === 'match' ? 750 : 0) + ')">見る</button></form><output></output>' +
      (variant === 'duplicate' ? '<button>見る</button>' : ''));
    const session = new DraftSession({ page, frames, goal: '詳細', origins: ['https://test.invalid'], url: 'https://test.invalid/start',
      signal: new AbortController().signal, begin() {}, check() {}, speech: [],
      async judge(r) {
        assert(r.live.image.length > 100);
        const target = r.live.candidates.find(c => c.target.text === '表示しました');
        if (r.verify) return { match: variant !== 'mismatch', ref: variant === 'unchanged' ? 'e1' : target?.ref };
        return r.frames.length > 1 ? { action: 'click', ref: 'e2', frame: 2 } : { action: 'done', ref: target?.ref, frame: 1 };
      },
    });
    const act = () => session.next({ turn: 0 }, redactor);
    if (variant === 'duplicate' || variant === 'submit') {
      await assert.rejects(act(), /一つ|実行前/);
      assert.equal(await page.locator('output').textContent(), '');
    } else await act();
    if (variant === 'match') {
      await session.next({ turn: 1 }, redactor);
      assert.equal(session.phase, 'complete');
      assert.deepEqual(lintScenario(session.body(), []), []);
      assert.deepEqual(session.body().steps.map(s => s.action), ['navigate', 'click', 'assert']);
    } else {
      assert(!session.body().steps.some(s => s.action === 'click'));
      assert.match(generateSpec(session.body(), { scenarioId: 'a', revisionId: 'b', audience: 'review', generatedAt: '',
        projectId: 'p', sourceName: '録画', secrets: [] }), /test\.skip/);
    }
    await page.close();
  }
});
