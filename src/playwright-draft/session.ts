import { randomUUID } from 'node:crypto';
import type { Page } from 'playwright';
import { Problem } from '../config.js';
import type { Expectation, ScenarioBody, Segment, Step } from '../contracts.js';
import { looksSecretLabel, type Redactor } from '../redact.js';
import type { StoredEvidence } from '../store.js';
import type { Judge, Request } from './model.js';
import type { DraftProgress, DraftTurn } from './protocol.js';
import { checkControl, loginVisible, observe, perform, unique, valueMatches, type Action, type Candidate } from './screen.js';

type Context = {
  url: string; goal: string; page: Page; frames: StoredEvidence[]; speech: Segment[];
  origins: string[]; judge: Judge; check: () => void; begin: () => void; signal: AbortSignal;
};
type Operation = { action: Action; target: Candidate; after: number; option?: string };
const verb = { click: 'をクリック', select: 'で選択', check: 'をオンにする', uncheck: 'をオフにする', fill: 'に入力' };
const label = (entry: Candidate) => entry.target.name ?? entry.target.text!;
function reply(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Problem(502, '画像モデルの応答を確認できませんでした。');
  return value as Record<string, unknown>;
}
const reason = (row: Record<string, unknown>, fallback: string) =>
  typeof row.reason === 'string' && row.reason.trim() ? row.reason.trim().slice(0, 250) : fallback;
const same = (a: Candidate, b: Candidate) => JSON.stringify(a.target) === JSON.stringify(b.target);

export function decision(value: unknown, request: Request) {
  const row = reply(value);
  if (row.action === 'ask') return { kind: 'ask', message: reason(row, '次の操作を判断できません。') } as const;
  if (typeof row.frame !== 'number' || !Number.isInteger(row.frame) || row.frame < 1 || row.frame > request.frames.length) {
    throw new Problem(422, '録画のどの場面に対応するか判断できませんでした。');
  }
  const after = row.frame - 1;
  if (row.action === 'advance' && after > 0) return { kind: 'advance', after, message: reason(row, '次の場面を照合します。') } as const;
  const target = request.live.candidates.find(c => c.ref === row.ref);
  if (!target) throw new Problem(422, 'モデルの選んだ項目が現在の画面にありません。');
  if (row.action === 'done') {
    if (!request.last || after !== request.frames.length - 1) throw new Problem(422, '録画の最後まで確認できていません。終了位置を確認してください。');
    return { kind: 'done', after, target, message: reason(row, '完了時の表示を確認しました。') } as const;
  }
  const action = target.action;
  if (!action || row.action !== action || request.frames.length === 1) throw new Problem(422, 'その項目への操作は許可されていません。');
  const option = typeof row.option === 'string' ? row.option : undefined;
  if (action === 'select' && (!option || !target.options?.includes(option) || target.selected === option)) {
    throw new Problem(422, '録画に対応する未選択の項目を確認できません。');
  }
  return { kind: 'act', op: { action, target, after, option } } as const;
}

/** 一度に一操作。照合の失敗後は、変更済みの画面から勝手に続行しない。 */
export class DraftSession {
  phase: DraftProgress['phase'] = 'login';
  message = '別ウィンドウで開始画面を確認してください。';
  turn = 0;
  login = false;
  readonly steps: Step[] = [];
  private cursor = 0;
  private pending?: Operation;
  private lastAction = '';
  private hint = '';
  private attempts = 0;
  private readonly parameters: ScenarioBody['parameters'] = [];
  private readonly inputs: string[] = [];

  constructor(private readonly ctx: Context) {}
  get frame() { return this.ctx.frames[this.cursor]; }

