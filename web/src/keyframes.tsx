import { useEffect, useRef, useState } from 'react';
import type { Evidence, Keyframe, KeyframeCause } from '../../src/contracts.js';
import { clock, evidenceUrl, send, type Detail, type Run } from './client.js';

export const causeLabel: Record<KeyframeCause, string> = {
  cut: 'カット', overlay: '部分変化', gradual: '緩やかな変化', fallback: '補完', state: '画面状態',
};

/** 場面画像の再登場時刻。押すと原本のその時刻へ移動する。 */
export function Appearances({ times, seek }: { times: number[]; seek: (at: number) => void }) {
  if (!times.length) return null;
  return <span className="appearances">再登場{' '}
    {times.map((at) => <button type="button" className="time-link" key={at} onClick={() => seek(at)}
      aria-label={clock(at, true) + ' の再登場へ移動'}>{clock(at, true)}</button>)}</span>;
}

/**
 * 場面画像の縮小画像の列（時刻順）。画像から原本のその時刻を再生し、知識を作り、場面画像を外せる。
 * 外すとその画像は根拠から削除され、再解析でも同じ場面は選ばれない（サーバー側で除外として記録する）。
 */
export function KeyframeTimeline({ detail, time, seek, run, refresh, onKnowledge }: {
  detail: Detail; time: number; seek: (at: number) => void; run: Run; refresh: () => void;
  onKnowledge: (entry: Evidence) => void;
}) {
  const keyframes = [...detail.asset.keyframes ?? []].sort((a, b) => a.timeUs - b.timeUs);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const byId = new Map(detail.evidence.map((entry) => [entry.id, entry]));
  const current = keyframes.reduce<string | null>((found, keyframe) => keyframe.timeUs <= time ? keyframe.evidenceId : found, null);
  useEffect(() => {
    if (removing) cancel.current?.focus();
  }, [removing]);
  if (!keyframes.length) return null;
  const target = removing ? keyframes.find((keyframe) => keyframe.evidenceId === removing) : undefined;

  function detach(keyframe: Keyframe) {
    if (busy) return;
    setBusy(true);
    void run(async () => {
      await send(evidenceUrl(keyframe.evidenceId), 'DELETE');
      setRemoving(null);
      refresh();
    }, '場面画像を外しました。再解析でも同じ場面は選ばれません。').finally(() => setBusy(false));
  }

  return <section className="panel keyframe-timeline" aria-label="場面画像のタイムライン">
    <div className="panel-heading"><h2>場面画像</h2><span className="badge">{keyframes.length} 枚</span></div>
    <p className="muted">画像を押すと、原本のその時刻へ移動します。</p>
    <ol className="keyframe-strip" aria-label="場面画像（時刻順）">
      {keyframes.map((keyframe) => {
        const entry = byId.get(keyframe.evidenceId);
        const active = keyframe.evidenceId === current;
        return <li key={keyframe.evidenceId} className={'keyframe-item' + (active ? ' current' : '')}
          aria-current={active ? 'time' : undefined}>
          <button type="button" className="image-button keyframe-thumb" onClick={() => seek(keyframe.timeUs)}
            aria-label={clock(keyframe.timeUs, true) + ' の場面へ移動'}>
            <img src={evidenceUrl(keyframe.evidenceId)} alt="" loading="lazy" />
          </button>
          <div className="keyframe-meta">
            <span className="mono">{clock(keyframe.timeUs, true)}</span>
            <span className="badge">{causeLabel[keyframe.cause] ?? keyframe.cause}</span>
          </div>
          <Appearances times={keyframe.appearances} seek={seek} />
          <div className="tools">
            <button type="button" disabled={!entry} onClick={() => entry && onKnowledge(entry)}
              aria-label={clock(keyframe.timeUs, true) + ' の場面画像から知識を作る'}>知識を作る</button>
            <button type="button" className="danger" disabled={busy} onClick={() => setRemoving(keyframe.evidenceId)}
              aria-label={clock(keyframe.timeUs, true) + ' の場面画像を外す'}>外す</button>
          </div>
        </li>;
      })}
    </ol>
    {target && <div className="keyframe-confirm" role="alertdialog" aria-modal="false" aria-labelledby="keyframe-confirm-title"
      aria-describedby="keyframe-confirm-text">
      <h3 id="keyframe-confirm-title">{clock(target.timeUs, true)} の場面画像を外しますか？</h3>
      <p id="keyframe-confirm-text">この画像は根拠から削除され、参照している知識は再確認が必要になります。再解析でも同じ場面は選ばれません。</p>
      <div className="tools">
        <button type="button" className="danger" disabled={busy} onClick={() => detach(target)}>場面画像を外す</button>
        <button type="button" ref={cancel} disabled={busy} onClick={() => setRemoving(null)}>やめる</button>
      </div>
    </div>}
  </section>;
}
