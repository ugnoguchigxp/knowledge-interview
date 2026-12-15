import { PublishConsent } from './publish-consent.js';
import { useState, type FormEvent } from 'react';
import type { Role } from '../../src/contracts.js';
import {
  assetUrl, canEdit, canReview, clock, dateLabel, projectUrl, request, send, useRemote, type Project, type Run,
} from './client.js';

// サーバーの src/people.ts と同じ形。Webはブラウザ向けに型だけを持つ。
const categories = ['専門領域', '主張・意見', '判断基準', '経験', '懸念・課題', '役割・話し方'] as const;
type Category = (typeof categories)[number];
type Source = '発話' | '推定' | '未確認';
type Finding = { category: Category; text: string; source: Source; refs: { assetId: string; segmentId: string }[] };
type ProfileBody = { summary: string; findings: Finding[]; questions: string[] };
export type Person = {
  id: string; projectId: string; name: string; note: string; consent: boolean; consentNote: string;
  consentActor: string | null; consentAt: string | null; profileId: string | null; approvedProfileId: string | null; updatedAt: string;
  publishFace?: boolean; publishVoice?: boolean; publishNote?: string; publishActor?: string | null; publishAt?: string | null;
};
type PersonRow = Person & { meetings: number; segments: number; speakingUs: number };
type SpeakerRow = {
  label: string; participantId: string | null; segments: number; speakingUs: number; chars: number;
  firstUs: number; lastUs: number; share: number; samples: { segmentId: string; startUs: number; endUs: number; text: string }[];
};
type Speakers = {
  transcriptId: string | null; provider: string; rows: SpeakerRow[]; unlabeled: { segments: number; speakingUs: number };
  participants: number; totalUs: number; people: Person[];
};
type Profile = { id: string; body: ProfileBody; origin: 'generated' | 'human'; provider: string; actor: string; createdAt: string };
type Reference = { assetId: string; meeting: string; segmentId: string; startUs: number; endUs: number; text: string };
type PersonDetail = {
  participant: Person; role: Role; profile: Profile | null; references: Reference[];
  history: Omit<Profile, 'body'>[];
  stats: {
    meetings: { assetId: string; name: string; createdAt: string; labels: string[]; segments: number; speakingUs: number; share: number }[];
    segments: number; speakingUs: number; chars: number; terms: { term: string; count: number }[];
  };
  utterances: Reference[]; total: number;
};
type LearningSummary = { participantId: string; name: string; consent: boolean; meetings: number; utterances: number; dialoguePairs: number; skippedPairs: number }[];

const percent = (value: number) => Math.round(value * 100) + '%';
const minutes = (us: number) => us >= 60e6 ? (us / 60e6).toFixed(1) + ' 分' : Math.round(us / 1e6) + ' 秒';
const personUrl = (id: string) => '/api/participants/' + id;
const generic = (label: string) => /^(?:speaker|spk|話者|発言者|参加者|guest|unknown|不明)[\s_-]*\d*$/iu.test(label.trim());
const timeLink = (assetId: string, startUs: number) => '#a/' + assetId + '?at=' + startUs;

function Share({ value, label }: { value: number; label: string }) {
  return <span className="share" title={label + ' ' + percent(value)}>
    <span className="share-bar" aria-hidden="true"><i style={{ width: Math.max(2, value * 100) + '%' }} /></span>
    <span className="mono">{percent(value)}</span>
  </span>;
}

/** Teams等の文字起こし（話者付き）を、録画・録音の素材に新しい版として取り込む。 */
export function TranscriptImport({ assetId, base, run, onImported }: {
  assetId: string; base: string | null; run: Run; onImported: () => void;
}) {
  const [file, setFile] = useState<File>();
  const [busy, setBusy] = useState(false);
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    if (!file || busy) return;
    setBusy(true);
    const body = new FormData();
    body.append('file', file);
    void run(async () => {
      const result = await request<{ segments: number; dropped: number; speakers: string[] }>(assetUrl(assetId) + '/transcripts/import'
        + (base ? '?base=' + encodeURIComponent(base) : ''), { method: 'POST', body });
      onImported();
      return result;
    }, '文字起こしを取り込み、採用中の版にしました。').finally(() => setBusy(false));
  }}>
    <label>会議の文字起こし（Teams の VTT・DOCX、SRT、テキスト）
      <input type="file" accept=".vtt,.srt,.txt,.docx" onChange={(event) => setFile(event.target.files?.[0])} disabled={busy} /></label>
    <p className="muted">話者名の付いた発話を新しい版として保存し、採用します。録画の時刻と対応しない部分は取り込みません。
      人名の話者は同じ名前の参加者に対応付け、いなければ参加者として登録します（学習利用の同意は未記録の状態です）。同意を記録済みの参加者には自動で対応付けません。</p>
    <button type="submit" className="primary" disabled={!file || busy}>{busy ? '取り込み中…' : '取り込んで採用'}</button>
  </form>;
}

