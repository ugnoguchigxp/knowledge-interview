import { useId, useState } from 'react';
import { expectationKinds, paramNamePattern } from '../../../src/contracts.js';
import type { TextValue } from '../../../src/contracts.js';
import type { Expectation, SecretInfo, Step, StepValue, Target } from '../client.js';
import { expectationLabel, nameRule, roleHints, valueKindLabel } from './shared.js';

export function TextValueEditor({ label, value, paramNames, onChange, placeholder }: {
  label: string; value: TextValue; paramNames: string[]; onChange: (value: TextValue) => void; placeholder?: string;
}) {
  const list = useId();
  return <div className="value-editor">
    <label>{label}の種類<select value={value.kind} onChange={(event) => onChange(event.target.value === 'param'
      ? { kind: 'param', name: paramNames[0] ?? '' } : { kind: 'literal', text: '' })}>
      <option value="literal">直接値</option><option value="param">パラメータ</option></select></label>
    {value.kind === 'literal'
      ? <label>{label}<input value={value.text} maxLength={2000} placeholder={placeholder}
        onChange={(event) => onChange({ kind: 'literal', text: event.target.value })} /></label>
      : <label>{label}（パラメータ名）<input list={list} value={value.name} pattern={paramNamePattern} maxLength={64} autoComplete="off"
        onChange={(event) => onChange({ kind: 'param', name: event.target.value.toUpperCase() })} />
        <datalist id={list}>{paramNames.map((name) => <option key={name} value={name} />)}</datalist></label>}
  </div>;
}

export function TargetFields({ target, onChange }: { target: Target; onChange: (target: Target) => void }) {
  const roles = useId();
  const set = (key: 'role' | 'name' | 'label' | 'placeholder' | 'text' | 'testId', value: string) => {
    const next = { ...target };
    if (value) next[key] = value; else delete next[key];
    onChange(next);
  };
  return <div className="stack">
    <div className="fields">
      <label>ロール<input list={roles} value={target.role ?? ''} pattern="[a-z]+" maxLength={40} autoComplete="off"
        onChange={(event) => set('role', event.target.value.toLowerCase())} />
        <datalist id={roles}>{roleHints.map((role) => <option key={role} value={role} />)}</datalist></label>
      <label>名前<input value={target.name ?? ''} maxLength={200} onChange={(event) => set('name', event.target.value)} /></label>
      <label>ラベル<input value={target.label ?? ''} maxLength={200} onChange={(event) => set('label', event.target.value)} /></label>
      <label>プレースホルダー<input value={target.placeholder ?? ''} maxLength={200} onChange={(event) => set('placeholder', event.target.value)} /></label>
      <label>文字<input value={target.text ?? ''} maxLength={200} onChange={(event) => set('text', event.target.value)} /></label>
      <label>テストID<input value={target.testId ?? ''} maxLength={100} onChange={(event) => set('testId', event.target.value)} /></label>
    </div>
    <label className="check"><input type="checkbox" checked={target.exact === true} onChange={(event) => {
      const next = { ...target };
      if (event.target.checked) next.exact = true; else delete next.exact;
      onChange(next);
    }} />完全一致で探す</label>
  </div>;
}

export function ValueEditor({ step, label, paramNames, secrets, onChange }: {
  step: Step; label: string; paramNames: string[]; secrets: SecretInfo[]; onChange: (value: StepValue) => void;
}) {
  const value: StepValue = step.value ?? { kind: 'literal', text: '' };
  const list = useId();
  const kinds = (step.action === 'human' ? ['human'] : ['literal', 'param', 'secret']) as StepValue['kind'][];
  const secretNames = secrets.map((entry) => entry.name);
  const [typing, setTyping] = useState(false);
  function kind(next: StepValue['kind']) {
    if (next === 'literal') onChange({ kind: 'literal', text: '' });
    else if (next === 'param') onChange({ kind: 'param', name: paramNames[0] ?? '' });
    else if (next === 'secret') { setTyping(false); onChange({ kind: 'secret', name: secretNames[0] ?? '' }); }
    else onChange({ kind: 'human', message: 'この操作を人が行ってください' });
  }
  return <fieldset className="value-editor">
    <legend>{label} の値</legend>
    <label>値の種別<select value={value.kind} onChange={(event) => kind(event.target.value as StepValue['kind'])} disabled={kinds.length === 1}>
      {kinds.map((entry) => <option key={entry} value={entry}>{valueKindLabel[entry]}</option>)}</select></label>
    {value.kind === 'literal' && <label>直接値<input value={value.text} maxLength={2000} autoComplete="off"
      onChange={(event) => onChange({ kind: 'literal', text: event.target.value })} />
      <small>パスワードなどの秘密は直接値に入れず、「伏字」を選んでください。</small></label>}
    {value.kind === 'param' && <label>パラメータ名<input list={list} value={value.name} pattern={paramNamePattern} maxLength={64} autoComplete="off"
      onChange={(event) => onChange({ kind: 'param', name: event.target.value.toUpperCase() })} />
      <datalist id={list}>{paramNames.map((name) => <option key={name} value={name} />)}</datalist></label>}
    {value.kind === 'secret' && <div className="stack">
      <label>伏字にする秘密情報<select value={typing || !secretNames.includes(value.name) ? '' : value.name}
        onChange={(event) => {
          if (event.target.value) { setTyping(false); onChange({ kind: 'secret', name: event.target.value }); }
          else { setTyping(true); onChange({ kind: 'secret', name: '' }); }
        }}>
        {secretNames.map((name) => <option key={name} value={name}>{name}</option>)}
        <option value="">新しい名前を入力…</option></select></label>
      {(typing || !secretNames.includes(value.name)) && <label>新しい秘密情報の名前<input value={value.name} pattern={paramNamePattern} maxLength={64}
        autoComplete="off" placeholder="SALES_PASSWORD" onChange={(event) => onChange({ kind: 'secret', name: event.target.value.toUpperCase() })} />
        {value.name && !nameRule.test(value.name) && <small role="alert" className="error-text">英大文字で始まり、英大文字・数字・_ だけにしてください。</small>}
        {value.name && nameRule.test(value.name) && <small>未登録の名前です。プロジェクト設定の「秘密情報」で登録し、値を設定してください。</small>}</label>}
      <small>値はここでは入力できません。画面にも保存データにも残しません。</small>
    </div>}
    {value.kind === 'human' && <label>依頼文<input value={value.message} maxLength={500} required
      onChange={(event) => onChange({ kind: 'human', message: event.target.value })} /></label>}
  </fieldset>;
}

