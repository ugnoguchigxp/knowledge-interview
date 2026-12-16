import type { ScenarioBody, Step, StepReview } from './contracts.js';
import { looksSecretLabel } from './field-safety.js';
import { fieldLabel, renameParameter, resultModes, setStepValue, withFieldCheck } from './scenario-parameters.js';
import { cleanUrl } from './navigation.js';

/** 回答は対象ステップの版に保存する。実行・出力も同じ手順を読む。 */
export type Reply = {
  action: 'url' | 'human' | 'click' | 'fill' | 'select' | 'expect' | 'expectParam' | 'exclude' | 'accept' | 'later';
  text?: string; parameter?: string;
};

export function unanswered(step: Step) {
  return step.review?.state === 'open' || step.review?.state === 'later';
}

export function ktBlocker(body: ScenarioBody) {
  const count = body.steps.filter(unanswered).length;
  if (count) return (body.recordingRange?.method === 'recording' ? '録画の要確認項目が ' : 'KT の質問が ') + count + ' 件残っています。回答するか、実行対象から外してください。';
  if (!body.origins.length && body.steps.some(s => s.review?.kind === 'start')) {
    return '操作手順の詳細で接続先を指定してください。人がログインする場合も検証用の接続先が必要です。';
  }
  return null;
}

export const reviewLabels: Record<StepReview['kind'], string> = {
  start: '開始方法', operation: '画面操作', decision: '判断と例外', finish: '完了条件',
};

