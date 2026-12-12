import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { Workspace } from './workspace.js';
import { Dictionary, ProjectSettings } from './project-settings.js';
import { Participants, PersonPage } from './people.js';
import { PresentationsPanel } from './presentation-review.js';
import {
  bytesLabel, canEdit, captureLabel, clock, dateLabel, errorText, modeOptions, projectUrl, RequestError, request, send,
  upload, useRemote, type Asset, type Capabilities, type CaptureKind, type Hit, type Project, type Run,
} from './client.js';
import type { Mode } from '../../src/contracts.js';
import './style.css';

function useRoute() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const changed = () => setHash(window.location.hash);
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, []);
  const [path, search] = hash.slice(1).split('?');
  const [screen, id] = path.split('/');
  return { screen, id, params: new URLSearchParams(search) };
}

function App() {
  const route = useRoute();
  const [session, setSession] = useState<{ actor: string } | null | undefined>();
  const [notice, setNotice] = useState<{ text: string; error: boolean }>();
  const [version, setVersion] = useState(0);
  const bump = () => setVersion((value) => value + 1);
  const capabilities = useRemote<Capabilities>(session ? '/api/capabilities' : null)?.value;
  const projects = useRemote<Project[]>(session ? '/api/projects' : null, version);
  const run: Run = async (task, done) => {
    setNotice(undefined);
    try {
      const result = await task();
      if (done) setNotice({ text: done, error: false });
      return result;
    } catch (error) {
      setNotice({ text: errorText(error), error: true });
      if (error instanceof RequestError && error.status === 401) setSession(null);
      return undefined;
    }
  };
  useEffect(() => {
    void request<{ actor: string }>('/api/session').then(setSession).catch((error: unknown) => {
      setSession(null);
      if (!(error instanceof RequestError && error.status === 401)) setNotice({ text: errorText(error), error: true });
    });
  }, []);

  let page: ReactNode;
  if (session === undefined) page = <p role="status">接続を確認しています…</p>;
  else if (!session) page = <Login run={run} onLogin={setSession} />;
  else if (route.screen === 'a' && route.id) page = <Workspace key={route.id} id={route.id}
    seekAt={route.params.get('at')} itemId={route.params.get('item')} projects={projects?.value || []}
    capabilities={capabilities} run={run} />;
  else if (route.screen === 'p' && route.id) {
    const selected = projects?.value?.find((project) => project.id === route.id);
    page = selected ? <ProjectPage key={selected.id} project={selected} run={run} refresh={bump} capabilities={capabilities} />
      : <p role="status">{projects?.value ? 'プロジェクトが見つかりません。' : 'プロジェクトを読み込んでいます…'}</p>;
  } else if (route.screen === 'person' && route.id) page = <PersonPage key={route.id} id={route.id} projects={projects?.value || []} run={run} />;
  else if (route.screen === 'search') page = <Search projects={projects?.value || []} capabilities={capabilities} run={run} />;
  else page = <Projects projects={projects?.value} error={projects?.error} run={run} refresh={bump} />;

  return <>
    {/* biome-ignore lint/a11y/useValidAnchor: スキップリンクはリンクとして読み上げる必要がある。href="#main" をそのまま辿るとハッシュ経路が変わるため、クリックを横取りして main にフォーカスする */}
    <a className="skip" href="#main" onClick={(event) => { event.preventDefault(); document.getElementById('main')?.focus(); }}>作業領域へ移動</a>
    <header className="topbar">
      <div className="top-inner">
        <a className="brand" href="#projects"><span className="brand-mark" aria-hidden="true"><i /><i /><i /></span>
          Knowledge <span>Interview</span></a>
        {session && <nav aria-label="メイン">
          <a href="#projects" aria-current={route.screen === 'search' ? undefined : 'page'}>プロジェクト</a>
          <a href="#search" aria-current={route.screen === 'search' ? 'page' : undefined}>横断検索</a>
        </nav>}
        {session && <span className="session">
          <span className="user-dot" />{session.actor === 'local' ? 'ローカル' : session.actor}
          {session.actor !== 'local' && <button type="button" className="link" onClick={() => void run(async () => {
            await send('/api/session', 'DELETE'); setSession(null);
          })}>ログアウト</button>}
        </span>}
      </div>
    </header>
    <main id="main" tabIndex={-1} className={route.screen === 'a' ? 'page wide' : 'page'}>
      {notice && <div className={'notice ' + (notice.error ? 'error' : 'success')} role={notice.error ? 'alert' : 'status'}>
        <span>{notice.text}</span>
        <button className="link" type="button" aria-label="通知を閉じる" onClick={() => setNotice(undefined)}>×</button>
      </div>}
      {page}
    </main>
  </>;
}

