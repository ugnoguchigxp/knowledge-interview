import { useEffect, useRef, useState } from 'react';
import type { Evidence, KnowledgeBody, KnowledgeItem, KnowledgeRevision, Segment, TeachingNote } from '../../src/contracts.js';
import {
  assetUrl, canEdit, canReview, clock, dateLabel, request, send, useRemote, type Detail, type Hit, type Run,
} from './client.js';
import { EvidenceMedia } from './evidence-review.js';
import { Appearances } from './keyframes.js';

const kinds: KnowledgeBody['kind'][] = [
  '手順', '判断基準', 'トラブルシューティング', '注意', '例外', '設定値',
  '構成部品', '経験', '品質', '感覚知', '安全', '未解決質問', '発話記録',
];
const sources: Claim['source'][] = ['発話', '映像', '音声', '推定', '未確認'];
const statusLabel = { approved: '承認済み', draft: 'レビュー待ち', needs_review: '要再確認' } as const;
type Claim = KnowledgeBody['claims'][number];
type Edit = { id?: string; note?: TeachingNote; base: string | null; transcriptId: string | null; body: KnowledgeBody };
type NewDraft = { evidence?: Evidence; segment?: Segment; note?: TeachingNote; serial: number };

export function KnowledgeReview({ detail, run, refresh, seek, openId, draft }: {
  detail: Detail; run: Run; refresh: () => void; seek: (at: number) => void; openId: string | null; draft?: NewDraft;
}) {
  const [selected, setSelected] = useState<string | null>(openId);
  const [filter, setFilter] = useState<'all' | 'pending' | 'safety' | 'questions'>('all');
  const [edit, setEdit] = useState<Edit>();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const item = detail.items.find((value) => value.id === selected) ?? (selected === null ? detail.items[0] : undefined);
  const active = detail.transcripts.find((value) => value.id === detail.asset.transcriptId);
  const track = detail.transcripts.find((value) => value.id === (edit?.transcriptId ?? item?.draft.transcriptId));
  const editable = canEdit(detail.role);
  const latest = edit?.id && detail.items.find((value) => value.id === edit.id);
  const conflict = !!latest && edit?.base !== latest.draftId;
  const visible = detail.items.filter((value) => filter === 'all' || (filter === 'pending' && value.status !== 'approved')
    || (filter === 'safety' && ['安全', '注意', '設定値'].includes(value.draft.body.kind))
    || (filter === 'questions' && value.draft.body.questions.length));
  const endpoint = assetUrl(detail.asset.id) + '/knowledge';
  const keyframes = new Map((detail.asset.keyframes ?? []).map((keyframe) => [keyframe.evidenceId, keyframe]));

  const opened = useRef<number>(0);
  useEffect(() => {
    if (!draft || draft.serial === opened.current) return;
    opened.current = draft.serial;
    const { evidence, segment, note } = draft;
    const text = segment?.text || note?.point.trim() || note?.quote.trim() || note?.reason.trim() || '';
    const claims: Claim[] = [{ text, source: segment ? '発話' : evidence ? evidence.kind === 'audio' ? '音声' : '映像' : '未確認',
      segmentIds: segment ? [segment.id] : [], evidenceIds: evidence ? [evidence.id] : [] }];
    if (note?.reason.trim() && text !== note.reason.trim()) {
      claims.push({ text: note.reason.trim(), source: '未確認', segmentIds: [], evidenceIds: [] });
    }
    setEdit({ base: null, note, transcriptId: detail.asset.transcriptId, body: {
      kind: '判断基準', title: note ? text.slice(0, 160) : '', conditions: '',
      questions: note?.question.trim() ? [note.question.trim()] : [], related: [], claims,
    } });
  }, [draft, detail.asset.transcriptId]);
  useEffect(() => {
    if (openId) setSelected(openId);
  }, [openId]);
  useEffect(() => {
    if (!edit) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [edit]);

  function create() {
    setEdit({ base: null, transcriptId: detail.asset.transcriptId, body: {
      kind: '判断基準', title: '', conditions: '', questions: [], related: [],
      claims: [{ text: '', source: '未確認', segmentIds: [], evidenceIds: [] }],
    } });
  }
  function changeBody(body: KnowledgeBody) {
    setEdit((value) => value ? { ...value, body } : value);
  }
  function save() {
    if (!edit || conflict || busy) return;
    setBusy(true);
    void run(async () => {
      const saved = await send<KnowledgeItem>(endpoint + (edit.id ? '/' + edit.id : ''), edit.id ? 'PUT' : 'POST', {
        base: edit.base, transcriptId: edit.transcriptId, body: {
          ...edit.body, title: edit.body.title.trim(), questions: edit.body.questions.map((v) => v.trim()).filter(Boolean),
        },
      });
      const params = new URLSearchParams(location.hash.split('?')[1]);
      if (params.has('evidence') || params.has('note')) {
        location.replace('#a/' + detail.asset.id + '?item=' + saved.id);
      }
      setSelected(saved.id);
      setEdit(undefined);
      setConfirm(false);
      setFilter('all');
      refresh();
    }, '知識の下書きを保存しました。').finally(() => setBusy(false));
  }
  function approve(current: KnowledgeItem) {
    if (!confirm || busy || !current.draftId) return;
    setBusy(true);
    void run(async () => {
      await send('/api/knowledge/' + current.id + '/approve', 'POST', { revision: current.draftId });
      setConfirm(false);
      refresh();
    }, '根拠を確認した知識の版を承認しました。').finally(() => setBusy(false));
  }

  return <section className="panel knowledge-panel">
    <div className="panel-heading"><h2>知識レビュー</h2>{editable && !edit && <button type="button" className="primary" onClick={create}>＋ 知識を追加</button>}</div>
    {!edit && detail.items.length > 0 && <div className="knowledge-index">
      <label>絞り込み<select value={filter} onChange={(event) => setFilter(event.target.value as typeof filter)}>
        <option value="all">すべて</option><option value="pending">要確認</option>
        <option value="safety">安全・注意・設定値</option><option value="questions">追加質問あり</option>
      </select></label>
      <div className="knowledge-list">
        {visible.map((value) => <button type="button" className={value.id === item?.id ? 'chosen' : ''} aria-pressed={value.id === item?.id}
          key={value.id} onClick={() => { setSelected(value.id); setConfirm(false); }}>
          <span>{value.draft.body.title}</span><small>{value.draft.body.kind} · {statusLabel[value.status]}</small>
        </button>)}
      </div>
      {!visible.length && <p className="muted">この条件の知識はありません。</p>}
    </div>}
    {!item && !edit && <p className="muted">レビュー対象の知識はまだありません。</p>}
    {edit && <form className="stack knowledge-edit" onSubmit={(event) => { event.preventDefault(); save(); }}>
      <div className="notice" role="status">未保存{conflict ? ' · サーバーに新しい下書きがあります' : ''}</div>
      {edit.note && <div className="subpanel">
        <strong>下書きのメモ</strong>
        {edit.note.quote && <p className="note-text">{edit.note.quote}</p>}
        <p>原本で確かめたら、記述ごとに出典の種別と根拠を選んでください。</p>
      </div>}
      {conflict && latest && <details open><summary>差分を見る</summary><div className="diff-columns">
        <div><h3>最新の下書き</h3><BodyText body={latest.draft.body} /></div>
        <div><h3>未保存の編集</h3><BodyText body={edit.body} /></div>
      </div><button type="button" onClick={() => {
        if (window.confirm('差分を確認し、最新の下書きを更新対象にしますか？')) setEdit({ ...edit, base: latest.draftId });
      }}>比較した版を更新対象にする</button></details>}
      <div className="fields">
        <label>知識の型<select value={edit.body.kind} onChange={(event) => changeBody({ ...edit.body, kind: event.target.value as KnowledgeBody['kind'] })}>
          {kinds.map((kind) => <option key={kind}>{kind}</option>)}</select></label>
        <label>タイトル<input value={edit.body.title} maxLength={160} required
          onChange={(event) => changeBody({ ...edit.body, title: event.target.value })} /></label>
      </div>
      <label>適用条件<textarea rows={2} maxLength={3000} value={edit.body.conditions} onChange={(event) =>
        changeBody({ ...edit.body, conditions: event.target.value })} /></label>
      {active && edit.transcriptId !== active.id && <div className="notice">
        <span>採用版の発話を根拠に選び直せます。</span>
        <button type="button" onClick={() => {
          const ids = new Set(active.segments.map((s) => s.id));
          setEdit({ ...edit, transcriptId: active.id, body: { ...edit.body, claims: edit.body.claims
            .map((claim) => ({ ...claim, segmentIds: claim.segmentIds.filter((id) => ids.has(id)) })) } });
        }}>採用版に切り替える</button>
      </div>}
      {edit.body.claims.map((claim, i) =>
        // biome-ignore lint/suspicious/noArrayIndexKey: 記述（claim）は ID を持たない制御コンポーネントの配列で、順序はフォームの状態が唯一の根拠
        <ClaimEditor key={i} claim={claim} segments={track?.segments || []}
        evidence={detail.evidence.filter(e => !e.scene || claim.evidenceIds.includes(e.id))} seek={seek} onChange={(next) => changeBody({ ...edit.body,
          claims: edit.body.claims.map((old, position) => position === i ? next : old),
        })} remove={edit.body.claims.length > 1 ? () => changeBody({ ...edit.body,
          claims: edit.body.claims.filter((_old, position) => position !== i),
        }) : undefined} />)}
      <button type="button" onClick={() => changeBody({ ...edit.body, claims: [...edit.body.claims,
        { text: '', source: '未確認', segmentIds: [], evidenceIds: [] }] })} disabled={edit.body.claims.length >= 40}>記述を追加</button>
      <label>追加質問<textarea rows={3} value={edit.body.questions.join('\n')} placeholder="確認したいことを1行に1件"
        onChange={(event) => changeBody({ ...edit.body, questions: event.target.value.split('\n') })} /></label>
      <RelatedPicker value={edit.body.related} own={edit.id} onChange={(related) => changeBody({ ...edit.body, related })} run={run} />
      <div className="tools"><button type="submit" className="primary" disabled={busy || conflict}>知識を保存</button>
        <button type="button" onClick={() => setEdit(undefined)}>編集を終了</button></div>
    </form>}
    {!edit && item && <article className="knowledge-body">
      <div className="panel-heading"><div><h3>{item.draft.body.title}</h3>
        <div className="tools"><span className={'badge ' + (item.status === 'approved' ? 'good' : 'warn')}>{statusLabel[item.status]}</span>
          <span className="muted">{item.draft.body.kind}{item.origin === 'generated' ? ' · 解析候補' : ''}</span></div></div>
        {editable && <button type="button" onClick={() => setEdit({ id: item.id, base: item.draftId, transcriptId: item.draft.transcriptId,
          body: item.draft.body })}>知識を編集</button>}</div>
      {item.draft.body.conditions && <p><strong>適用条件</strong> {item.draft.body.conditions}</p>}
      {item.draft.body.claims.map((claim, i) =>
        // biome-ignore lint/suspicious/noArrayIndexKey: 記述（claim）は ID を持たない読み取り専用の配列で並べ替えない
        <div className="claim-view" key={i}>
        <span className="badge">{claim.source}</span><p>{claim.text}</p>
        {claim.segmentIds.map((id) => {
          const segment = track?.segments.find((value) => value.id === id);
          return segment && <blockquote key={id}><button type="button" className="time-link" onClick={() => seek(segment.startUs)}>{clock(segment.startUs, true)}</button>
            {segment.text}</blockquote>;
        })}
        {(claim.source === '推定' || claim.source === '未確認') && <ClaimReason source={claim.source} questions={item.draft.body.questions} />}
        {claim.source === '映像' && <p className="visual-note"><strong>{detail.evidence.some(e =>
          e.kind === 'video' && claim.evidenceIds.includes(e.id)) ? '引用した映像' : '引用した画像'}</strong>
          <span className="muted"> {claim.evidenceIds.length} 件。原本で内容を確認してから承認してください。</span></p>}
        <div className={'claim-media' + (claim.source === '映像' ? ' visual' : '')}>{claim.evidenceIds.map((id) => {
          const evidence = detail.evidence.find((entry) => entry.id === id);
          const keyframe = keyframes.get(id);
          return evidence && <figure key={id}><EvidenceMedia entry={evidence} />
            <figcaption><button type="button" className="time-link" onClick={() => seek(evidence.startUs)}>{clock(evidence.startUs, true)}</button> {evidence.reason}
              {keyframe && <Appearances times={keyframe.appearances} seek={seek} />}</figcaption></figure>;
        })}</div>
      </div>)}
      {item.draft.body.questions.length > 0 && <div className="questions"><h4>確認待ちの質問</h4>
        <ul>{item.draft.body.questions.map((question, i) =>
          // biome-ignore lint/suspicious/noArrayIndexKey: 質問は文字列のみで ID を持たず、読み取り専用で並べ替えない
          <li key={i}>{question}</li>)}</ul></div>}
      {item.draft.body.related.length > 0 && <ul className="related-links">{item.draft.body.related.map((id) => <RelatedLink id={id} key={id} />)}</ul>}
      {editable && <><History id={item.id} revision={item.draftId} /><Suggestions id={item.id} run={run} /></>}
      {canReview(detail.role) && item.status !== 'approved' && <div className="approval">
        <label className="check"><input type="checkbox" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} />
          記述ごとの内容と根拠を原本で確認しました。</label>
        <button type="button" className="primary" disabled={!confirm || busy} onClick={() => approve(item)}>この版を承認</button>
      </div>}
    </article>}
  </section>;
}