/** 会議の話者ラベルごとの発言量と、参加者への対応付け。 */
export function SpeakerMap({ assetId, transcriptId, run, seek, editable, media, onChanged }: {
  assetId: string; transcriptId: string | null; run: Run; seek: (us: number) => void; editable: boolean; media: boolean;
  onChanged: () => void;
}) {
  const [version, setVersion] = useState(0);
  const result = useRemote<Speakers>(assetUrl(assetId) + '/speakers', String(version) + (transcriptId ?? ''));
  const [naming, setNaming] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const data = result?.value;
  function link(body: { label: string; participantId: string | null } | { label: string; name: string }) {
    setSaving(true);
    void run(async () => {
      await send(assetUrl(assetId) + '/speakers', 'PUT', body);
      setVersion((value) => value + 1);
      setNaming(null);
    }, '話者の対応を保存しました。').finally(() => setSaving(false));
  }
  return <div className="stack">
    {media && editable && <details className="panel">
      <summary>会議の文字起こしを取り込む</summary>
      <TranscriptImport assetId={assetId} base={transcriptId} run={run} onImported={() => { setVersion((v) => v + 1); onChanged(); }} />
    </details>}
    <section className="panel">
      <div className="panel-heading"><h2>参加者と発言</h2>
        {data && <span className="badge">{data.participants} 名</span>}</div>
      {result?.error && <p role="alert">{result.error}</p>}
      {!data && !result?.error && <p role="status">話者を集計しています…</p>}
      {data && !data.transcriptId && <p className="muted">採用中の文字起こしがありません。</p>}
      {data?.transcriptId && <p className="muted">文字起こし: {data.provider} · 話者ラベル {data.rows.length} 件 · 発話時間 {minutes(data.totalUs)}</p>}
      {!!data?.unlabeled.segments && <p className="muted">話者のない発話が {data.unlabeled.segments} 件（{minutes(data.unlabeled.speakingUs)}）あります。
        Teams の文字起こしを取り込むか、Balanced 以上の解析で話者分離（KI_DIARIZATION_MODEL）を使うか、文字起こしタブで話者を入力してください。</p>}
      <div className="speaker-list">
        {data?.rows.map((row) => {
          const person = data.people.find((entry) => entry.id === row.participantId);
          return <article className="speaker-row" key={row.label}>
            <header>
              <div><strong>{row.label}</strong>
                {person && <> → <a href={'#person/' + person.id}>{person.name}</a></>}
                {person && <span className={'badge ' + (person.consent ? 'good' : '')}>{person.consent ? '学習利用の同意あり' : '同意未記録'}</span>}</div>
              <Share value={row.share} label="発話時間の割合" />
            </header>
            <p className="muted">{row.segments} 件 · {minutes(row.speakingUs)} · {row.chars.toLocaleString('ja-JP')} 字 · {clock(row.firstUs)}–{clock(row.lastUs)}</p>
            <ul className="speaker-samples">{row.samples.map((sample) => <li key={sample.segmentId}>
              <button type="button" className="link mono" onClick={() => seek(sample.startUs)}>{clock(sample.startUs)}</button> {sample.text}</li>)}</ul>
            {editable && <div className="tools">
              <label className="inline-label">参加者
                <select value={naming === row.label ? '__new' : row.participantId ?? ''} disabled={saving} onChange={(event) => {
                  const value = event.target.value;
                  if (value === '__new') setNaming(row.label);
                  else link({ label: row.label, participantId: value || null });
                }}>
                  <option value="">未割り当て</option>
                  {data.people.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                  <option value="__new">＋ 新しい参加者…</option>
                </select></label>
              {naming === row.label && <form className="tools" onSubmit={(event) => {
                event.preventDefault();
                const name = String(new FormData(event.currentTarget).get('name')).trim();
                if (name) link({ label: row.label, name });
              }}>
                {/* biome-ignore lint/a11y/noAutofocus: 「名前を付ける」を押した直後にインライン入力欄へ移動するための意図的なフォーカス */}
                <input name="name" aria-label="参加者の名前" maxLength={100} required autoFocus
                  defaultValue={generic(row.label) ? '' : row.label} placeholder="氏名" />
                <button type="submit" disabled={saving}>登録して対応付け</button>
                <button type="button" className="link" onClick={() => setNaming(null)}>やめる</button>
              </form>}
            </div>}
          </article>;
        })}
      </div>
    </section>
  </div>;
}

/** プロジェクトの参加者一覧と学習データの出力。 */
export function Participants({ project, run }: { project: Project; run: Run }) {
  const [version, setVersion] = useState(0);
  const people = useRemote<PersonRow[]>(projectUrl(project.id) + '/participants', version);
  const summary = useRemote<LearningSummary>(projectUrl(project.id) + '/learning-data', version);
  const [saving, setSaving] = useState(false);
  const consented = summary?.value?.filter((row) => row.consent) || [];
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setSaving(true);
    void run(async () => {
      await send(projectUrl(project.id) + '/participants', 'POST', { name: String(data.get('name')).trim(), note: String(data.get('note')).trim() });
      form.reset();
      setVersion((value) => value + 1);
    }, '参加者を登録しました。').finally(() => setSaving(false));
  }
  return <div className="project-columns">
    <section className="panel">
      <h2>参加者</h2>
      <p className="muted">会議ごとの話者ラベルを参加者に対応付けると、複数の会議の発言を人物単位にまとめます。</p>
      {people?.error && <p role="alert">{people.error}</p>}
      {!people && <p role="status">参加者を読み込んでいます…</p>}
      {people?.value?.length === 0 && <p className="muted">参加者が登録されていません。Teams の文字起こしを取り込むと話者名から登録されます。</p>}
      <div className="asset-list">
        {people?.value?.map((person) => <a className="asset-row" key={person.id} href={'#person/' + person.id}>
          <span className="asset-symbol" aria-hidden="true">{[...person.name][0]}</span>
          <span><strong>{person.name}</strong><small>{person.note && person.note + ' · '}会議 {person.meetings} 件 · 発言 {person.segments} 件 · {minutes(person.speakingUs)}</small></span>
          <span className={'badge ' + (person.consent ? 'good' : '')}>{person.consent ? '同意あり' : '同意未記録'}</span>
        </a>)}
      </div>
    </section>
    <div className="stack">
      <section className="panel">
        <h2>参加者を登録</h2>
        <form className="stack" onSubmit={create}>
          <label>氏名<input name="name" maxLength={100} required /></label>
          <label>所属・役割<input name="note" maxLength={500} placeholder="講師、実演者など" /></label>
          <button type="submit" className="primary" disabled={saving}>登録</button>
        </form>
      </section>
      <section className="panel">
        <h2>学習データ</h2>
        <p className="muted">学習利用の同意を記録した参加者だけを出力します。同意のない参加者の発言は、文脈でも伏字にします。プロファイルには承認済みの考察だけを含めます。</p>
        {summary?.value && <p>{consented.length} 名 · 発言 {consented.reduce((sum, row) => sum + row.utterances, 0)} 件 ·
          対話ペア {consented.reduce((sum, row) => sum + row.dialoguePairs, 0)} 件</p>}
        {consented.some((row) => row.skippedPairs) && <p className="muted">直前の発言者に同意がないため、対話ペア
          {' ' + consented.reduce((sum, row) => sum + row.skippedPairs, 0)} 件を除きました。</p>}
        <div className="tools">
          <a className="button" href={projectUrl(project.id) + '/learning-data/corpus'} download>発言コーパス（JSONL）</a>
          <a className="button" href={projectUrl(project.id) + '/learning-data/dialogue'} download>対話形式（JSONL）</a>
          <a className="button" href={projectUrl(project.id) + '/learning-data/profiles'} download>人物プロファイル（JSONL）</a>
        </div>
      </section>
    </div>
  </div>;
}

