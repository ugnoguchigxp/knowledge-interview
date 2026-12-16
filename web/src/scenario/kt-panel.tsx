import { useState } from 'react';
import type { Job, ScenarioBody, ScenarioItem, Step } from '../../../src/contracts.js';
import { answerStep, ktBlocker, priorInputs, reviewLabels, startUrlOf, unanswered, type Reply } from '../../../src/kt.js';
import { fieldLabel } from '../../../src/scenario-parameters.js';
import type { DraftSetup } from '../../../src/playwright-draft/protocol.js';
import { assetUrl, clock, dateLabel, errorText, scenarioUrl, send, useRemote, type Capabilities, type Detail, type Run } from '../client.js';
import { AutoDraft } from './auto-draft.js';
import { CodePreview } from './code-preview.js';
import type { ScenarioRevision } from './use-scenario-revision.js';
import type { Edit } from './shared.js';
import './kt.css';

type Props = {
  rev: ScenarioRevision; detail: Detail; time: number; seek: (us: number) => void; run: Run; refresh: () => void; capabilities?: Capabilities;
  open: (tab: 'scenarios' | 'knowledge' | 'transcript' | 'speakers' | 'timeline') => void;
};

const stateLabels = { open: '未回答', later: '保留', answered: '回答済み', excluded: '対象外' };
const hasReview = (item: ScenarioItem) => item.draft.body.steps.some(step => step.review);