function Login({ run, onLogin }: { run: Run; onLogin: (session: { actor: string }) => void }) {
  return <section className="panel narrow">
    <h1>ログイン</h1>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      const token = new FormData(event.currentTarget).get('token');
      void run(async () => onLogin(await send('/api/session', 'POST', { token })));
    }}>
      <label>アクセス鍵<input name="token" type="password" minLength={24} autoComplete="current-password" required /></label>
      <button type="submit" className="primary">ログイン</button>
    </form>
  </section>;
}

function Projects({ projects, error, run, refresh }: { projects?: Project[]; error?: string; run: Run; refresh: () => void }) {
  const [creating, setCreating] = useState(false);
  const [filter, setFilter] = useState('');
  const displayed = projects?.filter((project) => [project.name, project.equipment, project.site, project.process, ...project.tags]
    .join(' ').normalize('NFKC').toLowerCase().includes(filter.trim().normalize('NFKC').toLowerCase()));
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    void run(async () => {
      const project = await send<Project>('/api/projects', 'POST', {
        name: String(form.get('name')).trim(), equipment: form.get('equipment'), site: form.get('site'), process: form.get('process'),
        tags: String(form.get('tags')).split(/[,、]/).map((tag) => tag.trim()).filter(Boolean),
      });
      refresh();
      setCreating(false);
      location.hash = 'p/' + project.id;
    }, 'プロジェクトを作成しました。');
  }
  return <>
    <div className="page-heading">
      <div><h1>プロジェクト</h1><p>記録を取り込み、根拠を確認しながら現場の知識をまとめます。</p></div>
      <button type="button" className="primary" onClick={() => setCreating(!creating)} aria-expanded={creating}>
        {creating ? '閉じる' : '＋ 新規プロジェクト'}
      </button>
    </div>
    {creating && <section className="panel">
      <h2>プロジェクトを作成</h2>
      <form onSubmit={create} className="stack">
        <div className="fields">
          {/* biome-ignore lint/a11y/noAutofocus: プロジェクト作成フォームを開いた直後に最初の入力欄へ移動するための意図的なフォーカス */}
          <label>プロジェクト名<input autoFocus name="name" maxLength={150} required /></label>
          <label>設備<input name="equipment" maxLength={200} /></label>
          <label>工場・拠点<input name="site" maxLength={200} /></label>
          <label>工程<input name="process" maxLength={200} /></label>
          <label>タグ<input name="tags" maxLength={500} placeholder="保全、引継ぎ" /></label>
        </div>
        <button type="submit" className="primary">作成</button>
      </form>
    </section>}
    {error && <p role="alert">{error}</p>}
    {projects && projects.length > 0 && <div className="filter-line">
      <label><span className="sr-only">プロジェクトを絞り込み</span>
        <input type="search" placeholder="設備名、工程、タグで絞り込み" value={filter} onChange={(event) => setFilter(event.target.value)} /></label>
      <span className="muted">{displayed?.length} 件</span>
    </div>}
    {!projects && !error && <p role="status">プロジェクトを読み込んでいます…</p>}
    {displayed?.length === 0 && <div className="empty">
      <h2>{filter ? '一致するプロジェクトがありません' : 'プロジェクトを作成してください'}</h2>
      {!filter && <p>設備や工程に分けて、動画、発話、確認済みの知識を管理できます。</p>}
    </div>}
    <div className="project-grid">
      {displayed?.map((project) => <a className="project-card" href={'#p/' + project.id} key={project.id}>
        <h2>{project.name}</h2>
        {[project.site, project.equipment, project.process].some(Boolean)
          && <p className="muted">{[project.site, project.equipment, project.process].filter(Boolean).join(' / ')}</p>}
        <div className="card-counts"><span>素材 <strong>{project.assets ?? '—'}</strong></span>
          <span>承認済み <strong>{project.knowledge ?? '—'}</strong></span>
          {project.role !== 'viewer' && <><span>要確認 <strong>{project.pending}</strong></span>
            <span>処理待ち・処理中 <strong>{project.processing}</strong></span></>}</div>
        {project.tags.length > 0 && <div className="tags">{project.tags.map((tag) => <span key={tag}>{tag}</span>)}</div>}
        <footer>更新 {dateLabel(project.updatedAt)} <span aria-hidden="true">↗</span></footer>
      </a>)}
    </div>
  </>;
}

