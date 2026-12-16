import { useEffect, useRef, useState } from 'react';
import type { CandidateGroup, Evidence, Job, JobScope, Mode, Segment, TeachingNote } from '../../src/contracts.js';
import {
  assetUrl, bytesLabel, canEdit, clock, dateLabel, groupKey, modeOptions, projectUrl, send, stageLabel, useRemote,
  type Capabilities, type Detail, type Project, type Run,
} from './client.js';
import { Player, type PlayerControl } from './player.js';
import { EvidenceReview } from './evidence-review.js';
import { KnowledgeReview } from './knowledge-review.js';
import { TranscriptReview } from './transcript-review.js';
import { Documents } from './documents.js';
import { SpeakerMap } from './people.js';
import { ScenarioReview } from './scenario-review.js';
import { SceneTimeline } from './scene-timeline.js';
import { DeleteAssetButton } from './delete-asset.js';

type Tab = 'kt' | 'timeline' | 'transcript' | 'speakers' | 'evidence' | 'scenarios' | 'knowledge' | 'documents';
const tabLabels: Record<Tab, string> = {
  timeline: 'レクチャー', kt: 'KT・Playwright', transcript: '文字起こし', speakers: '話者', evidence: '根拠候補', scenarios: '操作手順', knowledge: '知識レビュー', documents: '資料出力',
};

