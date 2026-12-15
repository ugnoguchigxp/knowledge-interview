import { useState, useEffect } from 'react';
import { providerKinds, type ProviderKind, type Role } from '../../src/contracts.js';
import { SecretsSettings } from './secrets-settings.js';
import { projectUrl, request, send, useRemote, type Capabilities, type Run, type Term } from './client.js';

export function parseTerms(text: string, json: boolean): Term[] {
  let rows: unknown;
  if (json) rows = JSON.parse(text);
  else {
    const cells: string[][] = [];
    let row: string[] = [];
    let value = '';
    let quoted = false;
    const source = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n') + '\n';
    for (let index = 0; index < source.length; index++) {
      const char = source[index];
      if (char === '"') {
        if (quoted && source[index + 1] === '"') { value += '"'; index++; }
        else quoted = !quoted;
      } else if (!quoted && (char === ',' || char === '\n')) {
        row.push(value);
        value = '';
        if (char === '\n') { if (row.some(Boolean)) cells.push(row); row = []; }
      } else value += char;
    }
    if (quoted) throw new Error('CSVの引用符を閉じてください。');
    if (cells[0]?.[0] === 'spelling') cells.shift();
    rows = cells.map(([spelling, alias, reading, approved]) => ({
      spelling, alias: alias || '', reading: reading || '', approved: ['true', '1'].includes((approved || '').toLowerCase()),
    }));
  }
  if (!Array.isArray(rows) || rows.length > 1000) throw new Error('1,000語以内のCSVまたはJSONを指定してください。');
  return rows.map((row) => {
    if (!row || typeof row.spelling !== 'string' || !row.spelling.trim() ||
        (row.alias != null && typeof row.alias !== 'string') || (row.reading != null && typeof row.reading !== 'string') ||
        (row.approved != null && typeof row.approved !== 'boolean')) {
      throw new Error('辞書の表記、別表記、読み、承認状態を確認してください。');
    }
    return { spelling: row.spelling.trim(), alias: (row.alias || '').trim(),
      reading: (row.reading || '').trim(), approved: row.approved === true };
  });
}

export function Dictionary({ id, run, organization }: { id: string; run: Run; organization: boolean }) {
  const [scope, setScope] = useState<'project' | 'organization'>('project');
  const path = scope === 'project' ? projectUrl(id) + '/terms' : projectUrl(id) + '/organization-terms';
  return <section className="panel">
    <div className="panel-heading"><div><h2>用語辞書</h2></div>
      {organization && <label className="inline-label">範囲 <select aria-label="辞書の範囲" value={scope}
        onChange={(event) => setScope(event.target.value as typeof scope)}><option value="project">プロジェクト</option>
        <option value="organization">組織共通</option></select></label>}</div>
    <p className="muted">固有名詞や専門用語、よく使う表現を登録します。承認済みの表記を文字起こしの手がかりに使います。</p>
    <DictionaryRows key={path} path={path} run={run} />
  </section>;
}