function ProjectPage({ project, capabilities, run, refresh }: {
  project: Project; capabilities?: Capabilities; run: Run; refresh: () => void;
}) {
  const [tab, setTab] = useState<'assets' | 'presentations' | 'people' | 'terms' | 'settings'>('assets');
  const [assetsVersion, setAssetsVersion] = useState(0);
  const assets = useRemote<Asset[]>(projectUrl(project.id) + '/assets', assetsVersion);
  return <>
    <div className="breadcrumb"><a href="#projects">プロジェクト</a><span aria-hidden="true">/</span><span>{project.name}</span></div>
    <div className="page-heading"><div><h1>{project.name}</h1>
      <p>{[project.site, project.equipment, project.process].filter(Boolean).join(' / ')}</p></div></div>
    {/* biome-ignore lint/a11y/useSemanticElements: fieldset は既定の枠線・余白・最小幅がタブ列のレイアウトを崩すため、div の group にしている */}
    <div className="tabs" role="group" aria-label="プロジェクトの操作">
      <button type="button" aria-pressed={tab === 'assets'} onClick={() => setTab('assets')}>素材</button>
      <button type="button" aria-pressed={tab === 'presentations'} onClick={() => setTab('presentations')}>解説動画</button>
      {canEdit(project.role) && <button type="button" aria-pressed={tab === 'people'} onClick={() => setTab('people')}>参加者</button>}
      {canEdit(project.role) && <button type="button" aria-pressed={tab === 'terms'} onClick={() => setTab('terms')}>用語辞書</button>}
      {project.role === 'owner' && <button type="button" aria-pressed={tab === 'settings'} onClick={() => setTab('settings')}>権限と設定</button>}
    </div>
    {tab === 'presentations' ? <PresentationsPanel projectId={project.id} role={project.role} run={run} />
      : tab === 'people' ? <Participants project={project} run={run} />
      : tab === 'terms' ? <Dictionary id={project.id} run={run} organization={project.role === 'owner' && !!capabilities?.organization} />
      : tab === 'settings' ? <ProjectSettings id={project.id} run={run} capabilities={capabilities} role={project.role} />
      : <div className="project-columns">
        <section className="panel">
          <h2>素材一覧</h2>
          {assets?.error && <p role="alert">{assets.error}</p>}
          {!assets && <p role="status">素材を読み込んでいます…</p>}
          {assets?.value?.length === 0 && <p className="muted">素材が登録されていません。</p>}
          <div className="asset-list">
            {assets?.value?.map((asset) => <a className="asset-row" href={'#a/' + asset.id} key={asset.id}>
              <span className="asset-symbol" aria-hidden="true">{asset.info.video ? '▷' : asset.info.audio ? '♪' : '≡'}</span>
              <span><strong>{asset.name}</strong><small>{clock(asset.info.durationUs)} · {bytesLabel(asset.size)}</small></span>
              {isTranscriptOnly(asset) ? <span className="badge good">文字起こし</span>
                : <span className={'badge ' + (asset.playbackReady ? 'good' : '')}>{asset.playbackReady ? '確認可能' : '準備中'}</span>}
            </a>)}
          </div>
        </section>
        {canEdit(project.role) && <Intake project={project} capabilities={capabilities} run={run} onCreated={(id) => {
          setAssetsVersion((v) => v + 1); refresh(); location.hash = 'a/' + id;
        }} />}
      </div>}
  </>;
}