export function KtPanel({ rev, detail, time, seek, run, open, refresh, capabilities }: Props) {
  const [busy, setBusy] = useState(false);
  const { asset, jobs, items } = detail;
  const latest = jobs[0];
  const running = latest && ['queued', 'running'].includes(latest.state);
  const transcript = detail.transcripts.find(t => t.id === asset.transcriptId);
  const onlyRecording = latest?.scope === 'playwright';
  const count = transcript?.segments.length ?? 0;
  const sceneCount = detail.evidence.filter(e => e.scene).length;
  const drafts = rev.items.filter(item => hasReview(item) || item.draft.body.recordingRange);
  const draft = rev.item && hasReview(rev.item) ? rev.item : undefined;
  const ready = !!capabilities?.screen?.kt;
  const setup = useRemote<DraftSetup>(ready ? assetUrl(asset.id) + '/playwright' : null, sceneCount);
  const automatic = setup?.value?.model && setup.value.frames >= 2;
  const first = rev.item?.draft.body.steps.find(s => s.action === 'navigate');
  const firstUrl = first && rev.item && startUrlOf(rev.item.draft.body, first);
  const initialUrl = firstUrl && /^https?:/.test(firstUrl) ? firstUrl : asset.screen?.navigation?.[0]?.url ?? '';
  const generated = draft ? undefined : drafts.find(item => item.id === rev.item?.id);
  const todo = draft?.draft.body.steps.filter(unanswered).length;
  const pending = (progress: number) => running && latest.scope === 'kt' && latest.progress <= progress;
  const missing = latest?.scope === 'kt' && !running && !count && asset.info.audio;
  const extract = () => {
    if (busy || running || !ready) return;
    setBusy(true);
    void run(async () => {
      await send<Job>(assetUrl(asset.id) + '/jobs', 'POST', { mode: latest?.mode || 'Balanced', scope: 'kt' });
      refresh();
    }, 'この録画から KT を抽出します。').finally(() => setBusy(false));
  };
  return <div className="stack kt">
    {capabilities?.brave && detail.role === 'owner' && rev.items.length > 0 && <div className="tools">
      <button type="button" onClick={() => open('scenarios')}>保存済みの手順の検証へ</button>
      <small>「検証」でログイン済みの Brave を選ぶと、AI へ送信せず新しいタブで再生できます。</small>
    </div>}
    {setup?.value && <AutoDraft setup={setup.value} detail={detail} items={rev.items} initialUrl={initialUrl} time={time} seek={seek}
      disabled={rev.busy || !!rev.edit?.dirty || !!rev.stale || running} timeline={() => open('timeline')}
      queued={() => { rev.chooseLatest(); rev.reload(); refresh(); }}
      saved={item => { rev.choose(item.id); rev.reload(); refresh(); }} />}
    {setup?.error && <p className="notice">自動作成の設定を取得できません。{setup.error}</p>}
    {generated && rev.edit?.id === generated.id && <section className="panel stack">
      <h2>{generated.draft.body.title}</h2>
      <p>操作ごとに実画面を確認した下書きです。通しでの再実行と承認は「操作手順」で行います。</p>
      <div className="tools"><a className="button" href={scenarioUrl(generated.id) + '/export?audience=review&format=script'} download>Playwright ZIP</a>
        <small>変数を残し、入力例と証拠画像を除いて出力します。</small>
        <button type="button" onClick={() => open('scenarios')}>手順の編集・検証へ</button></div>
      <CodePreview edit={rev.edit} item={generated} asset={asset} secrets={rev.projectSecrets} />
    </section>}
    <section className="panel stack">
      <div className="panel-heading"><h2>{onlyRecording ? '録画からの作成状況' : '録画から仕事を引き継ぐ'}</h2>
        <span className="badge">{asset.playbackReady ? '再生準備済み' : '再生準備中'}</span></div>
      <div className="kt-progress">
        <button type="button" onClick={() => open('transcript')}>文字起こし<strong>{count ? count + ' 発話' :
          !asset.info.audio ? '音声なし' : pending(30) ? '処理中' : missing ? '要確認' : '未取得'}</strong></button>
        <button type="button" onClick={() => open('timeline')}>レクチャー<strong>{detail.lectures?.length ? detail.lectures.length + ' 件' : sceneCount ? sceneCount + ' 枚' :
          running && (latest.scope === 'scenes' || pending(81)) ? '抽出中' : '未取得'}</strong></button>
        <button type="button" onClick={() => open('knowledge')}>KT の候補<strong>{items.length ? items.length + ' 件' :
          pending(84) ? '抽出中' : '未取得'}</strong></button>
        <button type="button" onClick={() => open('scenarios')}>操作手順<strong>{drafts.length ? '下書き ' + drafts.length + ' 件' :
          pending(95) ? '準備中' : '未作成'}</strong></button>
      </div>
      {!ready && capabilities && <p role="alert">保存済みの下書きは閲覧できます。抽出・回答の保存・ZIP 出力には、サーバーとワーカーを再起動して画面を再読み込みしてください。</p>}
      {running && <div role="status"><p>{latest.stage}　{latest.progress}%</p><progress max={100} value={latest.progress} /></div>}
      {latest?.error && <p className="error-text" role="alert">{latest.error}</p>}
      {onlyRecording && <p>画面の変化と文字から手順を推定します。この処理では文字起こしや KT 抽出を行いません。</p>}
      {!onlyRecording && !drafts.length && <p>原本の画面と発話から、操作・判断・例外を整理します。開始 URL は後で回答できます。
        {count > 0 && '採用中の文字起こしを使います。'}</p>}
      {!onlyRecording && (missing || (!asset.info.audio && !count)) && <p className="notice">発話を取得できていません。
        <button type="button" className="link" onClick={() => open('speakers')}>字幕を追加する</button>か、音声認識の設定を確認してください。</p>}
      {(latest?.scope === 'kt' || latest?.scope === 'playwright') && latest.notices.length > 0 && <details><summary>解析からのお知らせ（{latest.notices.length} 件）</summary>
        {latest.notices.map(n => <p key={n}>{n}</p>)}</details>}
      {!running && !onlyRecording && (!drafts.length || missing) && <button type="button" className="primary" disabled={busy || !ready}
        onClick={extract}>この録画から KT を抽出</button>}
      {rev.list?.error && <p role="alert">{rev.list.error}</p>}
      {drafts.length > 0 && (!draft || drafts.length > 1) && <label>保存した下書き
        <select value={draft?.id ?? generated?.id ?? ''} onChange={e => rev.choose(e.target.value)}>
          {!draft && !generated && <option value="" disabled>下書きを選択してください</option>}
          {drafts.map(item => <option key={item.id} value={item.id}>{dateLabel(item.createdAt)}　{item.draft.body.title}</option>)}
        </select></label>}
    </section>
    {draft && rev.edit?.id === draft.id && <details className="kt-manual" key={draft.id}
      open={!automatic || !!draft.draft.body.recordingRange}>
      <summary>{draft.draft.body.recordingRange?.method === 'recording' ? '録画から作成した手順とコード' : '録画のメモから手動で編集'}{todo ? '（未確認 ' + todo + ' 件）' : ''}</summary>
      <Questions detail={detail} rev={rev} edit={rev.edit} item={draft} seek={seek} open={open} ready={ready} />
    </details>}
    {(!!drafts.length || onlyRecording) && !missing && <details className="panel"><summary>{onlyRecording ? '別途 KT を抽出する' : '録画からもう一度抽出する'}</summary>
      {onlyRecording && <p>KT 抽出には別の設定が適用されます。設定によっては音声・文字起こし・画面画像を外部に送信します。</p>}
      <p>採用中の文字起こしを使い、既存の回答は元の下書きに残します。新しい下書きはここで選べます。</p>
      <button type="button" disabled={busy || running || !ready || rev.edit?.dirty} onClick={extract}>{onlyRecording ? 'この録画から KT を抽出' : 'この録画から KT を再抽出'}</button></details>}
  </div>;
}

