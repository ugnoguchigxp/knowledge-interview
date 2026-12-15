import { useEffect, useRef, useState } from 'react';
import { isCorrection, type CandidateGroup, type Segment, type Transcript } from '../../src/contracts.js';
import { DictionaryRows } from './project-settings.js';
import { assetUrl, canReview, clock, dateLabel, projectUrl, send, type Capabilities, type Detail, type Run } from './client.js';

export function TranscriptReview({ detail, active, correction, time, run, refresh, seek, loop, onKnowledge, onEvidence, openTimeline }: {
  openTimeline: () => void; correction?: Capabilities['correction'];
  detail: Detail; active: Transcript | null; time: number; run: Run; refresh: () => void;
  seek: (at: number) => void; loop: (segment: Segment) => void; onKnowledge: (segment: Segment) => void;
  onEvidence: (group?: CandidateGroup) => void;
}) {
  const [changes, setChanges] = useState<Segment[] | null>(null);
  const [base, setBase] = useState<string | null>(null);
  const [compare, setCompare] = useState('');
  const [busy, setBusy] = useState(false);
  const [follow, setFollow] = useState(true);
  const [focus, setFocus] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const segments = changes ?? active?.segments ?? [];
  const playing = segments.find((segment) => segment.startUs <= time && time < segment.endUs)?.id;
  const alternate = detail.transcripts.find((track) => track.id === compare);
  const conflict = changes && base !== (active?.id ?? null);
  const endpoint = assetUrl(detail.asset.id);
  const current = segments.find((segment) => segment.id === focus) || null;
  const job = detail.jobs[0];
  const running = job?.state === 'queued' || job?.state === 'running';
  const correcting = job?.scope === 'correction' || job?.scope === 'dictionary';
  const adjusting = correcting && running;
  const suggestion = active && detail.transcripts.find(t => isCorrection(t.provider) && t.parent === active.id &&
    (!correcting || job.state !== 'succeeded' || t.createdAt >= job.createdAt));
  const before = active && isCorrection(active.provider) ? detail.transcripts.find(t => t.id === active.parent) : undefined;
  const displayCandidate = (id: string) => onEvidence(detail.asset.groups.find((group) => group.segmentId === id));

  useEffect(() => {
    if (follow && playing && !changes) {
      const root = list.current;
      const row = root?.querySelector<HTMLElement>('[data-current="true"]');
      if (row && root) {
        const relative = row.offsetTop - root.offsetTop;
        if (relative < root.scrollTop || relative + row.offsetHeight > root.scrollTop + root.clientHeight) {
          root.scrollTop = Math.max(0, relative - 12);
        }
      }
    }
  }, [playing, follow, changes]);
  useEffect(() => {
    if (!changes) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [changes]);

  async function correct(scope: 'correction' | 'dictionary') {
    if (!active || busy || running) return;
    setBusy(true);
    try {
      await send(endpoint + '/jobs', 'POST', { mode: 'Balanced', scope, base: active.id });
      refresh();
    } finally { setBusy(false); }
  }

  function begin(segment?: Segment) {
    setChanges(active?.segments ?? []);
    setBase(active?.id ?? null);
    setFocus(segment?.id || active?.segments[0]?.id || '');
  }
  function change(segment: Segment) {
    setChanges((value) => value?.map((entry) => entry.id === segment.id ? segment : entry) || null);
  }
  function insert() {
    const startUs = Math.min(time, detail.asset.info.durationUs - 1);
    const segment = { id: crypto.randomUUID(), text: '', startUs, endUs: Math.min(startUs + 2_000_000, detail.asset.info.durationUs) };
    setChanges((value) => [...(value ?? []), segment].sort((a, b) => a.startUs - b.startUs));
    setFocus(segment.id);
  }
  function split(segment: Segment, cursor: number) {
    if (time <= segment.startUs || time >= segment.endUs || cursor <= 0 || cursor >= segment.text.length) return;
    const { words: _words, ...original } = segment;
    const second = { ...original, id: crypto.randomUUID(), startUs: time, text: segment.text.slice(cursor).trim() };
    setChanges((value) => value?.flatMap((entry) => entry.id === segment.id ? [
      { ...original, endUs: time, text: segment.text.slice(0, cursor).trim() }, second,
    ] : [entry]) || null);
    setFocus(second.id);
  }
  function merge(segment: Segment) {
    const index = segments.findIndex((entry) => entry.id === segment.id);
    const next = segments[index + 1];
    if (!next) return;
    setChanges((value) => value?.filter((entry) => entry.id !== next.id).map((entry) => entry.id === segment.id
      ? { ...entry, endUs: Math.max(entry.endUs, next.endUs), text: entry.text + ' ' + next.text, words: undefined } : entry) || null);
  }
  function save() {
    if (!changes || busy || conflict) return;
    setBusy(true);
    void run(async () => {
      await send(endpoint + '/transcript', 'PUT', {
        base, segments: [...changes].sort((a, b) => a.startUs - b.startUs),
      });
      setChanges(null);
      refresh();
    }, '文字起こしの採用版を保存しました。').finally(() => setBusy(false));
  }
  return <section className="panel transcript-panel">
    <div className="panel-heading">
      <div><h2>文字起こし</h2>{active && <p className="muted">{before && before.provider + ' · '}{active.provider} · {active.timeSource}</p>}</div>
      {!changes && <div className="tools">
        {!!segments.length && correction && <button type="button" className="primary" disabled={busy || running}
          onClick={() => void run(() => correct('correction'))}>{adjusting ? '補正案を作成中…' : 'LLMで補正'}</button>}
        <button type="button" onClick={() => begin()}>文字起こしを編集</button>
      </div>}
    </div>
    {!changes && !!segments.length && correction && <p className="muted">
      {correction === 'local' ? '端末内で発話の文脈や用語集を照合します。レクチャーや画面の記録があれば参考にします。'
        : '許可した外部モデルに伏字処理後の発話、プロジェクトの説明、承認済み用語を送ります。'}
      補正案は選んでから採用できます。
    </p>}
    {!changes && !!segments.length && <details className="term-editor">
      <summary>名寄せ辞書・再補正</summary>
      <p className="muted">プロジェクトの用語辞書を使います。同じ正式表記に複数の別名を登録するには、別名ごとに行を追加してください。
        承認済みの別名や読みを正式表記にそろえます。補正対象はこの素材の採用版です。</p>
      <DictionaryRows path={projectUrl(detail.asset.projectId) + '/terms'} run={run} apply={correct}
        llm={!!correction} blocked={busy || running} approve={canReview(detail.role)} />
    </details>}
    {!changes && correcting && !running && !suggestion && job.state === 'succeeded' &&
      <p role="status" className="muted">{job.notices[0]}</p>}
    {!changes && !adjusting && active && suggestion && <CorrectionReview key={suggestion.id}
      original={active} corrected={suggestion} loop={detail.asset.info.audio ? loop : undefined} disabled={busy || running}
      adopt={selected => {
        setBusy(true);
        void run(async () => {
          await send(endpoint + '/transcripts/' + suggestion.id + '/adopt', 'POST', { base: active.id, selected });
          setCompare(''); refresh();
        }, '選択した補正を採用しました。元の版は比較できます。').finally(() => setBusy(false));
      }} />}
    {!changes && !adjusting && active && before && !suggestion && <CorrectionReview key={active.id}
      original={before} corrected={active} loop={detail.asset.info.audio ? loop : undefined} />}
    {changes && <div className="notice"><span role="status">未保存{conflict ? ' · サーバーの採用版に更新があります' : ''}</span>
      <div className="tools"><button type="button" onClick={() => setChanges(null)}>編集を終了</button>
        <button type="button" className="primary" disabled={busy || !!conflict} onClick={save}>採用版を保存</button></div></div>}
    {conflict && <details open><summary>現在の採用版と未保存の編集を比較</summary>
      <div className="diff-columns"><div><h3>現在の採用版</h3>{active?.segments.map((s) => <p key={s.id}>{clock(s.startUs)} {s.text}</p>)}</div>
        <div><h3>未保存の編集</h3>{changes?.map((s) => <p key={s.id}>{clock(s.startUs)} {s.text}</p>)}</div></div>
      <button type="button" onClick={() => {
        if (window.confirm('比較した内容で現在の採用版を更新できるようにしますか？')) setBase(active?.id ?? null);
      }}>比較した版を保存対象にする</button></details>}
    {!changes && detail.asset.info.video && <button type="button" className="link" onClick={openTimeline}>
      この発話と画面をレクチャーで確認
    </button>}
    <label className="check follow"><input type="checkbox" checked={follow}
      onChange={(event) => setFollow(event.target.checked)} />再生位置に追従</label>
    {segments.length === 0 && <p className="muted">{active ? '認識された発話はありません。' : '文字起こしを準備しています。'}</p>}
    <div className="transcript-list" ref={list}>
      {segments.map((segment) => <article className={'transcript-row ' + (segment.id === playing ? 'current' : '')}
        key={segment.id} data-current={segment.id === playing}>
        <button type="button" className="time-link" aria-label={clock(segment.startUs, true) + ' の発話へ移動'}
          onClick={() => seek(segment.startUs)}>{clock(segment.startUs)}</button>
        <div>
          {segment.speaker && <small>{segment.speaker}</small>}
          <p>{segment.words?.length ? segment.words.map((word, index) => <button type="button" className={'word '
            + (time >= word.startUs && time < word.endUs ? 'active-word' : '')}
            // biome-ignore lint/suspicious/noArrayIndexKey: 語句は ID を持たず、同一時刻の語句が重複し得る読み取り専用の配列で並べ替えない
            key={index} onClick={() => seek(word.startUs)}>{word.text}</button>)
            : segment.text || '（発話を入力）'}</p>
          <div className="tools small-tools">
            <button type="button" className="link" onClick={() => loop(segment)}>区間ループ</button>
            <button type="button" className="link" onClick={() => changes ? setFocus(segment.id) : begin(segment)}>編集</button>
            {!changes && <>{!detail.asset.info.video && <button type="button" className="link" onClick={() => onKnowledge(segment)}>知識に追加</button>}
              {detail.asset.info.video && <button type="button" className="link" onClick={() => displayCandidate(segment.id)}>画像候補</button>}</>}
          </div>
        </div>
      </article>)}
    </div>
    {changes && <>
      {current && <SegmentEditor key={current.id} entry={current} time={time} max={detail.asset.info.durationUs}
        onChange={change} split={split} merge={() => merge(current)} canMerge={segments.at(-1)?.id !== current.id}
        remove={() => { setChanges((value) => value?.filter((entry) => entry.id !== current.id) ?? null); setFocus(''); }} />}
      <button type="button" onClick={insert}>再生位置に発話を追加</button>
    </>}
    {active && <details className="version-compare">
      <summary>文字起こしの版を比較</summary>
      <p className="muted">採用版 {active.id} · {dateLabel(active.createdAt)}</p>
      <label>比較する版<select value={compare} onChange={(event) => setCompare(event.target.value)}>
        <option value="">版を選択</option>
        {detail.transcripts.filter((track) => track.id !== active.id).map((track) => <option value={track.id} key={track.id}>
          {track.provider} · {dateLabel(track.createdAt)}</option>)}
      </select></label>
      {alternate && <TranscriptDiff active={active} alternate={alternate} seek={seek} />}
      {alternate && <button type="button" className="primary" disabled={!!changes || busy} onClick={() => {
        setBusy(true);
        void run(async () => {
          await send(endpoint + '/transcripts/' + alternate.id + '/adopt', 'POST', { base: active.id });
          setCompare(''); refresh();
        }, '選択した版を文字起こしの採用版にしました。').finally(() => setBusy(false));
      }}>比較した版を採用</button>}
    </details>}
  </section>;
}

function CorrectionReview({ original, corrected, loop, disabled, adopt }: {
  original: Transcript; corrected: Transcript; loop?: (segment: Segment) => void;
  disabled?: boolean; adopt?: (selected: string[]) => void;
}) {
  const [excluded, setExcluded] = useState<string[]>([]);
  const old = new Map(original.segments.map(s => [s.id, s]));
  const changes = corrected.segments.flatMap(after => {
    const before = old.get(after.id);
    return before && before.text !== after.text ? [{ before, after }] : [];
  });
  const selected = changes.map(c => c.after.id).filter(id => !excluded.includes(id));
  if (!changes.length) return null;
  return <details className="correction-review" open={!!adopt}>
    <summary>{adopt ? corrected.provider + '案' : '採用した' + corrected.provider}　{changes.length} 件</summary>
    {changes.map(({ before, after }) => <div className="diff-row" key={after.id}>
      <div>
        {loop ? <button type="button" className="time-link" onClick={() => loop(before)}>{clock(before.startUs)} 原音</button>
          : <small>{clock(before.startUs)}</small>}
        {adopt && <label className="check"><input type="checkbox" checked={!excluded.includes(after.id)}
          onChange={e => setExcluded(e.target.checked ? excluded.filter(id => id !== after.id) : [...excluded, after.id])} />採用</label>}
      </div>
      <div><p><small>原文</small>{before.text}</p><p><small>{adopt ? '補正案' : '採用版'}</small>{after.text}</p></div>
    </div>)}
    {adopt && <button type="button" className="primary" disabled={disabled || !selected.length}
      onClick={() => adopt(selected)}>選んだ {selected.length} 件を採用</button>}
  </details>;
}

function SegmentEditor({ entry, time, max, onChange, split, merge, canMerge, remove }: {
  entry: Segment; time: number; max: number; onChange: (entry: Segment) => void;
  split: (segment: Segment, cursor: number) => void; merge: () => void; canMerge: boolean; remove: () => void;
}) {
  const text = useRef<HTMLTextAreaElement>(null);
  return <div className="subpanel stack">
    <div className="fields">
      <label>開始（秒）<input type="number" min={0} max={max / 1e6} step="0.001" defaultValue={entry.startUs / 1e6}
        onBlur={(event) => onChange({ ...entry, startUs: Math.round(Number(event.target.value) * 1e6) })} /></label>
      <label>終了（秒）<input type="number" min={0} max={max / 1e6} step="0.001" defaultValue={entry.endUs / 1e6}
        onBlur={(event) => onChange({ ...entry, endUs: Math.round(Number(event.target.value) * 1e6) })} /></label>
      <label>話者<input value={entry.speaker || ''} maxLength={100} onChange={(event) => onChange({ ...entry, speaker: event.target.value })} /></label>
    </div>
    <label>発話<textarea aria-label="発話" ref={text} value={entry.text} rows={3} maxLength={6000}
      onChange={(event) => onChange({ ...entry, text: event.target.value })} /></label>
    <div className="tools">
      <button type="button" disabled={time <= entry.startUs || time >= entry.endUs} onClick={() => split(entry, text.current?.selectionStart ?? 0)}>再生時刻とカーソルで分割</button>
      <button type="button" disabled={!canMerge} onClick={merge}>次の発話と統合</button>
      <button type="button" onClick={remove}>発話を削除</button>
    </div>
  </div>;
}

function TranscriptDiff({ active, alternate, seek }: { active: Transcript; alternate: Transcript; seek: (at: number) => void }) {
  const byId = new Map(active.segments.map((segment) => [segment.id, segment]));
  const used = new Set<string>();
  const added = alternate.segments.flatMap((segment) => {
    const prior = byId.get(segment.id) ?? active.segments.find((entry) => !used.has(entry.id) &&
      Math.min(entry.endUs, segment.endUs) - Math.max(entry.startUs, segment.startUs) > (segment.endUs - segment.startUs) / 2);
    if (prior) used.add(prior.id);
    return prior && prior.text === segment.text && prior.startUs === segment.startUs && prior.endUs === segment.endUs
      && prior.speaker === segment.speaker && JSON.stringify(prior.words) === JSON.stringify(segment.words) ? []
      : [{ before: prior, after: segment, at: segment.startUs }];
  });
  const differences = [...added, ...active.segments.filter((s) => !used.has(s.id))
    .map((before) => ({ before, after: undefined, at: before.startUs }))].sort((a, b) => a.at - b.at);
  return <div className="diff-list">
    <p>{differences.length === 0 ? '差分はありません。' : differences.length + ' 件の差分'}</p>
    {differences.map(({ before, after, at }, index) =>
      // biome-ignore lint/suspicious/noArrayIndexKey: 差分行は ID を持たない派生データで、描画のたびに時刻順に再計算される読み取り専用の表示
      <div className="diff-row" key={index}>
      <button type="button" className="time-link" onClick={() => seek(at)}>{clock(at, true)}</button>
      <div><p><small>採用版</small> {before?.text || '—'}</p><p><small>比較版</small> {after?.text || '—'}</p>
        {after?.words?.length ? <small>語句時刻 {after.words.length} 件</small> : <small>語句時刻なし</small>}</div>
    </div>)}
  </div>;
}
