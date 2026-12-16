import { parameterizeInputs, renameParameter } from '../../../src/scenario-parameters.js';
import { useId, useState } from 'react';
import { paramNamePattern } from '../../../src/contracts.js';
import type { ScenarioBody, ScenarioParameter, SecretInfo } from '../client.js';
import { nameRule, originRule } from './shared.js';
import { TextValueEditor } from './value-editors.js';

export function ScenarioFields({ body, onChange, secrets }: {
  body: ScenarioBody; onChange: (body: ScenarioBody) => void; secrets: SecretInfo[];
}) {
  const names = useId();
  const patch = (next: Partial<ScenarioBody>) => onChange({ ...body, ...next });
  const [duplicate, setDuplicate] = useState<{ index: number; name: string }>();
  const [newSecret, setNewSecret] = useState('');
  const paramNames = body.parameters.filter((entry) => entry.kind === 'param').map((entry) => entry.name);
  const addSecret = (name: string) => {
    if (nameRule.test(name) && !body.secrets.includes(name)) patch({ secrets: [...body.secrets, name] });
    setNewSecret('');
  };
  return <div className="stack scenario-fields">
    <label>タイトル<input value={body.title} maxLength={160} required onChange={(event) => patch({ title: event.target.value })} /></label>
    <label>説明<textarea rows={2} maxLength={3000} value={body.description} onChange={(event) => patch({ description: event.target.value })} /></label>
    <TextValueEditor label="ベースURL" value={body.baseUrl} paramNames={paramNames} onChange={(baseUrl) => patch({ baseUrl })}
      placeholder="https://app.example.com" />
    <label>操作を許す接続先（1行に1件）<textarea rows={2} value={body.origins.join('\n')} placeholder="https://app.example.com"
      onChange={(event) => patch({ origins: event.target.value.split('\n') })} />
      {body.origins.some((entry) => entry.trim() && !originRule.test(entry.trim()))
        && <small role="alert" className="error-text">接続先は https://ホスト名 の形式にしてください。</small>}</label>
    {body.steps.some(s => ['fill', 'select'].includes(s.action) && s.value?.kind === 'literal' && s.value.text) &&
      <div className="tools">
        <button type="button" onClick={() => onChange(parameterizeInputs(body, secrets.map(s => s.name)))}>入力・選択をまとめて変数にする</button>
        <small>固定の入力と選択を変数に置き換えます。保存前に対象と照合条件を確認してください。</small>
      </div>}
    <details open={body.parameters.length > 0 || undefined}><summary>パラメータ <span className="count">{body.parameters.length} 件</span></summary>
      <div className="stack">
        <small>名前を変えると入力と照合に使う変数名も変わります。実行用ZIPには例の値を含めません。</small>
        {body.parameters.map((entry, i) =>
          // biome-ignore lint/suspicious/noArrayIndexKey: パラメータ行は ID を持たない制御コンポーネントの配列で、順序はフォームの状態が唯一の根拠
          <fieldset key={i} className="param-row">
          <legend>パラメータ {i + 1}</legend>
          <div className="fields">
            <label>名前<input value={duplicate?.index === i ? duplicate.name : entry.name} pattern={paramNamePattern} maxLength={64} required
              onChange={event => {
                const name = event.target.value.toUpperCase();
                const taken = !!name && body.parameters.some((p, j) => j !== i && p.name === name);
                event.currentTarget.setCustomValidity(taken ? 'その変数名は既に使われています。' : '');
                setDuplicate(taken ? { index: i, name } : undefined);
                if (!taken) onChange(renameParameter(body, i, name));
              }}
              onBlur={event => { event.currentTarget.setCustomValidity(''); setDuplicate(undefined); }} />
              {duplicate?.index === i && <small role="alert">その変数名は既に使われています。</small>}</label>
            <label>種類<select value={entry.kind} onChange={(event) => patch({ parameters: body.parameters.map((old, p) => {
              if (p !== i) return old;
              const { example: _example, ...rest } = old;
              return { ...rest, kind: event.target.value as ScenarioParameter['kind'] };
            }) })}><option value="param">パラメータ</option><option value="sensitive">要配慮（保管庫）</option></select></label>
          </div>
          <label>説明<input value={entry.description} maxLength={300}
            onChange={(event) => patch({ parameters: body.parameters.map((old, p) => p === i ? { ...old, description: event.target.value } : old) })} /></label>
          <label>例{entry.kind === 'sensitive' && <small>要配慮の項目には保存しません</small>}
            <input value={entry.kind === 'sensitive' ? '' : entry.example ?? ''} maxLength={200} disabled={entry.kind === 'sensitive'}
              onChange={(event) => patch({ parameters: body.parameters.map((old, p) => p === i ? { ...old, example: event.target.value } : old) })} /></label>
          <button type="button" onClick={() => patch({ parameters: body.parameters.filter((_old, p) => p !== i) })}>パラメータ {i + 1} を削除</button>
        </fieldset>)}
        <button type="button" disabled={body.parameters.length >= 50}
          onClick={() => patch({ parameters: [...body.parameters, { name: '', kind: 'param', description: '' }] })}>パラメータを追加</button>
      </div>
    </details>
    <details open={body.secrets.length > 0 || undefined}><summary>使用する秘密情報 <span className="count">{body.secrets.length} 件</span></summary>
      <div className="stack">
        <ul className="chip-list" aria-label="使用する秘密情報">{body.secrets.map((name) => {
          const info = secrets.find((entry) => entry.name === name);
          return <li key={name}><span className="mono">{name}</span>
            <span className={'badge ' + (info ? (info.setAt ? 'good' : '') : 'warn')}>{info ? info.setAt ? '設定済み' : '値が未設定' : '未登録'}</span>
            <button type="button" className="link" aria-label={name + ' を外す'} onClick={() => patch({ secrets: body.secrets.filter((value) => value !== name) })}>外す</button></li>;
        })}</ul>
        <div className="search-form">
          <label>秘密情報の名前<input list={names} value={newSecret} pattern={paramNamePattern} maxLength={64} autoComplete="off"
            onChange={(event) => setNewSecret(event.target.value.toUpperCase())} />
            <datalist id={names}>{secrets.map((entry) => <option key={entry.name} value={entry.name} />)}</datalist></label>
          <button type="button" disabled={!nameRule.test(newSecret) || body.secrets.length >= 20} onClick={() => addSecret(newSecret)}>秘密情報を追加</button>
        </div>
        <small>値はここでは扱いません。プロジェクト設定の「秘密情報」で登録します。</small>
      </div>
    </details>
    <details open={body.questions.length > 0 || undefined}><summary>確認待ちの質問 <span className="count">{body.questions.length} 件</span></summary>
      <label>質問（1行に1件）<textarea rows={3} value={body.questions.join('\n')} placeholder="確認したいことを1行に1件"
        onChange={(event) => patch({ questions: event.target.value.split('\n') })} /></label>
    </details>
  </div>;
}
