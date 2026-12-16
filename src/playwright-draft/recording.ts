import { Problem } from '../config.js';
import type { ScenarioBody, Step } from '../contracts.js';
import { anchor } from '../kt-extract.js';
import { answerStep } from '../kt.js';
import { fieldLabel, parameterizeInputs } from '../scenario-parameters.js';

/** 録画から分かる範囲だけで作る。接続先の許可や実画面の検証は行わない。 */
export function recordingDraft(screen: ScenarioBody, range: { startUs: number; endUs: number },
  startUrl?: string, reserved: readonly string[] = []): ScenarioBody {
  const steps = [...screen.steps];
  const first = steps[0]?.action === 'navigate' ? steps.shift() : undefined;
  const start = anchor('kt-start', 'start', '開始画面を開く', '最初に開く検証用の URL を指定してください。', range.startUs);
  start.evidence = first?.evidence.before || first?.evidence.after ? first.evidence : steps[0]?.evidence ?? {};
  start.expect = first?.expect ?? [];
  start.segmentIds = first?.segmentIds ?? [];
  const operations = steps.map((step): Step => {
    const named = !!fieldLabel(step);
    const unresolved = step.source === '未確認' || step.action === 'human' || step.value?.kind === 'human' ||
      (['fill', 'select', 'click', 'check', 'uncheck'].includes(step.action) && !named) ||
      (['wait', 'assert'].includes(step.action) && !step.expect.length);
    if (!unresolved && !step.destructive) return step;
    const prompt = step.destructive ? 'データを変更する可能性があります。この操作を含めますか？'
      : 'この場面の操作や表示を録画で確認してください。不要な場合は実行対象から外せます。';
    return { ...step, review: { kind: 'operation', state: 'open', prompt } };
  });
  // 入力欄の反映だけで作業全体を完了にしない。
  const last = operations.at(-1);
  if (!last || last.review || !last.expect.some(e => ['visible', 'text', 'exactText', 'result', 'title', 'url'].includes(e.kind))) {
    const finish = anchor('kt-finish', 'finish', '完了を確かめる',
      '最後に表示される文字か、結果に表示される入力変数を指定してください。', Math.max(range.startUs, range.endUs - 1e6));
    finish.evidence = last?.evidence ?? start.evidence;
    operations.push(finish);
  }
  if (operations.length >= 300) throw new Problem(422, '手順が300件を超えます。対象区間を短くして作成してください。');
  const body: ScenarioBody = {
    ...screen, title: '録画から作成した操作手順', description: '録画の画面変化から推定した未検証の下書きです。',
    recordingRange: { ...range, method: 'recording' }, steps: [start, ...operations],
    origins: [], baseUrl: { kind: 'param', name: 'BASE_URL' },
    parameters: [{ name: 'BASE_URL', kind: 'param', description: '接続先のオリジン（パスを除く）' }],
    questions: [],
  };
  return parameterizeInputs(startUrl ? answerStep(body, start.id, { action: 'url', text: startUrl }) : body, reserved);
}
