import { useEffect, useId, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { kinds } from '../../src/contracts.js';
import { maxSceneUs, minSceneUs, overlayKinds, transitions } from '../../src/presentation/contracts.js';
import {
  canEdit, canReview, clock, dateLabel, evidenceUrl, RequestError, useRemote, type Role, type Run,
} from './client.js';
import { EvidenceMedia } from './evidence-review.js';
import {
  applyOps, approvePresentation, blankScene, createPresentation, createRender, fetchRevision, findScene, maskCheckTimes, newId,
  normalizeRect, presentationsUrl, presentationUrl, recordCheck, redraftPresentation, removePresentation, rectAt, renderAction, renderStatus, renderUrl,
  rewriteNarration, sceneCount, savePresentation, sceneStarts, secondsOf, stillUrl, toUs, totalUs, upsertKeyframe, useProjectMaterial,
  visualSummary,
  type Caption, type Chapter, type LintIssue, type Material, type Overlay, type PresentationBody, type PresentationDetail,
  type PresentationItem, type PresentationOp, type PresentationRevision, type Rect, type RenderJob, type RenderQuality,
  type RewriteResult, type Scene, type Visual,
} from './presentation-client.js';
import './presentation.css';

const statusLabel = { draft: '下書き', approved: '承認済み', needs_review: '要再確認' } as const;
const statusClass = (status: PresentationItem['status']) => status === 'approved' ? 'good' : status === 'needs_review' ? 'warn' : '';
const renderStateLabel: Record<RenderJob['state'], string> = {
  queued: '待機中', running: '描画中', succeeded: '完了', failed: '失敗', cancelled: 'キャンセル済み',
};
const overlayLabel: Record<(typeof overlayKinds)[number], string> = {
  box: '枠', arrow: '矢印', callout: '吹き出し', mask: '塗りつぶし', blur: 'ぼかし',
};
const transitionLabel: Record<(typeof transitions)[number], string> = { cut: 'カット', fade: 'フェード', slide: 'スライド' };
const visualLabel: Record<Visual['kind'], string> = { clip: '動画クリップ', still: '静止画（証拠）', slide: 'スライド', title: 'タイトル' };
const qualityLabel: Record<RenderQuality, string> = { draft: '低（確認用）', standard: '標準', high: '高' };
const checkLabel = { people: '人物の映り込みを確認した', mask: 'マスク・ぼかしを確認した' } as const;

/** exec: 版を変える操作・時間のかかる操作を1つずつ実行する（実行中は他の操作を止める）。 */
type Exec = <T>(task: () => Promise<T>, done?: string) => Promise<T | undefined>;
type Apply = (ops: PresentationOp[], done: string) => Promise<PresentationItem | undefined>;
const percent = (value: number) => String(Math.round(value * 1000) / 10);
const problemLines = (message: string) => message.split(/\n|；|;/u).map((line) => line.trim()).filter(Boolean);

// ---------------------------------------------------------------------------

/** プロジェクト画面のタブとして差し込む、解説動画の一覧・作成・レビュー。 */
export function PresentationsPanel({ projectId, role, run }: { projectId: string; role: Role; run: Run }) {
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
    {editable && <CreateForm projectId={projectId} material={material} run={run}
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

function CreateForm({ projectId, material, run, onCreated }: {
  projectId: string; material: Material; run: Run; onCreated: (id: string) => void;
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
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
      <button className="primary" disabled={busy || !picked.length || !title.trim()}>{busy ? '作成中…' : '下書きを作成'}</button>
    </form>
  </section>;
}

// ---------------------------------------------------------------------------
// レビュー画面

function PresentationEditor({ id, role, run, material, onClose }: {
  id: string; role: Role; run: Run; material: Material; onClose: () => void;
}) {
  const [version, setVersion] = useState(0);
  const result = useRemote<PresentationDetail>(presentationUrl(id), version);
  const detail = result?.value;
  const [local, setLocal] = useState<PresentationItem>();
  const [sceneId, setSceneId] = useState<string>();
  const [stale, setStale] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [position, setPosition] = useState(0);
  const reload = () => setVersion((value) => value + 1);
  useEffect(() => { setLocal(undefined); }, [detail]);

  const exec: Exec = (task, done) => {
    if (busy) return Promise.resolve(undefined);
    setBusy(true);
    return run(async () => {
      try { return await task(); } catch (error) {
        if (error instanceof RequestError && error.status === 409) setStale(error.message);
        throw error;
      }
    }, done).finally(() => setBusy(false));
  };

  if (!detail) {
    return <div className="stack pv"><button className="link" onClick={onClose}>← 解説動画の一覧へ</button>
      {result?.error ? <p role="alert" className="error-text">{result.error}</p> : <p role="status">解説動画を読み込んでいます…</p>}</div>;
  }
  const item = local ?? detail.item;
  const body = item.draft.body;
  const editable = canEdit(role);
  const reviewer = canReview(role);
  const starts = sceneStarts(body);
  const found = findScene(body, sceneId) ?? findScene(body, body.chapters[0]?.scenes[0]?.id);
  const adopt = (next: PresentationItem) => { setLocal(next); setStale(undefined); reload(); };
  const apply: Apply = (ops, done) => exec(async () => {
    const next = await applyOps(id, item.draftId, ops);
    adopt(next);
    return next;
  }, done);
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
          <button className="link" onClick={onClose}>← 解説動画の一覧へ</button>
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
      <button className="link" onClick={() => { setStale(undefined); setLocal(undefined); reload(); }}>最新を読み込む</button></div>}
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
      <button disabled={busy || !dirty || !title.trim()}>保存</button>
    </form>
  </details>;
}

// ---------------------------------------------------------------------------
// 章・場面の一覧

function issueCount(lint: LintIssue[], sceneId: string) {
  const issues = lint.filter((entry) => entry.sceneId === sceneId);
  return { errors: issues.filter((entry) => entry.level === 'error').length, warnings: issues.filter((entry) => entry.level === 'warning').length };
}

function Outline({ body, editable, selected, onSelect, apply, busy, material, lint }: {
  body: PresentationBody; editable: boolean; selected?: string; onSelect: (id: string) => void; apply: Apply; busy: boolean;
  material: Material; lint: LintIssue[];
}) {
  const chapters = body.chapters;
  const moveScene = (sceneId: string, from: number, delta: -1 | 1) => {
    const chapter = chapters[from];
    const at = chapter.scenes.findIndex((scene) => scene.id === sceneId);
    if (delta < 0 && at > 0) return apply([{ op: 'moveScene', sceneId, chapterId: chapter.id, index: at - 1 }], '場面を並べ替えました。');
    if (delta > 0 && at < chapter.scenes.length - 1) return apply([{ op: 'moveScene', sceneId, chapterId: chapter.id, index: at + 1 }], '場面を並べ替えました。');
    const target = chapters[from + delta];
    if (!target) return undefined;
    return apply([{ op: 'moveScene', sceneId, chapterId: target.id, index: delta < 0 ? target.scenes.length : 0 }], '場面を隣の章へ移しました。');
  };
  return <section className="panel" aria-labelledby="pv-outline-heading">
    <div className="panel-heading"><h2 id="pv-outline-heading">章と場面</h2>
      {editable && <button type="button" disabled={busy || chapters.length >= 60} onClick={() => void apply([{
        op: 'insertChapter', index: chapters.length,
        chapter: { id: newId('ch'), title: '新しい章', scenes: [blankScene({ kind: 'slide', heading: '新しい場面', bullets: [] })] },
      }], '章を追加しました。')}>章を追加</button>}</div>
    {chapters.map((chapter, ci) => <div className="pv-chapter" key={chapter.id}>
      <div className="pv-chapter-head">
        {editable ? <input aria-label={'章 ' + (ci + 1) + ' のタイトル'} defaultValue={chapter.title} key={chapter.id + chapter.title}
          maxLength={120} disabled={busy} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }}
          onBlur={(event) => {
            const value = event.target.value.trim();
            if (value && value !== chapter.title) void apply([{ op: 'setChapter', chapterId: chapter.id, title: value }], '章のタイトルを保存しました。');
            else event.target.value = chapter.title;
          }} /> : <h3>{chapter.title}</h3>}
        {editable && <span className="tools">
          <button type="button" disabled={busy || ci === 0} aria-label={'章「' + chapter.title + '」を上へ'}
            onClick={() => void apply([{ op: 'moveChapter', chapterId: chapter.id, index: ci - 1 }], '章を並べ替えました。')}>上へ</button>
          <button type="button" disabled={busy || ci === chapters.length - 1} aria-label={'章「' + chapter.title + '」を下へ'}
            onClick={() => void apply([{ op: 'moveChapter', chapterId: chapter.id, index: ci + 1 }], '章を並べ替えました。')}>下へ</button>
          <button type="button" className="danger" disabled={busy || chapters.length <= 1} aria-label={'章「' + chapter.title + '」を削除'}
            onClick={() => void apply([{ op: 'removeChapter', chapterId: chapter.id }], '章を削除しました。')}>削除</button>
        </span>}
      </div>
      <ol className="pv-scenes">
        {chapter.scenes.map((scene, si) => {
          const count = issueCount(lint, scene.id);
          const label = visualSummary(scene.visual, material.evidence);
          return <li key={scene.id} className={scene.id === selected ? 'chosen' : ''}>
            <button type="button" className="pv-scene-button" aria-pressed={scene.id === selected} onClick={() => onSelect(scene.id)}>
              <span><strong>{si + 1}. {label}</strong>
                <small>{scene.role} · {secondsOf(scene.durationUs)} 秒 · {transitionLabel[scene.transition]}</small></span>
              <span className="tools">
                {count.errors > 0 && <span className="badge warn">エラー {count.errors}</span>}
                {count.warnings > 0 && <span className="badge">警告 {count.warnings}</span>}
              </span>
            </button>
            {editable && <span className="tools">
              <button type="button" disabled={busy || (ci === 0 && si === 0) || (si === 0 && chapters[ci].scenes.length === 1)}
                aria-label={'場面 ' + (si + 1) + ' を上へ'} onClick={() => void moveScene(scene.id, ci, -1)}>上へ</button>
              <button type="button" disabled={busy || (ci === chapters.length - 1 && si === chapter.scenes.length - 1)
                || (si === chapter.scenes.length - 1 && chapter.scenes.length === 1)}
                aria-label={'場面 ' + (si + 1) + ' を下へ'} onClick={() => void moveScene(scene.id, ci, 1)}>下へ</button>
              <button type="button" className="danger" disabled={busy || chapter.scenes.length <= 1}
                aria-label={'場面 ' + (si + 1) + ' を削除'}
                onClick={() => void apply([{ op: 'removeScene', sceneId: scene.id }], '場面を削除しました。')}>削除</button>
            </span>}
          </li>;
        })}
      </ol>
      {editable && <AddScene chapter={chapter} material={material} busy={busy} apply={apply} onAdded={onSelect} />}
    </div>)}
  </section>;
}

function AddScene({ chapter, material, busy, apply, onAdded }: {
  chapter: Chapter; material: Material; busy: boolean; apply: Apply; onAdded: (id: string) => void;
}) {
  const [kind, setKind] = useState<Visual['kind']>('slide');
  const images = [...material.evidence.values()].filter((entry) => entry.evidence.kind === 'image');
  const [evidenceId, setEvidenceId] = useState('');
  const chosen = evidenceId || images[0]?.evidence.id || '';
  const options: Visual['kind'][] = ['slide', 'title', 'still'];
  return <form className="pv-add" onSubmit={(event) => {
    event.preventDefault();
    const visual: Visual = kind === 'slide' ? { kind, heading: '新しい場面', bullets: [] }
      : kind === 'title' ? { kind, title: '新しい場面', subtitle: '' } : { kind: 'still', evidenceId: chosen };
    const scene = blankScene(visual);
    void apply([{ op: 'insertScene', chapterId: chapter.id, index: chapter.scenes.length, scene }], '場面を追加しました。')
      .then((next) => { if (next) onAdded(scene.id); });
  }}>
    <label>追加する場面の種類
      <select value={kind} onChange={(event) => setKind(event.target.value as Visual['kind'])}>
        {options.map((name) => <option key={name} value={name} disabled={name === 'still' && !images.length}>{visualLabel[name]}</option>)}
      </select></label>
    {kind === 'still' && <label>証拠の画像
      <select value={chosen} onChange={(event) => setEvidenceId(event.target.value)}>
        {images.map(({ evidence, assetName }) => <option key={evidence.id} value={evidence.id}>
          {assetName} {clock(evidence.startUs)} {evidence.reason.slice(0, 24)}</option>)}</select></label>}
    <button disabled={busy || chapter.scenes.length >= 40 || (kind === 'still' && !chosen)}>「{chapter.title}」に場面を追加</button>
  </form>;
}

function ReadOnlyOutline({ body, material }: { body: PresentationBody; material: Material }) {
  return <section className="panel" aria-labelledby="pv-ro-heading">
    <h2 id="pv-ro-heading">内容</h2>
    {body.description && <p>{body.description}</p>}
    {body.chapters.map((chapter) => <div className="pv-chapter" key={chapter.id}>
      <h3>{chapter.title}</h3>
      <ol className="pv-scenes">{chapter.scenes.map((scene) => <li key={scene.id}>
        <strong>{visualSummary(scene.visual, material.evidence)}</strong>
        <small>{scene.role} · {secondsOf(scene.durationUs)} 秒</small>
        {scene.narration?.kind === 'tts' && <p className="muted">{scene.narration.text}</p>}
        {scene.narration?.kind === 'original' && <p className="muted">（原音）</p>}
      </li>)}</ol>
    </div>)}
  </section>;
}

// ---------------------------------------------------------------------------
// 静止画（プレビュー）

function StillView({ id, atUs, revision, ratio, label, children }: {
  id: string; atUs: number; revision?: string; ratio: string; label: string; children?: ReactNode;
}) {
  // 連打でリクエストが増えないよう、時刻が止まってから取得する。
  const [shown, setShown] = useState(Math.round(atUs));
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  useEffect(() => {
    const timer = window.setTimeout(() => setShown(Math.round(atUs)), 350);
    return () => window.clearTimeout(timer);
  }, [atUs]);
  const src = stillUrl(id, shown, revision);
  useEffect(() => { setState('loading'); }, [src]);
  return <div className="pv-still" style={{ aspectRatio: ratio }}>
    <img src={src} alt={label} onLoad={() => setState('ready')} onError={() => setState('error')} draggable={false} />
    {children}
    {state === 'loading' && <span className="pv-still-note" role="status">読み込み中…</span>}
    {state === 'error' && <span className="pv-still-note error" role="alert">静止画を取得できませんでした。</span>}
  </div>;
}

function PreviewPanel({ id, item, body, ratio, position, setPosition, starts }: {
  id: string; item: PresentationItem; body: PresentationBody; ratio: string; position: number; setPosition: (us: number) => void;
  starts: Map<string, number>;
}) {
  const total = totalUs(body);
  const sliderId = useId();
  const at = Math.min(position, Math.max(0, total - 1));
  const current = [...starts.entries()].filter(([, start]) => start <= at).pop()?.[0];
  const where = findScene(body, current);
  return <section className="panel" aria-labelledby={sliderId + '-h'}>
    <div className="panel-heading"><h2 id={sliderId + '-h'}>プレビュー</h2><span className="mono">{clock(at, true)} / {clock(total)}</span></div>
    <StillView id={id} atUs={at} revision={item.draftId} ratio={ratio} label={'動画の ' + clock(at, true) + ' の静止画'} />
    <label>時刻<input type="range" min={0} max={Math.max(0, total - 1)} step={100_000} value={at}
      aria-valuetext={clock(at, true) + (where ? '、' + where.chapter.title : '')}
      onChange={(event) => setPosition(Number(event.target.value))} /></label>
    <p className="muted" aria-live="polite">{where ? '章「' + where.chapter.title + '」の場面 ' + (where.sceneIndex + 1) : ''}</p>
    <p className="muted">レビュー用の透かし付きです。同意のない人物は置き換えて表示します。</p>
  </section>;
}

// ---------------------------------------------------------------------------
// 場面の編集

function SceneEditor({ id, item, scene, startUs, ratio, material, apply, exec, busy, lint }: {
  id: string; item: PresentationItem; scene: Scene; startUs: number; ratio: string; material: Material; apply: Apply; exec: Exec;
  busy: boolean; lint: LintIssue[];
}) {
  const sceneLint = lint.filter((entry) => entry.sceneId === scene.id);
  return <section className="panel pv-scene-editor" id="pv-scene-editor" aria-labelledby="pv-scene-heading">
    <h2 id="pv-scene-heading" tabIndex={-1}>場面の編集</h2>
    {sceneLint.length > 0 && <ul className="pv-issues" aria-label="この場面の検査結果">
      {sceneLint.map((issue, index) => <li key={index}><span className={'badge ' + (issue.level === 'error' ? 'warn' : '')}>
        {issue.level === 'error' ? 'エラー' : '警告'}</span> {issue.message}</li>)}</ul>}
    <SettingsSection key={'s' + scene.id + JSON.stringify([scene.role, scene.durationUs, scene.transition, scene.visual, scene.glossary])}
      scene={scene} material={material} busy={busy} apply={apply} />
    <CaptionsSection key={'c' + scene.id + JSON.stringify(scene.captions)} scene={scene} busy={busy} apply={apply} lint={sceneLint} />
    <NarrationSection key={'n' + scene.id + JSON.stringify(scene.narration)} id={id} scene={scene} material={material} busy={busy}
      apply={apply} exec={exec} />
    <OverlaySection id={id} revision={item.draftId} scene={scene} startUs={startUs} ratio={ratio} busy={busy} apply={apply} />
    {scene.pip && <p className="muted">ワイプ: 参加者 {scene.pip.participantId} の映像を使っています（顔の配布同意が必要です）。</p>}
  </section>;
}

function sameJson(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function SettingsSection({ scene, material, busy, apply }: { scene: Scene; material: Material; busy: boolean; apply: Apply }) {
  const [role, setRole] = useState(scene.role);
  const [duration, setDuration] = useState(String(secondsOf(scene.durationUs)));
  const [transition, setTransition] = useState(scene.transition);
  const [visual, setVisual] = useState<Visual>(scene.visual);
  const [glossary, setGlossary] = useState(scene.glossary);
  const [bulletText, setBulletText] = useState(scene.visual.kind === 'slide' ? scene.visual.bullets.join('\n') : '');
  const durationUs = toUs(Number(duration));
  const entry = visual.kind === 'clip' || visual.kind === 'still' ? material.evidence.get(visual.evidenceId)?.evidence : undefined;
  const videos = [...material.evidence.values()].filter((value) => value.evidence.kind === 'video');
  const images = [...material.evidence.values()].filter((value) => value.evidence.kind === 'image');

  const errors: string[] = [];
  if (!Number.isFinite(durationUs) || durationUs < minSceneUs || durationUs > maxSceneUs) {
    errors.push('尺は ' + minSceneUs / 1e6 + ' 秒以上 ' + maxSceneUs / 1e6 + ' 秒以下で指定してください。');
  }
  if (visual.kind === 'clip') {
    if (visual.outUs <= visual.inUs) errors.push('クリップの終了は開始より後にしてください。');
    if (entry && (visual.inUs < entry.startUs || (entry.endUs !== null && visual.outUs > entry.endUs))) {
      errors.push('クリップの範囲は、証拠の区間（' + clock(entry.startUs, true) + ' – ' + (entry.endUs !== null ? clock(entry.endUs, true) : '') + '）に収めてください。');
    }
  }
  if (visual.kind === 'slide' && (!visual.heading.trim() || visual.bullets.length > 6)) errors.push('見出しを入力し、箇条書きは6件以内にしてください。');
  if (visual.kind === 'title' && !visual.title.trim()) errors.push('タイトルを入力してください。');
  if ((visual.kind === 'clip' || visual.kind === 'still') && !visual.evidenceId) errors.push('証拠を選んでください。');
  if (glossary.some((row) => !row.term.trim() || !row.note.trim())) errors.push('用語の注記は、用語と説明の両方を入力してください。');

  const dirty = !sameJson([role, durationUs, transition, visual, glossary], [scene.role, scene.durationUs, scene.transition, scene.visual, scene.glossary]);
  function changeKind(kind: Visual['kind']) {
    if (kind === visual.kind) return;
    if (kind === 'clip') {
      const first = videos[0]?.evidence;
      if (!first) return;
      setVisual({ kind, evidenceId: first.id, inUs: first.startUs, outUs: first.endUs ?? first.startUs + scene.durationUs, rate: 1 });
    } else if (kind === 'still') {
      const first = images[0]?.evidence;
      if (first) setVisual({ kind, evidenceId: first.id });
    } else if (kind === 'slide') { setBulletText(''); setVisual({ kind, heading: '見出し', bullets: [] }); }
    else setVisual({ kind, title: 'タイトル', subtitle: '' });
  }
  return <form className="stack pv-section" aria-label="場面の設定" onSubmit={(event) => {
    event.preventDefault();
    if (errors.length) return;
    void apply([{ op: 'patchScene', sceneId: scene.id, patch: {
      role, durationUs, transition, visual, glossary: glossary.map((row) => ({ term: row.term.trim(), note: row.note.trim() })),
    } }], '場面の設定を保存しました。');
  }}>
    <h3>映像と尺</h3>
    <div className="fields">
      <label>知識の種類<select value={role} onChange={(event) => setRole(event.target.value as Scene['role'])}>
        {kinds.map((name) => <option key={name}>{name}</option>)}</select></label>
      <label>尺（秒）<input type="number" min={minSceneUs / 1e6} max={maxSceneUs / 1e6} step="0.1" value={duration}
        onChange={(event) => setDuration(event.target.value)} /></label>
      <label>場面の始まり方<select value={transition} onChange={(event) => setTransition(event.target.value as Scene['transition'])}>
        {transitions.map((name) => <option key={name} value={name}>{transitionLabel[name]}</option>)}</select></label>
      <label>映像の種類<select value={visual.kind} onChange={(event) => changeKind(event.target.value as Visual['kind'])}>
        {(Object.keys(visualLabel) as Visual['kind'][]).map((name) => <option key={name} value={name}
          disabled={name !== visual.kind && ((name === 'clip' && !videos.length) || (name === 'still' && !images.length))}>
          {visualLabel[name]}</option>)}</select></label>
    </div>
    {(visual.kind === 'clip' || visual.kind === 'still') && <>
      <label>{visual.kind === 'clip' ? '動画の証拠' : '画像の証拠'}
        <select value={visual.evidenceId} onChange={(event) => {
          const next = material.evidence.get(event.target.value)?.evidence;
          if (visual.kind === 'clip' && next) setVisual({ ...visual, evidenceId: next.id, inUs: next.startUs, outUs: next.endUs ?? next.startUs + scene.durationUs });
          else setVisual({ ...visual, evidenceId: event.target.value });
        }}>
          {!entry && <option value={visual.evidenceId}>（不明な証拠 {visual.evidenceId}）</option>}
          {(visual.kind === 'clip' ? videos : images).map(({ evidence, assetName }) => <option key={evidence.id} value={evidence.id}>
            {assetName} {clock(evidence.startUs)}{evidence.endUs !== null ? '–' + clock(evidence.endUs) : ''} {evidence.reason.slice(0, 24)}</option>)}
        </select></label>
      {entry && <div className="pv-evidence"><EvidenceMedia entry={entry} /></div>}
      {visual.kind === 'clip' && <>
        <div className="fields">
          <label>開始（原本の秒）<input type="number" min="0" step="0.01" value={secondsOf(visual.inUs)}
            onChange={(event) => setVisual({ ...visual, inUs: toUs(Number(event.target.value)) })} /></label>
          <label>終了（原本の秒）<input type="number" min="0" step="0.01" value={secondsOf(visual.outUs)}
            onChange={(event) => setVisual({ ...visual, outUs: toUs(Number(event.target.value)) })} /></label>
          <label>再生速度<input type="number" min="0.25" max="4" step="0.25" value={visual.rate}
            onChange={(event) => setVisual({ ...visual, rate: Number(event.target.value) })} /></label>
        </div>
        <div className="tools">
          <small>クリップの長さ: {secondsOf((visual.outUs - visual.inUs) / visual.rate)} 秒</small>
          <button type="button" onClick={() => setDuration(String(Math.max(1, secondsOf((visual.outUs - visual.inUs) / visual.rate))))}>
            尺をクリップに合わせる</button>
        </div>
      </>}
    </>}
    {visual.kind === 'slide' && <>
      <label>見出し<input value={visual.heading} maxLength={120} onChange={(event) => setVisual({ ...visual, heading: event.target.value })} /></label>
      <label>箇条書き（1行に1件、6件まで）<textarea rows={4} value={bulletText} onChange={(event) => {
        setBulletText(event.target.value);
        setVisual({ ...visual, bullets: event.target.value.split('\n').map((line) => line.trim().slice(0, 200)).filter(Boolean) });
      }} /></label>
    </>}
    {visual.kind === 'title' && <div className="fields">
      <label>タイトル<input value={visual.title} maxLength={120} onChange={(event) => setVisual({ ...visual, title: event.target.value })} /></label>
      <label>サブタイトル<input value={visual.subtitle} maxLength={200} onChange={(event) => setVisual({ ...visual, subtitle: event.target.value })} /></label>
    </div>}
    <fieldset className="pv-fieldset">
      <legend>用語の注記（5件まで）</legend>
      {glossary.map((row, index) => <div className="pv-gloss" key={index}>
        <label>用語<input value={row.term} maxLength={150} onChange={(event) =>
          setGlossary(glossary.map((value, at) => at === index ? { ...value, term: event.target.value } : value))} /></label>
        <label>説明<input value={row.note} maxLength={200} onChange={(event) =>
          setGlossary(glossary.map((value, at) => at === index ? { ...value, note: event.target.value } : value))} /></label>
        <button type="button" className="link" onClick={() => setGlossary(glossary.filter((_, at) => at !== index))}
          aria-label={'用語の注記 ' + (index + 1) + ' を削除'}>削除</button>
      </div>)}
      <button type="button" disabled={glossary.length >= 5} onClick={() => setGlossary([...glossary, { term: '', note: '' }])}>用語の注記を追加</button>
    </fieldset>
    {errors.length > 0 && <ul className="error-text" role="alert">{errors.map((message) => <li key={message}>{message}</li>)}</ul>}
    <div className="tools"><button className="primary" disabled={busy || !dirty || errors.length > 0}>場面の設定を保存</button></div>
  </form>;
}

function CaptionsSection({ scene, busy, apply, lint }: { scene: Scene; busy: boolean; apply: Apply; lint: LintIssue[] }) {
  const [added, setAdded] = useState<Caption>();
  const rows = [...scene.captions].sort((a, b) => a.startUs - b.startUs);
  const save = (caption: Caption) => apply([{ op: 'setCaption', sceneId: scene.id, caption }], '字幕を保存しました。')
    .then((next) => { if (next) setAdded(undefined); });
  return <section className="stack pv-section" aria-labelledby={'cap-' + scene.id}>
    <div className="panel-heading"><h3 id={'cap-' + scene.id}>字幕</h3>
      <button type="button" disabled={busy || !!added || scene.captions.length >= 40} onClick={() => setAdded({
        id: newId('cp'), startUs: 0, endUs: Math.min(scene.durationUs, 3_000_000), text: '',
      })}>字幕を追加</button></div>
    {!rows.length && !added && <p className="muted">字幕はありません。</p>}
    {rows.map((caption) => <CaptionRow key={caption.id + JSON.stringify(caption)} caption={caption} duration={scene.durationUs}
      busy={busy} issues={lint.filter((entry) => entry.captionId === caption.id)} onSave={save}
      onRemove={() => void apply([{ op: 'removeCaption', sceneId: scene.id, captionId: caption.id }], '字幕を削除しました。')} />)}
    {added && <CaptionRow caption={added} duration={scene.durationUs} busy={busy} issues={[]} onSave={save} onCancel={() => setAdded(undefined)} />}
  </section>;
}

function CaptionRow({ caption, duration, busy, issues, onSave, onRemove, onCancel }: {
  caption: Caption; duration: number; busy: boolean; issues: LintIssue[]; onSave: (caption: Caption) => void;
  onRemove?: () => void; onCancel?: () => void;
}) {
  const [start, setStart] = useState(String(secondsOf(caption.startUs)));
  const [end, setEnd] = useState(String(secondsOf(caption.endUs)));
  const [text, setText] = useState(caption.text);
  const startUs = toUs(Number(start));
  const endUs = toUs(Number(end));
  const valid = text.trim().length > 0 && text.length <= 120 && startUs >= 0 && endUs > startUs && endUs <= duration;
  const dirty = text !== caption.text || startUs !== caption.startUs || endUs !== caption.endUs;
  const speed = endUs > startUs ? text.length / ((endUs - startUs) / 1e6) : 0;
  return <form className="pv-caption" onSubmit={(event) => {
    event.preventDefault();
    if (valid) onSave({ id: caption.id, startUs, endUs, text: text.trim() });
  }}>
    <div className="fields">
      <label>開始（秒）<input type="number" min="0" step="0.1" value={start} onChange={(event) => setStart(event.target.value)} /></label>
      <label>終了（秒）<input type="number" min="0" step="0.1" max={duration / 1e6} value={end} onChange={(event) => setEnd(event.target.value)} /></label>
    </div>
    <label>字幕の文<textarea rows={2} maxLength={120} value={text} onChange={(event) => setText(event.target.value)} /></label>
    <div className="tools">
      <small className={speed > 5 ? 'error-text' : ''}>{text.length}/120 文字 · {speed.toFixed(1)} 文字/秒{speed > 5 ? '（読みにくい速さです）' : ''}</small>
      <button className="primary" disabled={busy || !valid || !dirty}>保存</button>
      {onRemove && <button type="button" className="danger" disabled={busy} onClick={onRemove}>削除</button>}
      {onCancel && <button type="button" onClick={onCancel}>やめる</button>}
    </div>
    {!valid && dirty && <p className="error-text" role="alert">文を入力し、開始 &lt; 終了 ≦ 場面の尺（{duration / 1e6} 秒）にしてください。</p>}
    {issues.map((issue, index) => <p key={index} className={issue.level === 'error' ? 'error-text' : 'muted'}>{issue.message}</p>)}
  </form>;
}

function NarrationSection({ id, scene, material, busy, apply, exec }: {
  id: string; scene: Scene; material: Material; busy: boolean; apply: Apply; exec: Exec;
}) {
  const saved = scene.narration;
  const sourceItem = scene.source.itemId ? material.items.find((entry) => entry.item.id === scene.source.itemId) : undefined;
  const claim = sourceItem && scene.source.claimIndex !== null ? sourceItem.item.draft.body.claims[scene.source.claimIndex] : undefined;
  const originalSource = saved?.kind === 'original' ? { assetId: saved.assetId, segmentIds: saved.segmentIds }
    : sourceItem && claim?.segmentIds.length ? { assetId: sourceItem.assetId, segmentIds: claim.segmentIds } : undefined;
  const [mode, setMode] = useState<'none' | 'original' | 'tts'>(saved?.kind ?? 'none');
  const [text, setText] = useState(saved?.kind === 'tts' ? saved.text : claim?.text.slice(0, 1500) ?? '');
  const [origin, setOrigin] = useState<'claim' | 'edited' | 'model'>(saved?.kind === 'tts' ? saved.origin : 'claim');
  const [candidate, setCandidate] = useState<RewriteResult>();
  const next = mode === 'none' ? null : mode === 'original' ? (originalSource ? { kind: 'original' as const, ...originalSource } : null)
    : { kind: 'tts' as const, text: text.trim(), origin };
  const valid = mode === 'none' || (mode === 'original' && !!originalSource) || (mode === 'tts' && text.trim().length > 0 && text.length <= 1500);
  const dirty = !sameJson(next, saved);
  const modeId = useId();
  return <section className="stack pv-section" aria-labelledby={modeId}>
    <h3 id={modeId}>語り</h3>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      if (valid) void apply([{ op: 'setNarration', sceneId: scene.id, narration: next }], '語りを保存しました。');
    }}>
      <label>語りの種類<select value={mode} onChange={(event) => setMode(event.target.value as typeof mode)}>
        <option value="none">なし</option>
        <option value="original" disabled={!originalSource}>原音（素材の発話）</option>
        <option value="tts">合成音声（TTS）</option></select>
        {!originalSource && <small>この場面は出典の発話が分からないため、原音は選べません。</small>}</label>
      {mode === 'original' && originalSource && <p className="muted">素材の発話 {originalSource.segmentIds.length} 件を使います。
        話者の声の配布同意がない場合、レビュー用は合成音声に置き換わり、公開用は承認できません。</p>}
      {mode === 'tts' && <>
        <label>語りの文<textarea rows={4} maxLength={1500} value={text} onChange={(event) => {
          setText(event.target.value);
          setOrigin(claim && event.target.value === claim.text ? 'claim' : 'edited');
        }} /><small>{text.length}/1500 文字 · {origin === 'claim' ? '知識の記述のまま' : origin === 'edited' ? '人が編集' : 'モデルの言い換え候補'}</small></label>
        {origin === 'model' && <p className="muted">モデルの言い換え候補を採用した状態です。公開の条件に引っかかる場合は、検査パネルの指摘に従って文を確認・編集してください。</p>}
      </>}
      <div className="tools">
        <button className="primary" disabled={busy || !valid || !dirty}>語りを保存</button>
        {saved?.kind === 'tts' && <button type="button" disabled={busy || dirty} title={dirty ? '先に保存してください' : undefined}
          onClick={() => void exec(async () => setCandidate(await rewriteNarration(id, scene.id)), '言い換え候補を作成しました。')}>
          やさしい言い換え候補を作る</button>}
      </div>
    </form>
    {candidate && <div className="subpanel stack" role="region" aria-label="言い換え候補">
      <p><strong>言い換え候補</strong></p>
      <p>{candidate.text}</p>
      {candidate.problems.length > 0 && <ul className="error-text" role="alert" aria-label="言い換え候補の問題">
        {candidate.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>}
      <div className="tools">
        <button type="button" disabled={busy} onClick={() => void apply([{ op: 'setNarration', sceneId: scene.id,
          narration: { kind: 'tts', text: candidate.text, origin: 'model' } }], '言い換え候補を採用しました。').then(() => setCandidate(undefined))}>
          {candidate.problems.length ? '問題を確認したうえで採用' : '採用'}</button>
        <button type="button" onClick={() => setCandidate(undefined)}>採用しない</button>
      </div>
    </div>}
  </section>;
}

// ---------------------------------------------------------------------------
// 注釈

function OverlaySection({ id, revision, scene, startUs, ratio, busy, apply }: {
  id: string; revision: string; scene: Scene; startUs: number; ratio: string; busy: boolean; apply: Apply;
}) {
  const [at, setAt] = useState(0);
  const [selected, setSelected] = useState<string>(scene.overlays[0]?.id ?? 'new');
  const overlay = scene.overlays.find((entry) => entry.id === selected);
  return <section className="stack pv-section" aria-labelledby={'ov-' + scene.id}>
    <div className="panel-heading"><h3 id={'ov-' + scene.id}>注釈</h3>
      <button type="button" disabled={scene.overlays.length >= 12 || selected === 'new'} onClick={() => setSelected('new')}>新しい注釈</button></div>
    {scene.overlays.length > 0 && <ul className="pv-overlays" aria-label="注釈の一覧">
      {scene.overlays.map((entry) => <li key={entry.id}>
        <button type="button" aria-pressed={entry.id === selected} className={entry.id === selected ? 'chosen' : ''} onClick={() => setSelected(entry.id)}>
          {overlayLabel[entry.kind]}{entry.text ? '「' + entry.text + '」' : ''}
          <small> {secondsOf(entry.startUs)}–{secondsOf(entry.endUs)} 秒 · キーフレーム {entry.area.length}</small></button></li>)}
    </ul>}
    <OverlayEditor key={selected + JSON.stringify(overlay)} id={id} revision={revision} scene={scene} startUs={startUs} ratio={ratio}
      overlay={overlay} at={at} setAt={setAt} busy={busy} apply={apply}
      onCreated={(newId2) => setSelected(newId2)} onRemoved={() => setSelected(scene.overlays.find((entry) => entry.id !== selected)?.id ?? 'new')} />
  </section>;
}

function OverlayEditor({ id, revision, scene, startUs, ratio, overlay, at, setAt, busy, apply, onCreated, onRemoved }: {
  id: string; revision: string; scene: Scene; startUs: number; ratio: string; overlay?: Overlay; at: number; setAt: (us: number) => void;
  busy: boolean; apply: Apply; onCreated: (id: string) => void; onRemoved: () => void;
}) {
  const [kind, setKind] = useState<Overlay['kind']>(overlay?.kind ?? 'box');
  const [text, setText] = useState(overlay?.text ?? '');
  const [start, setStart] = useState(String(secondsOf(overlay?.startUs ?? 0)));
  const [end, setEnd] = useState(String(secondsOf(overlay?.endUs ?? scene.durationUs)));
  const [draft, setDraft] = useState<Rect | null>(null);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const time = Math.min(at, scene.durationUs - 1);
  const shown = draft ?? (overlay ? rectAt(overlay.area, time) : null);
  const startUsValue = toUs(Number(start));
  const endUsValue = toUs(Number(end));
  const timesOk = startUsValue >= 0 && endUsValue > startUsValue && endUsValue <= scene.durationUs;

  function point(event: ReactPointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)), y: Math.min(1, Math.max(0, (event.clientY - box.top) / box.height)) };
  }
  const draw = (from: { x: number; y: number }, to: { x: number; y: number }) =>
    setDraft(normalizeRect(Math.min(from.x, to.x), Math.min(from.y, to.y), Math.abs(to.x - from.x), Math.abs(to.y - from.y)));
  const setField = (index: number, value: number) => {
    const base = shown ?? [0.1, 0.1, 0.3, 0.2];
    const next = [...base] as Rect;
    next[index] = Math.min(1, Math.max(0, value / 100));
    setDraft(normalizeRect(next[0], next[1], next[2], next[3]));
  };

  function save() {
    const trimmed = text.trim();
    const meta = { kind, startUs: startUsValue, endUs: endUsValue, ...(trimmed ? { text: trimmed } : {}) };
    if (overlay) {
      const area = draft ? upsertKeyframe(overlay.area, time, draft) : overlay.area;
      void apply([{ op: 'setOverlay', sceneId: scene.id, overlay: { id: overlay.id, ...meta, area } }],
        draft ? 'キーフレームを保存しました。' : '注釈を保存しました。');
    } else if (draft) {
      const created = newId('ov');
      void apply([{ op: 'setOverlay', sceneId: scene.id, overlay: { id: created, ...meta, area: [{ atUs: time, value: draft }] } }], '注釈を追加しました。')
        .then((next) => { if (next) onCreated(created); });
    }
  }
  const metaDirty = !overlay || kind !== overlay.kind || (overlay.text ?? '') !== text.trim() || startUsValue !== overlay.startUs || endUsValue !== overlay.endUs;
  const canSave = timesOk && !busy && (overlay ? (!!draft || metaDirty) && (!draft || (draft[2] > 0.005 && draft[3] > 0.005)) : !!draft && draft[2] > 0.005 && draft[3] > 0.005);
  const active = scene.overlays.filter((entry) => entry.startUs <= time && time <= entry.endUs);
  return <div className="stack">
    {!overlay && <p className="muted">新しい注釈です。静止画の上でドラッグして範囲を描き、「注釈を追加」を押してください。</p>}
    <div className="pv-overlay-stage">
      <StillView id={id} atUs={startUs + time} revision={revision} ratio={ratio} label={'場面の ' + clock(time, true) + ' の静止画'}>
        <div className="pv-draw" aria-hidden="true"
          onPointerDown={(event) => {
            if (busy) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            const from = point(event);
            setDrag(from);
            draw(from, from);
          }}
          onPointerMove={(event) => { if (drag) draw(drag, point(event)); }}
          onPointerUp={(event) => {
            if (!drag) return;
            const to = point(event);
            if (Math.abs(to.x - drag.x) < 0.005 || Math.abs(to.y - drag.y) < 0.005) setDraft(null);
            else draw(drag, to);
            setDrag(null);
          }}
          onPointerCancel={() => setDrag(null)}>
          {active.filter((entry) => entry.id !== overlay?.id).map((entry) => {
            const rect = rectAt(entry.area, time);
            return <span key={entry.id} className="pv-box other" style={boxStyle(rect)} />;
          })}
          {shown && <span className={'pv-box current' + (draft ? ' drafting' : '')} style={boxStyle(shown)} />}
        </div>
      </StillView>
    </div>
    <p className="muted">静止画の上でドラッグして矩形を描きます。キーボードでは、下の数値欄で指定できます。</p>
    <label>場面内の時刻（秒）
      <span className="pv-time">
        <input type="range" min={0} max={Math.max(0, scene.durationUs - 1)} step={50_000} value={time} aria-valuetext={clock(time, true)}
          onChange={(event) => { setAt(Number(event.target.value)); setDraft(null); }} />
        <input type="number" min={0} max={scene.durationUs / 1e6} step="0.05" value={secondsOf(time)} aria-label="場面内の時刻（秒、数値入力）"
          onChange={(event) => { setAt(Math.min(scene.durationUs - 1, Math.max(0, toUs(Number(event.target.value))))); setDraft(null); }} />
      </span></label>
    <div className="fields pv-rect-fields" role="group" aria-label="矩形の位置と大きさ（画面に対する％）">
      {(['左', '上', '幅', '高さ'] as const).map((name, index) => <label key={name}>{name}（％）
        <input type="number" min={0} max={100} step="0.5" value={shown ? percent(shown[index]) : ''} placeholder="—"
          onChange={(event) => setField(index, Number(event.target.value))} /></label>)}
    </div>
    <div className="fields">
      <label>種類<select value={kind} onChange={(event) => setKind(event.target.value as Overlay['kind'])}>
        {overlayKinds.map((name) => <option key={name} value={name}>{overlayLabel[name]}</option>)}</select></label>
      <label>文（80文字まで）<input value={text} maxLength={80} onChange={(event) => setText(event.target.value)} /></label>
      <label>表示の開始（秒）<input type="number" min="0" step="0.1" value={start} onChange={(event) => setStart(event.target.value)} /></label>
      <label>表示の終了（秒）<input type="number" min="0" step="0.1" max={scene.durationUs / 1e6} value={end} onChange={(event) => setEnd(event.target.value)} /></label>
    </div>
    {(kind === 'mask' || kind === 'blur') && <p className="muted">塗りつぶし・ぼかしを含む場面は、公開の前に検査パネルで人の確認が必要です。</p>}
    {!timesOk && <p className="error-text" role="alert">開始 &lt; 終了 ≦ 場面の尺（{scene.durationUs / 1e6} 秒）にしてください。</p>}
    <div className="tools">
      <button type="button" className="primary" disabled={!canSave} onClick={save}>
        {!overlay ? '注釈を追加' : draft ? 'この時刻のキーフレームを追加・更新' : '種類・文・時間を保存'}</button>
      {draft && <button type="button" onClick={() => setDraft(null)}>描いた矩形を取り消す</button>}
      {overlay && <button type="button" className="danger" disabled={busy}
        onClick={() => void apply([{ op: 'removeOverlay', sceneId: scene.id, overlayId: overlay.id }], '注釈を削除しました。').then((next) => { if (next) onRemoved(); })}>
        注釈を削除</button>}
    </div>
    {overlay && <div>
      <h4>キーフレーム（{overlay.area.length} 件）</h4>
      <ul className="pv-keyframes">
        {overlay.area.map((frame) => <li key={frame.atUs}>
          <span className="mono">{clock(frame.atUs, true)}</span>
          <small>左 {percent(frame.value[0])}% · 上 {percent(frame.value[1])}% · 幅 {percent(frame.value[2])}% · 高さ {percent(frame.value[3])}%</small>
          <span className="tools">
            <button type="button" onClick={() => { setAt(frame.atUs); setDraft(null); }}>この時刻へ</button>
            <button type="button" className="danger" disabled={busy || overlay.area.length <= 1}
              aria-label={clock(frame.atUs, true) + ' のキーフレームを削除'}
              onClick={() => void apply([{ op: 'setOverlay', sceneId: scene.id, overlay: { ...overlay, area: overlay.area.filter((entry) => entry.atUs !== frame.atUs) } }],
                'キーフレームを削除しました。')}>削除</button>
          </span></li>)}
      </ul>
    </div>}
  </div>;
}