function Intake({ project, capabilities, run, onCreated }: {
  project: Project; capabilities?: Capabilities; run: Run; onCreated: (id: string) => void;
}) {
  const [file, setFile] = useState<File>();
  const [preview, setPreview] = useState<string>();
  const [mode, setMode] = useState<Mode>('Fast');
  const [capture, setCapture] = useState<CaptureKind>('camera');
  const [consent, setConsent] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const [drag, setDrag] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const tooLarge = file && capabilities && file.size > capabilities.maxBytes;
  const textFile = !!file && /\.(vtt|srt|txt|docx)$/iu.test(file.name);
  useEffect(() => {
    setPreviewError(false);
    if (!file || !/^(video|audio)\//.test(file.type)) { setPreview(undefined); return; }
    const source = URL.createObjectURL(file);
    setPreview(source);
    return () => URL.revokeObjectURL(source);
  }, [file]);

  return <section className="panel">
    <h2>素材を取り込む</h2>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      if (!file || !consent || tooLarge || progress !== null) return;
      setProgress(0);
      void run(async () => {
        if (textFile) {
          const body = new FormData();
          body.append('file', file);
          const result = await request<{ asset: Asset }>(projectUrl(project.id) + '/transcripts?consent=yes', { method: 'POST', body });
          onCreated(result.asset.id);
          return;
        }
        const result = await upload(project.id, mode, file, setProgress, capture);
        onCreated(result.asset.id);
      }, textFile ? '文字起こしを取り込みました。話者を確認してください。' : '取り込みが完了しました。解析ジョブを登録しました。').finally(() => setProgress(null));
    }}>
      <label className={'dropzone ' + (drag ? 'drag' : '')} onDragOver={(event) => {
        event.preventDefault(); setDrag(true);
      }} onDragLeave={() => setDrag(false)} onDrop={(event) => {
        event.preventDefault(); setDrag(false);
        if (progress === null) setFile(event.dataTransfer.files[0]);
      }}>
        <span>動画・音声ファイル</span>
        <small>ここにドロップ、または端末から選択（会議の文字起こし VTT・DOCX・SRT・テキストも可）</small>
        <input type="file" accept="video/*,audio/*,.mkv,.mov,.mp4,.webm,.wav,.mp3,.m4a,.flac,.ogg,.opus,.vtt,.srt,.txt,.docx"
          onChange={(event) => setFile(event.target.files?.[0])} disabled={progress !== null} />
      </label>
      {file && <p className="file-label">{file.name} · {bytesLabel(file.size)}</p>}
      {tooLarge && <p role="alert">容量の上限は {bytesLabel(capabilities.maxBytes)} です。</p>}
      {preview && file?.type.startsWith('video') && !previewError
        // biome-ignore lint/a11y/useMediaCaption: 取り込み前のローカルファイルの確認用プレビューで、字幕ファイルは存在しない
        && <video className="upload-preview" aria-label="取り込み前の動画" src={preview} preload="metadata" controls onError={() => setPreviewError(true)} />}
      {preview && file?.type.startsWith('audio') && !previewError
        // biome-ignore lint/a11y/useMediaCaption: 取り込み前のローカルファイルの確認用プレビューで、字幕ファイルは存在しない
        && <audio aria-label="取り込み前の音声" src={preview} preload="metadata" controls onError={() => setPreviewError(true)} />}
      {previewError && <p className="muted">この形式は取り込み後に閲覧用メディアで確認できます。</p>}
      {textFile && <p className="muted">Teams の VTT・DOCX などの文字起こしを、録画なしの会議として取り込みます。
        録画もある場合は、録画を取り込んだ後に素材の「話者」タブから文字起こしを追加すると、時刻と話者が録画に対応します。</p>}
      <label hidden={textFile}>録画の種類<select value={capture} onChange={(event) => setCapture(event.target.value as CaptureKind)} disabled={progress !== null}>
        {(['camera', 'screen'] as const).map((kind) => <option key={kind} value={kind}>{captureLabel[kind]}</option>)}
      </select><small>{capture === 'screen' ? '画面共有の録画から、操作手順を読み取ります。' : '現場のカメラ映像から、根拠の画像候補を抽出します。'}</small></label>
      <label hidden={textFile}>処理モード<select value={mode} onChange={(event) => setMode(event.target.value as Mode)} disabled={progress !== null}>
        {modeOptions.map((name) => <option key={name}>{name}</option>)}
      </select></label>
      <p className="muted">{mode === 'Fast' ? '文字起こしと映像の変化から、原本の画像候補を抽出します。'
        : capabilities?.temporal ? '追加の音声認識と動画モデルによる場面推定を試みます。'
          : '動画モデルは未設定です。映像の変化と発話から候補を抽出します。'}</p>
      {capabilities && !capabilities.fast && <p className="muted">音声認識を使うにはローカルASRの設定が必要です。</p>}
      <label className="check"><input type="checkbox" checked={consent} disabled={progress !== null}
        onChange={(event) => setConsent(event.target.checked)} required />撮影・録音した内容をこのプロジェクトで使う同意を得ています。</label>
      {progress !== null && <label>{progress === 1 ? 'ファイルを検証中' : '送信中 ' + Math.round(progress * 100) + '%'}
        <progress max={1} value={progress} /></label>}
      <button type="submit" className="primary" disabled={!file || !consent || progress !== null || !!tooLarge}>{textFile ? '文字起こしを取り込む' : '取り込んで解析'}</button>
    </form>
  </section>;
}

