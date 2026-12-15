import { useEffect, useState } from 'react';
import { formatNavigationLog, parseNavigationLog } from '../../../src/navigation.js';
import type { Mode } from '../../../src/contracts.js';
import { assetUrl, captureLabel, modeOptions, send, type Capabilities, type CaptureKind, type Detail, type Run } from '../client.js';

export function ScreenPanel({ detail, run, refresh, capabilities }: {
  detail: Detail; run: Run; refresh: () => void; capabilities?: Capabilities;
}) {
  const { asset } = detail;
  const savedCapture: CaptureKind = asset.capture ?? 'camera';
  const savedRoi = asset.screen?.roi ?? null;
  const savedNavigation = formatNavigationLog(asset.screen?.navigation ?? []);
  const video = asset.info.video;
  const [capture, setCapture] = useState<CaptureKind>(savedCapture);
  const [whole, setWhole] = useState(!savedRoi);
  const [box, setBox] = useState({ x: '0', y: '0', width: String(video?.width ?? ''), height: String(video?.height ?? '') });
  const [navigationText, setNavigationText] = useState(savedNavigation);
  const navigation = parseNavigationLog(navigationText);
  // 記録を変えていなければ送らない（保存済みの記録をそのまま残す）。カメラ録画では記録を使わない
  const navigationChanged = capture === 'screen' && navigationText !== savedNavigation;
  const navigationInvalid = navigationChanged && navigation.problems.length > 0;
  const [mode, setMode] = useState<Mode>(detail.jobs[0]?.mode ?? 'Fast');
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const signature = savedCapture + JSON.stringify(savedRoi) + savedNavigation;
  // biome-ignore lint/correctness/useExhaustiveDependencies: 保存済みの値（signature にまとめている）が変わったときだけ編集中の値を作り直す。savedRoi はオブジェクトで毎回別の参照になるため、個別に依存へ入れると毎回リセットされる
  useEffect(() => {
    setCapture(savedCapture);
    setNavigationText(savedNavigation);
    setWhole(!savedRoi);
    if (savedRoi) setBox({ x: String(savedRoi.x), y: String(savedRoi.y), width: String(savedRoi.width), height: String(savedRoi.height) });
    setDirty(false);
  }, [signature]);
  const numbers = { x: Number(box.x), y: Number(box.y), width: Number(box.width), height: Number(box.height) };
  const boxValid = whole || (Object.values(numbers).every(Number.isInteger) && numbers.x >= 0 && numbers.y >= 0
    && numbers.width >= 16 && numbers.height >= 16);
  const active = detail.jobs[0]?.state === 'queued' || detail.jobs[0]?.state === 'running';
  const field = (name: keyof typeof box, label: string) => <label>{label}
    <input type="number" inputMode="numeric" min={name === 'width' || name === 'height' ? 16 : 0} step={1} value={box[name]}
      disabled={whole || capture !== 'screen'} required={!whole && capture === 'screen'}
      onChange={(event) => { setBox({ ...box, [name]: event.target.value }); setDirty(true); }} /></label>;
  return <section className="panel" aria-labelledby="screen-heading">
    <div className="panel-heading"><h2 id="screen-heading">画面録画の設定</h2>
      <span className="badge">{captureLabel[savedCapture]}</span></div>
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      if (busy || !boxValid || navigationInvalid) return;
      setBusy(true);
      void run(async () => {
        await send(assetUrl(asset.id) + '/screen', 'PUT', {
          capture, settings: { roi: whole || capture !== 'screen' ? null : numbers, ...(navigationChanged ? { navigation: navigation.entries } : {}) },
        });
        setDirty(false);
        refresh();
      }, '画面録画の設定を保存しました。').finally(() => setBusy(false));
    }}>
      <label>録画の種類<select value={capture} onChange={(event) => { setCapture(event.target.value as CaptureKind); setDirty(true); }}>
        {(['camera', 'screen'] as const).map((kind) => <option key={kind} value={kind}>{captureLabel[kind]}</option>)}</select></label>
      <fieldset className="roi" disabled={capture !== 'screen'}>
        <legend>共有範囲（原本の表示座標・ピクセル）</legend>
        <label className="check"><input type="checkbox" checked={whole} onChange={(event) => { setWhole(event.target.checked); setDirty(true); }} />
          全体を対象にする</label>
        <div className="fields roi-fields">
          {field('x', '左端 x')}{field('y', '上端 y')}{field('width', '幅')}{field('height', '高さ')}
        </div>
        {video && <small>録画の大きさ: {video.width} × {video.height}</small>}
      </fieldset>
      <fieldset className="navigation" disabled={capture !== 'screen'}>
        <legend>URLの記録</legend>
        <p className="muted">録画にはURLが写らないため、開くURLと接続先はここから取ります。1行に「録画の時刻 URL」を書きます。
          Teamsなどの録画では、最初に開いたURLを1行書くだけで足ります。Playwrightで録画した場合は、遷移の記録（JSON）を読み込めます。
          時刻はおおよそで構いませんが、大きくずれると、URLの確認が前後の手順に付きます。?以降と#以降、パスの中のトークンらしい部分は保存しません。</p>
        <label>記録<textarea rows={3} value={navigationText} placeholder={'0:00 https://app.example.com/login\n0:12 https://app.example.com/orders'}
          onChange={(event) => { setNavigationText(event.target.value); setDirty(true); }} /></label>
        <label>ファイルから読み込む<input type="file" accept=".json,.txt,application/json,text/plain" onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (!file || file.size > 1_000_000) return;
          void file.text().then((text) => {
            const parsed = parseNavigationLog(text);
            setNavigationText(parsed.problems.length ? text : formatNavigationLog(parsed.entries));
            setDirty(true);
          });
        }} /></label>
        {navigationInvalid && <ul className="error-text" role="alert">{navigation.problems.slice(0, 5).map((problem) => <li key={problem}>{problem}</li>)}</ul>}
        {capture === 'screen' && !navigation.entries.length && <small>開始 URL が不明でも「KT・Playwright」から解析できます。開始方法は後で質問に回答してください。</small>}
      </fieldset>
      <div className="tools">
        <button type="button" disabled={busy || capture !== 'screen'} onClick={() => {
          setBusy(true);
          void run(async () => {
            const result = await send<{ roi: { x: number; y: number; width: number; height: number } | null }>(
              assetUrl(asset.id) + '/screen/detect', 'POST');
            if (result.roi) {
              setWhole(false);
              setBox({ x: String(result.roi.x), y: String(result.roi.y), width: String(result.roi.width), height: String(result.roi.height) });
            } else setWhole(true);
            setDirty(true);
          }, '共有範囲を推定しました。確認して保存してください。').finally(() => setBusy(false));
        }}>共有範囲を推定</button>
        <button type="submit" className="primary" disabled={busy || !dirty || !boxValid || navigationInvalid}>設定を保存</button>
        {dirty && <span role="status" className="muted">未保存</span>}
      </div>
    </form>
    <div className="screen-analyze">
      <label>解析モード<select value={mode} onChange={(event) => setMode(event.target.value as Mode)}>
        {modeOptions.map((name) => <option key={name}>{name}</option>)}</select></label>
      <button type="button" className="primary" disabled={busy || active || savedCapture !== 'screen' || dirty} onClick={() => {
        setBusy(true);
        void run(async () => {
          await send(assetUrl(asset.id) + '/jobs', 'POST', { mode, scope: 'screen' });
          refresh();
        }, '画面操作の解析ジョブを登録しました。').finally(() => setBusy(false));
      }}>画面操作を解析</button>
    </div>
    {savedCapture !== 'screen' && <p className="muted">画面操作の解析は、録画の種類を「画面録画」にして保存すると実行できます。</p>}
    {dirty && savedCapture === 'screen' && <p className="muted">設定を保存してから解析します。</p>}
    {active && <p role="status" className="muted">解析ジョブを実行中です。進捗は左の「解析ジョブ」で確認できます。</p>}
    {capabilities?.screen && <p className="muted">
      文字認識 {capabilities.screen.ocr ? '利用可' : '未設定'} · 画像理解 {capabilities.screen.vision ? '利用可' : '未設定'}
      · 文章モデル {capabilities.screen.llm ? '利用可' : '未設定'} · 保管庫 {capabilities.screen.vault}</p>}
  </section>;
}
