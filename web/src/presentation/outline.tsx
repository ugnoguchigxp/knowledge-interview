import { useState } from 'react';
import { clock } from '../client.js';
import {
  blankScene, newId, secondsOf, visualSummary,
  type Chapter, type LintIssue, type Material, type PresentationBody, type Visual,
} from '../presentation-client.js';
import { transitionLabel, visualLabel, type Apply } from './shared.js';

export function issueCount(lint: LintIssue[], sceneId: string) {
  const issues = lint.filter((entry) => entry.sceneId === sceneId);
  return { errors: issues.filter((entry) => entry.level === 'error').length, warnings: issues.filter((entry) => entry.level === 'warning').length };
}

export function Outline({ body, editable, selected, onSelect, apply, busy, material, lint }: {
  body: PresentationBody; editable: boolean; selected?: string; onSelect: (id: string) => void; apply: Apply; busy: boolean;
  material: Material; lint: LintIssue[];
}) {
  const chapters = body.chapters;
  const moveScene = (sceneId: string, from: number, delta: -1 | 1) => {
    const chapter = chapters[from];
    const at = chapter.scenes.findIndex((scene) => scene.id === sceneId);
    if (delta < 0 && at > 0) return apply([{ op: 'moveScene', sceneId, chapterId: chapter.id, index: at - 1 }], '場面を並べ替えました。');
    if (delta > 0 && at < chapter.scenes.length - 1) return apply([{ op: 'moveScene', sceneId, chapterId: chapter.id, index: at + 1 }], '場面を並べ替えました。');
    const target = chapters[from + delta];
    if (!target) return undefined;
    return apply([{ op: 'moveScene', sceneId, chapterId: target.id, index: delta < 0 ? target.scenes.length : 0 }], '場面を隣の章へ移しました。');
  };
  return <section className="panel" aria-labelledby="pv-outline-heading">
    <div className="panel-heading"><h2 id="pv-outline-heading">章と場面</h2>
      {editable && <button type="button" disabled={busy || chapters.length >= 60} onClick={() => void apply([{
        op: 'insertChapter', index: chapters.length,
        chapter: { id: newId('ch'), title: '新しい章', scenes: [blankScene({ kind: 'slide', heading: '新しい場面', bullets: [] })] },
      }], '章を追加しました。')}>章を追加</button>}</div>
    {chapters.map((chapter, ci) => <div className="pv-chapter" key={chapter.id}>
      <div className="pv-chapter-head">
        {editable ? <input aria-label={'章 ' + (ci + 1) + ' のタイトル'} defaultValue={chapter.title} key={chapter.id + chapter.title}
          maxLength={120} disabled={busy} onKeyDown={(event) => { if (event.key === 'Enter') event.currentTarget.blur(); }}
          onBlur={(event) => {
            const value = event.target.value.trim();
            if (value && value !== chapter.title) void apply([{ op: 'setChapter', chapterId: chapter.id, title: value }], '章のタイトルを保存しました。');
            else event.target.value = chapter.title;
          }} /> : <h3>{chapter.title}</h3>}
        {editable && <span className="tools">
          <button type="button" disabled={busy || ci === 0} aria-label={'章「' + chapter.title + '」を上へ'}
            onClick={() => void apply([{ op: 'moveChapter', chapterId: chapter.id, index: ci - 1 }], '章を並べ替えました。')}>上へ</button>
          <button type="button" disabled={busy || ci === chapters.length - 1} aria-label={'章「' + chapter.title + '」を下へ'}
            onClick={() => void apply([{ op: 'moveChapter', chapterId: chapter.id, index: ci + 1 }], '章を並べ替えました。')}>下へ</button>
          <button type="button" className="danger" disabled={busy || chapters.length <= 1} aria-label={'章「' + chapter.title + '」を削除'}
            onClick={() => void apply([{ op: 'removeChapter', chapterId: chapter.id }], '章を削除しました。')}>削除</button>
        </span>}
      </div>
      <ol className="pv-scenes">
        {chapter.scenes.map((scene, si) => {
          const count = issueCount(lint, scene.id);
          const label = visualSummary(scene.visual, material.evidence);
          return <li key={scene.id} className={scene.id === selected ? 'chosen' : ''}>
            <button type="button" className="pv-scene-button" aria-pressed={scene.id === selected} onClick={() => onSelect(scene.id)}>
              <span><strong>{si + 1}. {label}</strong>
                <small>{scene.role} · {secondsOf(scene.durationUs)} 秒 · {transitionLabel[scene.transition]}</small></span>
              <span className="tools">
                {count.errors > 0 && <span className="badge warn">エラー {count.errors}</span>}
                {count.warnings > 0 && <span className="badge">警告 {count.warnings}</span>}
              </span>
            </button>
            {editable && <span className="tools">
              <button type="button" disabled={busy || (ci === 0 && si === 0) || (si === 0 && chapters[ci].scenes.length === 1)}
                aria-label={'場面 ' + (si + 1) + ' を上へ'} onClick={() => void moveScene(scene.id, ci, -1)}>上へ</button>
              <button type="button" disabled={busy || (ci === chapters.length - 1 && si === chapter.scenes.length - 1)
                || (si === chapter.scenes.length - 1 && chapter.scenes.length === 1)}
                aria-label={'場面 ' + (si + 1) + ' を下へ'} onClick={() => void moveScene(scene.id, ci, 1)}>下へ</button>
              <button type="button" className="danger" disabled={busy || chapter.scenes.length <= 1}
                aria-label={'場面 ' + (si + 1) + ' を削除'}
                onClick={() => void apply([{ op: 'removeScene', sceneId: scene.id }], '場面を削除しました。')}>削除</button>
            </span>}
          </li>;
        })}
      </ol>
      {editable && <AddScene chapter={chapter} material={material} busy={busy} apply={apply} onAdded={onSelect} />}
    </div>)}
  </section>;
}