export function DictionaryRows({ path, run, apply, llm, blocked, approve }: {
  path: string; run: Run; apply?: (scope: 'correction' | 'dictionary') => Promise<void>;
  llm?: boolean; blocked?: boolean; approve?: boolean;
}) {
  const [saving, setSaving] = useState(false);
  const initial = useRemote<Term[]>(path);
  const [terms, setTerms] = useState<Term[]>([]);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (initial?.value) setTerms(initial.value.map(({ spelling, alias, reading, approved }) => ({ spelling, alias, reading, approved })));
  }, [initial?.value]);
  const patch = (index: number, term: Partial<Term>) => {
    setTerms((value) => value.map((entry, position) => position === index ? { ...entry, ...term } : entry));
    setDirty(true);
  };
  function save(scope?: 'correction' | 'dictionary') {
    if (saving || !initial?.value) return;
    setSaving(true);
    void run(async () => {
      if (dirty) {
        await send(path, 'PUT', { terms });
        setDirty(false);
      }
      if (scope) await apply?.(scope);
    }, scope ? '保存済みの辞書で補正案を作成します。' : '用語辞書を保存しました。').finally(() => setSaving(false));
  }
  return <form className="stack" onSubmit={event => {
    event.preventDefault();
    const button = (event.nativeEvent as SubmitEvent).submitter;
    const scope = button?.getAttribute('value');
    save(scope === 'dictionary' || scope === 'correction' ? scope : undefined);
  }}>
    {initial?.error && <p role="alert">{initial.error}</p>}
    {initial?.value && <>
      <label>CSV / JSONの追加<input type="file" accept=".csv,.json,text/csv,application/json" onChange={(event) => {
        const file = event.target.files?.[0];
        if (!file) return;
        event.currentTarget.value = '';
        void run(async () => {
          if (file.size > 1_000_000) throw new Error('辞書ファイルのサイズを1 MB未満にしてください。');
          const incoming = parseTerms(await file.text(), /\.json$/i.test(file.name));
          setTerms((values) => [...new Map([...values, ...incoming].map(term => [term.spelling + '\0' + term.alias, term])).values()]);
          setDirty(true);
        });
      }} /><small>CSV列は spelling, alias, reading, approved の順です。</small></label>
      <div className="term-list">
        {terms.map((term, index) =>
          // biome-ignore lint/suspicious/noArrayIndexKey: 用語の行は ID を持たない制御コンポーネントの配列で、順序はフォームの状態が唯一の根拠
          <div className="term-row" key={index}>
          <label>{apply ? '正式表記' : '表記'}<input value={term.spelling} onChange={(event) => patch(index, { spelling: event.target.value })} required maxLength={150} /></label>
          <label>{apply ? '別名・誤認識' : '別表記'}<input value={term.alias} onChange={(event) => patch(index, { alias: event.target.value })} maxLength={150} /></label>
          <label>読み<input value={term.reading} onChange={(event) => patch(index, { reading: event.target.value })} maxLength={150} /></label>
          <label className="check"><input type="checkbox" checked={term.approved} disabled={approve === false} onChange={(event) => patch(index, { approved: event.target.checked })} />承認済み</label>
          <button type="button" aria-label={'用語 ' + (index + 1) + ' を削除'}
            onClick={() => { setTerms((value) => value.filter((_term, row) => row !== index)); setDirty(true); }}>削除</button>
        </div>)}
      </div>
      <div className="tools"><button type="button" onClick={() => {
        setTerms((value) => [...value, { spelling: '', alias: '', reading: '', approved: !!approve }]);
        setDirty(true);
      }}>用語を追加</button><button type="submit" className={apply ? '' : 'primary'} disabled={!dirty || saving}>辞書を保存</button>
        {apply && <button type="submit" value="dictionary" disabled={blocked || saving}>
          {dirty ? '保存して辞書だけで名寄せ' : '辞書だけで名寄せ'}</button>}
        {apply && llm && <button type="submit" value="correction" className="primary" disabled={blocked || saving}>
          {dirty ? '辞書を保存して再補正' : '辞書とLLMで再補正'}</button>}
        {dirty && <span role="status" className="muted">未保存</span>}</div>
    </>}
  </form>;
}

const providerLabel: Record<ProviderKind, string> = {
  audio: '音声', transcript: '文字起こし', screen: '画面の項目名', narration: '語りの文（合成音声）',
  frame: '実写の静止画（人物の顔が映ります）', 'screen-image': '画面録画の画像', 'live-screen': '検証用ブラウザの画像（ログイン後を含む）',
};

