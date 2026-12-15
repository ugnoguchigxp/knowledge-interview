import { useRef, useState } from 'react';
import type { Evidence } from '../../src/contracts.js';
import { assetUrl, clock, evidenceUrl, groupKey, send, type Detail, type Run } from './client.js';

export function EvidenceMedia({ entry, large = false }: { entry: Evidence; large?: boolean }) {
  const src = evidenceUrl(entry.id);
  return entry.kind === 'image'
    ? <img src={src} className={large ? 'large-evidence' : 'evidence-image'} alt={'原本 ' + clock(entry.startUs, true) + ' の画像'} loading={large ? 'eager' : 'lazy'} />
    : entry.kind === 'audio'
      // biome-ignore lint/a11y/useMediaCaption: 担当者が録音した原音で、字幕ファイルは存在しない（文字起こしは別画面で表示する）
      ? <audio src={src} controls preload="none" aria-label={'原音 ' + clock(entry.startUs)} />
      // biome-ignore lint/a11y/useMediaCaption: 担当者が録画したクリップで、字幕ファイルは存在しない（文字起こしは別画面で表示する）
      : <video src={src} controls preload="metadata" playsInline aria-label={'クリップ ' + clock(entry.startUs)} />;
}

export function EvidenceReview({ detail, selected, onSelected, seek, run, refresh, onKnowledge }: {
  detail: Detail; selected?: string; onSelected: (key: string) => void; seek: (at: number) => void;
  run: Run; refresh: () => void; onKnowledge: (entry: Evidence, segmentId?: string | null) => void;
}) {
  const { asset, evidence } = detail;
  const [preview, setPreview] = useState<Evidence>();
  const [working, setWorking] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const group = selected === 'manual' ? undefined : asset.groups.find((entry) => groupKey(entry) === selected) || asset.groups[0];
  const key = group ? groupKey(group) : 'manual';
  const accepted = detail.selections?.[key];
  const grouped = new Set(asset.groups.flatMap((entry) => entry.evidenceIds));
  const byId = new Map(evidence.map((entry) => [entry.id, entry]));
  const items = group ? [...new Set([...group.evidenceIds, ...(accepted ? [accepted] : [])])]
    .flatMap((id) => byId.has(id) ? [byId.get(id)!] : [])
    : evidence.filter((entry) => !entry.scene && !grouped.has(entry.id));
  function select(entry: string | null) {
    if (!group || working) return;
    setWorking(true);
    void run(async () => {
      await send(assetUrl(asset.id) + '/candidate-reviews', 'PUT', { group: key, evidence: entry });
      refresh();
    }, entry ? '画像候補を採用しました。' : 'この候補の採用を見送りました。').finally(() => setWorking(false));
  }
  function open(entry: Evidence) {
    setPreview(entry);
    dialog.current?.showModal();
  }
  return <section className="panel">
    <div className="panel-heading"><h2>根拠候補</h2>{group && <span className="badge">{items.length} 件</span>}</div>
    {asset.groups.length > 0 && <label>対象の発話・映像区間<select value={key} onChange={(event) => onSelected(event.target.value)}>
      {asset.groups.map((entry) => <option value={groupKey(entry)} key={groupKey(entry)}>{clock(entry.startUs)}　{entry.label}</option>)}
      <option value="manual">クリップ・個別に保存した画像</option>
    </select></label>}
    {group && <div className="candidate-note">
      <p>{group.reason}</p>
      {group.observations?.length && <details><summary>画面の読み取り候補</summary>
        <ul>{group.observations.map((observation, index) =>
          // biome-ignore lint/suspicious/noArrayIndexKey: 観点の文字列リストで ID を持たず、表示専用で並べ替えない
          <li key={index}>{observation}</li>)}</ul></details>}
      <div className="tools"><button type="button" className="time-link" onClick={() => seek(group.startUs)}>{clock(group.startUs, true)} へ移動</button>
        <span className={'badge ' + (typeof accepted === 'string' ? 'good' : '')}>
          {accepted === null ? '採用見送り' : typeof accepted === 'string' ? '採用済み' : items.length ? '未選択' : '候補なし'}
        </span>
        {items.length > 0 && <button type="button" disabled={accepted === null || working} onClick={() => select(null)}>採用を見送る</button>}</div>
    </div>}
    {!group && items.length === 0 && <p className="muted">画像やクリップはまだありません。解析するか、原本から切り出してください。</p>}
    <div className="evidence-grid">
      {items.map((entry) => <article className={'evidence-card ' + (entry.id === accepted ? 'selected' : '')} key={entry.id}>
        {entry.kind === 'image' ? <button type="button" className="image-button" onClick={() => open(entry)}
          aria-label={clock(entry.startUs, true) + ' の画像を拡大'}><EvidenceMedia entry={entry} /></button> : <EvidenceMedia entry={entry} />}
        <div className="evidence-caption">
          <button type="button" className="time-link" onClick={() => seek(entry.startUs)}>{clock(entry.startUs, true)}
            {entry.endUs !== null ? ' – ' + clock(entry.endUs, true) : ''}</button>
          <p>{entry.reason}</p>
          {entry.pts !== null && <small className="mono">PTS {entry.pts} · {entry.timeBase}
            {entry.streamIndex !== undefined && ' · ストリーム ' + entry.streamIndex}</small>}
          <div className="tools">
            {group && <button type="button" onClick={() => select(entry.id)} disabled={entry.id === accepted || working}>
              {entry.id === accepted ? '採用済み' : typeof accepted === 'string' ? '差し替える' : '採用'}</button>}
            <button type="button" onClick={() => onKnowledge(entry, group?.segmentId)}>知識に追加</button>
            {entry.kind !== 'image' && <button type="button" className="link" onClick={() => open(entry)}>詳細</button>}
          </div>
        </div>
      </article>)}
    </div>
    <dialog ref={dialog} className="evidence-dialog">
      {preview && <Preview entry={preview} run={run} refresh={refresh} close={() => dialog.current?.close()}
        original={evidence.find((entry) => entry.id === preview.parentId)} onOpen={setPreview}
        select={group ? select : undefined} />}
    </dialog>
  </section>;
}

