import { useEffect, useMemo, useRef, useState } from 'react';
import type { Evidence, VideoClip, VideoEdit } from '../../src/contracts.js';
import { arrange, editVideo, locate, type EditAction, type EditState } from '../../src/video-edit.js';
import { assetUrl, canReview, clock, dateLabel, projectUrl, RequestError, send, useRemote, type Asset, type Project, type Run } from './client.js';
import type { Person } from './people.js';
import { newId } from './presentation-client.js';
import './video.css';

type Props = {
  project: Project; assets: Asset[]; initial: string | null; active: boolean; run: Run;
  refresh: () => void; reload: () => void; intake: () => void;
};
const discard = () => window.confirm('保存していない動画の編集を破棄しますか？');

export function VideoEditor({ project, assets, initial, active, run, refresh, reload, intake }: Props) {
  const videos = assets.filter(a => a.info.video);
  const [id, setId] = useState(initial);
  const [dirty, setDirty] = useState(false);
  const [version, setVersion] = useState(0);
  const asset = videos.find(a => a.id === id) ?? videos[0];
  const url = asset && assetUrl(asset.id) + '/video-edit';
  const loaded = useRemote<{ edit: VideoEdit | null }>(url && asset.playbackReady ? url + '?refresh=' + version : null);
  useEffect(() => {
    if (!active || !asset || asset.playbackReady) return;
    const timer = window.setTimeout(reload, 3000);
    return () => window.clearTimeout(timer);
  }, [active, asset, reload]);
  useEffect(() => {
    if (!asset) return;
    const hash = '#p/' + project.id;
    if (location.hash.split('?')[0] === hash) history.replaceState(null, '', hash + (active ? '?edit=' + asset.id : ''));
  }, [asset, project.id, active]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    const leave = (event: HashChangeEvent) => {
      if (discard()) return;
      event.stopImmediatePropagation();
      history.replaceState(null, '', event.oldURL);
    };
    window.addEventListener('beforeunload', warn);
    window.addEventListener('hashchange', leave, true);
    return () => {
      window.removeEventListener('beforeunload', warn);
      window.removeEventListener('hashchange', leave, true);
    };
  }, [dirty]);
  if (!asset) return <section className="panel empty"><h2>編集する動画を選びましょう</h2>
    <p>実演や画面録画を取り込むと、見せたい場面を選んで順番や字幕を編集できます。</p>
    <button type="button" className="primary" onClick={intake}>素材を取り込む</button></section>;
  return <section className="stack video-studio">
    <div className="tools">
      <label className="inline-label">編集する動画<select value={asset.id} onChange={event => {
        if (dirty && !discard()) return;
        setDirty(false);
        setId(event.target.value);
      }}>{videos.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
      {asset.capture === 'screen' && <a className="button" href={'#a/' + asset.id + '?tab=kt'}
        onClick={event => { if (dirty && !discard()) event.preventDefault(); }}>KT 抽出・Playwright へ</a>}
      <span className="muted">原本 {clock(asset.info.durationUs, true)} · 編集は別に保存されます</span>
      <button type="button" className="link" onClick={() => {
        if (dirty && !discard()) return;
        setDirty(false);
        setVersion(v => v + 1);
        reload();
      }}>保存版を再読み込み</button>
    </div>
    {!asset.playbackReady ? <p role="status">動画の再生を準備しています。<a href={'#a/' + asset.id}>処理状況を確認</a></p>
      : loaded?.error ? <p role="alert">{loaded.error}</p>
      : !loaded?.value ? <p role="status">編集版を読み込んでいます…</p>
      : <TimelineEditor key={asset.id + '/' + (loaded.value.edit?.id ?? 'original') + '/' + version}
          asset={asset} project={project} active={active} run={run} refresh={refresh} initial={loaded.value.edit}
          url={url} onDirty={setDirty} />}
  </section>;
}

type EditorProps = Pick<Props, 'active' | 'project' | 'run' | 'refresh'> & {
  asset: Asset; initial: VideoEdit | null; url: string; onDirty: (dirty: boolean) => void;
};

