import { useEffect, useMemo, useRef, useState } from 'react';
import type { Lecture, Segment } from '../../src/contracts.js';
import { isSceneImage, lectureStates, sceneLabels, type SceneImage } from '../../src/scene-timeline.js';
import { assetUrl, clock, evidenceUrl, send, type Detail, type Run } from './client.js';
import './scene-timeline.css';

type Props = {
  detail: Detail; time: number; seek: (us: number) => void; ready: boolean; model: boolean; run: Run; refresh: () => void;
};
const sources = { multimodal: '発話と画像', visual: '画像', transcript: '発話' };

export function SceneTimeline({ detail, time, seek, ready, model, run, refresh }: Props) {
  const { asset, evidence, transcripts, jobs, lectures = [] } = detail;
  const [busy, setBusy] = useState(false);
  const [edit, setEdit] = useState<Lecture>();
  const images = useMemo(() => evidence.filter(isSceneImage).sort((a, b) => a.startUs - b.startUs), [evidence]);
  const transcript = transcripts.find(t => t.id === asset.transcriptId);
  const latest = jobs[0];
  const running = latest && ['running', 'queued'].includes(latest.state);
  const failed = (latest?.scope === 'scenes' || latest?.scope === 'lectures') && latest.error;
  const notices = latest?.notices.filter(n => n.includes('WebP') || n.includes('レクチャー')) ?? [];
  const endpoint = assetUrl(asset.id);
  const pending = lectures.filter(p => p.status === 'pending');
  // 編集中は再生が先に進んでも別のポイントに入力を移さない。
  const index = Math.max(0, edit ? lectures.findIndex(p => p.id === edit.id) : lectures.findLastIndex(p => p.startUs <= time));
  const point = lectures[index];
  const linked = useMemo(() => {
    const all = transcript?.segments ?? [];
    if (!point) return { frames: images, speech: all, selected: images.slice(0, 4) };
    const frames = new Set(point.imageIds);
    const spoken = new Set(point.segmentIds);
    return { frames: images.filter(f => frames.has(f.id)), speech: all.filter(s => spoken.has(s.id)),
      selected: images.filter(f => point.highlights.includes(f.id)) };
  }, [images, point, transcript]);
  function start(scope: 'scenes' | 'lectures') {
    setBusy(true);
    void run(async () => {
      await send(endpoint + '/jobs', 'POST', { scope, mode: 'Fast' });
      refresh();
    }, scope === 'lectures' ? 'レクチャーの自動注釈を開始しました。' : '録画の場面を抽出します。').finally(() => setBusy(false));
  }
  function review(target: Lecture) {
    if (busy) return;
    setBusy(true);
    void run(async () => {
      await send(endpoint + '/lectures/' + target.id, 'PUT', {
        base: target.revision, correction: edit ? { title: edit.title.trim(), note: edit.note.trim() } : undefined,
      });
      setEdit(undefined);
      refresh();
      const next = pending.find(p => p.startUs > target.startUs) ?? pending.find(p => p.id !== target.id);
      if (target.status === 'pending' && next) seek(next.startUs);
    }, edit ? '修正したレクチャーを保存しました。' : 'レクチャーを確認しました。').finally(() => setBusy(false));
  }
  return <section className="panel scene-timeline stack" aria-label="レクチャーの確認">
    <div className="panel-heading"><h2>レクチャーポイント</h2>
      {point && <span className={'badge' + (!pending.length ? ' good' : '')} aria-live="polite">
        {pending.length ? '確認済み ' + (lectures.length - pending.length) + ' / ' + lectures.length : '全 ' + lectures.length + ' 件を確認済み'}</span>}
    </div>
    {running && <div role="status">{latest.stage}　{latest.progress}%<progress value={latest.progress} max={100} /></div>}
    {failed && <p className="error-text" role="alert">{failed}</p>}
    {notices.map(n => <p className="notice" key={n}>{n}</p>)}
    {point ? <>
      <div className="lecture-nav">
        <button type="button" disabled={!!edit || !index || busy} onClick={() => seek(lectures[index - 1].startUs)}>前へ</button>
        <select aria-label="レクチャーを選択" disabled={!!edit || busy} value={point.id}
          onChange={e => seek(lectures[e.target.selectedIndex].startUs)}>
          {lectures.map((p, i) => <option key={p.id} value={p.id}>{p.status !== 'pending' ? '✓ ' : ''}{i + 1}. {p.title}</option>)}
        </select>
        <button type="button" disabled={!!edit || index + 1 === lectures.length || busy} onClick={() => seek(lectures[index + 1].startUs)}>次へ</button>
      </div>
      <div className="lecture-note stack">
        <div className="panel-heading">
          <button type="button" className="time-link" onClick={() => seek(point.startUs)}>{clock(point.startUs)} 〜 {clock(point.endUs)}</button>
          <small>{point.status === 'edited' ? '修正済み' : 'AI の注釈 · ' + sources[point.basis] + 'から生成　' + lectureStates[point.status]}</small>
        </div>
        {edit ? <form className="stack" onSubmit={event => { event.preventDefault(); review(edit); }}>
          <label>レクチャーの見出し<input required maxLength={150} value={edit.title}
            onChange={event => setEdit({ ...edit, title: event.target.value })} /></label>
          <label>注釈<textarea aria-label="注釈" required maxLength={4000} rows={4} value={edit.note}
            onChange={event => setEdit({ ...edit, note: event.target.value })} /></label>
          <div className="tools"><button type="submit" className="primary" disabled={busy || !edit.title.trim() || !edit.note.trim()}>修正して保存</button>
            <button type="button" disabled={busy} onClick={() => { setEdit(undefined); seek(edit.startUs); }}>やめる</button></div>
        </form> : <>
          <p>{point.note}</p>
          <div className="tools">
            {point.status === 'pending' && <button className="primary" type="button" disabled={busy} onClick={() => review(point)}>合っている</button>}
            <button type="button" disabled={busy} onClick={() => setEdit(point)}>修正する</button>
            {point.status !== 'pending' && !!pending.length && <button type="button" className="link"
              onClick={() => seek(pending[0].startUs)}>未確認へ</button>}
          </div>
          {point.status === 'edited' && <details><summary>元の AI 注釈を見る</summary><strong>{point.suggestion.title}</strong><p>{point.suggestion.note}</p></details>}
        </>}
      </div>
    </> : !running && <>
      <p>{!ready ? 'サーバーとワーカーを更新して画面を再読み込みしてください。' :
        !model ? '自動注釈には言語モデルの設定が必要です。' :
          '発話と画面の変化を教える内容ごとにまとめ、AI が見出しと注釈を作ります。'}</p>
      {ready && !images.length && <button type="button" className="primary" disabled={busy} onClick={() => start('scenes')}>場面を抽出</button>}
      {ready && !!images.length && model && <button type="button" className="primary" disabled={busy} onClick={() => start('lectures')}>注釈を作成</button>}
    </>}
    <LectureSources key={point?.id ?? 'source'} {...linked} seek={seek} time={time} />
    {ready && !!images.length && <div className="lecture-footer">
      <small>録画全体　{transcript?.segments.length ?? 0} 発話 · WebP {images.length} 枚</small>
      <div className="tools"><a download href={endpoint + '/timeline.zip'}>時系列 ZIP</a>
        <button type="button" className="link" disabled={busy || running || !!edit} onClick={() => start('scenes')}>場面を再抽出</button></div>
    </div>}
  </section>;
}

