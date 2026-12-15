import { useState } from 'react';
import type { TeachingNote } from '../../src/contracts.js';
import { canEdit, projectUrl, send, useRemote, type Asset, type Project, type Run } from './client.js';
import { useProjectMaterial } from './presentation-client.js';

export function ProjectForm({ project: current, run, saved }: { project?: Project; run: Run; saved: (id: string) => void }) {
  const [project] = useState(current);
  const [busy, setBusy] = useState(false);
  const legacy = !!(project?.equipment || project?.site || project?.process);
  return <section className="panel subject-form">
    <h2>{project ? '題材を編集' : 'プロジェクトを作成'}</h2>
    <p className="muted">題材だけで始められます。どの項目も後から変更できます。</p>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      if (busy) return;
      const form = new FormData(event.currentTarget);
      const field = (name: string) => String(form.get(name) ?? '').trim();
      const input = { name: field('name'), learners: field('learners'), goal: field('goal'), about: field('about'),
        tags: field('tags').split(/[,、]/).map(tag => tag.trim()).filter(Boolean),
        ...(legacy ? { equipment: field('equipment'), site: field('site'), process: field('process') } : {}) };
      setBusy(true);
      void run(async () => {
        if (!input.name) throw new Error('教えたい題材を入力してください。');
        if (input.tags.length > 20 || input.tags.some(tag => tag.length > 50)) throw new Error('タグは1つ50文字以内で20個まで入力できます。');
        if (project) {
          await send(projectUrl(project.id), 'PUT', { base: project.version, project: input });
          saved(project.id);
        } else saved((await send<Project>('/api/projects', 'POST', input)).id);
      }, project ? '題材を更新しました。' : 'プロジェクトを作成しました。').finally(() => setBusy(false));
    }}>
      {/* biome-ignore lint/a11y/noAutofocus: 作成・編集ボタンで開いたフォームの最初の欄に移動する */}
      <label>何を教えますか？（プロジェクト名・必須）<input autoFocus name="name" maxLength={150} required defaultValue={project?.name}
        placeholder="例　パン生地の発酵の見極め方" /></label>
      <div className="fields">
        <label>誰に教えますか？<input name="learners" maxLength={200} defaultValue={project?.learners} placeholder="例　家で初めてパンを焼く人" /></label>
        <label>何ができるようになってほしいですか？<input name="goal" maxLength={300} defaultValue={project?.goal}
          placeholder="例　膨らみを見て次に進める" /></label>
      </div>
      <details open={legacy || undefined}>
        <summary>タグや補足を追加</summary>
        <div className="stack">
          <label>タグ<input name="tags" defaultValue={project?.tags.join('、')} placeholder="食パン、一次発酵" /></label>
          <label>補足<textarea name="about" rows={2} maxLength={1000} defaultValue={project?.about} placeholder="道具、場所、前提など" /></label>
          {legacy && <div className="fields">
            <label>設備<input name="equipment" maxLength={200} defaultValue={project?.equipment} /></label>
            <label>工場・拠点<input name="site" maxLength={200} defaultValue={project?.site} /></label>
            <label>工程<input name="process" maxLength={200} defaultValue={project?.process} /></label>
          </div>}
        </div>
      </details>
      <button type="submit" className="primary" disabled={busy}>{project ? '変更を保存' : '作成'}</button>
    </form>
  </section>;
}

export function Topic({ project }: { project: Project }) {
  return <>
    {project.learners && <p>学ぶ人　{project.learners}</p>}
    {project.goal && <p>目標　{project.goal}</p>}
    {[project.site, project.equipment, project.process].some(Boolean)
      && <p className="muted">{[project.site, project.equipment, project.process].filter(Boolean).join(' / ')}</p>}
  </>;
}