/** 人物の発言の集計、考察（版・承認）、同意の記録。 */
export function PersonPage({ id, projects, run }: { id: string; projects: Project[]; run: Run }) {
  const [version, setVersion] = useState(0);
  const result = useRemote<PersonDetail>(personUrl(id), version);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const refresh = () => setVersion((value) => value + 1);
  const detail = result?.value;
  if (!detail) return result?.error ? <p role="alert">{result.error}</p> : <p role="status">参加者を読み込んでいます…</p>;
  const { participant: person, profile, stats, role } = detail;
  const project = projects.find((entry) => entry.id === person.projectId);
  const approved = !!profile && person.approvedProfileId === profile.id;
  const references = new Map(detail.references.map((ref) => [ref.assetId + '/' + ref.segmentId, ref]));
  function act(task: () => Promise<unknown>, done: string) {
    setBusy(true);
    void run(async () => { await task(); refresh(); }, done).finally(() => setBusy(false));
  }
  const learning = (kind: string) => projectUrl(person.projectId) + '/learning-data/' + kind + '?participant=' + person.id;
  return <>
    <div className="breadcrumb"><a href="#projects">プロジェクト</a><span aria-hidden="true">/</span>
      <a href={'#p/' + person.projectId}>{project?.name || 'プロジェクト'}</a><span aria-hidden="true">/</span><span>{person.name}</span></div>
    <div className="page-heading"><div><h1>{person.name}</h1>
      <p>{[person.note, '会議 ' + stats.meetings.length + ' 件', '発言 ' + stats.segments + ' 件', minutes(stats.speakingUs)].filter(Boolean).join(' · ')}</p></div>
      <span className={'badge ' + (person.consent ? 'good' : 'warn')}>{person.consent ? '学習利用の同意あり' : '同意未記録'}</span></div>
    <div className="project-columns">
      <div className="stack">
        <section className="panel">
          <div className="panel-heading"><h2>考察</h2>
            {profile && <span className={'badge ' + (approved ? 'good' : '')}>{approved ? '承認済み' : '下書き'}</span>}</div>
          {!profile && <p className="muted">発言から、専門領域・判断基準・経験などの考察を作成します。テキスト生成モデルがない場合は発言の引用と集計で下書きを作ります。</p>}
          {profile && !editing && <>
            <p className="muted">{dateLabel(profile.createdAt)} · {profile.origin === 'generated' ? profile.provider : '人による編集（' + profile.actor + '）'}</p>
            {profile.body.summary && <p>{profile.body.summary}</p>}
            {categories.map((category) => {
              const items = profile.body.findings.filter((finding) => finding.category === category);
              return items.length ? <div key={category} className="profile-group"><h3>{category}</h3>
                {items.map((finding, index) =>
                  // biome-ignore lint/suspicious/noArrayIndexKey: 考察の項目は ID を持たない読み取り専用の配列で並べ替えない
                  <div className="profile-finding" key={index}>
                  <p><span className={'badge ' + (finding.source === '未確認' ? 'warn' : finding.source === '発話' ? 'good' : '')}>{finding.source}</span> {finding.text}</p>
                  {finding.refs.map((ref) => {
                    const found = references.get(ref.assetId + '/' + ref.segmentId);
                    return found ? <blockquote key={ref.assetId + ref.segmentId}><a className="mono" href={timeLink(found.assetId, found.startUs)}>
                      {found.meeting} {clock(found.startUs)}</a> {found.text}</blockquote>
                      : <small key={ref.assetId + ref.segmentId} className="muted">出典の発話は現在の文字起こしにありません。</small>;
                  })}
                </div>)}
              </div> : null;
            })}
            {!!profile.body.questions.length && <div className="profile-group"><h3>本人に確認したいこと</h3>
              <ul>{profile.body.questions.map((question) => <li key={question}>{question}</li>)}</ul></div>}
          </>}
          {profile && editing && <ProfileEditor profile={profile} busy={busy} onCancel={() => setEditing(false)} onSave={(body) => act(async () => {
            await send(personUrl(person.id) + '/profile', 'PUT', { base: profile.id, body });
            setEditing(false);
          }, '考察を保存しました。')} />}
          {canEdit(role) && !editing && <div className="tools">
            <button type="button" className="primary" disabled={busy || !stats.segments} onClick={() => {
              setBusy(true);
              void run(() => send<{ notice: string | null }>(personUrl(person.id) + '/profile', 'POST')).then((created) => {
                if (!created) return;
                refresh();
                void run(async () => undefined, created.notice ?? '考察の下書きを作成しました。');
              }).finally(() => setBusy(false));
            }}>{busy ? '作成中…' : profile ? '考察を作り直す' : '考察を作成'}</button>
            {profile && <button type="button" disabled={busy} onClick={() => setEditing(true)}>編集</button>}
            {profile && canReview(role) && !approved && <button type="button" disabled={busy} onClick={() => act(() =>
              send(personUrl(person.id) + '/profile/approve', 'POST', { profile: profile.id }), '考察を承認しました。')}>承認</button>}
          </div>}
          {detail.history.length > 1 && <details><summary>版の履歴</summary>
            {detail.history.map((entry) => <p className="muted" key={entry.id}>{dateLabel(entry.createdAt)} · {entry.origin === 'generated' ? entry.provider : '編集'} · {entry.actor}
              {entry.id === person.approvedProfileId && ' · 承認済み'}</p>)}</details>}
        </section>
        <section className="panel">
          <h2>発言</h2>
          {detail.total > detail.utterances.length && <p className="muted">{detail.total} 件のうち先頭の {detail.utterances.length} 件を表示しています。</p>}
          {!detail.utterances.length && <p className="muted">対応付けた発言がありません。素材の「話者」タブで話者ラベルを対応付けてください。</p>}
          <ul className="utterance-list">{detail.utterances.map((u) => <li key={u.assetId + u.segmentId}>
            <a className="mono" href={timeLink(u.assetId, u.startUs)}>{u.meeting} {clock(u.startUs)}</a> {u.text}</li>)}</ul>
        </section>
      </div>
      <div className="stack">
        <Consent person={person} role={role} busy={busy} act={act} />
        <PublishConsent participant={person} canEdit={canReview(role)} onChange={() => refresh()} />
        <section className="panel">
          <h2>参加した会議</h2>
          {stats.meetings.map((meeting) => <p key={meeting.assetId}><a href={'#a/' + meeting.assetId}>{meeting.name}</a><br />
            <small className="muted">{meeting.labels.join('、')} · 発言 {meeting.segments} 件 · {minutes(meeting.speakingUs)}</small>
            <Share value={meeting.share} label="会議内の発話時間の割合" /></p>)}
          {!!stats.terms.length && <><h3>よく触れた用語</h3>
            <div className="tags">{stats.terms.map((entry) => <span key={entry.term}>{entry.term} {entry.count}</span>)}</div></>}
        </section>
        {person.consent && <section className="panel">
          <h2>この人物の学習データ</h2>
          <div className="tools">
            <a className="button" href={learning('corpus')} download>発言コーパス</a>
            <a className="button" href={learning('dialogue')} download>対話形式</a>
            <a className="button" href={learning('profiles')} download>プロファイル</a>
          </div>
        </section>}
        {canEdit(role) && <details className="panel"><summary>名前と所属を変更</summary>
          <form className="stack" onSubmit={(event) => {
            event.preventDefault();
            const data = new FormData(event.currentTarget);
            act(() => send(personUrl(person.id), 'PUT', { name: String(data.get('name')).trim(), note: String(data.get('note')).trim() }), '参加者を更新しました。');
          }}>
            <label>氏名<input name="name" defaultValue={person.name} maxLength={100} required /></label>
            <label>所属・役割<input name="note" defaultValue={person.note} maxLength={500} /></label>
            <button type="submit" disabled={busy}>保存</button>
          </form></details>}
        {role === 'owner' && <details className="panel deletion"><summary>参加者の削除</summary>
          <p>話者の対応と考察の版を削除します。文字起こしの話者名は残ります。</p>
          <button type="button" className="danger" disabled={busy} onClick={() => {
            if (!window.confirm(person.name + ' の対応付けと考察を削除しますか？')) return;
            void run(async () => { await send(personUrl(person.id), 'DELETE'); location.hash = 'p/' + person.projectId; }, '参加者を削除しました。');
          }}>参加者を削除</button></details>}
      </div>
    </div>
  </>;
}