export function Workspace({ id, seekAt, itemId, noteId, evidenceId, section, projects, capabilities, run, refreshProjects }: {
  noteId: string | null; evidenceId: string | null; section: string | null;
  refreshProjects: () => void;
  id: string; seekAt: string | null; itemId: string | null; projects: Project[]; capabilities?: Capabilities; run: Run;
}) {
  const [version, setVersion] = useState(0);
  const result = useRemote<Detail>(assetUrl(id), version);
  const detail = result?.value;
  const [tab, setTab] = useState<Tab>(section === 'documents' ? 'documents' : section === 'knowledge' || itemId || noteId || evidenceId ? 'knowledge' : 'transcript');
  const [time, setTime] = useState(0);
  const [sync, setSync] = useState<'connecting' | 'live' | 'reconnecting'>('connecting');
  const [candidateGroup, setCandidateGroup] = useState<string>();
  const [draft, setDraft] = useState<{ evidence?: Evidence; segment?: Segment; note?: TeachingNote; serial: number }>();
  const endpoint = assetUrl(id);
  const player = useRef<PlayerControl>(null);
  const editable = detail ? canEdit(detail.role) : false;
  const notes = useRemote<TeachingNote[]>(noteId && editable && detail ? projectUrl(detail.asset.projectId) + '/notes' : null);
  const initialRoute = useRef<string | null>(null);
  const refresh = () => setVersion((value) => value + 1);
  const navigate = (us: number) => { player.current?.seek(us); };
  useEffect(() => {
    if (!detail) return;
    if (editable && noteId && !notes) return;
    const route = JSON.stringify([seekAt, itemId, noteId, evidenceId, section]);
    if (initialRoute.current === route) return;
    initialRoute.current = route;
    const at = seekAt === null ? null : Number(seekAt);
    if (at !== null && Number.isSafeInteger(at)) player.current?.seek(at);
    if (itemId || noteId || evidenceId || section === 'knowledge') setTab('knowledge');
    else if (section === 'documents') setTab('documents');
    else if (section === 'scenarios') setTab('scenarios');
    else if (editable && !section && seekAt === null && detail.jobs[0]?.scope === 'playwright') setTab('kt');
    else if (editable && detail.asset.info.video && (section === 'timeline' ||
      (!section && seekAt === null && (detail.lectures?.length || detail.asset.capture === 'screen' && detail.jobs[0]?.scope !== 'media')))) setTab('timeline');
    else if (section === 'transcript') setTab('transcript');
    else if (editable && detail.asset.capture === 'screen' && detail.asset.info.video && (section === 'kt' || (!section && seekAt === null))) setTab('kt');
    if (!editable) return;
    if (at === null && !itemId && !evidenceId && !noteId && ((!section && detail.jobs[0]?.scope !== 'playwright') || section === 'timeline')) {
      const unfinished = detail.lectures?.find(p => p.status === 'pending');
      if (unfinished?.startUs) player.current?.seek(unfinished.startUs);
    }
    const note = notes?.value?.find(n => n.id === noteId);
    const evidence = detail.evidence.find(e => e.id === evidenceId);
    if (note || evidence) setDraft(last => ({ note, evidence, serial: (last?.serial ?? 0) + 1 }));
  }, [seekAt, itemId, detail, editable, noteId, evidenceId, section, notes]);

  useEffect(() => {
    if (!editable) return;
    const events = new EventSource(endpoint + '/events');
    let last = '';
    let fallback: number | null = null;
    events.onopen = () => {
      setSync('live');
      if (fallback !== null) { window.clearInterval(fallback); fallback = null; }
      setVersion((value) => value + 1);
    };
    events.onmessage = (event) => {
      if (event.data !== last) { last = event.data; setVersion((value) => value + 1); }
    };
    events.onerror = () => {
      setSync('reconnecting');
      fallback ??= window.setInterval(() => setVersion((value) => value + 1), 3000);
    };
    return () => {
      events.close();
      if (fallback !== null) window.clearInterval(fallback);
    };
  }, [editable, endpoint]);

  if (!detail) return result?.error ? <p role="alert">{result.error}</p> : <p role="status">素材を読み込んでいます…</p>;
  const { asset } = detail;
  const project = projects.find((entry) => entry.id === asset.projectId);
  const active = detail.transcripts.find((entry) => entry.id === asset.transcriptId) || null;
  const markers = tab === 'timeline' && detail.lectures?.length
    ? detail.lectures.map(p => p.startUs) : [...new Set(detail.evidence.filter(e => !e.scene).map(e => e.startUs))];
  const openKnowledge = (evidence?: Evidence, segment?: Segment) => {
    setDraft((last) => ({ evidence, segment, serial: (last?.serial || 0) + 1 }));
    setTab('knowledge');
  };
  function showGuesses(group?: CandidateGroup) {
    setCandidateGroup(group ? groupKey(group) : undefined);
    setTab('evidence');
  }
  const textOnly = asset.info.format === 'transcript';
  const screen = !!asset.info.video && asset.capture === 'screen' && editable;
  const selectedTab = !editable && (tab === 'kt' || tab === 'timeline' || tab === 'transcript' || tab === 'speakers' || tab === 'evidence' || tab === 'scenarios') ? 'knowledge'
    : (tab === 'kt' && !screen) || (tab === 'timeline' && !asset.info.video) ? 'transcript' : textOnly && tab === 'evidence' ? 'transcript' : textOnly && tab === 'scenarios' ? 'transcript' : tab;
  return <>
    <div className="breadcrumb"><a href="#projects">プロジェクト</a><span aria-hidden="true">/</span>
      <a href={'#p/' + asset.projectId}>{project?.name || '素材一覧'}</a></div>
    <div className="workspace-heading">
      <div><h1>{asset.name}</h1><p>{asset.info.video ? '動画' : asset.info.audio ? '音声' : '文字起こし'} · {clock(asset.info.durationUs)} · {bytesLabel(asset.size)}</p></div>
      {editable && asset.info.video && <a className="button" href={'#p/' + asset.projectId + '?edit=' + asset.id}>動画編集</a>}
      {!!detail.jobs.length && <span className={'badge ' + (detail.jobs[0].state === 'succeeded' ? 'good' : '')}>{jobStatus(detail.jobs[0])}</span>}
    </div>
    <div className="work-grid">
      <aside className="media-column" aria-label="再生と処理">
        {textOnly ? <section className="panel"><h2>文字起こしのみ</h2>
          <p className="muted">文字起こしファイルから取り込んだ素材です。時刻リンクは文字起こし上の位置を示します。話者の対応は「話者」タブで確認できます。</p></section>
          : <Player ref={player} asset={asset} markers={markers} onTime={setTime} viewer={!editable} run={run} />}
        {editable && !textOnly && <Capture detail={detail} time={time} run={run} refreshed={(evidence) => {
          refresh();
          setTab('evidence');
          if (evidence) setCandidateGroup('manual');
        }} />}
        {editable && <Jobs detail={detail} run={run} refresh={refresh} sync={sync} capabilities={capabilities} />}
        {detail.role === 'owner' && <details className="panel deletion"><summary>素材の削除</summary>
          <p>原本、編集版、文字起こし、根拠と知識 {detail.items.length} 件が削除の対象です。出力済みのファイルは配布先で確認してください。</p>
          <DeleteAssetButton asset={asset} run={run} onDeleted={() => {
            refreshProjects();
            location.hash = 'p/' + asset.projectId;
          }} /></details>}
      </aside>
      <section className="review-column" aria-label="レビュー作業">
        <nav className="tabs" aria-label="素材の確認">
          {(Object.keys(tabLabels) as Tab[]).filter((name) => (editable || name === 'knowledge' || name === 'documents')
            && (name !== 'kt' || screen) && (name !== 'timeline' || asset.info.video)
            && !(textOnly && (name === 'evidence' || name === 'scenarios')))
            .map((name) => <button type="button" key={name} aria-pressed={selectedTab === name} onClick={() => setTab(name)}>
              {tabLabels[name]}{name === 'knowledge' && <span>{detail.items.length}</span>}</button>)}
        </nav>
        {editable && selectedTab === 'timeline' && <SceneTimeline detail={detail} time={time} run={run} refresh={refresh}
          seek={navigate} ready={!!capabilities?.screen?.scenes} model={!!capabilities?.screen?.lectures} />}
        <div hidden={selectedTab !== 'transcript'}>{editable && <TranscriptReview detail={detail} correction={capabilities?.correction} active={active} time={time} openTimeline={() => setTab('timeline')}
          run={run} refresh={refresh} seek={navigate} loop={(s) => player.current?.loop(s.startUs, s.endUs)}
          onKnowledge={(segment) => openKnowledge(undefined, segment)} onEvidence={showGuesses} />}</div>
        <div hidden={selectedTab !== 'speakers'}>{editable && selectedTab === 'speakers' && <SpeakerMap assetId={asset.id}
          transcriptId={asset.transcriptId} run={run} seek={navigate} editable={editable} media={!textOnly} onChanged={refresh} />}</div>
        <div hidden={selectedTab !== 'evidence'}>{editable && <EvidenceReview detail={detail} selected={candidateGroup}
          onSelected={setCandidateGroup} seek={navigate} run={run} refresh={refresh} onKnowledge={(entry, segmentId) =>
            openKnowledge(entry, active?.segments.find((segment) => segment.id === segmentId))} />}</div>
        <div hidden={selectedTab !== 'scenarios' && selectedTab !== 'kt'}>{editable && !textOnly && <ScenarioReview detail={detail} time={time}
          kt={selectedTab === 'kt'} open={setTab}
          run={run} refresh={refresh} seek={navigate} capabilities={capabilities} />}</div>
        {editable && noteId && notes && !notes.value?.some(note => note.id === noteId)
          && <p role="alert">{notes.error || 'このメモは見つかりません。'}</p>}
        {editable && evidenceId && !detail.evidence.some(e => e.id === evidenceId) && <p role="alert">この出典は見つかりません。</p>}
        <div hidden={selectedTab !== 'knowledge'}><KnowledgeReview detail={detail} run={run} refresh={refresh} seek={navigate}
          openId={itemId} draft={draft} /></div>
        <div hidden={selectedTab !== 'documents'}><Documents training={section === 'documents'} detail={detail} run={run} refresh={refresh} /></div>
      </section>
    </div>
  </>;
}

