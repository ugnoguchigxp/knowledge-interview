import type { Locator, Page } from 'playwright';
import type { Target } from '../contracts.js';
import { Problem } from '../config.js';
import { looksMaskedText, looksSecretLabel, type Redactor } from '../redact.js';
import { destructivePattern } from '../steps.js';
import { locatorFor } from '../verify.js';

export type Action = 'click' | 'select' | 'fill' | 'check' | 'uncheck';
export type Candidate = {
  ref: string; target: Target; action?: Action; options?: string[]; selected?: string; checked?: boolean;
};
export type Screen = { candidates: Candidate[]; image: Buffer };
type Node = {
  role: string; name?: string; text?: string; children?: (Node | string)[];
  checked?: boolean; selected?: boolean; disabled?: boolean; box?: { width: number; height: number };
};
const sensitive = 'input[type=password],input[autocomplete~=one-time-code],input[autocomplete~=current-password],input[autocomplete~=new-password]';
const clickRoles = new Set(['button', 'link', 'tab', 'treeitem', 'menuitem', 'option', 'switch', 'gridcell']);
const writes = /保存|登録|更新|適用|反映|実行|作成|申請|退会|公開|ログアウト|\b(?:save|register|update|apply|create|publish|execute|logout|sign out)\b/iu;
const risky = (name: string) => destructivePattern.test(name.normalize('NFKC')) || writes.test(name.normalize('NFKC'));

export async function loginVisible(page: Page) {
  for (const frame of page.frames()) {
    if (await frame.locator(sensitive).filter({ visible: true }).count()) return true;
  }
  return false;
}

/** 画面の文字そのものをセレクターにせず、ロールと厳密な名前（同名なら行やダイアログ）に戻せる候補だけを渡す。 */
export function candidatesFor(tree: unknown, redactor: Redactor, inputs: readonly string[] = []): Candidate[] {
  const out: Candidate[] = [];
  const safe = (s?: string): s is string => !!s?.trim() && s.length <= 200 && !looksSecretLabel(s)
    && !looksMaskedText(s) && !redactor.contains(s).length && !/https?:\/\/|[?&]\w+=/i.test(s)
    && !inputs.some(value => s.includes(value));
  function visit(node: Node | string, scope?: Target) {
    if (out.length >= 160 || typeof node === 'string' || !node || node.role === 'iframe') return;
    const { role, name, box } = node;
    const field = ['textbox', 'searchbox', 'spinbutton', 'combobox', 'listbox'].includes(role);
    // 入力の text / value とその子は使わない。select のラベルだけを別途取り出す。
    const choices = (role === 'combobox' || role === 'listbox') ? (node.children ?? []).flatMap(child =>
      typeof child !== 'string' && child.role === 'option' && !child.disabled && safe(child.name)
        ? [{ label: child.name, selected: child.selected }] : []).slice(0, 80) : [];
    const named = safe(name) && /^[a-z]{1,40}$/.test(role) && role !== 'generic';
    const text = !field && !named && safe(node.text) ? node.text : null;
    if ((named || text) && (!box || box.width > 0 && box.height > 0)) {
      const target: Target = { ...(named ? { role, name } : { text: text! }), exact: true, ...(scope && { within: [scope] }) };
      let action: Action | undefined;
      if (!node.disabled && named && !risky(name!)) {
        if (choices.length) action = 'select';
        else if (['searchbox', 'textbox', 'spinbutton'].includes(role)) action = 'fill';
        else if (role === 'checkbox' || role === 'radio') action = node.checked ? role === 'checkbox' ? 'uncheck' : undefined : 'check';
        else if (clickRoles.has(role) || role === 'combobox') action = 'click';
      }
      out.push({ ref: 'e' + (out.length + 1), target, action, checked: node.checked,
        ...(choices.length && { options: choices.map(c => c.label), selected: choices.find(c => c.selected)?.label }) });
      if (named && ['dialog', 'row', 'region', 'group'].includes(role)) scope = { role, name, exact: true };
    }
    if (!field) for (const child of node.children ?? []) visit(child, scope);
  }
  for (const node of Array.isArray(tree) ? tree : [tree]) visit(node as Node);
  return out;
}

