import type { ScenarioItem } from '../client.js';
import { originLabel, statusLabel } from './shared.js';
import type { ScenarioRevision } from './use-scenario-revision.js';

export function ScenarioList({ list, items, itemId, editable, busy, onCreate, onChoose }: {
  list: ScenarioRevision['list']; items: ScenarioItem[]; itemId?: string; editable: boolean; busy: boolean;
  onCreate: () => void; onChoose: (id: string) => void;
}) {
  return <section className="panel" aria-labelledby="scenario-heading">
    <div className="panel-heading"><h2 id="scenario-heading">操作手順</h2>
      {editable && <button type="button" className="primary" onClick={onCreate} disabled={busy}>シナリオを追加</button>}</div>
    {list?.error && <p role="alert">{list.error}</p>}
    {!list && <p role="status">操作手順を読み込んでいます…</p>}
    {list?.value && !items.length && <p className="muted">操作手順はまだありません。画面録画を解析するか、現在の再生位置から追加します。</p>}
    {items.length > 0 && <ul className="scenario-list" aria-label="シナリオ一覧">
      {items.map((entry) => <li key={entry.id}><button type="button" className={entry.id === itemId ? 'chosen' : ''}
        aria-pressed={entry.id === itemId} onClick={() => onChoose(entry.id)}>
        <span>{entry.draft.body.title || '（無題）'}</span>
        <small><span className={'badge ' + (entry.status === 'approved' ? 'good' : entry.status === 'needs_review' ? 'warn' : '')}>
          {statusLabel[entry.status]}</span> {originLabel[entry.origin]} · {entry.draft.body.steps.length} ステップ</small>
      </button></li>)}
    </ul>}
  </section>;
}