  private status(phase: DraftProgress['phase'], message: string) {
    this.phase = phase;
    this.message = message;
  }
  private record(after: number, entry: Pick<Step, 'action' | 'intent'> & Partial<Step>) {
    const before = this.frame;
    const result = this.ctx.frames[this.cursor + after];
    const speech = this.ctx.speech.filter(s => s.endUs >= before.startUs && s.startUs <= result.startUs + 1e6).slice(0, 20);
    this.steps.push({
      id: 'live-' + randomUUID(), source: '推定', destructive: false, knowledgeIds: [], expect: [],
      span: { startUs: before.startUs, endUs: result.startUs }, segmentIds: speech.map(s => s.id),
      evidence: { before: before.id, after: result.id }, ...entry,
    });
    this.cursor += after;
    this.attempts = 0;
  }

  progress(id: string): DraftProgress {
    return { id, turn: this.turn, phase: this.phase, message: this.message, login: this.login, image: this.frame.id,
      canSave: this.steps.some(s => !['navigate', 'human'].includes(s.action)),
      timeUs: this.frame.startUs, steps: this.steps.map(s => ({ intent: s.intent, timeUs: s.span!.startUs, note: s.note })) };
  }

  body(): ScenarioBody {
    const { url, goal, origins, frames } = this.ctx;
    const steps = [...this.steps];
    if (this.phase !== 'complete') {
      const prompt = this.message.slice(0, 500);
      steps.push({ id: 'live-' + randomUUID(), action: 'human', source: '未確認', intent: '続きと完了条件を確認する',
        review: { kind: 'finish', prompt, state: 'open' }, value: { kind: 'human', message: prompt },
        destructive: false, knowledgeIds: [], expect: [], segmentIds: [], evidence: { before: this.frame.id },
        span: { startUs: this.frame.startUs, endUs: this.frame.startUs } });
    }
    return { title: ('画面から自動作成　' + (goal || 'ブラウザ操作')).slice(0, 160),
      recordingRange: { startUs: frames[0].startUs, endUs: frames.at(-1)!.startUs },
      description: '録画と検証環境の画面を照合した下書きです。再実行時の検証と承認は別途行ってください。',
      steps, origins, baseUrl: { kind: 'literal', text: new URL(url).origin }, secrets: [], parameters: this.parameters, questions: [] };
  }

