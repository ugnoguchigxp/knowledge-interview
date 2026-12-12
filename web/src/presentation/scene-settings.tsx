import { useState } from 'react';
import { kinds } from '../../../src/contracts.js';
import { maxSceneUs, minSceneUs, transitions } from '../../../src/presentation/contracts.js';
import { clock } from '../client.js';
import { EvidenceMedia } from '../evidence-review.js';
import { newId, secondsOf, toUs, type Material, type Scene, type Visual } from '../presentation-client.js';
import { sameJson, transitionLabel, visualLabel, type Apply } from './shared.js';

export function SettingsSection({ scene, material, busy, apply }: { scene: Scene; material: Material; busy: boolean; apply: Apply }) {
  const [role, setRole] = useState(scene.role);
  const [duration, setDuration] = useState(String(scene.durationUs / 1e6));
  const [transition, setTransition] = useState(scene.transition);
  const [visual, setVisual] = useState<Visual>(scene.visual);
  const [glossary, setGlossary] = useState(() => scene.glossary.map((row) => ({ ...row, key: newId('term') })));
  const [bulletText, setBulletText] = useState(scene.visual.kind === 'slide' ? scene.visual.bullets.join('\n') : '');
  const durationUs = toUs(Number(duration));
  const entry = visual.kind === 'clip' || visual.kind === 'still' ? material.evidence.get(visual.evidenceId)?.evidence : undefined;
  const videos = [...material.evidence.values()].filter((value) => value.evidence.kind === 'video');
  const images = [...material.evidence.values()].filter((value) => value.evidence.kind === 'image');

  const errors: string[] = [];
  if (!Number.isFinite(durationUs) || durationUs < minSceneUs || durationUs > maxSceneUs) {
    errors.push('尺は ' + minSceneUs / 1e6 + ' 秒以上 ' + maxSceneUs / 1e6 + ' 秒以下で指定してください。');
  }
  if (visual.kind === 'clip') {
    if (visual.outUs <= visual.inUs) errors.push('クリップの終了は開始より後にしてください。');
    if (entry && (visual.inUs < entry.startUs || (entry.endUs !== null && visual.outUs > entry.endUs))) {
      errors.push('クリップの範囲は、証拠の区間（' + clock(entry.startUs, true) + ' – ' + (entry.endUs !== null ? clock(entry.endUs, true) : '') + '）に収めてください。');
    }
  }
  if (visual.kind === 'slide' && (!visual.heading.trim() || visual.bullets.length > 6)) errors.push('見出しを入力し、箇条書きは6件以内にしてください。');
  if (visual.kind === 'title' && !visual.title.trim()) errors.push('タイトルを入力してください。');
  if ((visual.kind === 'clip' || visual.kind === 'still') && !visual.evidenceId) errors.push('証拠を選んでください。');
  if (glossary.some((row) => !row.term.trim() || !row.note.trim())) errors.push('用語の注記は、用語と説明の両方を入力してください。');

  const terms = glossary.map(({ term, note }) => ({ term, note }));
  const dirty = !sameJson([role, durationUs, transition, visual, terms], [scene.role, scene.durationUs, scene.transition, scene.visual, scene.glossary]);
  function changeKind(kind: Visual['kind']) {
    if (kind === visual.kind) return;
    if (kind === 'clip') {
      const first = videos[0]?.evidence;
      if (!first) return;
      setVisual({ kind, evidenceId: first.id, inUs: first.startUs, outUs: first.endUs ?? first.startUs + scene.durationUs, rate: 1 });
    } else if (kind === 'still') {
      const first = images[0]?.evidence;
      if (first) setVisual({ kind, evidenceId: first.id });
    } else if (kind === 'slide') { setBulletText(''); setVisual({ kind, heading: '見出し', bullets: [] }); }
    else setVisual({ kind, title: 'タイトル', subtitle: '' });
  }
  return <form className="stack pv-section" aria-label="場面の設定" onSubmit={(event) => {
    event.preventDefault();
    if (errors.length) return;
    void apply([{ op: 'patchScene', sceneId: scene.id, patch: {
      role, durationUs, transition, visual, glossary: glossary.map((row) => ({ term: row.term.trim(), note: row.note.trim() })),
    } }], '場面の設定を保存しました。');
  }}>
    <h3>映像と尺</h3>
    <div className="fields">
      <label>知識の種類<select value={role} onChange={(event) => setRole(event.target.value as Scene['role'])}>
        {kinds.map((name) => <option key={name}>{name}</option>)}</select></label>
      <label>尺（秒）<input type="number" min={minSceneUs / 1e6} max={maxSceneUs / 1e6} step="any" value={duration}
        onChange={(event) => setDuration(event.target.value)} /></label>
      <label>場面の始まり方<select value={transition} onChange={(event) => setTransition(event.target.value as Scene['transition'])}>
        {transitions.map((name) => <option key={name} value={name}>{transitionLabel[name]}</option>)}</select></label>
      <label>映像の種類<select value={visual.kind} onChange={(event) => changeKind(event.target.value as Visual['kind'])}>
        {(Object.keys(visualLabel) as Visual['kind'][]).map((name) => <option key={name} value={name}
          disabled={name !== visual.kind && ((name === 'clip' && !videos.length) || (name === 'still' && !images.length))}>
          {visualLabel[name]}</option>)}</select></label>
    </div>
    {(visual.kind === 'clip' || visual.kind === 'still') && <>
      <label>{visual.kind === 'clip' ? '動画の証拠' : '画像の証拠'}
        <select value={visual.evidenceId} onChange={(event) => {
          const next = material.evidence.get(event.target.value)?.evidence;
          if (visual.kind === 'clip' && next) setVisual({ ...visual, evidenceId: next.id, inUs: next.startUs, outUs: next.endUs ?? next.startUs + scene.durationUs });
          else setVisual({ ...visual, evidenceId: event.target.value });
        }}>
          {!entry && <option value={visual.evidenceId}>（不明な証拠 {visual.evidenceId}）</option>}
          {(visual.kind === 'clip' ? videos : images).map(({ evidence, assetName }) => <option key={evidence.id} value={evidence.id}>
            {assetName} {clock(evidence.startUs)}{evidence.endUs !== null ? '–' + clock(evidence.endUs) : ''} {evidence.reason.slice(0, 24)}</option>)}
        </select></label>
      {entry && <div className="pv-evidence"><EvidenceMedia entry={entry} /></div>}
      {visual.kind === 'clip' && <>
        <div className="fields">
          <label>開始（原本の秒）<input type="number" min="0" step="0.01" value={secondsOf(visual.inUs)}
            onChange={(event) => setVisual({ ...visual, inUs: toUs(Number(event.target.value)) })} /></label>
          <label>終了（原本の秒）<input type="number" min="0" step="0.01" value={secondsOf(visual.outUs)}
            onChange={(event) => setVisual({ ...visual, outUs: toUs(Number(event.target.value)) })} /></label>
          <label>再生速度<input type="number" min="0.25" max="4" step="0.25" value={visual.rate}
            onChange={(event) => setVisual({ ...visual, rate: Number(event.target.value) })} /></label>
        </div>
        <div className="tools">
          <small>クリップの長さ: {secondsOf((visual.outUs - visual.inUs) / visual.rate)} 秒</small>
          <button type="button" onClick={() => setDuration(String(Math.max(1, secondsOf((visual.outUs - visual.inUs) / visual.rate))))}>
            尺をクリップに合わせる</button>
        </div>
      </>}
    </>}
    {visual.kind === 'slide' && <>
      <label>見出し<input value={visual.heading} maxLength={120} onChange={(event) => setVisual({ ...visual, heading: event.target.value })} /></label>
      <label>箇条書き（1行に1件、6件まで）<textarea rows={4} value={bulletText} onChange={(event) => {
        setBulletText(event.target.value);
        setVisual({ ...visual, bullets: event.target.value.split('\n').map((line) => line.trim().slice(0, 200)).filter(Boolean) });
      }} /></label>
    </>}
    {visual.kind === 'title' && <div className="fields">
      <label>タイトル<input value={visual.title} maxLength={120} onChange={(event) => setVisual({ ...visual, title: event.target.value })} /></label>
      <label>サブタイトル<input value={visual.subtitle} maxLength={200} onChange={(event) => setVisual({ ...visual, subtitle: event.target.value })} /></label>
    </div>}
    <fieldset className="pv-fieldset">
      <legend>用語の注記（5件まで）</legend>
      {glossary.map((row, index) => <div className="pv-gloss" key={row.key}>
        <label>用語<input value={row.term} maxLength={150} onChange={(event) =>
          setGlossary(glossary.map((value, at) => at === index ? { ...value, term: event.target.value } : value))} /></label>
        <label>説明<input value={row.note} maxLength={200} onChange={(event) =>
          setGlossary(glossary.map((value, at) => at === index ? { ...value, note: event.target.value } : value))} /></label>
        <button type="button" className="link" onClick={() => setGlossary(glossary.filter((_, at) => at !== index))}
          aria-label={'用語の注記 ' + (index + 1) + ' を削除'}>削除</button>
      </div>)}
      <button type="button" disabled={glossary.length >= 5} onClick={() => setGlossary([...glossary, { key: newId('term'), term: '', note: '' }])}>用語の注記を追加</button>
    </fieldset>
    {errors.length > 0 && <ul className="error-text" role="alert">{errors.map((message) => <li key={message}>{message}</li>)}</ul>}
    <div className="tools"><button type="submit" className="primary" disabled={busy || !dirty || errors.length > 0}>場面の設定を保存</button></div>
  </form>;
}
