/** 実行用 ZIP のエントリー。アプリを起動せずに、同じ検査と同じ MCP ドライバーを使う。 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Problem } from '../config.js';
import type { ScenarioBody } from '../contracts.js';
import { bravePlan } from './plan.js';
import { verifyBrave } from './verify.js';

async function main() {
  const env = fileURLToPath(new URL('.env', import.meta.url));
  if (existsSync(env)) process.loadEnvFile(env);
  const scenario = JSON.parse(readFileSync(new URL('brave.json', import.meta.url), 'utf8')) as ScenarioBody;
  const { origins } = JSON.parse(readFileSync(new URL('ki.config.json', import.meta.url), 'utf8')) as { origins: string[] };
  const parameters = Object.fromEntries(scenario.parameters.map(p => [p.name, process.env['KI_PARAM_' + p.name] ?? '']));
  const plan = bravePlan({ ...scenario, origins }, parameters, origins);
  if (process.argv.includes('--check')) {
    console.log('実行前の確認が完了しました。ブラウザは操作していません。手順数 ' + plan.operations.length);
    return;
  }
  const executable = process.env.KI_BRAVE_EXECUTABLE || (process.platform === 'darwin'
    ? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' : '');
  if (!executable || !existsSync(executable)) throw new Problem(422, 'KI_BRAVE_EXECUTABLE に Brave の実行ファイルを指定してください。');
  const cancel = new AbortController();
  process.once('SIGINT', () => cancel.abort());
  process.once('SIGTERM', () => cancel.abort());
  console.log('ログイン済みの Brave で Playwright MCP Bridge の接続を許可してください。');
  let started = -1;
  const results = await verifyBrave({
    plan, executable, stepIds: scenario.steps.map(step => step.id), signal: cancel.signal,
    beforeStep(i) {
      if (started !== i) console.log('手順 ' + (i + 1) + ' / ' + plan.operations.length);
      started = i;
    },
  });
  for (const [i, r] of results.entries()) console.log('手順 ' + (i + 1) + ' ' + r.state + (r.message ? ' ' + r.message : ''));
  if (results.some(r => r.state === 'failed')) process.exitCode = 1;
}
main().catch(error => {
  console.error(error instanceof Problem ? error.message : '検証を中止しました。設定ファイルと接続を確認してください。');
  process.exitCode = 1;
});