function TimelineEditor({ asset, active, project, run, refresh, initial, url, onDirty }: EditorProps) {
  const [saved, setSaved] = useState(initial);
  const [state, setState] = useState<EditState>(() => ({
    timeUs: 0, clips: saved?.clips ?? [{ id: newId('clip'), startUs: 0, endUs: asset.info.durationUs, muted: false, caption: '' }],
  }));
  const [history, setHistory] = useState<EditState[]>([]);
  const [busy, setBusy] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [pendingRange, setPendingRange] = useState(false);
  const [error, setError] = useState('');
  const video = useRef<HTMLVideoElement>(null);
  const captionGroup = useRef(false);
  const timeline = useMemo(() => arrange(state.clips), [state.clips]);
  const current = locate(timeline, state.timeUs);
  const { index, clip, sourceUs } = current;
  const dirty = pendingRange || (saved ? saved.clips !== state.clips : history.length > 0);
  const locked = pendingRange || busy;
  const offset = asset.playbackOffsetUs;
  const duration = clip.endUs - clip.startUs;
  const inside = sourceUs > clip.startUs && sourceUs < clip.endUs;
  const limit = state.clips.length >= 200;
  useEffect(() => {
    onDirty(dirty);
    return () => onDirty(false);
  }, [onDirty, dirty]);
  useEffect(() => { if (!active || pendingRange) setPlaying(false); }, [active, pendingRange]);
  // 一時停止中だけ入力から原本へシーク。再生中はメディアの時計を編集版に換算する。
  useEffect(() => {
    if (!video.current || playing) return;
    video.current.muted = clip.muted;
    video.current.currentTime = Math.max(0, (Math.min(sourceUs, clip.endUs - 1) - offset) / 1e6);
  }, [playing, offset, sourceUs, clip.muted, clip.endUs]);
  const cursor = useRef(state.timeUs);
  cursor.current = state.timeUs;
  useEffect(() => {
    const media = video.current;
    if (!media || !active || !playing) return;
    let position = locate(timeline, cursor.current >= timeline.totalUs ? 0 : cursor.current);
    let handle = 0;
    let stopped = false;
    const report = (timeUs: number) => setState(value => ({ ...value, timeUs }));
    const begin = () => {
      media.muted = position.clip.muted;
      media.currentTime = Math.max(0, (position.sourceUs - offset) / 1e6);
      report(position.startUs + position.sourceUs - position.clip.startUs);
      void media.play().catch(() => {
        if (!stopped) { setPlaying(false); setError('動画を再生できません。素材の処理状況を確認してください。'); }
      });
    };
    const tick = () => {
      const at = Math.round(media.currentTime * 1e6) + offset;
      if (!media.seeking) {
        if (at >= position.clip.endUs || media.ended) {
          if (position.endUs >= timeline.totalUs) {
            report(timeline.totalUs);
            setPlaying(false);
            return;
          }
          position = locate(timeline, position.endUs);
          begin();
        } else report(position.startUs + Math.max(0, at - position.clip.startUs));
      }
      handle = requestAnimationFrame(tick);
    };
    const stopWhenHidden = () => { if (document.hidden) { media.pause(); setPlaying(false); } };
    document.addEventListener('visibilitychange', stopWhenHidden);
    begin();
    handle = requestAnimationFrame(tick);
    return () => {
      document.removeEventListener('visibilitychange', stopWhenHidden);
      stopped = true;
      cancelAnimationFrame(handle);
      media.pause();
    };
  }, [active, playing, timeline, offset]);

  function seek(timeUs: number) {
    setPlaying(false);
    setState({ ...state, timeUs });
  }
  function change(action: EditAction, typing = false) {
    if (busy) return;
    const next = editVideo(state, action);
    if (next === state) return;
    setPlaying(false);
    setError('');
    if (!typing || !captionGroup.current) setHistory(list => [...list.slice(-49), state]);
    captionGroup.current = typing;
    if (action.type === 'change' && action.clip.startUs === clip.startUs && action.clip.endUs === clip.endUs) next.timeUs = state.timeUs;
    setState(next);
  }
  const update = (changes: Partial<VideoClip>, typing = false) => change({ type: 'change', clip: { ...clip, ...changes } }, typing);
  function execute(task: () => Promise<void>, done?: string) {
    setPlaying(false);
    setBusy(true);
    void run(task, done).finally(() => setBusy(false));
  }
  function save() {
    execute(async () => {
      const edit = await send<VideoEdit>(url, 'PUT', { base: saved?.id ?? null, clips: state.clips });
      setSaved({ ...edit, clips: state.clips });
      captionGroup.current = false;
      refresh();
    }, '編集版を保存しました。');
  }
  function cite() {
    execute(async () => {
      const evidence = await send<Evidence>(assetUrl(asset.id) + '/evidence', 'POST',
        { kind: 'video', startUs: clip.startUs, endUs: clip.endUs });
      location.hash = 'a/' + asset.id + '?evidence=' + evidence.id + '&at=' + clip.startUs;
    });
  }

  return <>
    <div className="project-columns">
      <div className="panel stack cut-preview">
        <div className="panel-heading"><h2>編集版のプレビュー</h2>
          <span className={'badge ' + (dirty ? 'warn' : saved ? 'good' : '')}>
            {dirty ? '未保存の変更' : saved ? '保存済み · ' + dateLabel(saved.createdAt) : '原本から開始'}</span>
        </div>
        <div className="cut-screen">
          {/* biome-ignore lint/a11y/useMediaCaption: 編集中の場面の字幕は同じ画面に重ねて表示する */}
          <video aria-label="編集版の映像" ref={video} playsInline preload="auto" src={assetUrl(asset.id) + '/play'}
            onError={() => setError('動画を読み込めません。素材を開いて処理状況をご確認ください。')} />
          {clip.caption && <span className="cut-caption">{clip.caption}</span>}
        </div>
        <div className="tools cut-clock">
          <button type="button" className="primary" disabled={pendingRange} onClick={() => setPlaying(!playing)}>{playing ? '一時停止' : '▶ 連続再生'}</button>
          <span>編集版 {clock(state.timeUs, true)} / {clock(timeline.totalUs, true)}</span>
          <a href={'#a/' + asset.id + '?at=' + sourceUs}>原本 {clock(sourceUs, true)} ↗</a>
        </div>
        <input type="range" aria-label="編集版の再生位置" min={0} max={timeline.totalUs} step={1000} value={state.timeUs}
          disabled={pendingRange} aria-valuetext={clock(state.timeUs, true)} onChange={event => seek(event.target.valueAsNumber)} />
        <section className="scene-strip" aria-label="場面の順番">
          {timeline.scenes.map((scene, i) => <button key={scene.clip.id} type="button" aria-pressed={i === index}
            disabled={pendingRange} onClick={() => seek(scene.startUs)} style={{ flexGrow: (scene.endUs - scene.startUs) / timeline.totalUs * 10 }}>
            <strong>場面 {i + 1}{scene.clip.muted && ' · 消音'}</strong>
            <span>{clock(scene.endUs - scene.startUs, true)}</span>
            <small>{scene.clip.caption || '字幕なし'}</small>
          </button>)}
        </section>
        <div className="tools">
          <button type="button" disabled={locked || !inside || limit} onClick={() => change({ type: 'split', newId: newId('clip') })}>ここで分割</button>
          <button type="button" disabled={locked || limit} onClick={() => change({ type: 'duplicate', newId: newId('clip') })}>複製</button>
          <button type="button" disabled={locked || !history.length} onClick={() => {
            setPlaying(false);
            captionGroup.current = false;
            setState(history[history.length - 1]);
            setHistory(history.slice(0, -1));
          }}>元に戻す</button>
          <button type="button" className="primary save-cut" disabled={locked || (!!saved && !dirty)} onClick={save}>編集版を保存</button>
        </div>
        {error && <p role="alert">{error}</p>}
        {limit && <p className="muted">1本につき200場面まで編集できます。</p>}
      </div>
      <div className="panel stack">
        <div className="panel-heading"><h2>場面 {index + 1} を編集</h2><span>{clock(duration, true)}</span></div>
        <div className="tools">
          <button type="button" disabled={locked || !index} onClick={() => change({ type: 'left' })}>前へ移動</button>
          <button type="button" disabled={locked || index === state.clips.length - 1} onClick={() => change({ type: 'right' })}>後ろへ移動</button>
          <button type="button" disabled={locked || state.clips.length === 1} className="danger" onClick={() => change({ type: 'remove' })}>場面を外す</button>
        </div>
        <Trim key={[clip.id, clip.startUs, clip.endUs].join('/')} clip={clip} max={asset.info.durationUs} busy={busy}
          update={update} onPending={setPendingRange} />
        <div className="tools">
          <button type="button" disabled={locked || !inside} onClick={() => update({ startUs: sourceUs })}>ここを開始にする</button>
          <button type="button" disabled={locked || !inside} onClick={() => update({ endUs: sourceUs })}>ここを終了にする</button>
        </div>
        <label>場面の字幕<input value={clip.caption} maxLength={48} disabled={busy} placeholder="見てほしいところを短く"
          onChange={event => update({ caption: event.target.value }, true)} onBlur={() => { captionGroup.current = false; }} />
          <small>{[...clip.caption].length} / 48 文字 · 共有用は毎秒5文字以内</small></label>
        {asset.info.audio
          ? <label className="check"><input type="checkbox" checked={clip.muted} disabled={busy}
            onChange={event => update({ muted: event.target.checked })} />この場面を消音</label> : <small>音声のない素材です。</small>}
        <div className="subpanel stack">
          <strong>出典に使う原本の範囲</strong>
          <span>{clock(clip.startUs, true)} 〜 {clock(clip.endUs, true)}</span>
          <small>{asset.info.audio ? '原音を含む区間を根拠にします。編集版の字幕と消音は反映されません。'
            : '原本の区間を根拠にします。編集版の字幕は含めません。'}</small>
          <button type="button" onClick={cite} disabled={busy || dirty || duration > 120_000_000}>この場面を出典にする</button>
          {duration > 120_000_000 ? <small>120秒以内に分割または調整してください。</small> : dirty && <small>先に編集版を保存してください。</small>}
        </div>
      </div>
    </div>
    {saved && !dirty ? <Output key={saved.id} project={project} active={active} saved={saved} url={url} busy={busy} execute={execute} approved={setSaved} />
      : <p className="muted">編集版を保存すると、確認用MP4を書き出せます。編集し直した版には共有前に改めて承認が必要です。</p>}
  </>;
}

