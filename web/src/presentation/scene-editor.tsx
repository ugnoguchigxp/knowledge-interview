import { useCallback, useState } from 'react';
import type { LintIssue, Material, PresentationItem, Scene } from '../presentation-client.js';
import type { Apply, Exec } from './shared.js';
import { CaptionsSection } from './scene-captions.js';
import { NarrationSection } from './scene-narration.js';
import { OverlaySection } from './scene-overlays.js';
import { SettingsSection } from './scene-settings.js';

export function SceneEditor({ id, item, scene, startUs, ratio, material, apply, exec, busy, lint }: {
  id: string; item: PresentationItem; scene: Scene; startUs: number; ratio: string; material: Material; apply: Apply; exec: Exec;
  busy: boolean; lint: LintIssue[];
}) {
  const sceneLint = lint.filter((entry) => entry.sceneId === scene.id);
  const [pending, setPending] = useState(0);
  const editingCaption = useCallback(() => {
    setPending((count) => count + 1);
    return () => setPending((count) => count - 1);
  }, []);
  const canReplaceCaptions = !busy && pending === 0;
  return <section className="panel pv-scene-editor" id="pv-scene-editor" aria-labelledby="pv-scene-heading">
    <h2 id="pv-scene-heading" tabIndex={-1}>場面の編集</h2>
    {sceneLint.length > 0 && <ul className="pv-issues" aria-label="この場面の検査結果">
      {sceneLint.map((issue) => <li key={issue.code + ':' + issue.message}><span className={'badge ' + (issue.level === 'error' ? 'warn' : '')}>
        {issue.level === 'error' ? 'エラー' : '警告'}</span> {issue.message}</li>)}</ul>}
    <SettingsSection key={'s' + scene.id + JSON.stringify([scene.role, scene.durationUs, scene.transition, scene.visual, scene.glossary])}
      scene={scene} material={material} busy={!canReplaceCaptions} apply={apply} />
    {pending > 0 && <small role="status">未保存の字幕があります。語りや尺を変更する前に、字幕を保存するか編集を取り消してください。</small>}
    <CaptionsSection scene={scene} busy={busy} apply={apply} lint={sceneLint}
      canReplace={canReplaceCaptions} editingCaption={editingCaption} />
    <NarrationSection key={'n' + scene.id + JSON.stringify(scene.narration)} id={id} scene={scene} material={material} busy={!canReplaceCaptions}
      apply={apply} exec={exec} />
    <OverlaySection id={id} revision={item.draftId} scene={scene} startUs={startUs} ratio={ratio} busy={busy} apply={apply} />
    {scene.pip && <p className="muted">ワイプ: 参加者 {scene.pip.participantId} の映像を使っています（顔の配布同意が必要です）。</p>}
  </section>;
}
