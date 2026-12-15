import { useState } from 'react';
import { canEdit, clock, dateLabel, useRemote, type Project, type Role, type Run } from './client.js';
import {
  presentationsUrl, presentationUrl, sceneCount, totalUs, useProjectMaterial,
  type PresentationDetail, type PresentationItem,
} from './presentation-client.js';
import { CreateForm } from './presentation/create-form.js';
import { PresentationEditor } from './presentation/editor.js';
import { renderStateLabel, statusClass, statusLabel } from './presentation/shared.js';
import './presentation.css';

/** プロジェクト画面のタブとして差し込む、解説動画の一覧・作成・レビュー。 */
export function PresentationsPanel({ projectId, role, run, topic }: { topic?: Project; projectId: string; role: Role; run: Run }) {
  const [version, setVersion] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const editable = canEdit(role);
  const material = useProjectMaterial(projectId, editable);
  const list = useRemote<PresentationItem[]>(presentationsUrl(projectId), version);
  const items = list?.value ?? [];
  if (selected) {
    return <PresentationEditor key={selected} id={selected} role={role} run={run} material={material}
      onClose={() => { setSelected(null); setVersion((value) => value + 1); }} />;
  }
  return <div className="stack pv">
    <section className="panel" aria-labelledby="pv-list-heading">
      <div className="panel-heading"><h2 id="pv-list-heading">解説動画</h2>
        <span className="muted">{editable ? '承認済みの知識から、解説動画の構成を作ります。' : '承認済みの解説動画を再生できます。'}</span></div>
      {list?.error && <p role="alert" className="error-text">{list.error}</p>}
      {!list && <p role="status">解説動画を読み込んでいます…</p>}
      {list?.value && !items.length && <p className="muted">
        {editable ? '解説動画はまだありません。下のフォームから作成してください。' : '承認済みの解説動画はまだありません。'}</p>}
      {items.length > 0 && <ul className="pv-list" aria-label="解説動画の一覧">
        {items.map((entry) => <li key={entry.id}>
          <button type="button" onClick={() => setSelected(entry.id)}>
            <strong>{entry.draft.body.title}</strong>
            <span className="tools"><span className={'badge ' + statusClass(entry.status)}>{statusLabel[entry.status]}</span>
              <small>{entry.draft.body.chapters.length} 章 · {sceneCount(entry.draft.body)} 場面 · {clock(totalUs(entry.draft.body))}</small></span>
            <small>更新 {dateLabel(entry.draft.createdAt)} · {entry.origin === 'generated' ? '知識から生成' : '手動'}</small>
            <LatestRender id={entry.id} />
          </button>
        </li>)}
      </ul>}
    </section>
    {editable && <CreateForm topic={topic} projectId={projectId} material={material} run={run}
      onCreated={(id) => { setVersion((value) => value + 1); setSelected(id); }} />}
  </div>;
}

function LatestRender({ id }: { id: string }) {
  const result = useRemote<PresentationDetail>(presentationUrl(id));
  const job = result?.value?.renders.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  if (!result?.value) return <small className="muted">描画の状態を確認中…</small>;
  if (!job) return <small className="muted">描画はまだありません。</small>;
  return <small className="muted">最新の描画: {job.audience === 'approved' ? '公開用' : 'レビュー用'} · {renderStateLabel[job.state]}
    {job.state === 'running' ? ' ' + Math.round(job.progress) + '%' : ''}</small>;
}
