import { useState } from 'react';
import { dateLabel } from '../client.js';
import {
  createRender, renderAction, renderUrl, type PresentationItem, type RenderJob, type RenderQuality,
} from '../presentation-client.js';
import { qualityLabel, renderStateLabel, type Exec } from './shared.js';
import { useRenders } from './use-renders.js';

export function RenderPanel({ id, item, renders, editable, reviewer, exec, busy }: {
  id: string; item: PresentationItem; renders: RenderJob[]; editable: boolean; reviewer: boolean; exec: Exec; busy: boolean;
}) {
  const { jobs, setJobs, play, setPlay } = useRenders(renders);
  const [quality, setQuality] = useState<RenderQuality>('draft');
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
        <track kind="captions" src={renderUrl(playable.id) + '/captions.vtt'} srcLang="ja" label="日本語" />
      </video>
      <small className="muted">字幕は映像に焼き込まれています。VTTは字幕だけを別に保存するためのファイルです。</small>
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
