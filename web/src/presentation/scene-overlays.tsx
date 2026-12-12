import { useState, type PointerEvent as ReactPointerEvent } from 'react';
import { overlayKinds } from '../../../src/presentation/contracts.js';
import { clock } from '../client.js';
import {
  newId, normalizeRect, rectAt, secondsOf, toUs, upsertKeyframe, type Overlay, type Rect, type Scene,
} from '../presentation-client.js';
import { StillView } from './preview.js';
import { boxStyle, overlayLabel, percent, type Apply } from './shared.js';

export function OverlaySection({ id, revision, scene, startUs, ratio, busy, apply }: {
  id: string; revision: string; scene: Scene; startUs: number; ratio: string; busy: boolean; apply: Apply;
}) {
  const [at, setAt] = useState(0);
  const [selected, setSelected] = useState<string>(scene.overlays[0]?.id ?? 'new');
  const overlay = scene.overlays.find((entry) => entry.id === selected);
  return <section className="stack pv-section" aria-labelledby={'ov-' + scene.id}>
    <div className="panel-heading"><h3 id={'ov-' + scene.id}>注釈</h3>
      <button type="button" disabled={scene.overlays.length >= 12 || selected === 'new'} onClick={() => setSelected('new')}>新しい注釈</button></div>
    {scene.overlays.length > 0 && <ul className="pv-overlays" aria-label="注釈の一覧">
      {scene.overlays.map((entry) => <li key={entry.id}>
        <button type="button" aria-pressed={entry.id === selected} className={entry.id === selected ? 'chosen' : ''} onClick={() => setSelected(entry.id)}>
          {overlayLabel[entry.kind]}{entry.text ? '「' + entry.text + '」' : ''}
          <small> {secondsOf(entry.startUs)}–{secondsOf(entry.endUs)} 秒 · キーフレーム {entry.area.length}</small></button></li>)}
    </ul>}
    <OverlayEditor key={selected + JSON.stringify(overlay)} id={id} revision={revision} scene={scene} startUs={startUs} ratio={ratio}
      overlay={overlay} at={at} setAt={setAt} busy={busy} apply={apply}
      onCreated={(newId2) => setSelected(newId2)} onRemoved={() => setSelected(scene.overlays.find((entry) => entry.id !== selected)?.id ?? 'new')} />
  </section>;
}