function Capture({ detail, time, run, refreshed }: {
  detail: Detail; time: number; run: Run; refreshed: (entry?: Evidence) => void;
}) {
  const { asset } = detail;
  const [kind, setKind] = useState<'audio' | 'video'>(asset.info.video ? 'video' : 'audio');
  const [start, setStart] = useState('0');
  const [end, setEnd] = useState(String(Math.min(5, asset.info.durationUs / 1e6)));
  const [busy, setBusy] = useState(false);
  function capture(type: Evidence['kind'], startUs: number, endUs?: number) {
    if (busy) return;
    setBusy(true);
    void run(async () => {
      const evidence = await send<Evidence>(assetUrl(asset.id) + '/evidence', 'POST', { kind: type, startUs, endUs });
      refreshed(evidence);
    }, '原本から根拠を切り出しました。').finally(() => setBusy(false));
  }
  const at = Math.min(asset.info.durationUs - 1, time);
  return <section className="panel capture">
    <div className="panel-heading"><h2>根拠の切り出し</h2><span className="mono">{clock(at, true)}</span></div>
    {asset.info.video && <button type="button" className="primary" disabled={!asset.playbackReady || busy} onClick={() => capture('image', at)}>
      現在のコマを保存</button>}
    <details><summary>動画・音声の区間を指定</summary>
      <form className="stack" onSubmit={(event) => {
        event.preventDefault();
        capture(kind, Math.round(Number(start) * 1e6), Math.round(Number(end) * 1e6));
      }}>
        <label>種類<select value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}>
          {asset.info.video && <option value="video">動画</option>}{asset.info.audio && <option value="audio">原音</option>}
        </select></label>
        <div className="fields">
          <label>開始（秒）<input type="number" step="0.001" min="0" value={start} required onChange={(event) => setStart(event.target.value)} /></label>
          <label>終了（秒）<input type="number" step="0.001" min="0" max={asset.info.durationUs / 1e6} value={end}
            required onChange={(event) => setEnd(event.target.value)} /></label>
        </div>
        <div className="tools">
          <button type="button" onClick={() => { setStart((at / 1e6).toFixed(3)); }}>現在を開始に指定</button>
          <button type="button" onClick={() => { setEnd((at / 1e6).toFixed(3)); }}>現在を終了に指定</button>
        </div>
        <button type="submit" disabled={!asset.playbackReady || busy || Number(end) <= Number(start)}>クリップを保存</button>
      </form>
    </details>
  </section>;
}