function Questions({ rev, detail, edit, item, seek, open, ready }: Pick<Props, 'rev' | 'detail' | 'seek' | 'open'> & {
  edit: Edit; item: ScenarioItem; ready: boolean;
}) {
  const [selected, select] = useState('');
  const local = edit.body.recordingRange?.method === 'recording';
  const [code, showCode] = useState(local && !edit.body.steps.some(unanswered));
  const rows = edit.body.steps.filter(s => s.review);
  const pending = rows.filter(unanswered);
  const blocker = ktBlocker(edit.body);
  const current = rows.find(s => s.id === selected) ?? pending.find(s => s.review?.state === 'open') ?? pending[0] ?? rows[0];
  if (!current?.review) return null;
  const review = current.review;
  const knowledge = detail.items.find(k => current.knowledgeIds.includes(k.id));
  const evidence = detail.evidence.filter(e => e.id === current.evidence.before || e.id === current.evidence.after
    || knowledge?.draft.body.claims.some(c => c.evidenceIds.includes(e.id)));
  const lines = rev.segments.filter(s => current.segmentIds.includes(s.id));
  const moments = [...new Set([current.span?.startUs, ...evidence.map(e => e.startUs), ...lines.map(s => s.startUs)]
    .filter((v): v is number => v !== undefined))].sort((a, b) => a - b);
  const choose = (s: Step) => {
    select(s.id);
    showCode(false);
    if (s.span) seek(s.span.startUs);
  };
  const save = async (body: ScenarioBody) => {
    const saved = await rev.save(body);
    if (!saved) return;
    const remaining = saved.draft.body.steps.filter(unanswered);
    const next = remaining.find(s => s.review?.state === 'open') ?? remaining.find(s => s.id !== current.id);
    if (next) choose(next);
    else showCode(true);
  };
  return <section className="panel stack">
    <div className="panel-heading"><div><h2>{edit.body.title}</h2>
      <small>{rows.length - pending.length} / {rows.length} 件を確認　·　{rows.filter(s => s.review?.state === 'later').length} 件保留</small></div>
      <button type="button" onClick={() => showCode(!code)}>{code ? '質問に戻る' : 'コードを見る'}</button></div>
    {local && <div className="stack">
      <small>操作 {edit.body.steps.filter(s => s.review?.state !== 'excluded').length} 件　·　実行時の変数 {edit.body.parameters.length} 件</small>
      <ol className="kt-results">{edit.body.steps.map((s, i) => <li key={s.id}>
        {s.span ? <button className="time-link" type="button" onClick={() => seek(s.span!.startUs)}>{clock(s.span.startUs)}</button> : <span>{i + 1}</span>}
        <span>{s.intent || s.action}{s.value?.kind === 'param' && <strong>　{fieldLabel(s)} ← {s.value.name}</strong>}
          {unanswered(s) && '（要確認）'}{s.review?.state === 'excluded' && '（対象外）'}</span>
      </li>)}</ol>
    </div>}
    <progress value={rows.length - pending.length} max={rows.length} aria-label="KT の確認状況" />
    {edit.transcriptId !== detail.asset.transcriptId && <p className="notice">文字起こしの版が変わりました。引用は抽出時の版です。再抽出するか、根拠を確認してください。</p>}
    {(rev.stale || edit.dirty) && <p className="notice">{rev.stale || '操作手順に未保存の変更があります。操作手順で先に保存してください。'}</p>}
    {!code && <>
      <label>確認する場面<select value={current.id} onChange={e => choose(rows.find(s => s.id === e.target.value)!)}>
        {rows.map((s, i) => <option key={s.id} value={s.id}>{i + 1}　{stateLabels[s.review!.state]}　{clock(s.span?.startUs ?? 0)}　{s.intent}</option>)}
      </select></label>
      <div className="kt-prompt">
        <div className="tools"><span className="badge">{reviewLabels[review.kind]}</span>
          <strong>{current.intent}</strong><small>{stateLabels[review.state]}</small></div>
        {knowledge && <div className="kt-facts">{knowledge.draft.body.claims.map((claim, i) =>
          // biome-ignore lint/suspicious/noArrayIndexKey: 引用は読み取り専用
          <p key={i}><b>{claim.source}</b>　{claim.text}</p>)}
          {knowledge.draft.body.conditions && <p>条件　{knowledge.draft.body.conditions}</p>}</div>}
        {!!moments.length && <div className="tools"><small>原本を確認</small>{moments.map(t =>
          <button key={t} type="button" className="time-link" onClick={() => seek(t)}>{clock(t, true)}</button>)}</div>}
        {!!lines.length && <details><summary>根拠の発話を読む</summary>
          {lines.map(line => <p key={line.id}><button type="button" className="time-link" onClick={() => seek(line.startUs)}>
            {clock(line.startUs)}</button> {line.text}</p>)}</details>}
        <h3>{review.prompt}</h3>
        <AnswerForm key={current.id + edit.base} body={edit.body} step={current} disabled={!ready || rev.busy || edit.dirty || !!rev.stale}
          save={save} />
      </div>
    </>}
    {code && <>
      <p className="notice">{blocker ? blocker + ' 生成したテストはスキップされます。' :
        'この下書きは未検証です。実行前に接続先、画面要素と入力データを確認してください。'}</p>
      <CodePreview edit={edit} item={item} asset={detail.asset} secrets={rev.projectSecrets} />
      <div className="tools">
        {ready && <a className="button" href={scenarioUrl(item.id) + '/export?audience=review&format=script'} download>保存版の Playwright ZIP</a>}
        <button type="button" onClick={() => open('scenarios')}>手順の編集・検証へ</button>
      </div>
    </>}
    <section className="kt-index" aria-label="引き継ぐ内容">
      {rows.map(s => <button key={s.id} type="button" aria-pressed={current.id === s.id && !code} onClick={() => choose(s)}>
        <span>{clock(s.span?.startUs ?? 0)}</span><strong>{s.intent.replace(/^\d+:\d{2}　/, '')}</strong>
        <span className={'badge ' + (unanswered(s) ? 'warn' : 'good')}>{stateLabels[s.review!.state]}</span>
      </button>)}
    </section>
    <button type="button" className="link" onClick={() => open('scenarios')}>操作手順の詳細を開く</button>
  </section>;
}