function ClaimReason({ source, questions }: { source: Claim['source']; questions: string[] }) {
  return <div className="claim-reason" role="note" aria-label={source + 'の理由'}>
    <strong>{source}の記述です。{source === '推定' ? '承認には人の確認が必要です。' : '根拠を確認できていません。'}</strong>
    {questions.length > 0 ? <ul>{questions.map((question, i) =>
      // biome-ignore lint/suspicious/noArrayIndexKey: 質問は文字列のみで ID を持たず、読み取り専用で並べ替えない
      <li key={i}>{question}</li>)}</ul>
      : <p>理由は記録されていません。原本で確認してください。</p>}
  </div>;
}

function ClaimEditor({ claim, segments, evidence, seek, onChange, remove }: {
  claim: Claim; segments: Segment[]; evidence: Evidence[]; seek: (at: number) => void;
  onChange: (claim: Claim) => void; remove?: () => void;
}) {
  const [filter, setFilter] = useState('');
  const normalized = filter.normalize('NFKC').toLowerCase();
  function add(ids: string[], id: string, checked: boolean) { return checked ? [...new Set([...ids, id])] : ids.filter((value) => value !== id); }
  return <fieldset className="claim-editor">
    <legend>記述と根拠</legend>
    <label>記述<textarea aria-label="記述" rows={3} maxLength={4000} value={claim.text} required onChange={(event) => onChange({ ...claim, text: event.target.value })} /></label>
    <label>出典の種別<select value={claim.source} onChange={(event) => onChange({ ...claim, source: event.target.value as Claim['source'] })}>
      {sources.map((source) => <option key={source}>{source}</option>)}</select></label>
    <details open={claim.segmentIds.length > 0 || undefined}><summary>根拠の発話 <span>{claim.segmentIds.length} 件</span></summary>
      <label><span className="sr-only">発話を絞り込み</span><input type="search" placeholder="発話で絞り込み" value={filter} onChange={(event) => setFilter(event.target.value)} /></label>
      <div className="source-picks">
        {segments.filter((s) => s.text.normalize('NFKC').toLowerCase().includes(normalized) || claim.segmentIds.includes(s.id)).map((s) =>
          <div className="pick-row" key={s.id}><button type="button" className="time-link" onClick={() => seek(s.startUs)}>{clock(s.startUs)}</button>
            <label className="check"><input type="checkbox" checked={claim.segmentIds.includes(s.id)} onChange={(event) =>
              onChange({ ...claim, segmentIds: add(claim.segmentIds, s.id, event.target.checked) })} />{s.text}</label></div>)}
        {!segments.length && <p className="muted">選べる発話がありません。</p>}
      </div>
    </details>
    <details open={claim.evidenceIds.length > 0 || undefined}><summary>根拠の画像・クリップ <span>{claim.evidenceIds.length} 件</span></summary>
      <div className="source-picks media-picks">
        {evidence.map((entry) => <div className="pick-row" key={entry.id}>
          {entry.kind === 'image' && <img src={'/api/evidence/' + entry.id} alt="" loading="lazy" />}
          <button type="button" className="time-link" onClick={() => seek(entry.startUs)}>{clock(entry.startUs, true)}</button>
          <label className="check"><input type="checkbox" checked={claim.evidenceIds.includes(entry.id)} onChange={(event) =>
            onChange({ ...claim, evidenceIds: add(claim.evidenceIds, entry.id, event.target.checked) })} />
            {entry.kind === 'image' ? '画像' : entry.kind === 'audio' ? '原音' : '動画'} · {entry.reason}</label>
        </div>)}
        {!evidence.length && <p className="muted">画像・クリップはまだありません。</p>}
      </div>
    </details>
    {remove && <button type="button" onClick={remove}>この記述を削除</button>}
  </fieldset>;
}

