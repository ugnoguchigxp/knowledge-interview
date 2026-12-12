import { useState } from 'react';
import { dateLabel } from '../client.js';
import {
  fetchRevision, savePresentation, sceneCount, type Material, type PresentationItem, type PresentationRevision,
} from '../presentation-client.js';
import { ReadOnlyOutline } from './outline.js';
import type { Exec } from './shared.js';

export function RevisionPanel({ id, item, revisions, exec, busy, adopt, material }: {
  id: string; item: PresentationItem; revisions: PresentationRevision[]; exec: Exec; busy: boolean;
  adopt: (item: PresentationItem) => void; material: Material;
}) {
  const [open, setOpen] = useState<PresentationRevision>();
  const [error, setError] = useState<string>();
  function show(revision: PresentationRevision) {
    setError(undefined);
    if (revision.body) { setOpen(revision); return; }
    void fetchRevision(id, revision.id).then(setOpen).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '版を取得できませんでした。'));
  }
  return <section className="panel" aria-labelledby="pv-rev-heading">
    <h2 id="pv-rev-heading">版の履歴</h2>
    {!revisions.length && <p className="muted">版はまだありません。</p>}
    <ul className="pv-revisions">
      {revisions.map((revision) => <li key={revision.id}>
        <div>
          <strong>{dateLabel(revision.createdAt)}</strong> <small className="muted">{revision.actor}</small>
          <div className="tools">
            {revision.id === item.draftId && <span className="badge">現在の下書き</span>}
            {revision.id === item.publishedId && <span className="badge good">承認済み</span>}
            <small className="muted">{revision.body ? sceneCount(revision.body) + ' 場面 · ' : ''}確認 {revision.checks.length} 件</small>
          </div>
        </div>
        <button type="button" aria-pressed={open?.id === revision.id} onClick={() => open?.id === revision.id ? setOpen(undefined) : show(revision)}>
          {open?.id === revision.id ? '閉じる' : '内容を確認'}</button>
      </li>)}
    </ul>
    {error && <p role="alert" className="error-text">{error}</p>}
    {open && <section className="subpanel stack" aria-label="過去の版の内容">
      <h3>{open.body.title}</h3>
      <ReadOnlyOutline body={open.body} material={material} />
      {open.id !== item.draftId && <button type="button" disabled={busy} onClick={() => void exec(async () => adopt(await savePresentation(id, item.draftId, open.body)),
        'この版の本文を新しい版として保存しました。')}>この版の本文で保存（復元）</button>}
    </section>}
  </section>;
}