function Trim({ clip, max, busy, update, onPending }: {
  onPending: (pending: boolean) => void;
  clip: VideoClip; max: number; busy: boolean; update: (changes: Partial<VideoClip>) => void;
}) {
  const [start, setStart] = useState(String(clip.startUs / 1e6));
  const [end, setEnd] = useState(String(clip.endUs / 1e6));
  const startUs = Math.round(Number(start) * 1e6);
  const endUs = Math.round(Number(end) * 1e6);
  const valid = !!start && !!end && startUs >= 0 && startUs < endUs && endUs <= max;
  const changed = startUs !== clip.startUs || endUs !== clip.endUs || !valid;
  useEffect(() => { onPending(changed); }, [onPending, changed]);
  return <form className="stack" onSubmit={event => {
    event.preventDefault();
    if (valid && changed) update({ startUs, endUs });
  }}>
    <div className="fields">
      <label>原本の開始（秒）<input type="number" required step="0.000001" min={0} max={max / 1e6} value={start} disabled={busy}
        onChange={event => setStart(event.target.value)} /></label>
      <label>原本の終了（秒）<input type="number" required step="0.000001" min={0} max={max / 1e6} value={end} disabled={busy}
        onChange={event => setEnd(event.target.value)} /></label>
    </div>
    {!valid && <small role="alert">原本の範囲内で、開始より後に終了を指定してください。</small>}
    {changed && <div className="tools">
      <button type="submit" disabled={busy || !valid} className="primary">範囲を反映</button>
      <button type="button" onClick={() => { setStart(String(clip.startUs / 1e6)); setEnd(String(clip.endUs / 1e6)); }}>取り消す</button>
    </div>}
  </form>;
}