function jobStatus(job: Job) {
  if (job.state !== 'succeeded') return stageLabel[job.state];
  if (job.scope === 'media') return '再生準備済み';
  if (job.scope === 'kt') return 'KT の下書き作成済み';
  return stageLabel[job.state];
}

function Jobs({ detail, run, refresh, sync, capabilities }: {
  detail: Detail; run: Run; refresh: () => void; sync: string; capabilities?: Capabilities;
}) {
  const job = detail.jobs[0];
  const [mode, setMode] = useState<Mode>(job?.mode || 'Fast');
  const [scope, setScope] = useState<JobScope>('all');
  const [section, setSection] = useState(false);
  const [saving, setSaving] = useState(false);
  const active = job?.state === 'queued' || job?.state === 'running';
  function update(action: 'cancel' | 'retry', job: Job) {
    setSaving(true);
    void run(async () => { await send('/api/jobs/' + job.id + '/' + action, 'POST'); refresh(); },
      action === 'cancel' ? 'キャンセルを要求しました。' : '解析ジョブを再登録しました。').finally(() => setSaving(false));
  }
  return <section className="panel">
    <div className="panel-heading"><h2>解析ジョブ</h2>{sync === 'reconnecting' && <small role="status">再接続中</small>}</div>
    {job && <div className="job-state">
      <div className="tools"><span className={'badge ' + (job.state === 'succeeded' ? 'good' : job.state === 'failed' ? 'warn' : '')}>
        {job.cancelRequested && active ? 'キャンセル要求済み' : jobStatus(job)}</span><span className="muted">{job.mode}</span></div>
      <p role="status">{job.scope === 'media' && job.state === 'succeeded' ? '再生用データの準備' : job.stage} {job.progress}%</p><progress max={100} value={job.progress} />
      {job.error && <p role="alert" className="error-text">{job.error}</p>}
      {job.notices.map((notice) => <p className="muted job-note" key={notice}>{notice}</p>)}
      {active && <button type="button" disabled={job.cancelRequested || saving} onClick={() => update('cancel', job)}>キャンセル</button>}
      {!active && ['cancelled', 'failed'].includes(job.state) && <button type="button" disabled={saving} onClick={() => update('retry', job)}>続きから再試行</button>}
    </div>}
    <details><summary>解析をやり直す</summary>
      <form className="stack" onSubmit={(event) => {
        event.preventDefault();
        if (saving || active) return;
        const data = new FormData(event.currentTarget);
        const interval = section && scope !== 'kt' ? {
          startUs: Math.round(Number(data.get('start')) * 1e6), endUs: Math.round(Number(data.get('end')) * 1e6),
        } : undefined;
        setSaving(true);
        void run(async () => {
          await send(assetUrl(detail.asset.id) + '/jobs', 'POST', { mode, scope, section: interval }); refresh();
        }, '解析ジョブを登録しました。').finally(() => setSaving(false));
      }}>
        <div className="fields">
          <label>モード<select value={mode} onChange={(event) => setMode(event.target.value as Mode)}>
            {modeOptions.map((name) => <option key={name}>{name}</option>)}</select></label>
          <label>実行する工程<select value={scope} onChange={(event) => setScope(event.target.value as JobScope)}>
            <option value="all">すべて</option><option value="audio">文字起こし</option><option value="visual">根拠候補</option>
            <option value="knowledge">知識候補</option>
            {detail.asset.info.video && capabilities?.screen?.scenes && <option value="scenes">場面の再抽出と自動注釈</option>}
            {detail.asset.capture === 'screen' && <><option value="kt">KT と Playwright（全編）</option><option value="screen">画面操作のみ</option></>}<option value="alignment" disabled={!capabilities?.aligner}>語句時刻照合</option>
          </select></label>
        </div>
        <label className="check" hidden={scope === 'kt'}><input type="checkbox" checked={section} onChange={(event) => setSection(event.target.checked)} />対象区間を指定</label>
        {section && scope !== 'kt' && <div className="fields">
          <label>開始（秒）<input type="number" name="start" min="0" step="0.001" required defaultValue="0" /></label>
          <label>終了（秒）<input type="number" name="end" min="0.001" step="0.001" max={detail.asset.info.durationUs / 1e6} required /></label>
        </div>}
        <button type="submit" disabled={active || saving}>ジョブを登録</button>
      </form>
    </details>
    {detail.jobs.length > 1 && <details><summary>実行履歴</summary>
      {detail.jobs.slice(1).map((entry) => <p key={entry.id} className="muted">{dateLabel(entry.updatedAt)} · {entry.mode} · {stageLabel[entry.state]}</p>)}
    </details>}
    {!!(job && detail.stages?.some((stage) => stage.jobId === job.id)) && <details><summary>工程の処理時間とモデル設定</summary>
      {detail.stages?.filter((stage) => stage.jobId === job?.id).map((stage) => <p className="muted" key={stage.stage}>
        {({ media: 'メディア準備', speech: '文字起こし', align: '語句時刻の照合', visual: '根拠候補', screen: '画面解析', scenes: '場面の時系列（WebP）', lectures: 'レクチャーの自動注釈', knowledge: '知識候補', kt: 'KT と Playwright' } as Record<string, string>)[stage.stage]}
        {' · '}{(stage.elapsedMs / 1000).toFixed(2)} 秒{stage.providers.length ? ' · ' + stage.providers.join(' / ') : ''}</p>)}
    </details>}
  </section>;
}