function BodyText({ body }: { body: KnowledgeBody }) {
  return <><p>{body.kind} · {body.title}</p><p>{body.conditions}</p>
    <ul>{body.claims.map((claim, i) =>
      // biome-ignore lint/suspicious/noArrayIndexKey: 記述（claim）は ID を持たない読み取り専用の配列で並べ替えない
      <li key={i}>{claim.text}（{claim.source}、根拠 {claim.segmentIds.length + claim.evidenceIds.length} 件）</li>)}</ul>
    {body.questions.length > 0 && <p>{body.questions.join(' / ')}</p>}</>;
}

function History({ id, revision }: { id: string; revision: string | null }) {
  const [open, setOpen] = useState(false);
  const result = useRemote<KnowledgeRevision[]>(open ? '/api/knowledge/' + id + '/revisions' : null);
  return <details onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>知識の版と変更履歴</summary>
    {result?.value?.map((entry) => <details key={entry.id}>
      <summary>{entry.actor} · {dateLabel(entry.createdAt)}{entry.id === revision ? ' · 表示中' : ''}</summary>
      <BodyText body={entry.body} /><small>版 {entry.id}</small>
    </details>)}
  </details>;
}

function RelatedPicker({ value, own, onChange, run }: {
  value: string[]; own?: string; onChange: (value: string[]) => void; run: Run;
}) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<Hit[]>([]);
  return <details><summary>関連知識 <span>{value.length} 件</span></summary>
    <div className="tools"><label>承認済み知識から検索<input value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <button type="button" disabled={!query.trim()} onClick={() => void run(async () => {
        const result = await request<{ hits: Hit[] }>('/api/search?q=' + encodeURIComponent(query.trim()));
        setHits(result.hits.filter((entry) => entry.id !== own));
      })}>検索</button></div>
    <ul>{value.map((id) => <RelatedLink key={id} id={id} remove={() => onChange(value.filter((entry) => entry !== id))} />)}</ul>
    <ul>{hits.map((hit) => <li key={hit.id}>{hit.title} <button type="button" disabled={value.includes(hit.id)}
      onClick={() => onChange([...value, hit.id])}>関連付ける</button></li>)}</ul>
  </details>;
}

