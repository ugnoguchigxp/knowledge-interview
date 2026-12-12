import { useState } from 'react';
import type { Segment } from '../../../src/contracts.js';
import { clock, evidenceUrl, type Detail, type ScenarioBody, type SecretInfo, type Step } from '../client.js';
import { makeStep, newId } from './body.js';
import { actionLabel } from './shared.js';
import { StepFields } from './step-fields.js';

export function StepEditor({ body, onChange, detail, segments, time, seek, secrets }: {
  body: ScenarioBody; onChange: (body: ScenarioBody) => void; detail: Detail; segments: Segment[]; time: number;
  seek: (us: number) => void; secrets: SecretInfo[];
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const steps = body.steps;
  const setSteps = (next: Step[]) => onChange({ ...body, steps: next });
  const update = (index: number, next: Step) => setSteps(steps.map((step, i) => i === index ? next : step));
  const move = (index: number, to: number) => {
    const next = [...steps];
    const [step] = next.splice(index, 1);
    next.splice(to, 0, step);
    setSteps(next);
  };
  function merge(index: number) {
    const prev = steps[index - 1];
    const step = steps[index];
    const merged: Step = {
      ...prev,
      span: prev.span && step.span ? { startUs: prev.span.startUs, endUs: Math.max(prev.span.endUs, step.span.endUs) } : prev.span ?? step.span,
      segmentIds: [...new Set([...prev.segmentIds, ...step.segmentIds])].slice(0, 20),
      evidence: { ...(prev.evidence.before ? { before: prev.evidence.before } : {}),
        ...(step.evidence.after ?? prev.evidence.after ? { after: step.evidence.after ?? prev.evidence.after } : {}) },
      expect: [...prev.expect, ...step.expect].slice(0, 5),
      intent: [prev.intent, step.intent].filter(Boolean).join(' / ').slice(0, 500),
      knowledgeIds: [...new Set([...prev.knowledgeIds, ...step.knowledgeIds])].slice(0, 10),
      destructive: prev.destructive || step.destructive,
    };
    setSteps(steps.flatMap((entry, i) => i === index - 1 ? [merged] : i === index ? [] : [entry]));
  }
  function add() {
    const index = steps.findIndex((step) => step.span && step.span.startUs > time);
    const created = makeStep('click', time, detail.evidence, segments);
    const at = index < 0 ? steps.length : index;
    setSteps([...steps.slice(0, at), created, ...steps.slice(at)]);
  }
  const paramNames = body.parameters.map((entry) => entry.name);
  return <section className="step-editor" aria-labelledby="steps-heading">
    <div className="panel-heading"><h3 id="steps-heading">ステップ <span className="count">{steps.length} 件</span></h3>
      <button type="button" onClick={add} disabled={steps.length >= 300}>現在位置（{clock(time, true)}）にステップを追加</button></div>
    <ol className="step-list">
      {steps.map((step, index) => {
        const open = !collapsed.has(step.id);
        const label = 'ステップ ' + (index + 1);
        return <li key={step.id}><article className={'step-card' + (step.source === '未確認' ? ' unconfirmed' : '')} aria-label={label}>
          <div className="step-head">
            <h4>{label}</h4>
            {step.span ? <button type="button" className="time-link" aria-label={label + ' の時刻 ' + clock(step.span.startUs, true) + ' へ移動'}
              onClick={() => seek(step.span!.startUs)}>{clock(step.span.startUs, true)}</button> : <span className="muted">時刻なし</span>}
            <span className={'badge source' + (step.source === '未確認' ? ' warn strong' : '')}>{step.source}</span>
            <span className="badge">{actionLabel[step.action].replace(/（.*/, '')}</span>
            {step.destructive && <span className="badge warn">破壊的</span>}
            {step.resolved && <span className="badge good">修正を採用済み</span>}
          </div>
          {/* biome-ignore lint/a11y/useSemanticElements: fieldset は既定の枠線・余白・最小幅が操作ボタン列のレイアウトを崩すため、div の group にしている */}
          <div className="step-ops tools" role="group" aria-label={label + ' の操作'}>
            <button type="button" disabled={index === 0} onClick={() => move(index, index - 1)}>上へ</button>
            <button type="button" disabled={index === steps.length - 1} onClick={() => move(index, index + 1)}>下へ</button>
            <button type="button" disabled={steps.length >= 300} onClick={() => setSteps([...steps.slice(0, index + 1),
              { ...structuredClone(step), id: newId(), source: step.source === '未確認' ? '未確認' : '推定' }, ...steps.slice(index + 1)])}>分割（複製）</button>
            <button type="button" disabled={index === 0} onClick={() => merge(index)}>前に統合</button>
            <button type="button" className="danger" disabled={steps.length <= 1} onClick={() => setSteps(steps.filter((_s, i) => i !== index))}>削除</button>
            <button type="button" aria-expanded={open} onClick={() => setCollapsed((current) => {
              const next = new Set(current);
              if (open) next.add(step.id); else next.delete(step.id);
              return next;
            })}>{open ? '折りたたむ' : '開く'}</button>
          </div>
          <StepContext step={step} label={label} segments={segments} seek={seek} />
          {open && <StepFields step={step} label={label} onChange={(next) => update(index, next)} detail={detail}
            segments={segments} secrets={secrets} paramNames={paramNames} />}
        </article></li>;
      })}
    </ol>
  </section>;
}

export function Thumb({ id, alt }: { id?: string; alt: string }) {
  return id ? <a href={evidenceUrl(id)} target="_blank" rel="noreferrer" aria-label={alt + '（新しいタブで拡大）'}>
    <img src={evidenceUrl(id)} alt={alt} loading="lazy" className="step-thumb" /></a>
    : <div className="step-thumb empty" role="img" aria-label={alt + 'なし'}>画像なし</div>;
}

export function StepContext({ step, label, segments, seek }: {
  step: Step; label: string; segments: Segment[]; seek: (us: number) => void;
}) {
  const linked = step.segmentIds.map((id) => segments.find((entry) => entry.id === id)).filter((entry): entry is Segment => !!entry);
  return <>
    <div className="step-media">
      <figure><Thumb id={step.evidence.before} alt={label + ' の前の画面'} /><figcaption>前</figcaption></figure>
      <figure><Thumb id={step.evidence.after} alt={label + ' の後の画面'} /><figcaption>後</figcaption></figure>
    </div>
    {linked.map((segment) => <blockquote key={segment.id} className="narration">
      <button type="button" className="time-link" aria-label={'発話 ' + clock(segment.startUs, true) + ' へ移動'} onClick={() => seek(segment.startUs)}>
        {clock(segment.startUs, true)}</button>{segment.text}</blockquote>)}
    {step.segmentIds.length > linked.length && <p className="muted">この版に含まれない発話が {step.segmentIds.length - linked.length} 件あります。</p>}
    {step.note && <p className="step-note"><strong>根拠・注意</strong> {step.note}</p>}
  </>;
}
