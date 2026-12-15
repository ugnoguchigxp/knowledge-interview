import { forwardRef, useEffect, useImperativeHandle, useRef, useState, type MouseEvent } from 'react';
import WaveSurfer from 'wavesurfer.js';
import { assetUrl, clock, request, useRemote, type Asset, type Run } from './client.js';

export type PlayerControl = { seek: (us: number) => void; loop: (startUs: number, endUs: number) => void };
type PlayerProps = { asset: Asset; markers: number[]; onTime: (us: number) => void; viewer: boolean; run: Run };

export const Player = forwardRef<PlayerControl, PlayerProps>(function Player({ asset, markers, onTime, viewer, run }, ref) {
  const media = useRef<HTMLMediaElement | null>(null);
  const waveform = useRef<HTMLDivElement | null>(null);
  const pendingSeek = useRef<number | null>(null);
  const rememberedSeek = useRef(0);
  const notify = useRef(onTime);
  notify.current = onTime;
  const [time, setTime] = useState(0);
  const [rate, setRate] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [mediaError, setMediaError] = useState(false);
  const loopRange = useRef<{ start: number; end: number } | null>(null);
  const [loop, setLoop] = useState(false);
  const [stepping, setStepping] = useState(false);
  const mediaUrl = asset.playbackReady && !viewer ? assetUrl(asset.id) + '/play' : null;
  const peaks = useRemote<{ peaks: number[]; durationUs: number }>(mediaUrl && asset.info.audio ? assetUrl(asset.id) + '/waveform' : null);
  const max = asset.info.durationUs;
  const offset = asset.playbackOffsetUs;
  const sourceTime = (seconds: number) => Math.max(0, Math.min(max, Math.round(seconds * 1e6) + offset));
  function report(us: number) {
    setTime(us);
    notify.current(us);
  }
  function seek(us: number) {
    const bounded = Math.max(0, Math.min(max, us));
    const target = Math.max(0, (bounded - offset) / 1e6);
    rememberedSeek.current = bounded;
    if (media.current && media.current.readyState >= 1) {
      media.current.currentTime = Math.min(media.current.duration || target, target);
    } else pendingSeek.current = bounded;
    report(bounded);
  }

  useImperativeHandle(ref, () => ({
    seek,
    loop(start, end) {
      if (end <= start) return;
      loopRange.current = { start, end };
      setLoop(true);
      seek(start);
      void media.current?.play().catch(() => {});
    },
  }));

  useEffect(() => {
    const element = media.current;
    if (!element || !mediaUrl) return;
    const toSourceTime = (s: number) => Math.max(0, Math.min(max, Math.round(s * 1e6) + offset));
    const update = (seconds: number) => {
      const us = toSourceTime(seconds);
      const repeat = loopRange.current;
      if (repeat && !element.paused && (us >= repeat.end || us < repeat.start - 30_000)) {
        element.currentTime = Math.max(0, (repeat.start - offset) / 1e6);
        return;
      }
      setTime(us);
      notify.current(us);
    };
    const video = element instanceof HTMLVideoElement && typeof element.requestVideoFrameCallback === 'function'
      ? element : null;
    const timeUpdate = () => { if (!video || element.paused || element.ended) update(element.currentTime); };
    const loaded = () => {
      const target = pendingSeek.current ?? rememberedSeek.current;
      pendingSeek.current = null;
      if (target > offset) element.currentTime = Math.max(0, (target - offset) / 1e6);
    };
    element.addEventListener('timeupdate', timeUpdate);
    element.addEventListener('seeked', timeUpdate);
    element.addEventListener('loadedmetadata', loaded);
    let handle: number | undefined;
    if (video) {
      const received: VideoFrameRequestCallback = (_now, metadata) => {
        // 発話の開始はフレームの途中にもある。停止中のシークを直前のフレーム時刻に戻さない。
        update(video.paused || video.seeking ? video.currentTime : metadata.mediaTime);
        handle = video.requestVideoFrameCallback(received);
      };
      handle = video.requestVideoFrameCallback(received);
    }
    return () => {
      element.removeEventListener('timeupdate', timeUpdate);
      element.removeEventListener('seeked', timeUpdate);
      element.removeEventListener('loadedmetadata', loaded);
      if (video && handle != null) video.cancelVideoFrameCallback(handle);
    };
  }, [mediaUrl, max, offset]);

  useEffect(() => {
    if (!waveform.current || !peaks?.value?.peaks.length) return;
    const graph = WaveSurfer.create({
      container: waveform.current, peaks: [peaks.value.peaks], duration: max / 1e6, height: 32,
      waveColor: '#91aba8', progressColor: '#91aba8', cursorWidth: 0, barWidth: 2,
      barGap: 1, barRadius: 1, interact: false,
    });
    return () => graph.destroy();
  }, [max, peaks?.value]);

  function changeRate(newRate: number) {
    setRate(newRate);
    if (media.current) media.current.playbackRate = newRate;
  }
  function toggle() {
    const element = media.current;
    if (!element) return;
    if (!element.paused) element.pause();
    else void run(async () => element.play());
  }
  function step(direction: 'previous' | 'next') {
    media.current?.pause();
    if (stepping) return;
    setStepping(true);
    void run(async () => {
      const next = await request<{ startUs: number }>(assetUrl(asset.id) + '/frame-position?at='
        + Math.round(time) + '&direction=' + direction);
      seek(next.startUs);
    }).finally(() => setStepping(false));
  }
  function clickWave(event: MouseEvent<HTMLDivElement>) {
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width) seek(Math.round((event.clientX - rect.left) / rect.width * max));
  }

  return <section className="panel player" aria-label="原本プレビュー">
    <div className="panel-heading"><h2>原本プレビュー</h2>
      {asset.info.video && <span className="muted">{asset.info.video.width} × {asset.info.video.height}</span>}</div>
    {!mediaUrl ? <p className="player-empty">
      {viewer ? '承認済みの画像・クリップは知識の根拠から再生できます。' : '閲覧用メディアを準備しています。'}
    </p> : <>
      {asset.info.video
        // biome-ignore lint/a11y/useMediaCaption: 取り込み済みの録画・録音で字幕ファイルは存在しない（文字起こしは同じ画面に表示する）
        ? <video key={mediaUrl} ref={(element) => { media.current = element; }} src={mediaUrl}
        aria-label="閲覧用動画" className="review-video" controls playsInline preload="metadata"
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onError={() => setMediaError(true)} />
        // biome-ignore lint/a11y/useMediaCaption: 取り込み済みの録画・録音で字幕ファイルは存在しない（文字起こしは同じ画面に表示する）
        : <div className="audio-preview"><audio key={mediaUrl} ref={(element) => { media.current = element; }} src={mediaUrl}
          aria-label="閲覧用音声" controls preload="metadata" onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)} onError={() => setMediaError(true)}
          onSeeked={(event) => report(sourceTime(event.currentTarget.currentTime))} /></div>}
      {mediaError && <p role="alert">この端末では閲覧用メディアを再生できませんでした。</p>}
      <div className="timeline-top"><output aria-label="原本の再生位置">{clock(time, true)}</output>
        <span className="muted">原本 / {clock(max, true)}</span></div>
      <div className="wave-track" onClick={clickWave} aria-hidden="true">
        <div ref={waveform} className="wave" />
        {markers.map((marker) => <span className="wave-marker" key={marker} style={{ left: (marker / max * 100) + '%' }} />)}
        <span className="wave-cursor" style={{ left: (time / max * 100) + '%' }} />
      </div>
      <input className="seek" aria-label="原本の再生位置を変更" type="range" min={0} max={max} step={1}
        value={time} aria-valuetext={clock(time, true)} onChange={(event) => seek(Number(event.target.value))} />
      <div className="tools player-tools">
        <button type="button" onClick={toggle}>{playing ? '一時停止' : '再生'}</button>
        {asset.info.video && <>
          <button type="button" disabled={stepping} onClick={() => step('previous')}>前のコマ</button>
          <button type="button" disabled={stepping} onClick={() => step('next')}>次のコマ</button>
        </>}
        <label className="inline-label">速度<select value={rate} onChange={(event) => changeRate(Number(event.target.value))}>
          {[0.5, 0.75, 1, 1.25, 1.5, 2].map((speed) => <option value={speed} key={speed}>{speed}×</option>)}
        </select></label>
        {loop && <button type="button" onClick={() => { loopRange.current = null; setLoop(false); }}>ループを解除</button>}
      </div>
      <details className="source"><summary>原本情報</summary>
        <dl><dt>素材ID</dt><dd>{asset.id}</dd><dt>SHA-256</dt><dd>{asset.sha256}</dd>
          <dt>形式</dt><dd>{asset.info.format}</dd>
          <dt>共通起点</dt><dd>{asset.info.originUs} µs</dd>
          {asset.info.video && <><dt>映像</dt><dd>{asset.info.video.codec} / {asset.info.video.timeBase}</dd></>}
          {asset.info.audio && <><dt>音声</dt><dd>{asset.info.audio.codec} / {asset.info.audio.rate} Hz</dd></>}
        </dl>
        <a href={assetUrl(asset.id) + '/original'}>原本をダウンロード</a>
      </details>
    </>}
  </section>;
});
