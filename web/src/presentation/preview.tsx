import { useEffect, useId, useState, type ReactNode } from 'react';
import { clock } from '../client.js';
import { findScene, stillUrl, totalUs, type PresentationBody, type PresentationItem } from '../presentation-client.js';

export function StillView({ id, atUs, revision, ratio, label, children }: {
  id: string; atUs: number; revision?: string; ratio: string; label: string; children?: ReactNode;
}) {
  // 連打でリクエストが増えないよう、時刻が止まってから取得する。
  const [shown, setShown] = useState(Math.round(atUs));
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  useEffect(() => {
    const timer = window.setTimeout(() => setShown(Math.round(atUs)), 350);
    return () => window.clearTimeout(timer);
  }, [atUs]);
  const src = stillUrl(id, shown, revision);
  // biome-ignore lint/correctness/useExhaustiveDependencies: src は effect の中では使わず、画像の URL が変わったときだけ読み込み中の表示に戻すための合図にしている。外すと新しい画像の読み込み中も前の「読み込み済み」のままになる
  useEffect(() => { setState('loading'); }, [src]);
  return <div className="pv-still" style={{ aspectRatio: ratio }}>
    <img src={src} alt={label} onLoad={() => setState('ready')} onError={() => setState('error')} draggable={false} />
    {children}
    {state === 'loading' && <span className="pv-still-note" role="status">読み込み中…</span>}
    {state === 'error' && <span className="pv-still-note error" role="alert">静止画を取得できませんでした。</span>}
  </div>;
}

export function PreviewPanel({ id, item, body, ratio, position, setPosition, starts }: {
  id: string; item: PresentationItem; body: PresentationBody; ratio: string; position: number; setPosition: (us: number) => void;
  starts: Map<string, number>;
}) {
  const total = totalUs(body);
  const sliderId = useId();
  const at = Math.min(position, Math.max(0, total - 1));
  const current = [...starts.entries()].filter(([, start]) => start <= at).pop()?.[0];
  const where = findScene(body, current);
  return <section className="panel" aria-labelledby={sliderId + '-h'}>
    <div className="panel-heading"><h2 id={sliderId + '-h'}>プレビュー</h2><span className="mono">{clock(at, true)} / {clock(total)}</span></div>
    <StillView id={id} atUs={at} revision={item.draftId} ratio={ratio} label={'動画の ' + clock(at, true) + ' の静止画'} />
    <label>時刻<input type="range" min={0} max={Math.max(0, total - 1)} step={100_000} value={at}
      aria-valuetext={clock(at, true) + (where ? '、' + where.chapter.title : '')}
      onChange={(event) => setPosition(Number(event.target.value))} /></label>
    <p className="muted" aria-live="polite">{where ? '章「' + where.chapter.title + '」の場面 ' + (where.sceneIndex + 1) : ''}</p>
    <p className="muted">レビュー用の透かし付きです。同意のない人物は置き換えて表示します。</p>
  </section>;
}