export function AddScene({ chapter, material, busy, apply, onAdded }: {
  chapter: Chapter; material: Material; busy: boolean; apply: Apply; onAdded: (id: string) => void;
}) {
  const [kind, setKind] = useState<Visual['kind']>('slide');
  const images = [...material.evidence.values()].filter((entry) => entry.evidence.kind === 'image');
  const [evidenceId, setEvidenceId] = useState('');
  const chosen = evidenceId || images[0]?.evidence.id || '';
  const options: Visual['kind'][] = ['slide', 'title', 'still'];
  return <form className="pv-add" onSubmit={(event) => {
    event.preventDefault();
    const visual: Visual = kind === 'slide' ? { kind, heading: '新しい場面', bullets: [] }
      : kind === 'title' ? { kind, title: '新しい場面', subtitle: '' } : { kind: 'still', evidenceId: chosen };
    const scene = blankScene(visual);
    void apply([{ op: 'insertScene', chapterId: chapter.id, index: chapter.scenes.length, scene }], '場面を追加しました。')
      .then((next) => { if (next) onAdded(scene.id); });
  }}>
    <label>追加する場面の種類
      <select value={kind} onChange={(event) => setKind(event.target.value as Visual['kind'])}>
        {options.map((name) => <option key={name} value={name} disabled={name === 'still' && !images.length}>{visualLabel[name]}</option>)}
      </select></label>
    {kind === 'still' && <label>証拠の画像
      <select value={chosen} onChange={(event) => setEvidenceId(event.target.value)}>
        {images.map(({ evidence, assetName }) => <option key={evidence.id} value={evidence.id}>
          {assetName} {clock(evidence.startUs)} {evidence.reason.slice(0, 24)}</option>)}</select></label>}
    <button type="submit" disabled={busy || chapter.scenes.length >= 40 || (kind === 'still' && !chosen)}>「{chapter.title}」に場面を追加</button>
  </form>;
}

export function ReadOnlyOutline({ body, material }: { body: PresentationBody; material: Material }) {
  return <section className="panel" aria-labelledby="pv-ro-heading">
    <h2 id="pv-ro-heading">内容</h2>
    {body.description && <p>{body.description}</p>}
    {body.chapters.map((chapter) => <div className="pv-chapter" key={chapter.id}>
      <h3>{chapter.title}</h3>
      <ol className="pv-scenes">{chapter.scenes.map((scene) => <li key={scene.id}>
        <strong>{visualSummary(scene.visual, material.evidence)}</strong>
        <small>{scene.role} · {secondsOf(scene.durationUs)} 秒</small>
        {scene.narration?.kind === 'tts' && <p className="muted">{scene.narration.text}</p>}
        {scene.narration?.kind === 'original' && <p className="muted">（原音）</p>}
      </li>)}</ol>
    </div>)}
  </section>;
}
