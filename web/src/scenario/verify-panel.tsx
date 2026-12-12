import { useState } from 'react';
import type { Job } from '../../../src/contracts.js';
import {
  clock, dateLabel, evidenceUrl, scenarioUrl, send, stageLabel, useRemote,
  type Detail, type Run, type ScenarioItem, type ScenarioParameter, type ScenarioRun, type SecretInfo, type Target,
} from '../client.js';
import { describeCore, same } from './body.js';
import { runStateLabel, type Edit } from './shared.js';

export function VerifyPanel({ item, edit, detail, secrets, run, seek, adopt, addQuestion, runKey, onVerified }: {
  item: ScenarioItem; edit: Edit; detail: Detail; secrets: SecretInfo[]; run: Run; seek: (us: number) => void;
  adopt: (stepId: string, target: Target) => void; addQuestion: (text: string) => void; runKey: string; onVerified: () => void;
}) {
  const saved = item.draft.body;
  const params = saved.parameters.filter((entry) => entry.kind === 'param');
  const vaulted = [...new Set([...saved.parameters.filter((entry) => entry.kind === 'sensitive').map((entry) => entry.name), ...saved.secrets])];
  const [values, setValues] = useState<Record<string, string>>({});
  const [headed, setHeaded] = useState(false);
  const [destructive, setDestructive] = useState(false);
  const [busy, setBusy] = useState(false);
  const owner = detail.role === 'owner';
  const verifyJob: Job | undefined = detail.jobs.find((job) => job.scope === 'verify' && job.target?.scenarioId === item.id);
  const running = verifyJob?.state === 'queued' || verifyJob?.state === 'running';
  const runs = useRemote<ScenarioRun[]>(scenarioUrl(item.id) + '/runs', runKey + ':' + (verifyJob ? verifyJob.id + verifyJob.state : ''));
  const stepLabel = (id: string) => {
    const index = saved.steps.findIndex((step) => step.id === id);
    return index < 0 ? id : 'ステップ ' + (index + 1);
  };
  const parameterValue = (entry: ScenarioParameter) => values[entry.name] ?? entry.example ?? '';
  return <section className="panel verify-panel" aria-labelledby="verify-heading">
    <div className="panel-heading"><h3 id="verify-heading">検証</h3></div>
    <p className="muted">許可された接続先のテスト環境で、保存済みの版（{item.draftId}）を実行します。</p>
    {edit.dirty && <p role="status" className="notice">未保存の変更があります。保存した版が検証されます。</p>}
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      if (busy || running) return;
      const parameters = Object.fromEntries(params.map((entry) => [entry.name, parameterValue(entry)]));
      setBusy(true);
      void run(async () => {
        await send<Job>(scenarioUrl(item.id) + '/verify', 'POST', {
          revision: item.draftId, parameters, headed, allowDestructive: owner && destructive,
        });
        onVerified();
      }, '検証ジョブを登録しました。').finally(() => setBusy(false));
    }}>
      {params.length > 0 && <fieldset className="stack"><legend>パラメータ</legend>
        {params.map((entry) => <label key={entry.name}>{entry.name}{entry.description && <small>{entry.description}</small>}
          <input value={parameterValue(entry)} maxLength={2000} autoComplete="off"
            onChange={(event) => setValues({ ...values, [entry.name]: event.target.value })} /></label>)}
      </fieldset>}
      {vaulted.length > 0 && <div className="vaulted"><h4>保管庫から入力</h4>
        <ul aria-label="保管庫から入力する項目">{vaulted.map((name) => {
          const info = secrets.find((entry) => entry.name === name);
          return <li key={name}><span className="mono">{name}</span>{' '}
            <span className={'badge ' + (info?.setAt ? 'good' : 'warn')}>{info ? info.setAt ? '設定済み' : '値が未設定' : '未登録'}</span></li>;
        })}</ul>
        <small>値はサーバーが保管庫から読み、画面には出しません。</small></div>}
      <label className="check"><input type="checkbox" checked={headed} onChange={(event) => setHeaded(event.target.checked)} />画面を表示して実行</label>
      <label className="check"><input type="checkbox" checked={owner && destructive} disabled={!owner}
        onChange={(event) => setDestructive(event.target.checked)} />破壊的操作を許可{!owner && <small>（所有者のみ）</small>}</label>
      <div className="tools"><button type="submit" className="primary" disabled={busy || running}>{running ? '検証を実行中…' : '検証を実行'}</button>
        {verifyJob && <span className={'badge ' + (verifyJob.state === 'succeeded' ? 'good' : verifyJob.state === 'failed' ? 'warn' : '')}>
          {stageLabel[verifyJob.state]}{running ? ' ' + verifyJob.progress + '%' : ''}</span>}</div>
      {verifyJob?.error && <p role="alert" className="error-text">{verifyJob.error}</p>}
    </form>
    <h4 id="runs-heading">検証結果</h4>
    {runs?.error && <p role="alert">{runs.error}</p>}
    {runs?.value?.length === 0 && <p className="muted">検証はまだ実行されていません。</p>}
    <section aria-labelledby="runs-heading" className="run-list">
      {runs?.value?.map((entry, index) => <details key={entry.id} open={index === 0 || undefined} className="run">
        <summary>{dateLabel(entry.createdAt)} · 版 {entry.revisionId} · 成功 {entry.results.filter((r) => r.state === 'passed').length} / {entry.results.length}
          {entry.results.some((r) => r.state === 'failed') && <span className="badge warn">失敗あり</span>}</summary>
        <ol className="run-results">
          {entry.results.map((result) => {
            const step = saved.steps.find((candidate) => candidate.id === result.stepId);
            const adopted = !!result.repair && !!step?.resolved && same(step.resolved, result.repair.target);
            return <li key={result.stepId}><div className="run-row">
              <strong>{stepLabel(result.stepId)}</strong>
              {step?.span && <button type="button" className="time-link" onClick={() => seek(step.span!.startUs)}>{clock(step.span.startUs, true)}</button>}
              <span className={'badge ' + (result.state === 'passed' ? 'good' : result.state === 'failed' ? 'warn' : '')}>{runStateLabel[result.state]}</span>
              {result.beforeMatch !== null && <small>前の一致 {Math.round(result.beforeMatch * 100)}%</small>}
              {result.afterMatch !== null && <small>後の一致 {Math.round(result.afterMatch * 100)}%</small>}
              <small>{(result.elapsedMs / 1000).toFixed(1)} 秒</small></div>
              {result.message && <p className={result.state === 'failed' ? 'error-text' : 'muted'}>{result.message}</p>}
              {result.evidenceId && <a href={evidenceUrl(result.evidenceId)} target="_blank" rel="noreferrer" aria-label={stepLabel(result.stepId) + ' の実行画面（新しいタブで拡大）'}>
                <img className="step-thumb" src={evidenceUrl(result.evidenceId)} alt={stepLabel(result.stepId) + ' の実行画面'} loading="lazy" /></a>}
              {result.repair && <div className="notice"><span>修正候補: {describeCore(result.repair.target)}<br />{result.repair.reason}</span>
                {adopted ? <span className="badge good">採用済み</span>
                  : <button type="button" disabled={edit.dirty || !step} title={edit.dirty ? '先に下書きを保存してください' : undefined}
                    onClick={() => adopt(result.stepId, result.repair!.target)}>修正を採用</button>}</div>}
            </li>;
          })}
        </ol>
        {entry.questions.length > 0 && <div className="questions"><h4>追加質問の候補</h4><ul>{entry.questions.map((question, i) =>
          // biome-ignore lint/suspicious/noArrayIndexKey: 質問は文字列のみで ID を持たず、読み取り専用で並べ替えない
          <li key={i}>{question}
          {!edit.body.questions.includes(question) && <> <button type="button" className="link" onClick={() => addQuestion(question)}>質問に追加</button></>}</li>)}</ul></div>}
      </details>)}
    </section>
  </section>;
}