function Consent({ person, role, busy, act }: { person: Person; role: Role; busy: boolean; act: (task: () => Promise<unknown>, done: string) => void }) {
  const [consent, setConsent] = useState(person.consent);
  const [note, setNote] = useState(person.consentNote);
  return <section className="panel">
    <h2>学習利用の同意</h2>
    <p className="muted">同意を記録した参加者の発言と考察だけを学習データに出力します。撤回すると以後の出力から外れます。</p>
    {person.consentAt && <p className="muted">{dateLabel(person.consentAt)} · {person.consentActor} が{person.consent ? '記録' : '撤回'}
      {person.consentNote && ' · ' + person.consentNote}</p>}
    {canReview(role) ? <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      act(() => send(personUrl(person.id) + '/consent', 'PUT', { consent, note }), consent ? '同意を記録しました。' : '同意の撤回を記録しました。');
    }}>
      <label className="check"><input type="checkbox" checked={consent} onChange={(event) => setConsent(event.target.checked)} />
        本人から、発言を人物単位の学習データに使う同意を得ています。</label>
      <label>記録（取得方法・範囲など）<input value={note} maxLength={500} onChange={(event) => setNote(event.target.value)} placeholder="2026-12-01 書面で取得" /></label>
      <button type="submit" disabled={busy || (consent === person.consent && note === person.consentNote)}>記録</button>
    </form> : <p className="muted">同意の記録はレビュー担当者または所有者が行います。</p>}
  </section>;
}

