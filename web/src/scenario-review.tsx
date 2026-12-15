import type { Capabilities, Detail, Run } from './client.js';
import { KtPanel } from './scenario/kt-panel.js';
import { CodePreview } from './scenario/code-preview.js';
import { EditorPanel } from './scenario/editor-panel.js';
import { ScenarioList } from './scenario/scenario-list.js';
import { ScreenPanel } from './scenario/screen-panel.js';
import { useScenarioRevision } from './scenario/use-scenario-revision.js';
import { VerifyPanel } from './scenario/verify-panel.js';

export function ScenarioReview({ detail, time, run, refresh, seek, capabilities, kt, open }: {
  kt: boolean; open: (tab: 'scenarios' | 'knowledge' | 'transcript' | 'speakers' | 'timeline') => void;
  detail: Detail; time: number; run: Run; refresh: () => void; seek: (us: number) => void; capabilities?: Capabilities;
}) {
  const rev = useScenarioRevision({ detail, time, run, refresh });
  const { key, list, items, item, projectSecrets, edit, busy, choose, create, save, change } = rev;
  const editable = detail.role !== 'viewer';
  const waitingForUpdate = !!item?.draft.body.steps.some(step => step.review) && !capabilities?.screen?.kt;
  if (kt) return <KtPanel key={detail.asset.id} detail={detail} time={time} rev={rev} run={run} seek={seek} open={open} refresh={refresh} capabilities={capabilities} />;
  return <div className="stack scenario-review">
    <ScreenPanel detail={detail} run={run} refresh={refresh} capabilities={capabilities} />
    <ScenarioList list={list} items={items} itemId={item?.id} editable={editable} busy={busy} onCreate={create} onChoose={choose} />
    {waitingForUpdate && <p role="alert">この下書きの編集と出力にはサーバーとワーカーの更新が必要です。「KT・Playwright」で内容を確認できます。</p>}
    {!waitingForUpdate && item && edit && edit.id === item.id && <>
      <EditorPanel item={item} edit={edit} rev={rev} detail={detail} time={time} seek={seek} editable={editable} />
      <CodePreview edit={edit} item={item} asset={detail.asset} secrets={projectSecrets} />
      <VerifyPanel key={item.id} canUseBrave={!!capabilities?.brave} item={item} edit={edit} detail={detail} secrets={projectSecrets} run={run} seek={seek}
        adopt={(stepId, target) => save({ ...edit.body, steps: edit.body.steps.map((step) =>
          step.id === stepId ? { ...step, resolved: target } : step) })}
        addQuestion={(text) => change({ ...edit.body, questions: [...edit.body.questions, text] })} runKey={key} onVerified={refresh} />
    </>}
  </div>;
}
