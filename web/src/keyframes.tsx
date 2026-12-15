import type { KeyframeCause } from '../../src/contracts.js';
import { clock } from './client.js';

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