function Search({ projects, capabilities, run }: { projects: Project[]; capabilities?: Capabilities; run: Run }) {
  const [result, setResult] = useState<{ hits: Hit[]; method: string; notice?: string }>();
  const [loading, setLoading] = useState(false);
  return <>
    <div className="page-heading"><div><h1>横断検索</h1><p>承認済みの知識から、根拠の発話や画像に戻れます。</p></div></div>
    <section className="panel">
      <form className="search-form" onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const q = String(data.get('q')).trim();
        if (!q || loading) return;
        const params = new URLSearchParams({ q });
        const project = data.get('project');
        if (project) params.set('project', String(project));
        if (data.has('semantic')) params.set('semantic', 'yes');
        setLoading(true);
        void run(async () => setResult(await request('/api/search?' + params))).finally(() => setLoading(false));
      }}>
        <label>検索語<input name="q" type="search" placeholder="例　点灯、AX-12" required maxLength={250} /></label>
        <label>対象<select name="project"><option value="">すべてのプロジェクト</option>
          {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}</select></label>
        {capabilities?.search && <label className="check"><input type="checkbox" name="semantic" />意味検索</label>}
        <button type="submit" className="primary" disabled={loading}>{loading ? '検索中…' : '検索'}</button>
      </form>
    </section>
    {result && <section className="search-results">
      <h2>{result.hits.length} 件 <small>{result.method}</small></h2>
      {result.notice && <p role="status">{result.notice}</p>}
      {result.hits.map((hit) => {
        const project = projects.find((p) => p.id === hit.projectId);
        const params = new URLSearchParams({ item: hit.id, ...(hit.atUs !== null ? { at: String(hit.atUs) } : {}) });
        return <article key={hit.id} className="panel">
          <div className="result-source">{project?.name}{hit.atUs !== null && ' / ' + clock(hit.atUs, true)}</div>
          <h3><a href={'#a/' + hit.assetId + '?' + params}>{hit.title}</a></h3>
          <p>{hit.excerpt}</p><small>版 {hit.revisionId}</small>
        </article>;
      })}
    </section>}
  </>;
}

function isTranscriptOnly(asset: Asset) {
  return asset.info.format === 'transcript';
}

createRoot(document.getElementById('root')!).render(<App />);