function ProfileEditor({ profile, busy, onSave, onCancel }: {
  profile: Profile; busy: boolean; onSave: (body: ProfileBody) => void; onCancel: () => void;
}) {
  const [body, setBody] = useState<ProfileBody>(profile.body);
  const [questions, setQuestions] = useState(profile.body.questions.join('\n'));
  const update = (index: number, change: Partial<Finding>) =>
    setBody((value) => ({ ...value, findings: value.findings.map((finding, at) => at === index ? { ...finding, ...change } : finding) }));
  return <form className="stack" onSubmit={(event) => {
    event.preventDefault();
    onSave({ ...body, findings: body.findings.filter((finding) => finding.text.trim()),
      questions: questions.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 20) });
  }}>
    <label>要約<textarea rows={4} maxLength={2000} value={body.summary} onChange={(event) => setBody({ ...body, summary: event.target.value })} /></label>
    {body.findings.map((finding, index) =>
      // biome-ignore lint/suspicious/noArrayIndexKey: 考察の項目は ID を持たない制御コンポーネントの配列で、順序はフォームの状態が唯一の根拠
      <fieldset className="profile-edit" key={index}>
      <div className="fields">
        <label>分類<select value={finding.category} onChange={(event) => update(index, { category: event.target.value as Category })}>
          {categories.map((name) => <option key={name}>{name}</option>)}</select></label>
        <label>出典<select value={finding.source} onChange={(event) => update(index, { source: event.target.value as Source })}>
          {(['発話', '推定', '未確認'] as const).map((name) => <option key={name}>{name}</option>)}</select></label>
      </div>
      <label>記述<textarea rows={2} maxLength={1000} value={finding.text} onChange={(event) => update(index, { text: event.target.value })} /></label>
      <button type="button" className="link" onClick={() => setBody({ ...body, findings: body.findings.filter((_, at) => at !== index) })}>この記述を削除</button>
    </fieldset>)}
    <button type="button" disabled={body.findings.length >= 60} onClick={() => setBody({ ...body,
      findings: [...body.findings, { category: '主張・意見', text: '', source: '未確認', refs: [] }] })}>記述を追加</button>
    <label>本人に確認したいこと（1行に1件）<textarea rows={3} value={questions} onChange={(event) => setQuestions(event.target.value)} /></label>
    <div className="tools"><button type="submit" className="primary" disabled={busy}>新しい版として保存</button>
      <button type="button" onClick={onCancel}>やめる</button></div>
  </form>;
}
