import { useEffect, useId, useState } from 'react';
import { dateLabel, errorText } from './client.js';
import { saveConsent } from './presentation-client.js';
import './presentation.css';

/**
 * 参加者の配布同意に関する項目（docs/video-presentation-api.md の Participant）。
 * 既存の Person 型に項目がなくても渡せるよう、すべて省略可にしてある。
 */
export type PublishFields = {
  id: string;
  publishFace?: boolean; publishVoice?: boolean; publishNote?: string; publishActor?: string | null; publishAt?: string | null;
};

/** 解説動画への出演（顔・声）の配布同意を記録する欄。人物ページに差し込む。 */
export function PublishConsent<T extends PublishFields>({ participant, canEdit, onChange }: {
  participant: T; canEdit: boolean; onChange(next: T): void;
}) {
  const noteId = useId();
  const savedFace = !!participant.publishFace;
  const savedVoice = !!participant.publishVoice;
  const savedNote = participant.publishNote ?? '';
  const [face, setFace] = useState(savedFace);
  const [voice, setVoice] = useState(savedVoice);
  const [note, setNote] = useState(savedNote);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: participant.id は本体で参照しないが、参加者が切り替わったときに入力中の値を保存済みの値へ戻すための意図的な依存
  useEffect(() => { setFace(savedFace); setVoice(savedVoice); setNote(savedNote); }, [participant.id, savedFace, savedVoice, savedNote]);

  const dirty = face !== savedFace || voice !== savedVoice || note !== savedNote;
  const revoking = (savedFace && !face) || (savedVoice && !voice);
  const recorded = !!participant.publishAt;

  async function save() {
    if (busy) return;
    setBusy(true);
    setMessage(undefined);
    try {
      const next = await saveConsent<T>(participant.id, { face, voice, note: note.trim() });
      onChange(next);
      setMessage({ text: face || voice ? '配布同意を記録しました。' : '配布同意の取り消しを記録しました。', error: false });
    } catch (error) {
      setMessage({ text: errorText(error), error: true });
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel publish-consent" aria-labelledby={noteId + '-heading'}>
    <div className="panel-heading"><h2 id={noteId + '-heading'}>解説動画への出演の同意（配布）</h2>
      <span className="tools">
        <span className={'badge ' + (savedFace ? 'good' : 'warn')}>顔 {savedFace ? '同意あり' : '同意なし'}</span>
        <span className={'badge ' + (savedVoice ? 'good' : 'warn')}>声 {savedVoice ? '同意あり' : '同意なし'}</span>
      </span></div>
    <p className="muted">同意のない人物は、レビュー用の動画では声を合成音声に置き換え、顔をぼかします。公開用の動画には使えません。</p>
    {recorded && <p className="muted">{dateLabel(participant.publishAt!)} · {participant.publishActor} が記録
      {participant.publishNote && ' · ' + participant.publishNote}</p>}
    {!recorded && <p className="muted">記録はまだありません。</p>}
    {canEdit ? <form className="stack" onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <label className="check"><input type="checkbox" checked={face} onChange={(event) => setFace(event.target.checked)} />
        本人から、顔が映る映像を解説動画として配布する同意を得ています。</label>
      <label className="check"><input type="checkbox" checked={voice} onChange={(event) => setVoice(event.target.checked)} />
        本人から、声（原音）を解説動画として配布する同意を得ています。</label>
      <label>記録（取得方法・範囲など）
        <input id={noteId} value={note} maxLength={500} onChange={(event) => setNote(event.target.value)}
          placeholder="2026-12 書面で同意" /></label>
      {revoking && <p className="pc-warning" role="status">
        同意を外して記録すると、この人物の{savedFace && !face ? '顔' : ''}{savedFace && !face && savedVoice && !voice ? 'と' : ''}{savedVoice && !voice ? '声' : ''}を使っている
        公開中の解説動画は「要再確認」になり、公開用の動画とパッケージは削除されます。再度承認するまで配布できません。</p>}
      <div className="tools">
        <button type="submit" className="primary" disabled={busy || !dirty}>{busy ? '記録中…' : '記録'}</button>
      </div>
    </form> : <p className="muted">配布同意の記録はレビュー担当者または所有者が行います。</p>}
    <p className="pc-message" role="status" aria-live="polite">{message && !message.error ? message.text : ''}</p>
    {message?.error && <p className="error-text" role="alert">{message.text}</p>}
  </section>;
}
