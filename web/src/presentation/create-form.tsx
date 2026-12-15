import { useState } from 'react';
import type { Project, Run } from '../client.js';
import { createPresentation, type Material } from '../presentation-client.js';

export function CreateForm({ projectId, material, run, onCreated, topic }: {
  topic?: Project; projectId: string; material: Material; run: Run; onCreated: (id: string) => void;
}) {
  const [title, setTitle] = useState(topic?.name ?? '');
  const [description, setDescription] = useState([topic?.learners && '学ぶ人　' + topic.learners,
    topic?.goal && '目標　' + topic.goal].filter(Boolean).join('\n'));
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const approved = material.items.filter((entry) => entry.item.publishedId !== null);
  const byId = new Map(approved.map((entry) => [entry.item.id, entry]));
  const assets = [...new Set(approved.map((entry) => entry.assetName))];
  const toggle = (id: string) => setPicked((list) => list.includes(id) ? list.filter((value) => value !== id) : [...list, id]);
  const move = (id: string, delta: number) => setPicked((list) => {
    const at = list.indexOf(id);
    const to = at + delta;
    if (at < 0 || to < 0 || to >= list.length) return list;
    const next = [...list];
    [next[at], next[to]] = [next[to], next[at]];
    return next;
  });
  return <section className="panel" aria-labelledby="pv-create-heading">
    <h2 id="pv-create-heading">解説動画を作成</h2>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      if (busy || !picked.length) return;
      setBusy(true);
      void run(async () => {
        const created = await createPresentation(projectId, {
          title: title.trim(), ...(description.trim() ? { description: description.trim() } : {}), itemIds: picked,
        });
        setTitle(''); setDescription(''); setPicked([]);
        onCreated(created.id);
      }, '解説動画の下書きを作成しました。').finally(() => setBusy(false));
    }}>
      <label>タイトル<input value={title} maxLength={160} required onChange={(event) => setTitle(event.target.value)} /></label>
      <label>説明（任意）<textarea rows={2} value={description} maxLength={2000} onChange={(event) => setDescription(event.target.value)} /></label>
      <fieldset className="pv-fieldset">
        <legend>含める知識（承認済みのみ）</legend>
        {material.loading && <p role="status">知識を読み込んでいます…</p>}
        {material.error && <p role="alert" className="error-text">{material.error}</p>}
        {!material.loading && !approved.length && <p className="muted">承認済みの知識がありません。知識レビューで承認してください。</p>}
        {assets.map((name) => <div key={name} className="pv-pick-group">
          <h3>{name}</h3>
          {approved.filter((entry) => entry.assetName === name).map(({ item }) => <label className="check" key={item.id}>
            <input type="checkbox" checked={picked.includes(item.id)} onChange={() => toggle(item.id)} />
            <span>{item.draft.body.title}<small> · {item.draft.body.kind}</small></span></label>)}
        </div>)}
      </fieldset>
      {picked.length > 0 && <div>
        <h3 id="pv-order-heading">場面の並び順</h3>
        <ol className="pv-order" aria-labelledby="pv-order-heading">
          {picked.map((id, index) => <li key={id}><span>{byId.get(id)?.item.draft.body.title ?? id}</span>
            <span className="tools">
              <button type="button" disabled={index === 0} onClick={() => move(id, -1)} aria-label={'「' + (byId.get(id)?.item.draft.body.title ?? id) + '」を上へ'}>上へ</button>
              <button type="button" disabled={index === picked.length - 1} onClick={() => move(id, 1)} aria-label={'「' + (byId.get(id)?.item.draft.body.title ?? id) + '」を下へ'}>下へ</button>
              <button type="button" className="link" onClick={() => toggle(id)} aria-label={'「' + (byId.get(id)?.item.draft.body.title ?? id) + '」を外す'}>外す</button>
            </span></li>)}
        </ol>
      </div>}
      <button type="submit" className="primary" disabled={busy || !picked.length || !title.trim()}>{busy ? '作成中…' : '下書きを作成'}</button>
    </form>
  </section>;
}
