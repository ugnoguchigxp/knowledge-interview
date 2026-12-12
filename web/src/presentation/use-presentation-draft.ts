import { useEffect, useState } from 'react';
import { RequestError, useRemote, type Run } from '../client.js';
import {
  applyOps, presentationUrl, type PresentationDetail, type PresentationItem, type PresentationOp,
} from '../presentation-client.js';
import type { Apply, Exec } from './shared.js';

/** 解説動画の読み込み・手元の下書き・競合・実行中フラグ・操作の適用をまとめて持つ。 */
export function usePresentationDraft(id: string, run: Run) {
  const [version, setVersion] = useState(0);
  const result = useRemote<PresentationDetail>(presentationUrl(id), version);
  const detail = result?.value;
  const [local, setLocal] = useState<PresentationItem>();
  const [stale, setStale] = useState<string>();
  const [busy, setBusy] = useState(false);
  const reload = () => setVersion((value) => value + 1);
  // biome-ignore lint/correctness/useExhaustiveDependencies: detail は effect の中では使わず、サーバーから読み直した内容が届いたときだけ手元の下書きを捨てるための合図にしている。外すと再読み込み後も古い手元の下書きが残る
  useEffect(() => { setLocal(undefined); }, [detail]);

  /** 版を変える操作・時間のかかる操作を1つずつ実行する（実行中は他の操作を止める）。 */
  const exec: Exec = (task, done) => {
    if (busy) return Promise.resolve(undefined);
    setBusy(true);
    return run(async () => {
      try { return await task(); } catch (error) {
        if (error instanceof RequestError && error.status === 409) setStale(error.message);
        throw error;
      }
    }, done).finally(() => setBusy(false));
  };
  const adopt = (next: PresentationItem) => { setLocal(next); setStale(undefined); reload(); };
  const makeApply = (draftId: string): Apply => (ops: PresentationOp[], done: string) => exec(async () => {
    const next = await applyOps(id, draftId, ops);
    adopt(next);
    return next;
  }, done);
  const reloadLatest = () => { setStale(undefined); setLocal(undefined); reload(); };
  return { result, detail, local, stale, busy, exec, adopt, makeApply, reloadLatest };
}