function LectureSources({ frames, selected, speech, time, seek }: {
  frames: SceneImage[]; selected: SceneImage[]; speech: Segment[]; time: number; seek: (us: number) => void;
}) {
  const [zoom, setZoom] = useState<number>();
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const at = frames.findLastIndex(f => f.startUs <= time);
  const active = speech.findLastIndex(s => s.startUs <= time);
  const image = zoom !== undefined ? frames[zoom] : undefined;
  const quote = image && speech.findLast(s => s.startUs <= image.startUs);
  useEffect(() => {
    const root = list.current;
    const current = root?.children.item(active);
    if (!root || !(current instanceof HTMLElement)) return;
    if (current.offsetTop < root.scrollTop || current.offsetTop + current.offsetHeight > root.scrollTop + root.clientHeight) {
      root.scrollTop = Math.max(0, current.offsetTop - 6);
    }
  }, [active]);
  useEffect(() => { if (image && !dialog.current?.open) dialog.current?.showModal(); }, [image]);
  return <>
    {!!frames.length && <>
      <div className="panel-heading"><h3>画面の流れ</h3>
        <button type="button" className="link" onClick={() => setZoom(Math.max(0, at))}>画面を詳しく見る（全 {frames.length} 枚）</button></div>
      <div className="lecture-shots">
        {selected.map(f => <figure key={f.id}>
          <button type="button" className="scene-shot" aria-label={clock(f.startUs, true) + ' の場面へ移動'}
            onClick={() => seek(f.startUs)} aria-current={f === selected.findLast(s => s.startUs <= time) ? 'time' : undefined}>
            <img src={evidenceUrl(f.id)} loading="lazy" decoding="async" alt={sceneLabels[f.scene.kind]} />
          </button>
          <figcaption><button type="button" className="time-link" onClick={() => seek(f.startUs)}>{clock(f.startUs)}</button>
            <button type="button" className="link" onClick={() => setZoom(frames.indexOf(f))}>拡大</button></figcaption>
        </figure>)}
      </div>
    </>}
    {!!speech.length && <>
      <h3>文字起こし <small>{speech.length} 発話</small></h3>
      <div className="lecture-speech" ref={list}>
        {speech.map((s, i) => <button type="button" key={s.id} onClick={() => seek(s.startUs)}
          aria-current={i === active && time < s.endUs ? 'time' : undefined}>
          <time>{clock(s.startUs)}</time><span>{s.text}</span>
        </button>)}
      </div>
    </>}
    <dialog className="scene-dialog" ref={dialog} onClose={() => setZoom(undefined)} aria-label="場面の拡大表示">
      {image && zoom !== undefined && <>
        <div className="panel-heading"><strong>{clock(image.startUs, true)}　{sceneLabels[image.scene.kind]}</strong>
          <button type="button" onClick={() => dialog.current?.close()}>閉じる</button></div>
        <img src={evidenceUrl(image.id)} alt={clock(image.startUs, true) + ' の場面'} />
        {quote && <p>{clock(quote.startUs)}　{quote.text}</p>}
        <div className="tools">
          <button type="button" disabled={!zoom} onClick={() => setZoom(zoom - 1)}>前の画面</button>
          <span>{zoom + 1} / {frames.length}</span>
          <button type="button" disabled={zoom + 1 === frames.length} onClick={() => setZoom(zoom + 1)}>次の画面</button>
          <button type="button" onClick={() => { seek(image.startUs); dialog.current?.close(); }}>動画で確認</button>
          <a download href={evidenceUrl(image.id) + '?download=yes'}>WebP 保存</a>
        </div>
      </>}
    </dialog>
  </>;
}