function RelatedLink({ id, remove }: { id: string; remove?: () => void }) {
  const hit = useRemote<Hit>('/api/knowledge/' + id + '/reference')?.value;
  return <li>{hit ? <a href={'#a/' + hit.assetId + '?item=' + id + (hit.atUs != null ? '&at=' + hit.atUs : '')}>{hit.title}</a>
    : <span>参照先 {id}</span>}{remove && <button type="button" className="link" onClick={remove}>解除</button>}</li>;
}

function Suggestions({ id, run }: { id: string; run: Run }) {
  const [result, setResult] = useState<(Hit & { reason: string })[]>();
  const [loading, setLoading] = useState(false);
  return <details><summary>類似・矛盾の候補</summary>
    <button type="button" disabled={loading} onClick={() => {
      setLoading(true);
      void run(async () => setResult(await request('/api/knowledge/' + id + '/suggestions'))).finally(() => setLoading(false));
    }}>{loading ? '照合中…' : '承認済み知識と照合'}</button>
    {result?.length === 0 && <p className="muted">該当する候補はありません。</p>}
    {result?.map((hit) => <p key={hit.id}><strong>{hit.relation}</strong> · {hit.reason}<br />
      <a href={'#a/' + hit.assetId + '?item=' + hit.id + (hit.atUs != null ? '&at=' + hit.atUs : '')}>{hit.title}</a></p>)}
  </details>;
}