const fields = {
  human: '担当者に依頼する内容', click: 'クリックする表示名', fill: '入力欄のラベル',
  select: '選択欄のラベル', expectParam: '表示を確認する変数', expect: '確認する表示文字', url: '検証環境の開始 URL',
};

function AnswerForm({ body, step, disabled, save }: {
  body: ScenarioBody; step: Step; disabled: boolean; save: (body: ScenarioBody) => Promise<void>;
}) {
  const review = step.review!;
  const start = review.kind === 'start';
  const finish = review.kind === 'finish';
  const refs = priorInputs(body, step.id);
  const textRef = step.expect[0]?.kind === 'exactText' ? step.expect[0].text : undefined;
  const initial = start ? 'url' : step.action === 'assert' ? textRef?.kind === 'param' ? 'expectParam' : 'expect'
    : step.action === 'fill' || step.action === 'select' || step.action === 'click' ? step.action : finish ? 'expect' : 'human';
  const [action, setAction] = useState<keyof typeof fields>(initial);
  const label = fieldLabel(step);
  const [text, setText] = useState(start ? startUrlOf(body, step)
    : initial === 'human' ? step.value?.kind === 'human' && step.source !== '未確認' ? step.value.message : ''
      : label || step.expect[0]?.target?.text || '');
  const [param, setParam] = useState(step.value?.kind === 'param' ? step.value.name : textRef?.kind === 'param' ? textRef.name : '');
  const [error, setError] = useState('');
  const variable = action === 'fill' || action === 'select';
  function apply(reply: Reply) {
    if (disabled) return;
    setError('');
    try { void save(answerStep(body, step.id, reply)); } catch (e) { setError(errorText(e)); }
  }
  return <form className="stack" onSubmit={event => {
    event.preventDefault();
    apply({ action, text, parameter: param });
  }}>
    {start ? <small>録画から確定できない場合は保留できます。URL の保存で接続や検証は行いません。
      {step.action === 'human' && review.state === 'answered' && ' 現在は人がログインして開始します。'}</small>
      : <label>手順への反映方法<select disabled={disabled} value={action} onChange={e => {
        const next = e.target.value as keyof typeof fields;
        if (next === 'expectParam' || action === 'expectParam') setParam('');
        setAction(next); setText(next === 'human' ? '' : label); setError('');
      }}>
        <option value="human">人に判断や操作を依頼</option>
        <option value="expect">表示された文字を確認</option>
        {!!refs.length && <option value="expectParam">先に入力・選択した値の表示を完全一致で確認</option>}
        {!finish && <><option value="click">クリック（実行時に再確認）</option>
          <option value="fill">変数を入力</option><option value="select">変数を選択</option></>}
      </select></label>}
    <label htmlFor="kt-reply">{fields[action]}{action === 'expectParam'
      ? <select id="kt-reply" disabled={disabled} required value={param} onChange={e => setParam(e.target.value)}>
          <option value="">変数を選択</option>
          {refs.map(p => <option key={p.name} value={p.name}>{p.name}　{p.description}</option>)}
        </select> : action === 'human'
      ? <textarea id="kt-reply" value={text} rows={2} disabled={disabled} required maxLength={500} onChange={e => setText(e.target.value)} />
      : <input id="kt-reply" type={start ? 'url' : 'text'} value={text} autoComplete="off" placeholder={start ? 'https://…' : ''}
        disabled={disabled} required maxLength={start ? 2000 : 200} onChange={e => setText(e.target.value)} />}</label>
    {variable && <label>実行時の変数名<input placeholder="ITEM_CODE" autoComplete="off" disabled={disabled} required
      maxLength={64} value={param} onChange={e => setParam(e.target.value.toUpperCase())} /></label>}
    <small>パスワードやトークンは入力しないでください。回答は操作手順の新しい版として保存されます。</small>
    {error && <p role="alert" className="error-text">{error}</p>}
    <div className="tools">
      <button type="submit" className="primary" disabled={disabled}>回答を保存して次へ</button>
      {!start && !finish && step.source !== '未確認' && ['click', 'check', 'uncheck'].includes(step.action) && unanswered(step) &&
        <button type="button" disabled={disabled} onClick={() => apply({ action: 'accept' })}>元の操作候補を採用</button>}
      {start && <button type="button" disabled={disabled} onClick={() => apply({ action: 'human' })}>人がログインして開始</button>}
      {!start && !finish && <button type="button" disabled={disabled} onClick={() => apply({ action: 'exclude' })}>実行対象から外す</button>}
      <button type="button" className="link" disabled={disabled} onClick={() => apply({ action: 'later' })}>後で答える</button>
    </div>
  </form>;
}