  async next(input: DraftTurn, redactor: Redactor) {
    const { page, frames, speech, judge, check, signal, goal, url, origins } = this.ctx;
    this.turn++;
    check();
    if (input.finish) return this.status('stopped', '完了条件は未確認です。照合できた操作までを保存しました。');
    if (this.turn > 300 || this.steps.length >= 298) return this.status('stopped', '作成の上限に達しました。残りの区間を分けてください。');
    if (await loginVisible(page)) {
      this.login = true;
      if (this.steps.length) return this.status('stopped', '再認証が必要になったため、画面の読み取りを止めました。');
      return this.status('login', '認証欄が表示されています。ログインを完了してから再開してください。');
    }
    if (!this.steps.length) {
      this.ctx.begin();
      this.login ||= !!input.login;
      this.record(0, { action: 'navigate', intent: '開始画面を開く', url: { kind: 'literal', text: url } });
      if (this.login) this.record(0, { action: 'human', intent: 'ログインする',
        value: { kind: 'human', message: 'ログインし、作業の開始画面で「続行」を押してください。' } });
    }
    if (input.hint) this.hint = input.hint;
    const window = frames.slice(this.cursor, this.cursor + 4);
    const request: Request = {
      live: await observe(page, redactor, this.inputs), frames: window, last: this.cursor + window.length === frames.length,
      goal: goal || '録画で実演した作業を最終場面まで再現する', hint: this.hint,
      speech: speech.filter(s => s.endUs >= this.frame.startUs - 2e6 && s.startUs <= window.at(-1)!.startUs + 2e6)
        .map(s => s.text).join(' ').slice(0, 1000),
      history: this.steps.slice(-6).map(s => s.intent),
    };
    check();
    let op = this.pending;
    if (!op) {
      const answer = redactor.json(await judge(request, redactor, signal));
      check();
      let choice: ReturnType<typeof decision>;
      try { choice = decision(answer, request); }
      catch (error) {
        if (error instanceof Problem && error.statusCode === 422) return this.question(error.message + ' 次に何を確認しますか？');
        throw error;
      }
      if (choice.kind === 'ask') return this.question(choice.message);
      if (choice.kind === 'advance') {
        this.cursor += choice.after;
        return this.status('running', choice.message);
      }
      if (choice.kind === 'done') {
        await unique(page, choice.target.target);
        check();
        this.record(choice.after, { action: 'assert', intent: '「' + label(choice.target) + '」の表示を確認',
          expect: [{ kind: 'visible', target: choice.target.target }], note: choice.message });
        return this.status('complete', '完了時の表示を確認し、別の下書きに保存しました。');
      }
      op = choice.op;
    }
    const { action, target, after, option } = op;
    if (action === 'fill' && this.parameters.length >= 50) return this.status('stopped', '入力欄が50件に達しました。残りの区間を分けてください。');
    const key = JSON.stringify([this.cursor, action, target.target, option]);
    if (key === this.lastAction) return this.status('stopped', '同じ操作が繰り返されたため停止しました。');
    const intent = '「' + label(target) + '」' + (action === 'select' ? 'で「' + option + '」を選択' : verb[action]);
    const element = await unique(page, target.target);
    await checkControl(element, action, origins);
    if (action === 'fill' && (!this.pending || !input.value)) {
      this.pending = op;
      return this.status('input', '「' + label(target) + '」に入力する検証用の値を指定してください。');
    }
    const value = action === 'select' ? option! : input.value ?? '';
    if (redactor.contains(value).length || looksSecretLabel(value)) throw new Problem(422, '秘密情報は入力できません。');
    this.pending = undefined;
    this.lastAction = key;
    this.hint = '';
    if (await loginVisible(page)) throw new Problem(409, '認証画面に変わりました。操作を中止しました。');
    check();
    await perform(element, action, value);
    if (action === 'fill') this.inputs.push(value);
    await page.waitForLoadState('domcontentloaded');
    check();
    if (!await valueMatches(element, action, value)) return this.status('stopped', '操作した項目の状態が一致しませんでした。');
    const live = await observe(page, redactor, this.inputs, action === 'click' ? request.live.candidates : undefined);
    check();
    const result = reply(redactor.json(await judge({ ...request, frames: [window[after]], live, verify: intent }, redactor, signal)));
    check();
    const proof = live.candidates.find(c => c.ref === result.ref);
    if (result.match !== true || !proof) return this.status('stopped', '録画と操作結果が一致しません。' + reason(result, '操作後の表示を確認してください。'));
    await unique(page, proof.target);
    if (action === 'click' && request.live.candidates.some(c => same(c, proof))) {
      return this.status('stopped', 'クリック前から表示されていた項目だけでは、結果を確かめられません。');
    }
    if (!await valueMatches(element, action, value)) return this.status('stopped', '照合中に項目の状態が変わりました。');
    check();
    const param = 'INPUT_' + (this.parameters.length + 1);
    if (action === 'fill') this.parameters.push({ name: param, kind: 'param', description: label(target) });
    const expect: Expectation[] = [{ kind: 'visible', target: proof.target }];
    const text = action === 'fill' ? { kind: 'param' as const, name: param } :
      action === 'select' ? { kind: 'literal' as const, text: value } : undefined;
    if (text) expect.push({ kind: action === 'fill' ? 'value' : 'selected', target: target.target, text });
    if (action === 'check' || action === 'uncheck') expect.push({ kind: action === 'check' ? 'checked' : 'unchecked', target: target.target });
    this.record(after, { action, intent, target: target.target, note: reason(result, '操作後の画面を照合しました。'),
      ...(text && { value: text }), expect });
    this.status('running', intent + '　照合済み');
  }

  question(message: string) {
    this.status(++this.attempts < 3 ? 'question' : 'stopped', message);
  }
}