export function startAddress(text: string) {
  const clean = cleanUrl(text);
  if (!clean || new URL(clean).pathname.startsWith('//') || /[?#]/.test(text) || new URL(text).href !== clean || /[%\\]/.test(text)) {
    throw new Error('認証情報・トークン・クエリを含まない http または https の検証用 URL を入力してください。');
  }
  return clean;
}

export function startUrlOf(body: ScenarioBody, step: Step) {
  if (step.url?.kind !== 'literal') return '';
  const url = step.url.text;
  if (body.baseUrl.kind !== 'param' || !url.startsWith('/') || url.startsWith('//')) return url;
  const base = body.baseUrl.name;
  return (body.parameters.find(p => p.name === base)?.example || body.origins[0] || '') + url;
}

/** 保存した手順から、同じ作業をもう一度解析できる区間だけを取り出す。 */
export function operationRange(body: ScenarioBody, durationUs: number) {
  const spans = body.recordingRange ? [body.recordingRange] :
    body.steps.flatMap(s => s.span && s.review?.state !== 'excluded' && s.review?.kind !== 'start'
      && s.review?.kind !== 'finish' && s.action !== 'human' ? [s.span] : []);
  if (!spans.length) return;
  const startUs = Math.min(...spans.map(s => s.startUs));
  const endUs = Math.min(durationUs, Math.max(...spans.map(s => s.endUs)));
  if (startUs >= endUs || (startUs === 0 && endUs === durationUs)) return;
  return { startUs, endUs };
}

export function priorInputs(body: ScenarioBody, id: string) {
  const names = new Set<string>();
  for (const s of body.steps) {
    if (s.id === id) break;
    if (s.review?.state !== 'excluded' && (s.action === 'fill' || s.action === 'select')
      && s.value?.kind === 'param') names.add(s.value.name);
  }
  return body.parameters.filter(p => p.kind === 'param' && names.has(p.name) && !body.secrets.includes(p.name));
}

export function answerStep(body: ScenarioBody, id: string, reply: Reply): ScenarioBody {
  const old = body.steps.find(step => step.id === id);
  if (!old?.review) throw new Error('回答する手順を確認してください。');
  const kind = old.review.kind;
  const text = reply.text?.trim() ?? '';
  const review: StepReview = { ...old.review, state: 'answered' };
  const { span, segmentIds, evidence, knowledgeIds, intent, destructive } = old;
  const base: Step = { id, span, segmentIds, evidence, knowledgeIds, intent, destructive, action: 'human',
    source: '推定', expect: [], review };
  const update = (step: Step, changes?: Partial<ScenarioBody>): ScenarioBody => ({
    ...body, ...changes, steps: body.steps.map(s => s.id === id ? step : s),
  });
  if (reply.action === 'later') return update({ ...old, review: { ...review, state: 'later' } });
  if (kind === 'start') {
    if (reply.action !== 'url' && reply.action !== 'human') throw new Error('開始方法を指定してください。');
    // 登録するのはシナリオの候補だけ。所有者が管理する検証用接続先は変更しない。
    const previous = cleanUrl(startUrlOf(body, old));
    const origins = body.origins.filter(origin => !previous || origin !== new URL(previous).origin);
    if (reply.action === 'human') {
      return update({ ...base, value: { kind: 'human', message: '許可された検証環境でログインし、開始画面を開いてください。' } },
        { origins, baseUrl: { kind: 'literal', text: '' } });
    }
    const url = startAddress(text);
    const origin = new URL(url).origin;
    const next = [...new Set([origin, ...origins])];
    if (next.length > 10) throw new Error('接続先を 10 件以内に整理してください。');
    if (body.recordingRange?.method === 'recording') {
      const name = body.baseUrl.kind === 'param' ? body.baseUrl.name : 'BASE_URL';
      const parameters = body.parameters.filter(p => p.name !== name);
      if (parameters.length >= 50 || body.secrets.includes(name) || body.parameters.some(p => p.name === name && p.kind === 'sensitive')) {
        throw new Error('ベースURL用の変数名と件数を確認してください。');
      }
      parameters.unshift({ kind: 'param', name, description: '接続先のオリジン（パスを除く）', example: origin });
      return update({ ...base, action: 'navigate', url: { kind: 'literal', text: new URL(url).pathname }, expect: old.expect },
        { origins: next, baseUrl: { kind: 'param', name }, parameters });
    }
    return update({ ...base, action: 'navigate', url: { kind: 'literal', text: url } },
      { origins: next, baseUrl: { kind: 'literal', text: origin } });
  }
  if (reply.action === 'exclude' && kind !== 'finish') {
    // 出典を保持して操作と期待状態を消す。元の候補は版履歴から参照できる。
    return update({ ...base, action: 'wait', destructive: false, review: { ...review, state: 'excluded' },
      note: '試行・訂正などのため実行対象から除外' });
  }
  if (reply.action === 'accept' && old.source !== '未確認' && ['click', 'check', 'uncheck', 'fill', 'select'].includes(old.action)
    && (!['fill', 'select'].includes(old.action) || old.value?.kind === 'param')
    && old.review.state !== 'excluded') {
    return update({ ...old, review });
  }
  if (reply.action === 'expectParam') {
    const name = reply.parameter?.trim().toUpperCase();
    if (!name || !priorInputs(body, id).some(p => p.name === name)) throw new Error('前の手順で入力した変数を選んでください。');
    return update({ ...base, action: 'assert', expect: [{ kind: 'exactText', text: { kind: 'param', name } }] });
  }
  if (!text || text.length > 500) throw new Error('回答を 1〜500 文字で入力してください。');
  if (reply.action === 'human') return update({ ...base, value: { kind: 'human', message: text } });
  if (text.length > 200) throw new Error('画面に表示される文字を 200 文字以内で入力してください。');
  if (reply.action === 'expect') {
    return update({ ...base, action: 'assert', expect: [{ kind: 'visible', target: { text, exact: true } }] });
  }
  if (kind === 'finish') throw new Error('完了時の表示または人が確認する内容を指定してください。');
  if (reply.action === 'click') {
    return update({ ...base, action: 'click', target: { text, exact: true }, destructive: true });
  }
  if (reply.action === 'fill' || reply.action === 'select') {
    const name = reply.parameter?.trim().toUpperCase() || '';
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(name)) throw new Error('変数名は英字から始まる半角英数字と _ で指定してください。');
    if (looksSecretLabel(text) || old.value?.kind === 'secret' || body.secrets.includes(name)
      || body.parameters.some(p => p.name === name && p.kind === 'sensitive')) {
      throw new Error('機密情報の入力は操作手順の詳細で保管庫から指定してください。');
    }
    const previous = old.value?.kind === 'param' ? old.value.name : undefined;
    const index = body.parameters.findIndex(p => p.kind === 'param' && p.name === previous);
    const exists = body.parameters.some(p => p.name === name);
    // 自動提案した単独の入力名を直す場合は、後続の照合も同時に更新する。
    const shared = previous && ((body.baseUrl.kind === 'param' && body.baseUrl.name === previous)
      || resultModes(body).has(previous) || body.steps.some(s => (s.id !== id && s.value?.kind === 'param' && s.value.name === previous)
        || (s.url?.kind === 'param' && s.url.name === previous)));
    const linked = !exists && index >= 0 && !shared ? renameParameter(body, index, name) : body;
    const parameters = exists || linked !== body ? linked.parameters :
      [...body.parameters, { name, kind: 'param' as const, description: text }];
    if (parameters.length > 50) throw new Error('変数を 50 件以内に整理してください。');
    const reuse = old.action === reply.action && fieldLabel(old) === text;
    const step = reuse ? { ...linked.steps.find(s => s.id === id)!, source: base.source, review } :
      { ...base, action: reply.action, target: { label: text, exact: true } };
    const answered = withFieldCheck(setStepValue(step, { kind: 'param', name }));
    return { ...linked, parameters, steps: linked.steps.map(s => s.id === id ? answered : s) };
  }
  throw new Error('この場面に対応する操作を指定してください。');
}
