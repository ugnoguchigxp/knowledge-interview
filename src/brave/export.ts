import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GeneratedFile } from '../codegen.js';
import type { ScenarioBody } from '../contracts.js';
import { run } from '../process.js';

// ビルドに渡すのは固定のエントリーだけ。シナリオはデータファイルに分離する。
async function portableSource() {
  const entry = fileURLToPath(new URL('./portable.ts', import.meta.url));
  const { stdout } = await run(process.execPath, ['build', entry, '--target=node', '--external', '@playwright/mcp'], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME }, timeoutMs: 30_000, outputLimit: 1024 ** 2,
  });
  const require = createRequire(import.meta.url);
  const license = await readFile(join(dirname(require.resolve('eumenes-interact/package.json')), 'LICENSE'), 'utf8');
  const version: string = require('@playwright/mcp/package.json').version;
  return { source: stdout.toString('utf8'), license, version };
}

/** ローカルの実行用ZIPでは、アプリを起動せずに拡張機能から再生できる。 */
export async function addBraveRunner(files: GeneratedFile[], body: ScenarioBody) {
  if (body.steps[0]?.action !== 'navigate' || body.secrets.length || body.parameters.some(p => p.kind === 'sensitive')
    || body.steps.some(s => s.destructive || s.value?.kind === 'secret' ||
      !['navigate', 'fill', 'press', 'click', 'wait', 'assert', 'human', 'select', 'check', 'uncheck'].includes(s.action))) return;
  const { source, license, version } = await portableSource();
  const pkg = files.find(file => file.path === 'package.json')!;
  const metadata = JSON.parse(pkg.content);
  metadata.devDependencies['@playwright/mcp'] = version;
  metadata.scripts.brave = 'node brave.mjs';
  metadata.scripts['brave:check'] = 'node brave.mjs --check';
  pkg.content = JSON.stringify(metadata, null, 2) + '\n';
  const scenario = {
    baseUrl: body.baseUrl, parameters: body.parameters.map(({ name, kind }) => ({ name, kind })), secrets: [],
    steps: body.steps.map(({ id, action, target, resolved, intent, expect, when, destructive, key, url, value, review }) =>
      ({ id, action, target, resolved, intent, expect, when, destructive, key, url,
        ...(review?.state === 'excluded' && { review: { state: review.state } }),
        value: action === 'fill' || action === 'select' ? value : undefined })),
  };
  files.push({ path: 'brave.mjs', content: source }, { path: 'brave.json', content: JSON.stringify(scenario, null, 2) + '\n' },
    { path: 'licenses/eumenes-interact.txt', content: license });
  const readme = files.find(file => file.path === 'README.md')!;
  readme.content = readme.content.replace('\n## 実行方法\n', [
    '', '## ログイン済みの Brave で実行', '',
    'Node.js 22.12 以降と Playwright MCP Bridge を使います。操作内容と `ki.config.json` の許可先を確認し、対象サイトにログインしてください。',
    '接続先を変える場合は、許可を得た環境のオリジンを `ki.config.json` の `origins` に設定し、対応するベースURLを指定します。',
    'macOS の標準の場所に Brave がないときは `KI_BRAVE_EXECUTABLE` に実行ファイルを指定します。', '',
    '```sh', 'npm install', 'cp .env.example .env', '# .env の各項目を入力してください', 'npm run brave:check', 'npm run brave', '```', '',
    '接続確認が出たら許可してください。新しいタブで実際に操作します。AI へは送信しません。事前確認は変数と手順の検査のみです。',
    'Brave 用の手順は `brave.json` です。対応していない操作はブラウザに接続する前に停止します。', '',
    '## 専用ブラウザで Playwright Test を実行', '',
  ].join('\n'));
}
