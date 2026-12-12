import type { Capabilities, Detail, Run } from './client.js';
import { CodePreview } from './scenario/code-preview.js';
import { EditorPanel } from './scenario/editor-panel.js';
import { ScenarioList } from './scenario/scenario-list.js';
import { ScreenPanel } from './scenario/screen-panel.js';
import { useScenarioRevision } from './scenario/use-scenario-revision.js';
import { VerifyPanel } from './scenario/verify-panel.js';

export function ScenarioReview({ detail, time, run, refresh, seek, capabilities }: {
  detail: Detail; time: number; run: Run; refresh: () => void; seek: (us: number) => void; capabilities?: Capabilities;
}) {
  const rev = useScenarioRevision({ detail, time, run, refresh });
  const { key, list, items, item, projectSecrets, edit, busy, choose, create, save, change } = rev;
  const editable = detail.role !== 'viewer';
  return <div className="stack scenario-review">
    <ScreenPanel detail={detail} run={run} refresh={refresh} capabilities={capabilities} />
    <ScenarioList list={list} items={items} itemId={item?.id} editable={editable} busy={busy} onCreate={create} onChoose={choose} />
    {item && edit && edit.id === item.id && <>
      <EditorPanel item={item} edit={edit} rev={rev} detail={detail} time={time} seek={seek} editable={editable} />
      <CodePreview edit={edit} item={item} asset={detail.asset} secrets={projectSecrets} />
      <VerifyPanel item={item} edit={edit} detail={detail} secrets={projectSecrets} run={run} seek={seek}
        adopt={(stepId, target) => save({ ...edit.body, steps: edit.body.steps.map((step) =>
          step.id === stepId ? { ...step, resolved: target } : step) })}
        addQuestion={(text) => change({ ...edit.body, questions: [...edit.body.questions, text] })} runKey={key} onVerified={refresh} />
    </>}
  </div>;
}
