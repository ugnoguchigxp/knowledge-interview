import { useEffect, useState } from 'react';
import { maxCaptions } from '../../../src/presentation/contracts.js';
import { captionRateError, charCount } from '../../../src/presentation/lint.js';
import { newId, toUs, type Caption, type LintIssue, type Scene } from '../presentation-client.js';
import type { Apply } from './shared.js';

type EditingCaption = () => () => void;

export function CaptionsSection({ scene, busy, apply, lint, canReplace, editingCaption }: {
  scene: Scene; busy: boolean; apply: Apply; lint: LintIssue[]; canReplace: boolean; editingCaption: EditingCaption;
}) {
  const [added, setAdded] = useState<Caption>();
  const rows = [...scene.captions].sort((a, b) => a.startUs - b.startUs);
  const save = (caption: Caption) => apply([{ op: 'setCaption', sceneId: scene.id, caption }], '字幕を保存しました。')
    .then((next) => { if (next && caption.id === added?.id) setAdded(undefined); });
  const sync = () => {
    if (rows.length && !window.confirm('この場面の字幕の文と表示時刻を、保存済みの語りから作り直しますか？ 手で編集した内容も置き換わります。')) return;
    void apply([{ op: 'syncCaptions', sceneId: scene.id }], '語りから字幕を作成しました。');
  };
  return <section className="stack pv-section" aria-labelledby={'cap-' + scene.id}>
    <div className="panel-heading"><h3 id={'cap-' + scene.id}>字幕</h3>
      <div className="tools">
        {scene.narration?.kind === 'tts' && <button type="button" disabled={!canReplace || !!added} onClick={sync}>
          {rows.length ? '語りから字幕を作り直す' : '語りから字幕を作る'}</button>}
        <button type="button" disabled={busy || !!added || rows.length >= maxCaptions} onClick={() => setAdded({
          id: newId('cp'), startUs: 0, endUs: Math.min(scene.durationUs, 3_000_000), text: '',
        })}>字幕を追加</button>
      </div>
    </div>
    {!rows.length && !added && <p className="muted">字幕はありません。</p>}
    {rows.map((caption) => <CaptionRow key={caption.id + JSON.stringify(caption)} caption={caption} duration={scene.durationUs}
      busy={busy} issues={lint.filter((entry) => entry.captionId === caption.id)} onSave={save} editingCaption={editingCaption}
      onRemove={() => void apply([{ op: 'removeCaption', sceneId: scene.id, captionId: caption.id }], '字幕を削除しました。')} />)}
    {added && <CaptionRow caption={added} duration={scene.durationUs} busy={busy} issues={[]} onSave={save}
      editingCaption={editingCaption} onCancel={() => setAdded(undefined)} />}
  </section>;
}

export function CaptionRow({ caption, duration, busy, issues, onSave, onRemove, onCancel, editingCaption }: {
  caption: Caption; duration: number; busy: boolean; issues: LintIssue[]; onSave: (caption: Caption) => void;
  onRemove?: () => void; onCancel?: () => void; editingCaption: EditingCaption;
}) {
  const [start, setStart] = useState(String(caption.startUs / 1e6));
  const [end, setEnd] = useState(String(caption.endUs / 1e6));
  const [text, setText] = useState(caption.text);
  const startUs = toUs(Number(start));
  const endUs = toUs(Number(end));
  const characters = charCount(text);
  const valid = characters > 0 && text.length <= 120 && start !== '' && startUs >= 0 && endUs > startUs && endUs <= duration;
  const dirty = text.trim() !== caption.text.trim() || start === '' || startUs !== caption.startUs || endUs !== caption.endUs;
  useEffect(() => { if (dirty) return editingCaption(); }, [dirty, editingCaption]);
  const speed = endUs > startUs ? characters / ((endUs - startUs) / 1e6) : 0;
  return <form className="pv-caption" onSubmit={(event) => {
    event.preventDefault();
    if (valid) onSave({ id: caption.id, startUs, endUs, text: text.trim() });
  }}>
    <div className="fields">
      <label>開始（秒）<input type="number" min="0" step="any" value={start} onChange={(event) => setStart(event.target.value)} /></label>
      <label>終了（秒）<input type="number" min="0" step="any" max={duration / 1e6} value={end} onChange={(event) => setEnd(event.target.value)} /></label>
    </div>
    <label>字幕の文<textarea rows={2} maxLength={120} value={text} onChange={(event) => setText(event.target.value)} /></label>
    <div className="tools">
      <small className={speed > captionRateError ? 'error-text' : ''}>{text.length}/120 文字 · {speed.toFixed(1)} 文字/秒{speed > captionRateError ? '（読みにくい速さです）' : ''}</small>
      <button type="submit" className="primary" disabled={busy || !valid || !dirty}>保存</button>
      {dirty && !onCancel && <button type="button" disabled={busy} onClick={() => {
        setText(caption.text); setStart(String(caption.startUs / 1e6)); setEnd(String(caption.endUs / 1e6));
      }}>編集を取り消す</button>}
      {onRemove && <button type="button" className="danger" disabled={busy} onClick={onRemove}>削除</button>}
      {onCancel && <button type="button" onClick={onCancel}>やめる</button>}
    </div>
    {!valid && dirty && <p className="error-text" role="alert">文を入力し、開始 &lt; 終了 ≦ 場面の尺（{duration / 1e6} 秒）にしてください。</p>}
    {issues.map((issue) => <p key={issue.code} className={issue.level === 'error' ? 'error-text' : 'muted'}>{issue.message}</p>)}
  </form>;
}