export function ProjectSettings({ id, capabilities, run, role = 'owner' }: {
  id: string; capabilities?: Capabilities; run: Run; role?: Role;
}) {
  const [version, setVersion] = useState(0);
  const endpoint = projectUrl(id);
  const members = useRemote<{ actor: string; role: Role }[]>(endpoint + '/members', version);
  const permissions = useRemote<{ origin: string; kind: ProviderKind; allow: boolean }[]>(endpoint + '/provider-permissions', version);
  return <div className="stack">
    <section className="panel">
      <h2>プロジェクトのメンバー</h2>
      {members?.error && <p role="alert">{members.error}</p>}
      <ul>{members?.value?.map((member) => <li key={member.actor}>{member.actor} · {member.role}</li>)}</ul>
      <form className="search-form" onSubmit={(event) => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        void run(async () => {
          await send(endpoint + '/members', 'PUT', Object.fromEntries(values));
          setVersion((value) => value + 1);
        }, 'メンバーの権限を保存しました。');
      }}>
        <label>アカウント<input name="actor" required pattern="[A-Za-z0-9_-]{1,50}" /></label>
        <label>権限<select name="role">
          <option value="viewer">閲覧</option><option value="editor">編集</option>
          <option value="reviewer">承認</option><option value="owner">所有者</option>
        </select></label><button type="submit" className="primary">権限を保存</button>
      </form>
    </section>
    {!!capabilities?.origins?.length && <section className="panel">
      <h2>外部Providerへの送信許可</h2>
      <ul>{permissions?.value?.map((permission) => <li key={permission.origin + permission.kind}>
        {permission.origin} · {providerLabel[permission.kind]} · {permission.allow ? '許可' : '拒否'}
      </li>)}</ul>
      <form className="search-form" onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        void run(async () => {
          await send(endpoint + '/provider-permissions', 'PUT', {
            origin: data.get('origin'), kind: data.get('kind'), allow: data.get('allow') === 'true',
          });
          setVersion((value) => value + 1);
        }, '送信許可を保存しました。');
      }}>
        <label>送信先<select name="origin">{capabilities.origins.map((origin) => <option key={origin}>{origin}</option>)}</select></label>
        <label>データ種別<select name="kind">{providerKinds.map(kind => <option key={kind} value={kind}>{providerLabel[kind]}</option>)}</select></label>
        <label>判断<select name="allow"><option value="false">拒否する</option><option value="true">許可する</option></select></label>
        <button type="submit" className="primary">設定を保存</button>
      </form>
    </section>}
    <SecretsSettings id={id} role={role} run={run} />
    <Audit endpoint={endpoint} version={version} />
    <Retention endpoint={endpoint} run={run} version={version} onSaved={() => setVersion((value) => value + 1)} />
  </div>;
}

function Audit({ endpoint, version }: { endpoint: string; version: number }) {
  const [open, setOpen] = useState(false);
  const events = useRemote<{ actor: string; action: string; entity: string; time: string }[]>(open ? endpoint + '/audit' : null, version);
  return <details className="panel" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>操作履歴</summary>
    {events?.error && <p role="alert">{events.error}</p>}
    {events?.value?.map((entry, i) =>
      // biome-ignore lint/suspicious/noArrayIndexKey: 操作履歴は ID を持たない追記専用の表示で並べ替えない
      <p className="muted" key={i}>
      {new Date(entry.time).toLocaleString('ja-JP')} · {entry.actor} · {entry.action} · {entry.entity}</p>)}
  </details>;
}

function Retention({ endpoint, run, version, onSaved }: { endpoint: string; run: Run; version: number; onSaved: () => void }) {
  const [days, setDays] = useState('');
  const initial = useRemote<{ days: number | null }>(endpoint + '/retention', version);
  useEffect(() => { if (initial?.value) setDays(initial.value.days == null ? '' : String(initial.value.days)); }, [initial?.value]);
  if (!initial?.value) return null;
  return <section className="panel">
    <h2>素材の保存期間</h2>
    <form className="search-form" onSubmit={(event) => {
      event.preventDefault();
      void run(async () => {
        const plan = await request<{ expired: number }>(endpoint + '/retention/impact' + (days ? '?days=' + days : ''));
        if (plan.expired && !window.confirm(plan.expired + '件の期限切れ素材とその派生データを削除します。続行しますか？')) return;
        await send(endpoint + '/retention', 'PUT', { days: days ? Number(days) : null });
        onSaved();
      });
    }}>
      <label>取り込みからの日数<input type="number" min={1} max={36500} value={days}
        onChange={(event) => setDays(event.target.value)} placeholder="期限なし" /></label>
      <button type="submit" className="primary">保存期間を適用</button>
    </form>
  </section>;
}
