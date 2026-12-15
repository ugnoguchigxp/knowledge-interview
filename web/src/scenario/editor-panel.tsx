import { canReview, dateLabel, scenarioUrl, type Detail, type ScenarioItem } from '../client.js';
import { fresh } from './body.js';
import { ScenarioFields } from './scenario-fields.js';
import { originLabel, statusLabel, type Edit } from './shared.js';
import { StepEditor } from './step-editor.js';
import type { ScenarioRevision } from './use-scenario-revision.js';

/** 選択中のシナリオの編集・保存・承認。 */
export function EditorPanel({ item, edit, rev, detail, time, seek, editable }: {
  item: ScenarioItem; edit: Edit; rev: ScenarioRevision; detail: Detail; time: number; seek: (us: number) => void; editable: boolean;
}) {
  const { stale, setStale, setEdit, conflict, latest, busy, confirm, setConfirm, approveError, projectSecrets, change, segments, save, approve, remove } = rev;
  return <section className="panel scenario-editor" aria-label="シナリオの編集">
    <div className="panel-heading">
      <div><h3>{item.draft.body.title || '（無題）'}</h3>
        <div className="tools"><span className={'badge ' + (item.status === 'approved' ? 'good' : item.status === 'needs_review' ? 'warn' : '')}>
          {statusLabel[item.status]}</span><span className="muted">{originLabel[item.origin]} · 版 {item.draftId}</span></div></div>
      <div className="tools">
        {!edit.dirty && <a className="button" href={scenarioUrl(item.id) + '/export?audience=review&format=script'}
          download title="入力例と証拠画像を含めず、変数を残した Playwright プロジェクトを保存します">実行用ZIP（変数付き）</a>}
        <a className="button" href={scenarioUrl(item.id) + '/export?audience=review'} download>レビュー用ZIP</a>
        {item.publishedId ? <a className="button" href={scenarioUrl(item.id) + '/export?audience=approved'} download>公開用ZIP</a>
          : <button type="button" disabled title="承認されると出力できます">公開用ZIP</button>}
      </div>
    </div>
    {(edit.dirty || stale) && <div className="notice" role="status">
      <span>{conflict || stale ? '未保存 · サーバーに新しい下書きがあります' : '未保存の変更があります'}</span></div>}
    {stale && <p role="alert" className="error-text">{stale}</p>}
    {(conflict || stale) && latest && latest.draftId !== edit.base && <div className="subpanel stack">
      <p>{latest.draft.actor} が {dateLabel(latest.draft.createdAt)} に保存した版があります（{latest.draft.body.steps.length} ステップ）。
        入力中の内容は残しています。</p>
      <div className="tools">
        <button type="button" onClick={() => { setEdit(fresh(latest)); setStale(undefined); }}>最新の下書きを読み込む（入力を破棄）</button>
        <button type="button" onClick={() => {
          if (window.confirm('最新の下書きを確認しました。入力中の内容でこの版を更新しますか？')) {
            setEdit({ ...edit, base: latest.draftId }); setStale(undefined);
          }
        }}>入力中の内容で更新する</button></div>
    </div>}
    <form className="stack" onSubmit={(event) => { event.preventDefault(); save(); }}>
      <ScenarioFields body={edit.body} onChange={change} secrets={projectSecrets} />
      <StepEditor body={edit.body} onChange={change} detail={detail} segments={segments} time={time} seek={seek}
        secrets={projectSecrets} />
      <div className="tools">
        <button type="submit" className="primary" disabled={busy || !edit.dirty || conflict}>下書きを保存</button>
        {editable && <button type="button" className="danger" onClick={() => remove(item)}>シナリオを削除</button>}
      </div>
    </form>
    {canReview(detail.role) && item.status !== 'approved' && <div className="approval">
      <label className="check"><input type="checkbox" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} />
        各ステップを原本と照合し、秘密情報が含まれないことを確認しました。</label>
      <button type="button" className="primary" disabled={!confirm || busy || edit.dirty} onClick={() => approve(item)}>この版を承認</button>
      {edit.dirty && <small>保存してから承認します。</small>}
    </div>}
    {approveError && <div role="alert" className="notice error"><div>
      <strong>承認できませんでした</strong>
      {approveError.split(/\n|、(?=[^、]{6,})/).map((line, i) =>
        // biome-ignore lint/suspicious/noArrayIndexKey: エラー文を分割した行で ID を持たず、読み取り専用で並べ替えない
        <p key={i}>{line}</p>)}</div></div>}
  </section>;
}