function Preview({ entry, run, refresh, close, original, onOpen, select }: {
  entry: Evidence; run: Run; refresh: () => void; close: () => void; original?: Evidence;
  onOpen: (entry: Evidence) => void; select?: (id: string) => void;
}) {
  const [action, setAction] = useState<'crop' | 'mask' | 'annotate'>('mask');
  const [busy, setBusy] = useState(false);
  return <>
    <div className="panel-heading"><h2>原本 {clock(entry.startUs, true)}</h2><button type="button" onClick={close} aria-label="画像の詳細を閉じる">閉じる</button></div>
    <EvidenceMedia entry={entry} large />
    <p>{entry.reason}</p>
    <div className="tools">
      <a className="button" href={evidenceUrl(entry.id) + '?download=yes'}>ファイルを保存</a>
      {original && <button type="button" onClick={() => onOpen(original)}>元画像を表示</button>}
      {select && <button type="button" onClick={() => { select(entry.id); close(); }}>この根拠を採用</button>}
      <button type="button" className="danger" disabled={busy} onClick={() => {
        if (!window.confirm('この根拠を削除しますか？ 参照している承認済みの知識は再確認が必要になります。')) return;
        setBusy(true);
        void run(async () => {
          await send(evidenceUrl(entry.id), 'DELETE'); refresh(); close();
        }, '根拠を削除しました。').finally(() => setBusy(false));
      }}>根拠を削除</button>
    </div>
    {entry.kind === 'image' && <details><summary>画像の範囲を編集</summary>
      <form className="stack" onSubmit={(event) => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const area = {
          x: Number(values.get('x')) / 100, y: Number(values.get('y')) / 100,
          width: Number(values.get('width')) / 100, height: Number(values.get('height')) / 100,
        };
        setBusy(true);
        void run(async () => {
          const next = await send<Evidence>(evidenceUrl(entry.id) + '/transform', 'POST', { action, area });
          refresh(); onOpen(next);
        }, '元画像を保持し、編集した画像を保存しました。').finally(() => setBusy(false));
      }}>
        <label>編集方法<select value={action} onChange={(event) => setAction(event.target.value as typeof action)}>
          <option value="mask">マスキング</option><option value="crop">クロップ</option><option value="annotate">枠で注釈</option>
        </select></label>
        <div className="fields area-fields">
          {[['x', '左'], ['y', '上'], ['width', '幅'], ['height', '高さ']].map(([name, label]) =>
            <label key={name}>{label}（%）<input name={name} type="number" min={name.length > 1 ? 1 : 0} max={100}
              step="0.1" defaultValue={name.length > 1 ? 30 : 10} required /></label>)}
        </div>
        <button type="submit" disabled={busy}>派生画像を保存</button>
      </form>
    </details>}
  </>;
}
