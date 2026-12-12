import { useId, useState } from 'react';
import { rewriteNarration, type Material, type RewriteResult, type Scene } from '../presentation-client.js';
import { sameJson, type Apply, type Exec } from './shared.js';

export function NarrationSection({ id, scene, material, busy, apply, exec }: {
  id: string; scene: Scene; material: Material; busy: boolean; apply: Apply; exec: Exec;
}) {
  const saved = scene.narration;
  const sourceItem = scene.source.itemId ? material.items.find((entry) => entry.item.id === scene.source.itemId) : undefined;
  const claim = sourceItem && scene.source.claimIndex !== null ? sourceItem.item.draft.body.claims[scene.source.claimIndex] : undefined;
  const originalSource = saved?.kind === 'original' ? { assetId: saved.assetId, segmentIds: saved.segmentIds }
    : sourceItem && claim?.segmentIds.length ? { assetId: sourceItem.assetId, segmentIds: claim.segmentIds } : undefined;
  const [mode, setMode] = useState<'none' | 'original' | 'tts'>(saved?.kind ?? 'none');
  const [text, setText] = useState(saved?.kind === 'tts' ? saved.text : claim?.text.slice(0, 1500) ?? '');
  const [origin, setOrigin] = useState<'claim' | 'edited' | 'model'>(saved?.kind === 'tts' ? saved.origin : 'claim');
  const [candidate, setCandidate] = useState<RewriteResult>();
  const next = mode === 'none' ? null : mode === 'original' ? (originalSource ? { kind: 'original' as const, ...originalSource } : null)
    : { kind: 'tts' as const, text: text.trim(), origin };
  const valid = mode === 'none' || (mode === 'original' && !!originalSource) || (mode === 'tts' && text.trim().length > 0 && text.length <= 1500);
  const dirty = !sameJson(next, saved);
  const modeId = useId();
  return <section className="stack pv-section" aria-labelledby={modeId}>
    <h3 id={modeId}>語り</h3>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      if (valid) void apply([{ op: 'setNarration', sceneId: scene.id, narration: next }], '語りを保存しました。');
    }}>
      <label>語りの種類<select value={mode} onChange={(event) => setMode(event.target.value as typeof mode)}>
        <option value="none">なし</option>
        <option value="original" disabled={!originalSource}>原音（素材の発話）</option>
        <option value="tts">合成音声（TTS）</option></select>
        {!originalSource && <small>この場面は出典の発話が分からないため、原音は選べません。</small>}</label>
      {mode === 'original' && originalSource && <p className="muted">素材の発話 {originalSource.segmentIds.length} 件を使います。
        話者の声の配布同意がない場合、レビュー用は合成音声に置き換わり、公開用は承認できません。</p>}
      {mode === 'tts' && <>
        <label>語りの文<textarea rows={4} maxLength={1500} value={text} onChange={(event) => {
          setText(event.target.value);
          setOrigin(claim && event.target.value === claim.text ? 'claim' : 'edited');
        }} /><small>{text.length}/1500 文字 · {origin === 'claim' ? '知識の記述のまま' : origin === 'edited' ? '人が編集' : 'モデルの言い換え候補'}</small></label>
        <small className="muted">語りを保存すると、自動生成の字幕も更新します。文や表示時刻を編集した字幕はそのまま残ります。</small>
        {origin === 'model' && <p className="muted">モデルの言い換え候補を採用した状態です。公開の条件に引っかかる場合は、検査パネルの指摘に従って文を確認・編集してください。</p>}
      </>}
      <div className="tools">
        <button type="submit" className="primary" disabled={busy || !valid || !dirty}>語りを保存</button>
        {saved?.kind === 'tts' && <button type="button" disabled={busy || dirty} title={dirty ? '先に保存してください' : undefined}
          onClick={() => void exec(async () => setCandidate(await rewriteNarration(id, scene.id)), '言い換え候補を作成しました。')}>
          やさしい言い換え候補を作る</button>}
      </div>
    </form>
    {candidate && <section className="subpanel stack" aria-label="言い換え候補">
      <p><strong>言い換え候補</strong></p>
      <p>{candidate.text}</p>
      {candidate.problems.length > 0 && <ul className="error-text" role="alert" aria-label="言い換え候補の問題">
        {candidate.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>}
      <div className="tools">
        <button type="button" disabled={busy} onClick={() => void apply([{ op: 'setNarration', sceneId: scene.id,
          narration: { kind: 'tts', text: candidate.text, origin: 'model' } }], '言い換え候補を採用しました。').then(() => setCandidate(undefined))}>
          {candidate.problems.length ? '問題を確認したうえで採用' : '採用'}</button>
        <button type="button" onClick={() => setCandidate(undefined)}>採用しない</button>
      </div>
    </section>}
  </section>;
}
