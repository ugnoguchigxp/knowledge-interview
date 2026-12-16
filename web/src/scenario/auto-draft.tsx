import { useEffect, useMemo, useRef, useState } from 'react';
import { operationRange, startAddress } from '../../../src/kt.js';
import type { DraftProgress, DraftSetup, DraftStart, DraftTurn } from '../../../src/playwright-draft/protocol.js';
import { assetUrl, clock, errorText, evidenceUrl, projectUrl, request, send, type Detail, type ScenarioItem } from '../client.js';

type Props = {
  setup: DraftSetup; detail: Detail; items: ScenarioItem[]; initialUrl: string; time: number; seek: (us: number) => void; disabled: boolean;
  queued: () => void; saved: (item: ScenarioItem) => void; timeline: () => void;
};

export function AutoDraft({ setup, detail, items, time, seek, initialUrl, disabled, saved, timeline, queued }: Props) {
  const { asset } = detail;
  const endpoint = assetUrl(asset.id) + '/playwright';
  const ranges = useMemo(() => {
    const seen = new Set<string>();
    return items.flatMap(item => {
      const range = operationRange(item.draft.body, asset.info.durationUs);
      if (!range) return [];
      const key = range.startUs + '-' + range.endUs;
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ ...range, key, title: item.draft.body.title }];
    });
  }, [items, asset.info.durationUs]);
  const [address, setUrl] = useState<string>();
  const url = address ?? initialUrl;
  const [goal, setGoal] = useState(setup.goal);
  const [from, setFrom] = useState(0);
  const [to, setTo] = useState(asset.info.durationUs);
  const [allowed, setAllowed] = useState(setup.origins);
  const [session, setSession] = useState<DraftProgress>();
  const [reply, setReply] = useState('');
  const [login, setLogin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [recordError, setRecordError] = useState('');
  const current = useRef<string | null>(null);
  const mounted = useRef(false);
  const active = session && session.phase !== 'complete' && session.phase !== 'stopped';
  let origin = '';
  try { origin = new URL(startAddress(url)).origin; } catch { /* 入力中 */ }
  const permitted = allowed.includes(origin);
  const frameCount = detail.evidence.filter(e => e.scene?.capture === 'screen' && e.startUs >= from && e.startUs <= to).length;
  const close = (id: string) => send(endpoint + '/' + id, 'DELETE').catch(() => {});
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const id = current.current;
      current.current = null;
      if (id) void send(endpoint + '/' + id, 'DELETE').catch(() => {});
    };
  }, [endpoint]);

  async function allow() {
    setBusy(true); setError('');
    try {
      const path = projectUrl(asset.projectId) + '/verify-origins';
      const data = await request<{ origins: string[] }>(path);
      const origins = [...new Set([...data.origins, origin])];
      const updated = await send<{ origins: string[] }>(path, 'PUT', { origins });
      setAllowed(updated.origins);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function start() {
    if (busy || disabled || !permitted) return;
    setBusy(true); setError('');
    try {
      const body: DraftStart = { url, goal, fromUs: from, toUs: to, provider: setup.provider };
      const result = await send<DraftProgress>(endpoint, 'POST', body);
      if (!mounted.current) { await close(result.id); return; }
      current.current = result.id;
      setLogin(result.login);
      setSession(result);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function run(state: DraftProgress, finish = false) {
    if (busy || !active) return;
    setBusy(true); setError(''); setReply('');
    let step = state;
    const id = state.id;
    try {
      do {
        const input: DraftTurn = { turn: step.turn };
        if (finish) input.finish = true;
        else if (step.phase === 'login') input.login = login;
        else if (step.phase === 'input') input.value = reply;
        else if (step.phase === 'question') input.hint = reply;
        step = await send<DraftProgress>(endpoint + '/' + id + '/next', 'POST', input);
        if (current.current !== id) return;
        setSession(step);
        setLogin(step.login);
        if (step.saved) saved(step.saved);
      } while (step.phase === 'running');
      if (step.phase === 'complete' || step.phase === 'stopped') current.current = null;
    } catch (e) {
      if (current.current === id) {
        current.current = null;
        setError(errorText(e)); setSession(undefined);
        await close(id);
      }
    } finally { setBusy(false); }
  }
  const range = (compare: boolean) => <details><summary>録画の範囲　{clock(from)} 〜 {clock(to)}{compare && '　·　' + frameCount + ' 枚'}</summary>
          {!compare && ranges.length > 0 && <label>保存した操作手順と同じ範囲を選ぶ
            <select disabled={busy} value={ranges.find(r => r.startUs === from && r.endUs === to)?.key ?? ''}
              onChange={e => {
                const r = ranges.find(entry => entry.key === e.target.value);
                if (r) { setFrom(r.startUs); setTo(r.endUs); seek(r.startUs); }
              }}>
              <option value="" disabled>区間を選択</option>
              {ranges.map(r => <option key={r.key} value={r.key}>{clock(r.startUs)} 〜 {clock(r.endUs)}　{r.title}</option>)}
            </select>
            <small>開始と終了の時刻だけを使い、操作と変数は録画から推定し直します。</small>
          </label>}
          {!!detail.lectures?.length && <label>レクチャーから選ぶ<select disabled={busy}
            value={detail.lectures.find(l => l.startUs === from && l.endUs === to)?.id ?? ''}
            onChange={e => {
              const lecture = detail.lectures?.find(l => l.id === e.target.value);
              if (lecture) { setFrom(lecture.startUs); setTo(lecture.endUs); seek(lecture.startUs); }
            }}>
            <option value="" disabled>作成する場面を選択</option>
            {detail.lectures.map(l => <option key={l.id} value={l.id}>{clock(l.startUs)}　{l.title}</option>)}
          </select></label>}
          <p>入力から結果が表示されるまでの区間を選んでください。動画を止めた位置も使えます。</p>
          {!compare && <div className="tools">
            <label>開始（秒）<input type="number" step="any" min={0} max={asset.info.durationUs / 1e6}
              value={from / 1e6} onChange={e => setFrom(Math.round(Number(e.target.value) * 1e6))} disabled={busy} /></label>
            <label>終了（秒）<input type="number" step="any" min={0} max={asset.info.durationUs / 1e6}
              value={to / 1e6} onChange={e => setTo(Math.round(Number(e.target.value) * 1e6))} disabled={busy} /></label>
          </div>}
          <div className="tools"><button type="button" onClick={() => setFrom(Math.round(time))}>現在位置を開始に</button>
            <button type="button" onClick={() => setTo(Math.round(time))}>現在位置を終了に</button>
            <button type="button" className="link" onClick={() => { setFrom(0); setTo(asset.info.durationUs); }}>全編に戻す</button></div>
        </details>;
  async function record() {
    if (busy || disabled || to <= from) return;
    setBusy(true); setRecordError('');
    try {
      await send(assetUrl(asset.id) + '/jobs', 'POST', {
        scope: 'playwright', mode: 'Fast', ...(url.trim() && { startUrl: startAddress(url) }),
        ...(from > 0 || to < asset.info.durationUs ? { section: { startUs: from, endUs: to } } : {}),
      });
      if (mounted.current) queued();
    } catch (e) { setRecordError(errorText(e)); } finally { setBusy(false); }
  }
  return <>
    {setup.recordingOcr && !active && <section className="panel stack auto-draft" aria-label="録画からの作成">
      <div className="panel-heading"><h2>録画から Playwright を作成</h2>
        <span className="badge">外部AIへの送信なし</span></div>
      <p>画面の変化から操作を推定し、入力や選択を実行時に変更できる変数にします。ブラウザは開きません。</p>
      <form className="stack" onSubmit={e => { e.preventDefault(); void record(); }}>
        <label>録画の開始 URL（任意）<input type="url" maxLength={2000} autoComplete="off" value={url} disabled={busy}
          onChange={e => { setUrl(e.target.value); setRecordError(''); }} placeholder="https://…"/></label>
        {asset.info.durationUs > 60e6 && <small>長い録画では「録画の範囲」を1つの作業に絞ると、確認する場面を減らせます。</small>}
        {range(false)}
        {to <= from && <p role="alert">終了は開始より後にしてください。</p>}
        <small>{setup.recordingOcr === 'macos' ? 'macOS の文字認識を使います。' : setup.recordingOcr === 'configured'
          ? '端末内の文字認識を使います。' : '文字認識が未設定のため、対象の名前は録画を見ながら補ってください。'}
          開始 URL は後から指定できます。接続の許可は変更しません。</small>
        {recordError && <p role="alert" className="error-text">{recordError}</p>}
        <button type="submit" className="primary" disabled={busy || disabled || to <= from}>変数付きの下書きを作成</button>
      </form>
    </section>}
    {(setup.model || !setup.recordingOcr) && <section className="panel stack auto-draft" aria-label="Playwright の自動作成">
    <div className="panel-heading"><h2>実画面から Playwright を作成</h2>
      <span className="badge">{setup.model === 'mlx' ? '端末内の画像モデル' : setup.model ? '画像対応モデル' : 'モデル未設定'}</span></div>
    {!session && <>
      <p>録画と実際の画面を AI が見比べ、操作を一つずつ試します。確認できた操作と結果を新しい下書きに残します。</p>
      {setup.frames < 2 && <p className="notice">比較する録画の場面画像が必要です。
        <button type="button" onClick={timeline}>レクチャーで場面を抽出</button></p>}
      {!setup.model && <p className="notice">自動作成には端末内の画像対応 MLX モデル、または KI_LLM_VISION=1 と画像対応の接続先が必要です。</p>}
      {setup.model && setup.frames >= 2 && <form className="stack" onSubmit={e => { e.preventDefault(); void start(); }}>
        <label>開始 URL（検証環境）<input type="url" autoComplete="off" required maxLength={2000}
          placeholder="https://…" value={url} onChange={e => { setUrl(e.target.value); setError(''); }} disabled={busy} /></label>
        {url && !origin && <small>認証情報やクエリを含まない http または https の URL を入力してください。</small>}
        {origin && !permitted && <div className="stack kt-permission">
          <p>「{origin}」は検証を許可されていません。{detail.role === 'owner' ? '本番環境は許可しないでください。' : '所有者に「権限と設定」での許可を依頼してください。'}</p>
          {detail.role === 'owner' && <button type="button" disabled={busy} onClick={allow}>この接続先をプロジェクトの検証用に許可</button>}
        </div>}
        <label>どこまでできたら完了ですか（任意）<input value={goal} disabled={busy} autoComplete="off" maxLength={300}
          onChange={e => setGoal(e.target.value)} placeholder="例　対象を選び、検索結果の一覧が表示されるまで" /></label>
        {range(true)}
        {frameCount < 2 && <p role="alert">場面画像を2枚以上含む範囲を選んでください。</p>}
        <small>サーバーを動かしている端末で Chromium が開きます。必要なログインはそちらで行ってください。再開するまで AI は画面を読み取りません。</small>
        <button type="submit" className="primary" disabled={!permitted || busy || disabled || frameCount < 2}>{busy ? '開いています…' : '検証用ブラウザを開く'}</button>
      </form>}
    </>}
    {session && <>
      <div className="kt-current">
        <button className="kt-frame" type="button" onClick={() => seek(session.timeUs)}>
          <img src={evidenceUrl(session.image)} alt="" />録画 {clock(session.timeUs)}</button>
        <div className="stack">
          <strong role="status">{busy ? '録画と実画面を照合しています…' : session.message}</strong>
          {!busy && session.phase === 'login' && <>
            <p>必要なら開いた Chromium でログインを済ませ、録画と同じ作業の開始画面で再開してください。</p>
            <label className="check"><input type="checkbox" checked={login} disabled={session.login} onChange={e => setLogin(e.target.checked)} />
              再実行時も人のログインを待つ</label>
          </>}
          {active && <small>検証用データを使ってください。保存・送信などの操作は自動作成の対象外です。10 分間操作がなければ終了します。</small>}
        </div>
      </div>
      {session.steps.length > 0 && <ol className="kt-results">{session.steps.map((s, i) =>
        // biome-ignore lint/suspicious/noArrayIndexKey: 操作履歴は末尾にだけ追加する
        <li key={i}><button type="button" className="time-link" onClick={() => seek(s.timeUs)}>{clock(s.timeUs)}</button>
          <strong>{s.intent}</strong>{s.note && <small>{s.note}</small>}</li>)}</ol>}
      {active && <form className="stack" onSubmit={e => { e.preventDefault(); void run(session); }}>
        {!busy && (session.phase === 'input' || session.phase === 'question') && <>
          <label>{session.phase === 'input' ? '検証用の入力値' : '操作の補足'}<input required value={reply} autoComplete="off"
            maxLength={session.phase === 'input' ? 200 : 500} onChange={e => setReply(e.target.value)} /></label>
          <small>パスワードなどの秘密情報は入力しないでください。テストの入力値は変数に置き換えます。</small></>}
        {session.phase === 'login' && setup.provider && <p>開始すると、録画・実画面の画像と項目、発話を {setup.provider} に送信します。</p>}
        <div className="tools">
          {!busy && <button type="submit" className="primary">{session.phase === 'login' ? 'この画面から自動作成' : '続ける'}</button>}
          {!busy && session.canSave && <button type="button" onClick={() => run(session, true)}>確認したところまで保存</button>}
          <button type="button" onClick={async () => {
            current.current = null; setBusy(true); await close(session.id); setSession(undefined); setBusy(false); setReply('');
          }}>中止してブラウザを閉じる</button>
        </div>
      </form>}
      {!active && <button type="button" onClick={() => setSession(undefined)}>開始画面に戻る</button>}
    </>}
    {error && <p role="alert" className="error-text">{error}</p>}
    </section>}
  </>;
}