function Output({ project, active, saved, url, busy, execute, approved }: {
  project: Project; active: boolean; saved: VideoEdit; url: string; busy: boolean;
  execute: (task: () => Promise<void>, done?: string) => void; approved: (edit: VideoEdit) => void;
}) {
  const reviewer = canReview(project.role);
  const participants = useRemote<Person[]>(reviewer && active && !saved.approved ? projectUrl(project.id) + '/participants' : null);
  const [exporting, setExporting] = useState<AbortController>();
  useEffect(() => () => exporting?.abort(), [exporting]);
  function download(audience: 'review' | 'approved') {
    execute(async () => {
      const controller = new AbortController();
      setExporting(controller);
      try {
        const response = await fetch(url + '/export', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
          body: JSON.stringify({ revision: saved.id, audience }),
        });
        if (!response.ok) {
          const problem = await response.json().catch(() => null);
          throw new RequestError(response.status, problem?.error ?? '書き出せませんでした。');
        }
        const href = URL.createObjectURL(await response.blob());
        const link = document.createElement('a');
        link.href = href;
        link.download = project.name + (audience === 'review' ? '-確認用' : '-共有用') + '.mp4';
        link.click();
        setTimeout(() => URL.revokeObjectURL(href), 60_000);
      } catch (error) {
        if (!controller.signal.aborted) throw error;
      } finally { setExporting(undefined); }
    });
  }
  return <section className="panel stack">
    <div className="panel-heading"><h2>MP4を書き出す</h2>
      <span className={'badge ' + (saved.approved ? 'good' : 'warn')}>{saved.approved ? '共有を承認済み' : '共有は未承認'}</span>
    </div>
    <div className="tools">
      <button type="button" disabled={busy} onClick={() => download('review')}>確認用MP4（透かし入り）</button>
      <button type="button" className="primary" disabled={busy || !saved.approved} onClick={() => download('approved')}>共有用MP4</button>
      {exporting && <><span role="status">書き出しています…</span>
        <button type="button" onClick={() => exporting.abort()}>書き出しを中止</button></>}
    </div>
    {!saved.approved && <small>確認用は配布できません。共有にはレビュアーまたはオーナーの承認が必要です。原音を使う場面には字幕と話者全員の声の配布同意が必要です。</small>}
    {reviewer && !saved.approved && <details>
      <summary>共有前の確認と承認</summary>
      <form className="stack" onSubmit={event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        execute(async () => {
          const edit = await send<VideoEdit>(url + '/approve', 'POST', {
            revision: saved.id, faces: form.getAll('faces'), peopleChecked: form.has('people'), privacyChecked: form.has('privacy'),
          });
          approved({ ...edit, clips: saved.clips });
        }, 'この編集版の共有を承認しました。');
      }}>
        <fieldset disabled={busy}>
          <legend>顔が映る人を全員選択</legend>
          {participants?.error && <p role="alert">{participants.error}</p>}
          {participants?.value?.map(person => <label key={person.id} className="check">
            <input type="checkbox" name="faces" value={person.id} />{person.name} · {person.publishFace ? '顔の配布同意あり' : '顔の配布同意なし'}</label>)}
          <small>顔が映らない場合は選択不要です。参加者の登録や配布同意は「参加者」で確認できます。</small>
        </fieldset>
        <label className="check"><input name="people" type="checkbox" required />全場面を再生し、映る人と声の利用範囲・配布同意を確認しました</label>
        <label className="check"><input name="privacy" type="checkbox" required />映像・音声・字幕に秘密情報や伏字の漏れがないことを確認しました</label>
        <button type="submit" disabled={busy || !participants?.value}>この編集版の共有を承認</button>
      </form>
    </details>}
  </section>;
}