const boxStyle = (rect: Rect) => ({
  left: rect[0] * 100 + '%', top: rect[1] * 100 + '%', width: rect[2] * 100 + '%', height: rect[3] * 100 + '%',
});

// ---------------------------------------------------------------------------
// 描画

function RenderPanel({ id, item, renders, editable, reviewer, exec, busy }: {
  id: string; item: PresentationItem; renders: RenderJob[]; editable: boolean; reviewer: boolean; exec: Exec; busy: boolean;
}) {
  const [jobs, setJobs] = useState(renders);
  const [quality, setQuality] = useState<RenderQuality>('draft');
  const [play, setPlay] = useState<string>();
  useEffect(() => { setJobs(renders); }, [renders]);
  const activeIds = jobs.filter((job) => job.state === 'queued' || job.state === 'running').map((job) => job.id).join(',');
  useEffect(() => {
    if (!activeIds) return;
    let stopped = false;
    const timer = window.setInterval(() => {
      void Promise.all(activeIds.split(',').map((jobId) => renderStatus(jobId).catch(() => null))).then((updated) => {
        if (stopped) return;
        setJobs((current) => current.map((job) => updated.find((entry) => entry?.id === job.id) ?? job));
      });
    }, 3000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [activeIds]);

  const sorted = jobs.slice().sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const visible = sorted.filter((job) => editable || job.audience === 'approved');
  const playable = visible.find((job) => job.id === play && job.state === 'succeeded') ?? visible.find((job) => job.state === 'succeeded');
  const hasApproval = item.publishedId !== null && item.status !== 'needs_review';
  const register = (audience: 'review' | 'approved') => void exec(async () => {
    const job = await createRender(id, audience, audience === 'review' ? quality : undefined);
    setJobs((current) => [job, ...current]);
    setPlay(job.id);
  }, (audience === 'review' ? 'レビュー用' : '公開用') + 'の描画を登録しました。');
  return <section className="panel" aria-labelledby="pv-render-heading">
    <div className="panel-heading"><h2 id="pv-render-heading">動画</h2></div>
    {playable ? <div className="stack">
      <video key={playable.id} className="pv-video" controls preload="metadata" src={renderUrl(playable.id) + '/video'}
        aria-label={(playable.audience === 'approved' ? '公開用' : 'レビュー用') + 'の解説動画'}>
        <track kind="captions" src={renderUrl(playable.id) + '/captions.vtt'} srcLang="ja" label="日本語" default />
      </video>
      <div className="tools">
        <a className="button" href={renderUrl(playable.id) + '/video?download=1'} download>動画（MP4）</a>
        <a className="button" href={renderUrl(playable.id) + '/captions.vtt'} download>字幕（VTT）</a>
        <a className="button" href={renderUrl(playable.id) + '/chapters.json'} download>チャプター</a>
        {playable.audience === 'approved' && <a className="button" href={renderUrl(playable.id) + '/package'} download>Knowledge Package（ZIP）</a>}
      </div>
      {playable.audience === 'review' && <p className="muted">レビュー用の動画です（透かし付き）。配布には使えません。</p>}
    </div> : <p className="muted">{editable ? '再生できる描画がまだありません。' : '公開用の動画はまだありません。'}</p>}
    {editable && <div className="stack">
      <div className="tools">
        <label className="inline-label">品質<select value={quality} onChange={(event) => setQuality(event.target.value as RenderQuality)}>
          {(Object.keys(qualityLabel) as RenderQuality[]).map((name) => <option key={name} value={name}>{qualityLabel[name]}</option>)}</select></label>
        <button type="button" disabled={busy} onClick={() => register('review')}>レビュー用の描画を登録</button>
        {reviewer && <button type="button" className="primary" disabled={busy || !hasApproval} onClick={() => register('approved')}
          title={hasApproval ? undefined : '承認すると公開用の描画を登録できます'}>公開用の描画を登録</button>}
      </div>
      {reviewer && !hasApproval && <small className="muted">公開用の描画は、承認された版だけで登録できます。</small>}
    </div>}
    {visible.length > 0 && <ul className="pv-renders" aria-label="描画の履歴" aria-live="polite">
      {visible.slice(0, 6).map((job) => <li key={job.id}>
        <div className="tools">
          <span className={'badge ' + (job.state === 'succeeded' ? 'good' : job.state === 'failed' ? 'warn' : '')}>{renderStateLabel[job.state]}</span>
          <span>{job.audience === 'approved' ? '公開用' : 'レビュー用'} · {qualityLabel[job.quality]}</span>
          <small className="muted">{dateLabel(job.createdAt)}{job.revisionId !== item.draftId && job.audience === 'review' ? ' · 古い版' : ''}</small>
        </div>
        {(job.state === 'queued' || job.state === 'running') && <>
          <p role="status">{job.stage} {Math.round(job.progress)}%</p>
          <progress max={100} value={job.progress} aria-label="描画の進捗" />
        </>}
        {job.error && <p className="error-text" role="alert">{job.error}</p>}
        <div className="tools">
          {job.state === 'succeeded' && job.id !== playable?.id && <button type="button" onClick={() => setPlay(job.id)}>この動画を再生</button>}
          {editable && (job.state === 'queued' || job.state === 'running') && <button type="button" disabled={busy || job.cancelRequested}
            onClick={() => void exec(async () => { const next = await renderAction(job.id, 'cancel'); setJobs((list) => list.map((value) => value.id === next.id ? next : value)); }, 'キャンセルを要求しました。')}>
            {job.cancelRequested ? 'キャンセル要求済み' : 'キャンセル'}</button>}
          {editable && (job.state === 'failed' || job.state === 'cancelled') && (job.audience === 'review' || reviewer) && <button type="button" disabled={busy}
            onClick={() => void exec(async () => { const next = await renderAction(job.id, 'retry'); setJobs((list) => list.map((value) => value.id === next.id ? next : value)); }, '描画を再実行します。')}>再実行</button>}
          {job.stats && job.state === 'succeeded' && <small className="muted">{job.stats.frames} フレーム · {job.stats.effectiveFps.toFixed(1)} fps</small>}
        </div>
      </li>)}
    </ul>}
  </section>;
}

// ---------------------------------------------------------------------------
// 検査と人の確認

function InspectPanel({ id, item, body, detail, reviewer, material, starts, onSelect, exec, busy, adopt }: {
  id: string; item: PresentationItem; body: PresentationBody; detail: PresentationDetail; reviewer: boolean; material: Material;
  starts: Map<string, number>; onSelect: (id: string) => void; exec: Exec; busy: boolean; adopt: (item: PresentationItem) => void;
}) {
  const { gate, lint } = detail;
  const scenes = body.chapters.flatMap((chapter) => chapter.scenes);
  const sceneNumber = (sceneId?: string) => {
    const at = scenes.findIndex((scene) => scene.id === sceneId);
    return at >= 0 ? '場面 ' + (at + 1) : '';
  };
  const link = (sceneId?: string) => sceneId && scenes.some((scene) => scene.id === sceneId)
    ? <button type="button" className="link" onClick={() => onSelect(sceneId)}>{sceneNumber(sceneId)}へ</button> : null;
  const needsPeople = (scene: Scene) => scene.visual.kind === 'clip' || scene.visual.kind === 'still' || !!scene.pip;
  const needsMask = (scene: Scene) => scene.overlays.some((entry) => entry.kind === 'mask' || entry.kind === 'blur');
  const checkOf = (sceneId: string, kind: 'people' | 'mask') => item.draft.checks.find((entry) => entry.sceneId === sceneId && entry.kind === kind);
  const errors = lint.filter((entry) => entry.level === 'error');
  const warnings = lint.filter((entry) => entry.level === 'warning');
  const checkScenes = scenes.filter((scene) => needsPeople(scene) || needsMask(scene));
  return <section className="panel" aria-labelledby="pv-inspect-heading">
    <div className="panel-heading"><h2 id="pv-inspect-heading">検査</h2>
      <span className={'badge ' + (gate.ok ? 'good' : 'warn')}>{gate.ok ? '公開の条件を満たしています' : '公開の条件を満たしていません'}</span></div>
    {!gate.ok && <div><h3>公開の条件</h3>
      <ul className="pv-issues">{gate.problems.map((problem, index) => <li key={index}>{problem.message} {link(problem.sceneId)}
        <small className="muted"> {problem.code}</small></li>)}</ul></div>}
    <div><h3>読みやすさ（エラー {errors.length} · 警告 {warnings.length}）</h3>
      {!lint.length && <p className="muted">指摘はありません。</p>}
      <ul className="pv-issues">{[...errors, ...warnings].map((issue, index) => <li key={index}>
        <span className={'badge ' + (issue.level === 'error' ? 'warn' : '')}>{issue.level === 'error' ? 'エラー' : '警告'}</span> {issue.message} {link(issue.sceneId)}</li>)}</ul></div>
    {gate.warnings.length > 0 && <div><h3>注意</h3>
      <ul className="pv-issues">{gate.warnings.map((issue, index) => <li key={index}>{issue.message} {link(issue.sceneId)}</li>)}</ul></div>}
    <div>
      <h3>人の確認</h3>
      <p className="muted">人物が映る場面と、塗りつぶし・ぼかしのある場面は、人が確認した記録が公開の条件です。場面を編集すると確認が必要になる場合があります。</p>
      {!checkScenes.length && <p className="muted">確認が必要な場面はありません。</p>}
      {checkScenes.map((scene) => {
        const index = scenes.findIndex((entry) => entry.id === scene.id);
        return <div className="pv-check" key={scene.id}>
          <div className="tools"><strong>場面 {index + 1}</strong><small className="muted">{visualSummary(scene.visual, material.evidence)}</small>
            <button type="button" className="link" onClick={() => onSelect(scene.id)}>場面へ</button></div>
          {(['people', 'mask'] as const).filter((kind) => kind === 'people' ? needsPeople(scene) : needsMask(scene)).map((kind) => {
            const done = checkOf(scene.id, kind);
            return <div key={kind} className="pv-check-row">
              {kind === 'mask' && <details><summary>マスク・ぼかしのキーフレームと間の時刻を見る</summary>
                <MaskFrames id={id} revision={item.draftId} scene={scene} startUs={starts.get(scene.id) ?? 0} ratio={body.settings.width + ' / ' + body.settings.height} />
              </details>}
              <div className="tools">
                <span className={'badge ' + (done ? 'good' : 'warn')}>{kind === 'people' ? '人物' : 'マスク'}: {done ? '確認済み' : '未確認'}</span>
                {done && <small className="muted">{done.actor} · {dateLabel(done.at)}</small>}
                {reviewer && <button type="button" disabled={busy || !!done} onClick={() => void exec(async () => {
                  adopt(await recordCheck(id, item.draftId, scene.id, kind));
                }, '場面 ' + (index + 1) + ' の確認を記録しました。')}>{checkLabel[kind]}</button>}
              </div>
            </div>;
          })}
        </div>;
      })}
      {!reviewer && checkScenes.length > 0 && <p className="muted">確認の記録はレビュー担当者または所有者が行います。</p>}
    </div>
  </section>;
}

function MaskFrames({ id, revision, scene, startUs, ratio }: { id: string; revision: string; scene: Scene; startUs: number; ratio: string }) {
  const keyframes = new Set(scene.overlays.flatMap((entry) => entry.kind === 'mask' || entry.kind === 'blur' ? entry.area.map((frame) => frame.atUs) : []));
  const times = maskCheckTimes(scene);
  return <div className="pv-frames">
    {times.map((time) => <figure key={time}>
      <div className="pv-frame" style={{ aspectRatio: ratio }}>
        <img loading="lazy" src={stillUrl(id, startUs + time, revision)} alt={'場面内 ' + clock(time, true) + ' の静止画'} />
      </div>
      <figcaption><span className="mono">{clock(time, true)}</span> {keyframes.has(time) ? 'キーフレーム' : '間の時刻'}</figcaption>
    </figure>)}
  </div>;
}

function ApprovePanel({ id, item, detail, exec, busy, adopt }: {
  id: string; item: PresentationItem; detail: PresentationDetail; exec: Exec; busy: boolean; adopt: (item: PresentationItem) => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [problems, setProblems] = useState<string[]>();
  const current = item.publishedId === item.draftId;
  return <section className="panel" aria-labelledby="pv-approve-heading">
    <h2 id="pv-approve-heading">承認</h2>
    {current ? <p><span className="badge good">この版は承認済みです</span></p>
      : <>
        <p className="muted">承認すると、この版が公開用になります。公開用の動画は、承認した版だけから作れます。</p>
        <label className="check"><input type="checkbox" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} />
          各場面を原本と照合し、人物・秘密情報・同意を確認しました。</label>
        <button className="primary" disabled={!confirm || busy} onClick={() => void exec(async () => {
          try {
            adopt(await approvePresentation(id, item.draftId));
            setProblems(undefined); setConfirm(false);
          } catch (error) {
            if (error instanceof RequestError && error.status === 422) { setProblems(problemLines(error.message)); return; }
            throw error;
          }
        }, '解説動画の版を承認しました。')}>この版を承認</button>
        {!detail.gate.ok && <small className="muted">公開の条件を満たしていない項目があります（検査パネル）。承認すると理由が返ります。</small>}
      </>}
    {problems && <div role="alert" className="notice error"><div>
      <strong>承認できませんでした</strong>
      <ul>{problems.map((line, index) => <li key={index}>{line}</li>)}</ul></div></div>}
  </section>;
}

// ---------------------------------------------------------------------------
// 版の履歴

function RevisionPanel({ id, item, revisions, exec, busy, adopt, material }: {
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
    {open && <div className="subpanel stack" role="region" aria-label="過去の版の内容">
      <h3>{open.body.title}</h3>
      <ReadOnlyOutline body={open.body} material={material} />
      {open.id !== item.draftId && <button disabled={busy} onClick={() => void exec(async () => adopt(await savePresentation(id, item.draftId, open.body)),
        'この版の本文を新しい版として保存しました。')}>この版の本文で保存（復元）</button>}
    </div>}
  </section>;
}
