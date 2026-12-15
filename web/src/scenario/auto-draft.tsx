import { useEffect, useRef, useState } from 'react';
import { startAddress } from '../../../src/kt.js';
import type { DraftProgress, DraftSetup, DraftStart, DraftTurn } from '../../../src/playwright-draft/protocol.js';
import { assetUrl, clock, errorText, evidenceUrl, projectUrl, request, send, type Detail, type ScenarioItem } from '../client.js';

type Props = {
  setup: DraftSetup; detail: Detail; initialUrl: string; time: number; seek: (us: number) => void; disabled: boolean;
  saved: (item: ScenarioItem) => void; timeline: () => void;
};

export function AutoDraft({ setup, detail, time, seek, initialUrl, disabled, saved, timeline }: Props) {
  const { asset } = detail;
  const endpoint = assetUrl(asset.id) + '/playwright';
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
  return <section className="panel stack auto-draft" aria-label="Playwright の自動作成">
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
        <details><summary>録画の範囲　{clock(from)} 〜 {clock(to)}　·　{frameCount} 枚</summary>
          {!!detail.lectures?.length && <label>レクチャーから選ぶ<select disabled={busy}
            value={detail.lectures.find(l => l.startUs === from && l.endUs === to)?.id ?? ''}
            onChange={e => {
              const lecture = detail.lectures?.find(l => l.id === e.target.value);
              if (lecture) { setFrom(lecture.startUs); setTo(lecture.endUs); seek(lecture.startUs); }
            }}>
            <option value="" disabled>作成する場面を選択</option>
            {detail.lectures.map(l => <option key={l.id} value={l.id}>{clock(l.startUs)}　{l.title}</option>)}
          </select></label>}
          <p>動画を目的の位置で止めて、開始と終了を指定できます。</p>
          <div className="tools"><button type="button" onClick={() => setFrom(Math.round(time))}>現在位置を開始に</button>
            <button type="button" onClick={() => setTo(Math.round(time))}>現在位置を終了に</button>
            <button type="button" className="link" onClick={() => { setFrom(0); setTo(asset.info.durationUs); }}>全編に戻す</button></div>
        </details>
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
  </section>;
}
