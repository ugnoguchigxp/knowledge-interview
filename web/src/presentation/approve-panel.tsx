import { useState } from 'react';
import { RequestError } from '../client.js';
import { approvePresentation, type PresentationDetail, type PresentationItem } from '../presentation-client.js';
import { problemLines, type Exec } from './shared.js';

export function ApprovePanel({ id, item, detail, exec, busy, adopt }: {
  id: string; item: PresentationItem; detail: PresentationDetail; exec: Exec; busy: boolean; adopt: (item: PresentationItem) => void;
}) {
  const [confirm, setConfirm] = useState(false);
  const [problems, setProblems] = useState<string[]>();
  const current = item.publishedId === item.draftId;
  return <section className="panel" aria-labelledby="pv-approve-heading">
    <h2 id="pv-approve-heading">承認</h2>
    {current ? <p><span className="badge good">この版は承認済みです</span></p>
      : <>
        <p className="muted">承認すると、この版が公開用になります。公開用の動画は、承認した版だけから作れます。</p>
        {detail.lint.some((issue) => issue.code === 'captions-narration-mismatch') &&
          <p className="notice">字幕と合成音声の文が異なる場面があります。検査欄から該当する場面を開き、意味が一致しているか確認してください。</p>}
        <label className="check"><input type="checkbox" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} />
          各場面を原本と照合し、人物・秘密情報・同意を確認しました。</label>
        <button type="button" className="primary" disabled={!confirm || busy} onClick={() => void exec(async () => {
          try {
            adopt(await approvePresentation(id, item.draftId));
            setProblems(undefined); setConfirm(false);
          } catch (error) {
            if (error instanceof RequestError && error.status === 422) { setProblems(problemLines(error.message)); return; }
            throw error;
          }
        }, '解説動画の版を承認しました。')}>この版を承認</button>
        {!detail.gate.ok && <small className="muted">公開の条件を満たしていない項目があります（検査パネル）。承認すると理由が返ります。</small>}
      </>}
    {problems && <div role="alert" className="notice error"><div>
      <strong>承認できませんでした</strong>
      <ul>{problems.map((line) => <li key={line}>{line}</li>)}</ul></div></div>}
  </section>;
}
