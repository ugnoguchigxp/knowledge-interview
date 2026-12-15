import type { FrameLocator, Locator, Page } from 'playwright';
import type { Target, TargetCore } from './contracts.js';

// Brave でも同じ関数を MCP 側で実行する。実行時の外部参照を持たないこと。
type Root = Page | Locator | FrameLocator;
type Role = Parameters<Page['getByRole']>[0];

/** 要素の指定からロケーターを作る（コード生成と同じ規則）。 */
export function locatorFor(page: Page, target: Target): Locator {
  function core(root: Root, t: TargetCore): Locator {
    const r = root as Page;
    if (t.role) return r.getByRole(t.role as Role, t.name ? { name: t.name, exact: t.exact ?? true } : undefined);
    if (t.label) return r.getByLabel(t.label, { exact: t.exact ?? true });
    if (t.placeholder) return r.getByPlaceholder(t.placeholder, { exact: t.exact ?? true });
    if (t.text) return r.getByText(t.text, { exact: t.exact ?? false });
    if (t.testId) return r.getByTestId(t.testId);
    throw new Error('要素の指定が空です');
  }
  let root: Root = page;
  if (target.frame) root = page.frameLocator('iframe[title="' + target.frame.replace(/[\\"]/g, '\\$&') + '"]');
  for (const entry of target.within ?? []) root = core(root, entry);
  return core(root, target);
}
