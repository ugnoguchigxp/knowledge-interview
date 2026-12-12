import { useState } from 'react';
import { canEdit, canReview, clock, type Role, type Run } from '../client.js';
import {
  findScene, redraftPresentation, removePresentation, sceneCount, sceneStarts, totalUs,
  type Material, type PresentationBody,
} from '../presentation-client.js';
import { InspectPanel } from './inspect-panel.js';
import { Outline, ReadOnlyOutline } from './outline.js';
import { PreviewPanel } from './preview.js';
import { RenderPanel } from './render-panel.js';
import { ApprovePanel } from './approve-panel.js';
import { RevisionPanel } from './revision-panel.js';
import { SceneEditor } from './scene-editor.js';
import { statusClass, statusLabel, type Apply } from './shared.js';
import { usePresentationDraft } from './use-presentation-draft.js';

export function PresentationEditor({ id, role, run, material, onClose }: {
  id: string; role: Role; run: Run; material: Material; onClose: () => void;
}) {
  const { result, detail, local, stale, busy, exec, adopt, makeApply, reloadLatest } = usePresentationDraft(id, run);
  const [sceneId, setSceneId] = useState<string>();
  const [position, setPosition] = useState(0);

  if (!detail) {
    return <div className="stack pv"><button type="button" className="link" onClick={onClose}>← 解説動画の一覧へ</button>
      {result?.error ? <p role="alert" className="error-text">{result.error}</p> : <p role="status">解説動画を読み込んでいます…</p>}</div>;
  }
  const item = local ?? detail.item;
  const body = item.draft.body;
  const editable = canEdit(role);
  const reviewer = canReview(role);
  const starts = sceneStarts(body);
  const found = findScene(body, sceneId) ?? findScene(body, body.chapters[0]?.scenes[0]?.id);
  const apply = makeApply(item.draftId);
  const select = (next: string) => {
    setSceneId(next);
    setPosition(starts.get(next) ?? 0);
    window.requestAnimationFrame(() => document.getElementById('pv-scene-editor')?.scrollIntoView({ block: 'nearest' }));
  };
  const ratio = body.settings.width + ' / ' + body.settings.height;

  return <div className="stack pv">
    <section className="panel" aria-labelledby="pv-title">
      <div className="panel-heading">
        <div>
          <button type="button" className="link" onClick={onClose}>← 解説動画の一覧へ</button>
          <h2 id="pv-title">{body.title}</h2>
          <div className="tools"><span className={'badge ' + statusClass(item.status)}>{statusLabel[item.status]}</span>
            <span className="muted">{body.chapters.length} 章 · {sceneCount(body)} 場面 · {clock(totalUs(body))} · 版 {item.draftId}</span></div>
        </div>
        {editable && <div className="tools">
          <button type="button" disabled={busy} onClick={() => void exec(async () => adopt(await redraftPresentation(id, item.draftId)),
            '出典の知識から下書きを作り直しました。')}>出典から下書きを再生成</button>
          <button type="button" className="danger" disabled={busy} onClick={() => {
            if (!window.confirm('「' + body.title + '」を削除しますか？ 版と描画も削除されます。')) return;
            void exec(async () => { await removePresentation(id); onClose(); }, '解説動画を削除しました。');
          }}>削除</button>
        </div>}
      </div>
      {item.status === 'needs_review' && <p className="notice error" role="alert">
        出典の知識または配布同意が変わりました。内容を確認して再承認するか、出典から下書きを再生成してください。公開用の動画は取り下げられています。</p>}
      {editable && <TitleForm key={body.title + body.description} body={body} busy={busy} apply={apply} />}
      {!editable && body.description && <p>{body.description}</p>}
    </section>
    {stale && <div className="notice error" role="alert">
      <span>{stale || '他の人が先に保存しました。'} 最新の下書きを読み込んでからやり直してください。</span>
      <button type="button" className="link" onClick={reloadLatest}>最新を読み込む</button></div>}
    {result?.error && <p role="alert" className="error-text">{result.error}</p>}
    <div className="pv-grid">
      <div className="stack">
        {editable ? <Outline body={body} editable selected={found?.scene.id} onSelect={select} apply={apply} busy={busy}
          material={material} lint={detail.lint} />
          : <ReadOnlyOutline body={body} material={material} />}
        {editable && found && <SceneEditor key={found.scene.id} id={id} item={item} scene={found.scene} startUs={starts.get(found.scene.id) ?? 0}
          ratio={ratio} material={material} apply={apply} exec={exec} busy={busy} lint={detail.lint} />}
      </div>
      <div className="stack">
        {editable && <PreviewPanel id={id} item={item} body={body} ratio={ratio} position={position} setPosition={setPosition}
          starts={starts} />}
        <RenderPanel id={id} item={item} renders={detail.renders} editable={editable} reviewer={reviewer} exec={exec} busy={busy} />
        {editable && <InspectPanel id={id} item={item} body={body} detail={detail} reviewer={reviewer} material={material}
          starts={starts} onSelect={select} exec={exec} busy={busy} adopt={adopt} />}
        {reviewer && <ApprovePanel id={id} item={item} detail={detail} exec={exec} busy={busy} adopt={adopt} />}
        {editable && <RevisionPanel id={id} item={item} revisions={detail.revisions} exec={exec} busy={busy} adopt={adopt}
          material={material} />}
      </div>
    </div>
  </div>;
}

function TitleForm({ body, busy, apply }: { body: PresentationBody; busy: boolean; apply: Apply }) {
  const [title, setTitle] = useState(body.title);
  const [description, setDescription] = useState(body.description);
  const dirty = title !== body.title || description !== body.description;
  return <details>
    <summary>タイトルと説明を編集</summary>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      void apply([{ op: 'setTitle', title: title.trim(), description }], 'タイトルと説明を保存しました。');
    }}>
      <label>タイトル<input value={title} maxLength={160} required onChange={(event) => setTitle(event.target.value)} /></label>
      <label>説明<textarea rows={2} value={description} maxLength={2000} onChange={(event) => setDescription(event.target.value)} /></label>
      <button type="submit" disabled={busy || !dirty || !title.trim()}>保存</button>
    </form>
  </details>;
}
