import type { Page } from 'playwright';
import { locatorFor } from '../locator.js';
import type { Check, Operation } from './plan.js';

export type ReplayInput = { marker: string; origin: string; operation: Operation };
export const outcomes = {
  passed: null, skipped: '実行条件を満たさないためスキップしました。',
  tab: '新規タブを識別できなくなったため停止しました。',
  origin: '許可した接続先を離れたため停止しました。Brave のログイン状態を確認してください。',
  target: '操作対象を一つに特定できませんでした。',
  unsafe: '許可された入力欄またはリンクではありません。',
  action: '操作を完了できませんでした。実行済みの可能性があるため再試行しません。',
  login: '人の操作後の期待条件を確認できませんでした。Brave のログイン状態を確認してください。',
  expectation: '操作後の画面が保存済みの期待条件と一致しません。',
  connection: 'Brave との接続を確認できません。操作の自動再試行は行いません。',
} as const;
export type Outcome = keyof typeof outcomes;

// この関数は固定の Playwright コードとして MCP 内で動作する。ページの内容や例外は返さない。
async function replay(page: Page, input: ReplayInput, locate: typeof locatorFor): Promise<Outcome> {
  const { operation: op, marker, origin } = input;
  const first = op.action === 'navigate';
  const key = Symbol.for(marker);
  const allowed = () => {
    const url = new URL(page.url());
    return url.origin === origin && !url.username && !url.password && ['http:', 'https:'].includes(url.protocol);
  };
  if (first) {
    if (page.url() !== 'about:blank') return 'tab';
    // 印は MCP 内の Page オブジェクトにだけ付ける。ページやストレージは書き換えない。
    Object.defineProperty(page, key, { value: true });
    await page.route('**/*', async route => {
      const request = route.request();
      const url = new URL(request.url());
      const external = url.origin !== origin;
      if (/(^|\.)(openai\.com|chatgpt\.com|openai\.azure\.com)\.?$/i.test(url.hostname)
          || (external && (request.isNavigationRequest() || !['GET', 'HEAD'].includes(request.method())
            || ['fetch', 'xhr', 'eventsource'].includes(request.resourceType())))) {
        await route.abort();
      } else await route.continue();
    });
  } else {
    if (!Object.hasOwn(page, key)) return 'tab';
    if (!allowed()) return 'origin';
  }
  if (op.action === 'skip') return 'skipped';
  const clean = (value: string) => value.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const matches = async (e: Check) => {
    const field = e.target ? locate(page, e.target) : page.locator('body');
    switch (e.kind) {
      case 'url': return clean(page.url()).includes(clean(e.text!));
      case 'title': return clean(await page.title()).includes(clean(e.text!));
      case 'hidden': return field.isHidden();
      case 'exactText': return (e.target ? field : page).getByText(e.text!, { exact: true }).isVisible();
      case 'result': {
        if (e.empty) return page.getByText(e.text!, { exact: true }).isVisible();
        return field.getByText(e.text!, { exact: true }).first().isVisible();
      }
      case 'visible': return field.isVisible();
      case 'text':
        // biome-ignore lint/performance/useDomNodeTextContent: Playwright の描画テキストを比較する
        return clean(await field.innerText({ timeout: 500 })).includes(clean(e.text!));
      case 'value': return await field.inputValue({ timeout: 500 }) === e.text;
      case 'checked': case 'unchecked': return await field.isChecked({ timeout: 500 }) === (e.kind === 'checked');
      case 'selected': return await field.locator('option:checked').evaluate(
        el => (el as HTMLOptionElement).label, undefined, { timeout: 500 }) === e.text;
    }
  };
  const until = async (checks: Check[], ms: number) => {
    const end = Date.now() + ms;
    do {
      if (page.isClosed() || (!allowed() && !(first && page.url() === 'about:blank'))) return false;
      try {
        if ((await Promise.all(checks.map(matches))).every(Boolean)) return true;
      } catch { /* 遷移中や描画中は、操作を再実行せず条件だけを照合し直す。 */ }
      await new Promise(resolve => setTimeout(resolve, 150));
    } while (Date.now() < end);
    return false;
  };
  if (op.when && !(await until([op.when], 300))) return !first && !allowed() ? 'origin' : 'skipped';
  let failure: Outcome = 'action';
  try {
    if (first) {
      await page.goto(op.url!, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    } else if (op.target) {
      failure = 'target';
      const field = locate(page, op.target);
      await field.waitFor({ state: 'visible', timeout: 12_000 });
      if (await field.count() !== 1) return 'target';
      const safe = await field.evaluate((el, action) => {
        if (action === 'select') return el instanceof HTMLSelectElement && !el.multiple && !/cc-|one-time-code|password/i.test(el.autocomplete);
        if (action === 'check' || action === 'uncheck') return el instanceof HTMLInputElement &&
          (el.type === 'checkbox' || (action === 'check' && el.type === 'radio'));
        if (action !== 'click') {
          return el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement
            && ['search', 'text', 'date', 'time', 'month', 'week', 'datetime-local', 'number'].includes(el.type) && !/password|one-time-code|cc-/i.test(el.autocomplete));
        }
        const link = el.closest('a');
        if (!link) return !el.closest('[formtarget="_blank"]');
        return !link.hasAttribute('download') && (!link.target || link.target === '_self')
          && new URL(link.href, location.href).origin === location.origin;
      }, op.action, { timeout: 2000 });
      if (!safe) return 'unsafe';
      if (!allowed()) return 'origin';
      failure = 'action';
      const options = { timeout: 12_000 };
      if (op.action === 'click') await field.click(options);
      else if (op.action === 'fill') await field.fill(op.value!, options);
      else if (op.action === 'select') await field.selectOption({ label: op.value! }, options);
      else if (op.action === 'check') await field.check(options);
      else if (op.action === 'uncheck') await field.uncheck(options);
      else if (op.action === 'press') await field.press('Enter', options);
      else return 'unsafe';
    }
  } catch { return page.isClosed() ? 'tab' : failure; }
  if (!allowed()) return 'origin';
  if (await until(op.expect, op.action === 'human' ? 60_000 : 15_000)) return allowed() ? 'passed' : 'origin';
  if (!allowed()) return 'origin';
  return op.action === 'human' ? 'login' : 'expectation';
}

// コードの提供元は上記の固定関数のみ。API の値は JSON 文字列として渡し、式として解釈しない。
export function replayCode(input: ReplayInput) {
  return 'async page => (' + replay.toString() + ')(page,JSON.parse(' + JSON.stringify(JSON.stringify(input)) + '),'
    + locatorFor.toString() + ')';
}
