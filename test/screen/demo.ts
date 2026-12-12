import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserContext } from 'playwright';

export const DEMO_ORIGIN = 'http://demo.ki.test';
/** デモアプリのパスワード（試験用の公開値）。 */
export const DEMO_PASSWORD = 'demo-pass-1';

export type DemoLabel = 'save' | 'login' | 'search';
const defaultLabels: Record<DemoLabel, string> = { save: '保存', login: 'ログイン', search: '検索' };
const types: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
};

/** tsc の出力先（dist, dist-*）からでもソースからでも demo-app を見つける。 */
function appDirectory(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [join(here, 'demo-app'), join(here, '../../../test/screen/demo-app')]) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error('デモアプリが見つかりません');
}

/**
 * デモアプリを context.route で配信する（HTTPサーバーは起動しない）。
 * labels でボタンの表記を変えると、UIの変更に対する修正候補の試験ができる。
 */
export async function serveDemo(context: BrowserContext, options: { labels?: Partial<Record<DemoLabel, string>> } = {}): Promise<void> {
  const labels = { ...defaultLabels, ...options.labels };
  const directory = appDirectory();
  await context.route(DEMO_ORIGIN + '/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    const name = path === '/' ? 'login.html' : path.replace(/^\/+/, '');
    if (!/^[A-Za-z0-9_-]+\.(html|css|js)$/.test(name) || !existsSync(join(directory, name))) {
      await route.fulfill({ status: 404, contentType: 'text/plain; charset=utf-8', body: '見つかりません' });
      return;
    }
    let body = await readFile(join(directory, name), 'utf8');
    if (name.endsWith('.html')) body = body.replace(/\{\{(save|login|search)\}\}/g, (_m, key: DemoLabel) => labels[key]);
    await route.fulfill({ status: 200, contentType: types[extname(name)], body });
  });
}
