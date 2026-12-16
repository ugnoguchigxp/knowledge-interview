import { Problem, type Config } from '../config.js';
import type { Expectation, ScenarioBody, StepValue, Target } from '../contracts.js';
import { resultCheck } from '../result-check.js';
import { destructivePattern } from '../operation-safety.js';

export type Check = { kind: Expectation['kind']; target?: Target; text?: string; empty?: boolean };
export type Operation = {
  action: 'navigate' | 'human' | 'fill' | 'press' | 'click' | 'assert' | 'wait' | 'select' | 'check' | 'uncheck' | 'skip';
  url?: string; target?: Target; value?: string; when?: Check; expect: Check[];
};

export function requireLocalBrave(config: Config, destructive: boolean) {
  if (config.tokens.size || !['localhost', '127.0.0.1', '::1'].includes(config.host) || !config.brave) {
    throw new Problem(422, 'ログイン済みの Brave は、Brave を設定したローカル環境でのみ使えます。');
  }
  if (destructive) throw new Problem(422, 'Brave の検証では破壊的操作を許可できません。');
  return config.brave;
}

// 接続前に全手順を検査する。録画・質問文・注記・関係のないパラメータは MCP に渡さない。
export function bravePlan(body: ScenarioBody, parameters: Record<string, string>, allowed: string[]) {
  if (body.secrets.length || body.parameters.some(p => p.kind !== 'param')) {
    throw new Problem(422, 'Brave の検証では秘密情報の入力はできません。事前にログインしてください。');
  }
  const read = (v?: StepValue) => {
    if (v?.kind === 'literal') return v.text;
    if (v?.kind === 'param' && Object.hasOwn(parameters, v.name) && parameters[v.name].trim()) return parameters[v.name];
    throw new Problem(422, 'Brave の検証に必要な値が未設定、または入力できない種類です。');
  };
  const check = (e: Expectation): Check => {
    if (e.target?.frame || (!e.target && !['url', 'title', 'text', 'exactText'].includes(e.kind))) {
      throw new Problem(422, 'Brave で確認する対象を同一ページ内に指定してください。');
    }
    if (e.kind === 'result') {
      const result = resultCheck(e, read);
      return { kind: e.kind, target: e.target, ...result };
    }
    const text = ['url', 'title', 'text', 'exactText', 'value', 'selected'].includes(e.kind) ? read(e.text) : undefined;
    if (text !== undefined && !text.trim() && e.kind !== 'value') throw new Problem(422, '空の期待条件は使用できません。');
    return { kind: e.kind, target: e.target, text };
  };
  const first = body.steps[0];
  if (first?.action !== 'navigate') throw new Problem(422, 'Brave の検証は URL を開く手順から始めてください。');
  let start: URL;
  try { start = new URL(read(first.url), read(body.baseUrl)); }
  catch { throw new Problem(422, '開始 URL を確認してください。'); }
  if (start.username || start.password || !['http:', 'https:'].includes(start.protocol)
      || !allowed.includes(start.origin) || !body.origins.some(o => new URL(o).origin === start.origin)
      || /(^|\.)(openai\.com|chatgpt\.com|openai\.azure\.com)\.?$/i.test(start.hostname)) {
    throw new Problem(422, '開始 URL が検証を許可された接続先に含まれていません。');
  }

  const operations = body.steps.map((step, index): Operation => {
    const { action } = step;
    if (step.review?.state === 'excluded' && action === 'wait' && !step.destructive && !step.when && !step.expect.length) {
      return { action: 'skip', expect: [] };
    }
    const target = step.resolved ?? step.target;
    const common = { when: step.when && check(step.when), expect: step.expect.map(check) };
    const words = [step.intent, target?.name, target?.label, target?.text, target?.placeholder].join(' ');
    if (step.source === '未確認' || step.review?.state === 'open' || step.review?.state === 'later') {
      throw new Problem(422, '手順 ' + (index + 1) + ' を確認してから実行してください。');
    }
    if (step.destructive || (['click', 'press', 'check', 'uncheck', 'select'].includes(action) &&
        (destructivePattern.test(words) || /保存|登録|更新|作成|公開|\b(save|create|update|publish|commit)\b/i.test(words)))) {
      throw new Problem(422, '手順 ' + (index + 1) + ' にデータを変更する可能性があるため Brave では実行できません。');
    }
    switch (action) {
      case 'navigate':
        if (index === 0) return { action, url: start.href, ...common };
        break;
      case 'human': case 'assert': case 'wait':
        if (common.expect.length) return { action, ...common };
        break;
      case 'select': case 'check': case 'uncheck': {
        const roles = action === 'select' ? ['combobox', 'listbox'] : action === 'check' ? ['checkbox', 'radio'] : ['checkbox'];
        if (!target || target.frame || target.exact === false ||
            !(target.label || target.testId || (target.name && roles.includes(target.role ?? ''))) ||
            (target.role && !roles.includes(target.role))) break;
        if (action === 'select') return { action, target, value: read(step.value), ...common };
        return { action, target, ...common };
      }
      case 'fill': case 'press':
        if (!target || target.frame || (target.role && !['textbox', 'searchbox', 'spinbutton'].includes(target.role))) break;
        if (action === 'fill') return { action, target, value: read(step.value), ...common };
        if (step.key === 'Enter') return { action, target, ...common };
        break;
      case 'click':
        if (!target?.frame && target?.name && target.exact !== false && ['link', 'button'].includes(target.role ?? '')) {
          return { action, target, ...common };
        }
    }
    throw new Problem(422, '手順 ' + (index + 1) + ' は Brave で実行できない操作、または確認条件が不足しています。');
  });
  return { origin: start.origin, operations };
}
