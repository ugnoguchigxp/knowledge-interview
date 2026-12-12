import { useState } from 'react';
import { paramNamePattern } from '../../src/contracts.js';
import {
  dateLabel, projectUrl, send, useRemote, type Role, type Run, type SecretInfo, type SecretInfoInput,
} from './client.js';

const kindLabel = { secret: '秘密', sensitive: '要配慮' } as const;
export const originPattern = '^https?://[^/\\s?#@]+$';
const nameRule = new RegExp(paramNamePattern);

type Policy = SecretInfoInput & { name: string };
const emptyPolicy: Policy = { name: '', kind: 'secret', description: '', origins: [], passwordOnly: true };

export function SecretsSettings({ id, role, run }: { id: string; role: Role; run: Run }) {
  const [version, setVersion] = useState(0);
  const owner = role === 'owner';
  const endpoint = projectUrl(id) + '/secrets';
  const list = useRemote<SecretInfo[]>(endpoint, version);
  const [editing, setEditing] = useState<string | 'new' | null>(null);
  const changed = () => { setVersion((value) => value + 1); setEditing(null); };
  return <section className="panel secrets-panel" aria-labelledby="secrets-heading">
    <div className="panel-heading"><div><h2 id="secrets-heading">秘密情報</h2>
      <p className="muted">パスワードなどは名前だけを手順に残し、値は保管庫にだけ書き込みます。登録した値は画面にも出力にも表示されません。</p></div>
      {owner && editing !== 'new' && <button type="button" className="primary" onClick={() => setEditing('new')}>秘密情報を追加</button>}</div>
    {list?.error && <p role="alert">{list.error}</p>}
    {!list && <p role="status">秘密情報を読み込んでいます…</p>}
    {owner && editing === 'new' && <PolicyForm key="new" projectId={id} initial={emptyPolicy} isNew run={run}
      onSaved={changed} onCancel={() => setEditing(null)} />}
    {list?.value?.length === 0 && <p className="muted">登録済みの秘密情報はありません。</p>}
    <ul className="secret-list" aria-label="登録済みの秘密情報">
      {list?.value?.map((info) => <li key={info.name} className="secret-row">
        <div className="secret-head">
          <strong className="mono">{info.name}</strong>
          <span className={'badge ' + (info.kind === 'secret' ? 'warn' : '')}>{kindLabel[info.kind]}</span>
          <span className={'badge ' + (info.setAt ? 'good' : '')}>{info.setAt ? '設定済み' : '未設定'}</span>
          {info.passwordOnly && <span className="badge">パスワード欄のみ</span>}
        </div>
        {info.description && <p>{info.description}</p>}
        <p className="muted">接続先: {info.origins.length ? info.origins.join('、') : '指定なし'}
          {info.setAt && <> · 設定: {dateLabel(info.setAt)}{info.setBy ? ' ' + info.setBy : ''}</>}</p>
        {owner && editing !== info.name && <SecretActions info={info} projectId={id} run={run}
          onEdit={() => setEditing(info.name)} onChanged={changed} onValue={() => setVersion((value) => value + 1)} />}
        {owner && editing === info.name && <PolicyForm key={info.name} projectId={id} isNew={false} run={run}
          initial={{ name: info.name, kind: info.kind, description: info.description, origins: info.origins, passwordOnly: info.passwordOnly }}
          onSaved={changed} onCancel={() => setEditing(null)} />}
      </li>)}
    </ul>
    {!owner && <p className="muted">秘密情報の登録は所有者だけが行えます。</p>}
    <VerifyOrigins id={id} owner={owner} run={run} />
  </section>;
}

function SecretActions({ info, projectId, run, onEdit, onChanged, onValue }: {
  info: SecretInfo; projectId: string; run: Run; onEdit: () => void; onChanged: () => void; onValue: () => void;
}) {
  const [value, setValue] = useState('');
  const [deleting, setDeleting] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const base = projectUrl(projectId) + '/secrets/' + info.name;
  function submitValue() {
    if (busy || value.length < 4) return;
    const secret = value;
    setValue('');
    setBusy(true);
    void run(async () => { await send(base + '/value', 'PUT', { value: secret }); onValue(); },
      info.name + ' の値を保管庫に保存しました。').finally(() => setBusy(false));
  }
  return <div className="stack secret-actions">
    <form className="search-form" autoComplete="off" onSubmit={(event) => { event.preventDefault(); submitValue(); }}>
      <label>{info.name} の値（書き込み専用）
        <input type="password" autoComplete="new-password" value={value} minLength={4} maxLength={4096} required
          onChange={(event) => setValue(event.target.value)} placeholder={info.setAt ? '再設定する値を入力' : '値を入力'} /></label>
      <button type="submit" className="primary" disabled={busy || value.length < 4} aria-label={info.name + ' の値を保存'}>値を保存</button>
    </form>
    <div className="tools">
      <button type="button" onClick={onEdit} aria-label={info.name + ' の方針を編集'}>方針を編集</button>
      {!deleting && <button type="button" className="danger" onClick={() => setDeleting(true)} aria-label={info.name + ' を削除'}>削除</button>}
    </div>
    {deleting && <form className="search-form" onSubmit={(event) => {
      event.preventDefault();
      if (typed !== info.name || busy) return;
      setBusy(true);
      void run(async () => { await send(base, 'DELETE'); onChanged(); }, info.name + ' を削除しました。').finally(() => setBusy(false));
    }}>
      <label>削除する秘密情報の名前を入力<input value={typed} onChange={(event) => setTyped(event.target.value)}
        placeholder={info.name} autoComplete="off" /><small>保管庫の値も削除されます。手順から参照している場合は再設定が必要です。</small></label>
      <button type="submit" className="danger" disabled={typed !== info.name || busy}>完全に削除</button>
      <button type="button" onClick={() => { setDeleting(false); setTyped(''); }}>やめる</button>
    </form>}
  </div>;
}

