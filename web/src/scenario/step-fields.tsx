import { setStepValue, updateInput } from '../../../src/scenario-parameters.js';
import { useState } from 'react';
import { stepActions, stepSources } from '../../../src/contracts.js';
import type { Segment } from '../../../src/contracts.js';
import { clock, type Detail, type SecretInfo, type Step } from '../client.js';
import { describeCore } from './body.js';
import { actionLabel, targetActions, valueActions, type ActionName, type Source } from './shared.js';
import { ExpectationEditor, ExpectationList, TargetFields, TextValueEditor, ValueEditor } from './value-editors.js';

export function StepFields({ step, label, onChange, detail, segments, secrets, paramNames }: {
  step: Step; label: string; onChange: (step: Step) => void; detail: Detail; segments: Segment[];
  secrets: SecretInfo[]; paramNames: string[];
}) {
  const patch = (next: Partial<Step>) => onChange({ ...step, ...next });
  function changeAction(action: ActionName) {
    const next = updateInput(step, { action });
    delete next.value; delete next.key;
    if (action === 'fill' || action === 'select' || action === 'upload') {
      next.value = step.value && step.value.kind !== 'human' ? step.value : { kind: 'literal', text: '' };
    }
    if (action === 'human') next.value = { kind: 'human', message: step.value?.kind === 'human' ? step.value.message : 'この操作を人が行ってください' };
    if (action === 'press') next.key = step.key || 'Enter';
    if (action === 'navigate') next.url = step.url ?? { kind: 'literal', text: '/' };
    onChange(next);
  }
  const images = detail.evidence.filter((entry) => entry.kind === 'image').sort((a, b) => a.startUs - b.startUs);
  const evidenceSelect = (which: 'before' | 'after', text: string) => <label>{text}
    <select value={step.evidence[which] ?? ''} onChange={(event) => {
      const { [which]: _old, ...rest } = step.evidence;
      patch({ evidence: event.target.value ? { ...rest, [which]: event.target.value } : rest });
    }}>
      <option value="">なし</option>
      {step.evidence[which] && !images.some((entry) => entry.id === step.evidence[which]) && <option value={step.evidence[which]}>{step.evidence[which]}</option>}
      {images.map((entry) => <option key={entry.id} value={entry.id}>{clock(entry.startUs, true)} · {entry.reason}</option>)}
    </select></label>;
  return <div className="step-fields stack">
    <div className="fields">
      <label>操作<select value={step.action} onChange={(event) => changeAction(event.target.value as ActionName)}>
        {stepActions.map((action) => <option key={action} value={action}>{actionLabel[action]}</option>)}</select></label>
      <label>出典の種別<select value={step.source} onChange={(event) => patch({ source: event.target.value as Source })}>
        {stepSources.map((source) => <option key={source}>{source}</option>)}</select></label>
    </div>
    {step.action === 'navigate' && <TextValueEditor label="遷移先" value={step.url ?? { kind: 'literal', text: '' }} paramNames={paramNames}
      onChange={(url) => patch({ url })} placeholder="/orders または https://…" />}
    {targetActions.includes(step.action) && <fieldset className="target-editor">
      <legend>{label} の対象</legend>
      <TargetFields target={step.target ?? {}} onChange={(target) => onChange(updateInput(step, { target }))} />
      {step.target?.within?.length ? <p className="muted">範囲指定: {step.target.within.map(describeCore).join(' › ')}</p> : null}
      {step.target?.frame && <p className="muted">フレーム: {step.target.frame}</p>}
      {step.resolved && <div className="notice"><span>検証で採用した指定: {describeCore(step.resolved)}（コード生成では優先されます）</span>
        <button type="button" className="link" onClick={() => { const { resolved: _resolved, ...rest } = step; onChange(rest); }}>採用を解除</button></div>}
    </fieldset>}
    {step.action === 'press' && <label>キー<input value={step.key ?? ''} pattern="[A-Za-z0-9+_ ]+" maxLength={40} required
      placeholder="Enter、Control+S" onChange={(event) => patch({ key: event.target.value })} /></label>}
    {valueActions.includes(step.action) && <ValueEditor step={step} label={label} paramNames={paramNames} secrets={secrets}
      onChange={(value) => onChange(setStepValue(step, value))} />}
    <ExpectationList label={label + ' の期待状態'} list={step.expect} paramNames={paramNames} onChange={(expect) => patch({ expect })} />
    <div className="stack">
      <label className="check"><input type="checkbox" checked={!!step.when} onChange={(event) => {
        if (event.target.checked) patch({ when: { kind: 'visible', target: {} } });
        else { const { when: _when, ...rest } = step; onChange(rest); }
      }} />条件を満たすときだけ実行する</label>
      {step.when && <ExpectationEditor label={label + ' の実行条件'} value={step.when} paramNames={paramNames} onChange={(when) => patch({ when })} />}
    </div>
    <label className="check"><input type="checkbox" checked={step.destructive} onChange={(event) => patch({ destructive: event.target.checked })} />
      破壊的な操作（削除・送信・確定など。検証と実行で確認を挟む）</label>
    <label>意図<textarea rows={2} maxLength={500} value={step.intent} onChange={(event) => patch({ intent: event.target.value })} /></label>
    <details><summary>前後の画像と発話の紐付け</summary>
      <div className="fields">{evidenceSelect('before', '前の画像')}{evidenceSelect('after', '後の画像')}</div>
      <SegmentPicker step={step} segments={segments} onChange={(segmentIds) => patch({ segmentIds })} />
    </details>
    <details open={step.knowledgeIds.length > 0 || undefined}><summary>関連する知識 <span className="count">{step.knowledgeIds.length} 件</span></summary>
      {!detail.items.length && <p className="muted">この素材に知識はまだありません。</p>}
      <div className="source-picks">{detail.items.map((entry) => <div className="pick-row" key={entry.id}>
        <label className="check"><input type="checkbox" checked={step.knowledgeIds.includes(entry.id)} onChange={(event) =>
          patch({ knowledgeIds: event.target.checked ? [...new Set([...step.knowledgeIds, entry.id])].slice(0, 10)
            : step.knowledgeIds.filter((id) => id !== entry.id) })} />{entry.draft.body.kind} · {entry.draft.body.title}</label></div>)}</div>
    </details>
  </div>;
}

export function SegmentPicker({ step, segments, onChange }: { step: Step; segments: Segment[]; onChange: (ids: string[]) => void }) {
  const [filter, setFilter] = useState('');
  const normalized = filter.normalize('NFKC').toLowerCase();
  const center = step.span?.startUs ?? null;
  const shown = segments.filter((segment) => step.segmentIds.includes(segment.id)
    || (normalized ? segment.text.normalize('NFKC').toLowerCase().includes(normalized)
      : center !== null && segment.endUs >= center - 30e6 && segment.startUs <= center + 30e6)).slice(0, 60);
  return <div className="stack">
    <label>発話を絞り込み<input type="search" value={filter} placeholder="発話の文字で検索（未入力なら前後30秒）" onChange={(event) => setFilter(event.target.value)} /></label>
    <div className="source-picks">{shown.map((segment) => <div className="pick-row" key={segment.id}>
      <label className="check"><input type="checkbox" checked={step.segmentIds.includes(segment.id)} onChange={(event) =>
        onChange(event.target.checked ? [...new Set([...step.segmentIds, segment.id])].slice(0, 20) : step.segmentIds.filter((id) => id !== segment.id))} />
        <span><span className="mono">{clock(segment.startUs)}</span> {segment.text}</span></label></div>)}
      {!shown.length && <p className="muted">該当する発話がありません。</p>}</div>
  </div>;
}