export function OverlayEditor({ id, revision, scene, startUs, ratio, overlay, at, setAt, busy, apply, onCreated, onRemoved }: {
  id: string; revision: string; scene: Scene; startUs: number; ratio: string; overlay?: Overlay; at: number; setAt: (us: number) => void;
  busy: boolean; apply: Apply; onCreated: (id: string) => void; onRemoved: () => void;
}) {
  const [kind, setKind] = useState<Overlay['kind']>(overlay?.kind ?? 'box');
  const [text, setText] = useState(overlay?.text ?? '');
  const [start, setStart] = useState(String(secondsOf(overlay?.startUs ?? 0)));
  const [end, setEnd] = useState(String(secondsOf(overlay?.endUs ?? scene.durationUs)));
  const [draft, setDraft] = useState<Rect | null>(null);
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const time = Math.min(at, scene.durationUs - 1);
  const shown = draft ?? (overlay ? rectAt(overlay.area, time) : null);
  const startUsValue = toUs(Number(start));
  const endUsValue = toUs(Number(end));
  const timesOk = startUsValue >= 0 && endUsValue > startUsValue && endUsValue <= scene.durationUs;

  function point(event: ReactPointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    return { x: Math.min(1, Math.max(0, (event.clientX - box.left) / box.width)), y: Math.min(1, Math.max(0, (event.clientY - box.top) / box.height)) };
  }
  const draw = (from: { x: number; y: number }, to: { x: number; y: number }) =>
    setDraft(normalizeRect(Math.min(from.x, to.x), Math.min(from.y, to.y), Math.abs(to.x - from.x), Math.abs(to.y - from.y)));
  const setField = (index: number, value: number) => {
    const base = shown ?? [0.1, 0.1, 0.3, 0.2];
    const next = [...base] as Rect;
    next[index] = Math.min(1, Math.max(0, value / 100));
    setDraft(normalizeRect(next[0], next[1], next[2], next[3]));
  };

  function save() {
    const trimmed = text.trim();
    const meta = { kind, startUs: startUsValue, endUs: endUsValue, ...(trimmed ? { text: trimmed } : {}) };
    if (overlay) {
      const area = draft ? upsertKeyframe(overlay.area, time, draft) : overlay.area;
      void apply([{ op: 'setOverlay', sceneId: scene.id, overlay: { id: overlay.id, ...meta, area } }],
        draft ? 'キーフレームを保存しました。' : '注釈を保存しました。');
    } else if (draft) {
      const created = newId('ov');
      void apply([{ op: 'setOverlay', sceneId: scene.id, overlay: { id: created, ...meta, area: [{ atUs: time, value: draft }] } }], '注釈を追加しました。')
        .then((next) => { if (next) onCreated(created); });
    }
  }
  const metaDirty = !overlay || kind !== overlay.kind || (overlay.text ?? '') !== text.trim() || startUsValue !== overlay.startUs || endUsValue !== overlay.endUs;
  const canSave = timesOk && !busy && (overlay ? (!!draft || metaDirty) && (!draft || (draft[2] > 0.005 && draft[3] > 0.005)) : !!draft && draft[2] > 0.005 && draft[3] > 0.005);
  const active = scene.overlays.filter((entry) => entry.startUs <= time && time <= entry.endUs);
  return <div className="stack">
    {!overlay && <p className="muted">新しい注釈です。静止画の上でドラッグして範囲を描き、「注釈を追加」を押してください。</p>}
    <div className="pv-overlay-stage">
      <StillView id={id} atUs={startUs + time} revision={revision} ratio={ratio} label={'場面の ' + clock(time, true) + ' の静止画'}>
        <div className="pv-draw" aria-hidden="true"
          onPointerDown={(event) => {
            if (busy) return;
            event.currentTarget.setPointerCapture(event.pointerId);
            const from = point(event);
            setDrag(from);
            draw(from, from);
          }}
          onPointerMove={(event) => { if (drag) draw(drag, point(event)); }}
          onPointerUp={(event) => {
            if (!drag) return;
            const to = point(event);
            if (Math.abs(to.x - drag.x) < 0.005 || Math.abs(to.y - drag.y) < 0.005) setDraft(null);
            else draw(drag, to);
            setDrag(null);
          }}
          onPointerCancel={() => setDrag(null)}>
          {active.filter((entry) => entry.id !== overlay?.id).map((entry) => {
            const rect = rectAt(entry.area, time);
            return <span key={entry.id} className="pv-box other" style={boxStyle(rect)} />;
          })}
          {shown && <span className={'pv-box current' + (draft ? ' drafting' : '')} style={boxStyle(shown)} />}
        </div>
      </StillView>
    </div>
    <p className="muted">静止画の上でドラッグして矩形を描きます。キーボードでは、下の数値欄で指定できます。</p>
    <label>場面内の時刻（秒）
      <span className="pv-time">
        <input type="range" min={0} max={Math.max(0, scene.durationUs - 1)} step={50_000} value={time} aria-valuetext={clock(time, true)}
          onChange={(event) => { setAt(Number(event.target.value)); setDraft(null); }} />
        <input type="number" min={0} max={scene.durationUs / 1e6} step="0.05" value={secondsOf(time)} aria-label="場面内の時刻（秒、数値入力）"
          onChange={(event) => { setAt(Math.min(scene.durationUs - 1, Math.max(0, toUs(Number(event.target.value))))); setDraft(null); }} />
      </span></label>
    <div className="fields pv-rect-fields" role="group" aria-label="矩形の位置と大きさ（画面に対する％）">
      {(['左', '上', '幅', '高さ'] as const).map((name, index) => <label key={name}>{name}（％）
        <input type="number" min={0} max={100} step="0.5" value={shown ? percent(shown[index]) : ''} placeholder="—"
          onChange={(event) => setField(index, Number(event.target.value))} /></label>)}
    </div>
    <div className="fields">
      <label>種類<select value={kind} onChange={(event) => setKind(event.target.value as Overlay['kind'])}>
        {overlayKinds.map((name) => <option key={name} value={name}>{overlayLabel[name]}</option>)}</select></label>
      <label>文（80文字まで）<input value={text} maxLength={80} onChange={(event) => setText(event.target.value)} /></label>
      <label>表示の開始（秒）<input type="number" min="0" step="0.1" value={start} onChange={(event) => setStart(event.target.value)} /></label>
      <label>表示の終了（秒）<input type="number" min="0" step="0.1" max={scene.durationUs / 1e6} value={end} onChange={(event) => setEnd(event.target.value)} /></label>
    </div>
    {(kind === 'mask' || kind === 'blur') && <p className="muted">塗りつぶし・ぼかしを含む場面は、公開の前に検査パネルで人の確認が必要です。</p>}
    {!timesOk && <p className="error-text" role="alert">開始 &lt; 終了 ≦ 場面の尺（{scene.durationUs / 1e6} 秒）にしてください。</p>}
    <div className="tools">
      <button type="button" className="primary" disabled={!canSave} onClick={save}>
        {!overlay ? '注釈を追加' : draft ? 'この時刻のキーフレームを追加・更新' : '種類・文・時間を保存'}</button>
      {draft && <button type="button" onClick={() => setDraft(null)}>描いた矩形を取り消す</button>}
      {overlay && <button type="button" className="danger" disabled={busy}
        onClick={() => void apply([{ op: 'removeOverlay', sceneId: scene.id, overlayId: overlay.id }], '注釈を削除しました。').then((next) => { if (next) onRemoved(); })}>
        注釈を削除</button>}
    </div>
    {overlay && <div>
      <h4>キーフレーム（{overlay.area.length} 件）</h4>
      <ul className="pv-keyframes">
        {overlay.area.map((frame) => <li key={frame.atUs}>
          <span className="mono">{clock(frame.atUs, true)}</span>
          <small>左 {percent(frame.value[0])}% · 上 {percent(frame.value[1])}% · 幅 {percent(frame.value[2])}% · 高さ {percent(frame.value[3])}%</small>
          <span className="tools">
            <button type="button" onClick={() => { setAt(frame.atUs); setDraft(null); }}>この時刻へ</button>
            <button type="button" className="danger" disabled={busy || overlay.area.length <= 1}
              aria-label={clock(frame.atUs, true) + ' のキーフレームを削除'}
              onClick={() => void apply([{ op: 'setOverlay', sceneId: scene.id, overlay: { ...overlay, area: overlay.area.filter((entry) => entry.atUs !== frame.atUs) } }],
                'キーフレームを削除しました。')}>削除</button>
          </span></li>)}
      </ul>
    </div>}
  </div>;
}
