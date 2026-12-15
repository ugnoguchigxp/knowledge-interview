import { Problem } from './config.js';
import type { Expectation, TextValue } from './contracts.js';

/** 結果を見てから期待値を選ぶことはしない。実行前に明示された片方だけを判定する。 */
export function resultCheck(e: Expectation, read: (v?: TextValue) => string) {
  if (!e.result?.emptyText.trim() || !e.target || !e.text) throw new Problem(422, '検索結果の照合に必要な設定がありません。');
  const mode = read({ kind: 'param', name: e.result.mode });
  if (mode !== 'match' && mode !== 'empty') throw new Problem(422, '検索結果の期待値は match または empty を指定してください。');
  const value = read(e.text);
  if (!value.trim()) throw new Problem(422, '検索結果と照合する値が空です。');
  return { empty: mode === 'empty', text: mode === 'empty' ? e.result.emptyText : value };
}