function PolicyForm({ projectId, initial, isNew, run, onSaved, onCancel }: {
  projectId: string; initial: Policy; isNew: boolean; run: Run; onSaved: () => void; onCancel: () => void;
}) {
  const [policy, setPolicy] = useState(initial);
  const [origins, setOrigins] = useState(initial.origins.join('\n'));
  const [busy, setBusy] = useState(false);
  const list = origins.split('\n').map((line) => line.trim()).filter(Boolean);
  const badOrigin = list.find((entry) => !new RegExp(originPattern).test(entry));
  const valid = nameRule.test(policy.name) && !badOrigin;
  return <form className="stack subpanel" onSubmit={(event) => {
    event.preventDefault();
    if (!valid || busy) return;
    setBusy(true);
    const { name, ...input } = policy;
    void run(async () => {
      await send<SecretInfo>(projectUrl(projectId) + '/secrets/' + name, 'PUT', { ...input, description: input.description.trim(), origins: [...new Set(list)] });
      onSaved();
    }, name + ' の方針を保存しました。').finally(() => setBusy(false));
  }}>
    <div className="fields">
      <label>名前<input value={policy.name} readOnly={!isNew} required maxLength={64} pattern={paramNamePattern}
        title="英大文字で始まる英大文字・数字・アンダースコア（例 SALES_PASSWORD）" autoComplete="off"
        onChange={(event) => setPolicy({ ...policy, name: event.target.value.toUpperCase() })} /></label>
      <label>種類<select value={policy.kind} onChange={(event) => setPolicy({ ...policy, kind: event.target.value as Policy['kind'] })}>
        <option value="secret">秘密（パスワード等）</option><option value="sensitive">要配慮（個人情報等）</option></select></label>
    </div>
    <label>説明<input value={policy.description} maxLength={300} onChange={(event) => setPolicy({ ...policy, description: event.target.value })} /></label>
    <label>使用を許す接続先（1行に1件）<textarea rows={2} value={origins} placeholder="https://app.example.com"
      onChange={(event) => setOrigins(event.target.value)} aria-invalid={!!badOrigin} />
      {badOrigin && <small role="alert" className="error-text">接続先は https://ホスト名 の形式にしてください: {badOrigin}</small>}</label>
    <label className="check"><input type="checkbox" checked={policy.passwordOnly}
      onChange={(event) => setPolicy({ ...policy, passwordOnly: event.target.checked })} />パスワード入力欄にだけ入力する</label>
    <div className="tools"><button type="submit" className="primary" disabled={!valid || busy}>方針を保存</button>
      <button type="button" onClick={onCancel}>キャンセル</button></div>
  </form>;
}

function VerifyOrigins({ id, owner, run }: { id: string; owner: boolean; run: Run }) {
  const endpoint = projectUrl(id) + '/verify-origins';
  const [version, setVersion] = useState(0);
  const result = useRemote<{ origins: string[] }>(endpoint, version);
  const [text, setText] = useState<string>();
  const current = result?.value?.origins ?? [];
  const shown = text ?? current.join('\n');
  const list = shown.split('\n').map((line) => line.trim()).filter(Boolean);
  const badOrigin = list.find((entry) => !new RegExp(originPattern).test(entry));
  return <div className="verify-origins">
    <h3>検証を許す接続先</h3>
    <p className="muted">検証では、ここに登録した接続先だけを操作します。本番環境は登録しないでください。</p>
    {result?.error && <p role="alert">{result.error}</p>}
    {!owner && <ul aria-label="検証を許す接続先">{current.map((origin) => <li key={origin}>{origin}</li>)}
      {result?.value && !current.length && <li className="muted">登録なし</li>}</ul>}
    {owner && result?.value && <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      if (badOrigin) return;
      void run(async () => {
        await send(endpoint, 'PUT', { origins: [...new Set(list)] });
        setText(undefined);
        setVersion((value) => value + 1);
      }, '検証を許す接続先を保存しました。');
    }}>
      <label>接続先（1行に1件）<textarea rows={3} value={shown} placeholder="https://staging.example.com"
        onChange={(event) => setText(event.target.value)} aria-invalid={!!badOrigin} />
        {badOrigin && <small role="alert" className="error-text">接続先は https://ホスト名 の形式にしてください: {badOrigin}</small>}</label>
      <button type="submit" className="primary" disabled={text === undefined || !!badOrigin}>接続先を保存</button>
    </form>}
  </div>;
}