type Props = { project: Project; assets: Asset[]; run: Run; refresh: () => void };
export function TeachingPoints(props: Props & { assetsVersion: number }) {
  const { project, assets, assetsVersion } = props;
  const material = useProjectMaterial(project.id, true, assetsVersion);
  const editable = canEdit(project.role);
  return <div className={editable ? 'project-columns' : 'stack'}>
    {editable && <Notes {...props} />}
    <section className="panel stack">
      <h2>出典を確認する</h2>
      {material.loading && <p role="status">教えるポイントを読み込んでいます…</p>}
      {material.error && <p role="alert">{material.error}</p>}
      {material.items.map(({ item, assetId, assetName }) =>
        <a key={item.id} className="point-link" href={'#a/' + assetId + '?item=' + item.id}>
          <strong>{item.draft.body.title}</strong>
          <small>{assetName} · {item.draft.body.kind} · {item.status === 'approved' ? '承認済み' : '要確認'}</small>
        </a>)}
      {!material.items.length && !material.loading && <p className="muted">{editable
        ? '素材の発言や映像から、何を見てどう判断したかを記録できます。' : '承認済みの知識はまだありません。'}</p>}
      {editable && assets.map(asset => <a key={asset.id} href={'#a/' + asset.id + '?tab=knowledge'}>{asset.name} の知識レビューへ</a>)}
    </section>
  </div>;
}

const blank = { quote: '', point: '', reason: '', question: '' };
const labels = { quote: '発言・メモ', point: '教えるポイント', reason: '理由や例外', question: '本人への質問' };
const fields = Object.keys(blank) as (keyof typeof blank)[];
function Notes({ project, assets, run, refresh }: Props) {
  const url = projectUrl(project.id) + '/notes';
  const [version, setVersion] = useState(0);
  const notes = useRemote<TeachingNote[]>(url, version);
  const [editing, setEditing] = useState<TeachingNote>();
  const [body, setBody] = useState(blank);
  const [busy, setBusy] = useState(false);
  const [assetId, setAssetId] = useState('');
  const sourceId = assets.find(asset => asset.id === assetId)?.id ?? assets[0]?.id;
  const reset = () => { setBody(blank); setEditing(undefined); };
  const changed = () => { setVersion(v => v + 1); refresh(); };
  return <section className="stack">
    <form className="panel stack" onSubmit={event => {
      event.preventDefault();
      if (busy) return;
      setBusy(true);
      void run(async () => {
        await send(url + (editing ? '/' + editing.id : ''), editing ? 'PUT' : 'POST', { ...body, base: editing?.revision ?? null });
        reset();
        changed();
      }, 'メモを保存しました。').finally(() => setBusy(false));
    }}>
      <h2>{editing ? 'メモを編集' : '教えるポイントをメモする'}</h2>
      <p className="muted">一つの欄だけでも保存できます。メモは下書きとして残り、教材には入りません。</p>
      {fields.map(key => <label key={key}>{labels[key]}<textarea rows={2} value={body[key]} disabled={busy}
        maxLength={key === 'question' ? 500 : key === 'point' ? 4000 : 2000}
        onChange={event => setBody({ ...body, [key]: event.target.value })} /></label>)}
      <div className="tools">
        <button type="submit" className="primary" disabled={busy || !Object.values(body).some(text => text.trim())}>メモを保存</button>
        {editing && <button type="button" disabled={busy} onClick={reset}>キャンセル</button>}
      </div>
    </form>
    {notes?.error && <p role="alert">{notes.error}</p>}
    {assets.length > 0 && !!notes?.value?.length && <label>メモの出典を探す素材
      <select value={sourceId} onChange={event => setAssetId(event.target.value)}>
        {assets.map(asset => <option value={asset.id} key={asset.id}>{asset.name}</option>)}
      </select></label>}
    {notes?.value?.map(note => <article key={note.id} className="panel stack">
      {fields.map(key => note[key] && <div key={key}><small>{labels[key]}</small><p className="note-text">{note[key]}</p></div>)}
      <div className="tools">
        {sourceId && <a className="button" href={'#a/' + sourceId + '?note=' + note.id}>出典を付けて下書きにする</a>}
        <button type="button" disabled={busy} onClick={() => {
          if (Object.values(body).some(Boolean) && !window.confirm('入力途中のメモを破棄して開きますか？')) return;
          setEditing(note);
          setBody({ quote: note.quote, point: note.point, reason: note.reason, question: note.question });
          window.scrollTo(0, 0);
        }}>編集</button>
        <button type="button" className="danger" disabled={busy} onClick={() => {
          if (!window.confirm('このメモを削除しますか？')) return;
          void run(async () => {
            await send(url + '/' + note.id + '?revision=' + note.revision, 'DELETE');
            if (editing?.id === note.id) reset();
            changed();
          }, 'メモを削除しました。');
        }}>削除</button>
      </div>
    </article>)}
  </section>;
}