export function ExpectationList({ label, list, paramNames, onChange }: {
  label: string; list: Expectation[]; paramNames: string[]; onChange: (list: Expectation[]) => void;
}) {
  return <fieldset className="expectation-list">
    <legend>{label}</legend>
    {list.map((entry, i) =>
      // biome-ignore lint/suspicious/noArrayIndexKey: 期待条件の行は ID を持たない制御コンポーネントの配列で、順序はフォームの状態が唯一の根拠
      <div className="expectation-row" key={i}>
      <ExpectationEditor label={label + ' ' + (i + 1)} value={entry} paramNames={paramNames}
        onChange={(next) => onChange(list.map((old, p) => p === i ? next : old))} />
      <button type="button" aria-label={label + ' ' + (i + 1) + ' を削除'} onClick={() => onChange(list.filter((_old, p) => p !== i))}>削除</button>
    </div>)}
    <button type="button" disabled={list.length >= 5} onClick={() => onChange([...list, { kind: 'visible', target: {} }])}>期待状態を追加</button>
  </fieldset>;
}

export function ExpectationEditor({ label, value, paramNames, onChange }: {
  label: string; value: Expectation; paramNames: string[]; onChange: (value: Expectation) => void;
}) {
  const needsTarget = (kind: Expectation['kind']) => kind !== 'url' && kind !== 'title';
  const needsText = (kind: Expectation['kind']) => !['visible', 'hidden', 'checked', 'unchecked'].includes(kind);
  return <div className="stack expectation-editor">
    <label>{label} の種類<select value={value.kind} onChange={(event) => {
      const kind = event.target.value as Expectation['kind'];
      const next: Expectation = { kind };
      if (needsTarget(kind)) next.target = value.target ?? {};
      if (kind === 'result') {
        next.result = { mode: 'EXPECTED_RESULT', emptyText: value.target?.text ?? '' };
        next.target = { role: 'table' };
        next.text = { kind: 'param', name: '' };
      } else if (needsText(kind)) next.text = value.text ?? { kind: 'literal', text: '' };
      onChange(next);
    }}>{expectationKinds.map((kind) => <option key={kind} value={kind}>{expectationLabel[kind]}</option>)}</select></label>
    {value.kind === 'result' && <fieldset className="stack"><legend>検索結果の判定</legend>
      <label>期待結果の変数名<input value={value.result?.mode ?? ''} required pattern={paramNamePattern} maxLength={64}
        onChange={e => onChange({ ...value, result: { emptyText: value.result?.emptyText ?? '', mode: e.target.value.toUpperCase() } })} /></label>
      <label>0件のときの表示文字<input required maxLength={200} value={value.result?.emptyText ?? ''}
        onChange={e => onChange({ ...value, result: { mode: value.result?.mode ?? '', emptyText: e.target.value } })} /></label>
      <small>下に結果の範囲と、検索欄で使った変数を指定します。match では範囲内の値、empty では0件の表示を完全一致で確認します。</small>
    </fieldset>}
    {value.kind === 'exactText' && <small>範囲を空にするとページ全体から探します。検索結果を確認するときは、結果の表や一覧を指定すると他の場所の表示と区別できます。</small>}
    {needsTarget(value.kind) && <TargetFields target={value.target ?? {}} onChange={(target) => onChange({ ...value, target })} />}
    {needsText(value.kind) && <TextValueEditor label={label + ' の文字'} value={value.text ?? { kind: 'literal', text: '' }} paramNames={paramNames}
      onChange={(text) => onChange({ ...value, text })} />}
  </div>;
}