export async function observe(page: Page, redactor: Redactor, inputs: readonly string[] = [], beforeClick?: Candidate[]): Promise<Screen> {
  if (await loginVisible(page)) throw new Problem(409, 'ログイン画面です。認証が終わってから再開してください。');
  const read = async () => candidatesFor(await page.ariaSnapshotJSON({ boxes: true }), redactor, inputs);
  let candidates = await read();
  if (beforeClick) {
    // 非同期の画面更新では、クリックしたボタンが残ったまま結果だけが追加されることもある。
    const seen = new Set(beforeClick.map(c => JSON.stringify(c.target)));
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && candidates.every(c => seen.has(JSON.stringify(c.target)))) {
      await new Promise(resolve => setTimeout(resolve, 100));
      candidates = await read();
    }
  }
  const image = await page.screenshot({ animations: 'disabled', maskColor: '#a4afbb',
    mask: [page.locator('input:not([type=button],[type=submit],[type=checkbox],[type=radio]), textarea, [contenteditable], iframe, [role=textbox]'),
      ...inputs.map(input => page.getByText(input))] });
  if (await loginVisible(page)) throw new Problem(409, '認証画面に変わったため、画像の照合を止めました。');
  return { candidates, image };
}

export async function unique(page: Page, target: Target) {
  const element = locatorFor(page, target);
  if (await element.count() !== 1 || !await element.isVisible()) throw new Problem(422, '画面上の対象を一つに絞れませんでした。');
  return element;
}

/** モデルの指示で実行できる操作を、今も同じ名前で表示されている非機密・非送信の要素に限定する。 */
export async function checkControl(element: Locator, action: Action, origins: string[]) {
  const info = await element.evaluate(el => {
    const link = el.closest('a');
    const control = el.closest('button, input') as HTMLButtonElement | HTMLInputElement | null;
    const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
    return {
      description: [el.id, el.getAttribute('name'), el.getAttribute('placeholder'), el.getAttribute('title'),
        el.getAttribute('autocomplete'), el.getAttribute('aria-label'), field ? '' : el.textContent, link?.pathname].join(' '),
      link: link?.href, newWindow: link?.target && link.target !== '_self', download: link?.hasAttribute('download'),
      submit: !!control?.form && ['submit', 'reset', 'image'].includes(control.type),
      fill: field && ['text', 'search', 'number', 'textarea', 'date', 'time'].includes(el.type),
      select: el instanceof HTMLSelectElement && !el.multiple,
      protected: el.matches('input[type=password],input[type=file],[autocomplete~=one-time-code],[autocomplete~=username]'),
    };
  });
  const link = info.link ? new URL(info.link) : null;
  if (info.submit || info.protected || info.download || info.newWindow || looksSecretLabel(info.description)
    || risky(info.description) || !await element.isEnabled() || action === 'fill' && !info.fill || action === 'select' && !info.select
    || link && (!['https:', 'http:'].includes(link.protocol) || !origins.includes(link.origin) || link.username || link.password)) {
    throw new Problem(422, '送信や変更につながる可能性があるか、操作を許可できない項目です。実行前に停止しました。');
  }
}

export async function perform(element: Locator, action: Action, value: string) {
  switch (action) {
    case 'select': {
      const valid = await element.evaluate((el, label) => {
        const options = Array.from((el as HTMLSelectElement).options);
        const matches = options.filter(o => o.label === label || o.value === label);
        return matches.length === 1 && !matches[0].disabled && !matches[0].selected && matches[0].label === label;
      }, value);
      if (!valid) throw new Problem(422, '選択肢を一つに特定できないか、既に選択されています。');
      await element.selectOption(value);
      return;
    }
    case 'click': await element.click(); return;
    case 'fill': await element.fill(value); return;
    case 'check': case 'uncheck': await element[action]();
  }
}

export async function valueMatches(element: Locator, action: Action, value: string) {
  if (action === 'select') return element.evaluate((e, label) => (e as HTMLSelectElement).selectedOptions[0]?.label === label, value);
  if (action === 'fill') return await element.inputValue() === value;
  if (action === 'check' || action === 'uncheck') return await element.isChecked() === (action === 'check');
  return true;
}
