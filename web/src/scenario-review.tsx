import { useDeferredValue, useEffect, useId, useMemo, useState } from 'react';
import { expectationKinds, paramNamePattern, stepActions, stepSources } from '../../src/contracts.js';
import { formatNavigationLog, parseNavigationLog } from '../../src/navigation.js';
import type { Evidence, Job, Mode, Segment, TextValue } from '../../src/contracts.js';
import { generateSpec, lintScenario } from '../../src/codegen.js';
import {
  assetUrl, canReview, captureLabel, clock, dateLabel, errorText, evidenceUrl, modeOptions, projectUrl, RequestError,
  scenarioUrl, send, stageLabel, useRemote,
  type Capabilities, type CaptureKind, type Detail, type Expectation, type Run, type ScenarioBody, type ScenarioItem,
  type ScenarioParameter, type ScenarioRun, type SecretInfo, type Step, type StepRunResult, type StepValue, type Target,
} from './client.js';
import { originPattern } from './secrets-settings.js';

type ActionName = (typeof stepActions)[number];
type Source = (typeof stepSources)[number];
type Edit = { id: string; base: string; transcriptId: string | null; body: ScenarioBody; dirty: boolean };

const statusLabel = { draft: '下書き', approved: '承認済み', needs_review: '要再確認' } as const;
const originLabel = { generated: '解析で生成', human: '手動' } as const;
const actionLabel: Record<ActionName, string> = {
  navigate: '移動（navigate）', click: 'クリック（click）', dblclick: 'ダブルクリック（dblclick）', fill: '入力（fill）',
  press: 'キー操作（press）', select: '選択（select）', check: 'チェック（check）', uncheck: 'チェック解除（uncheck）',
  upload: 'ファイル添付（upload）', hover: 'ホバー（hover）', dialog: 'ダイアログ（dialog）', wait: '待機（wait）',
  assert: '確認（assert）', human: '人に依頼（human）',
};
const expectationLabel: Record<(typeof expectationKinds)[number], string> = {
  visible: '表示されている', hidden: '表示されていない', url: 'URLに含む', text: 'テキストを含む', title: 'タイトルに含む',
};
const valueKindLabel = { literal: '直接値', param: 'パラメータ', secret: '伏字', human: '人に依頼' } as const;
const runStateLabel: Record<StepRunResult['state'], string> = {
  passed: '成功', failed: '失敗', skipped: '省略', human: '人の操作', repair: '修正候補あり',
};
const roleHints = ['button', 'link', 'textbox', 'checkbox', 'radio', 'combobox', 'option', 'row', 'cell', 'tab', 'menuitem', 'heading', 'dialog', 'switch'];
const targetActions: ActionName[] = ['click', 'dblclick', 'fill', 'press', 'select', 'check', 'uncheck', 'upload', 'hover', 'assert', 'wait'];
const valueActions: ActionName[] = ['fill', 'select', 'upload', 'human'];
const nameRule = new RegExp(paramNamePattern);
const originRule = new RegExp(originPattern);

function newId() {
  return 's' + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);
}

function makeStep(action: ActionName, at: number | null, evidence: Evidence[], segments: Segment[]): Step {
  const images = evidence.filter((entry) => entry.kind === 'image').sort((a, b) => a.startUs - b.startUs);
  const before = at === null ? undefined : [...images].reverse().find((entry) => entry.startUs <= at);
  const after = at === null ? undefined : images.find((entry) => entry.startUs > at);
  const near = at === null ? [] : segments.filter((s) => s.startUs <= at + 2e6 && s.endUs >= at - 2e6).slice(0, 3);
  return {
    id: newId(), action, expect: [], intent: '', source: '映像',
    span: at === null ? null : { startUs: Math.round(at), endUs: Math.round(at) },
    segmentIds: near.map((s) => s.id),
    evidence: { ...(before ? { before: before.id } : {}), ...(after ? { after: after.id } : {}) },
    destructive: false, knowledgeIds: [],
    ...(action === 'navigate' ? { url: { kind: 'literal', text: '/' } as TextValue } : {}),
    ...(action === 'human' ? { value: { kind: 'human', message: 'この操作を人が行ってください' } as StepValue } : {}),
  };
}

function minimalBody(at: number, evidence: Evidence[], segments: Segment[]): ScenarioBody {
  return {
    title: '新しい操作手順', description: '', baseUrl: { kind: 'literal', text: '' }, origins: [], parameters: [],
    secrets: [], steps: [makeStep('navigate', at, evidence, segments)], questions: [],
  };
}

function cleanCore<T extends Record<string, unknown>>(target: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(target)) {
    if (value === undefined || value === '' || (Array.isArray(value) && !value.length && key === 'within')) continue;
    out[key] = value;
  }
  return out as T;
}
function cleanTarget(target: Target | undefined): Target | undefined {
  if (!target) return undefined;
  const cleaned = cleanCore(target);
  return Object.keys(cleaned).length ? cleaned : undefined;
}
function cleanExpectation(entry: Expectation): Expectation {
  const { target, ...rest } = entry;
  const next = cleanTarget(target);
  return next ? { ...rest, target: next } : rest;
}
function cleanStep(step: Step): Step {
  const { target, when, note, key, ...rest } = step;
  const next: Step = { ...rest, expect: step.expect.map(cleanExpectation), intent: step.intent.trim() };
  const cleanedTarget = cleanTarget(target);
  if (cleanedTarget) next.target = cleanedTarget;
  if (when) next.when = cleanExpectation(when);
  if (note?.trim()) next.note = note;
  if (key?.trim()) next.key = key.trim();
  return next;
}
function cleanBody(body: ScenarioBody): ScenarioBody {
  return {
    ...body,
    title: body.title.trim(),
    origins: [...new Set(body.origins.map((entry) => entry.trim()).filter(Boolean))],
    parameters: body.parameters.map(({ example, ...rest }) => rest.kind === 'sensitive' || !example ? rest : { ...rest, example }),
    secrets: [...new Set(body.secrets.map((entry) => entry.trim()).filter(Boolean))],
    steps: body.steps.map(cleanStep),
    questions: body.questions.map((entry) => entry.trim()).filter(Boolean),
  };
}

/** 使っている名前を宣言に足す（削除はしない）。 */
function reconcile(body: ScenarioBody): ScenarioBody {
  const params = new Set(body.parameters.map((entry) => entry.name));
  const secrets = new Set(body.secrets);
  const addParams: ScenarioParameter[] = [];
  const addSecrets: string[] = [];
  const param = (value: TextValue | StepValue | undefined) => {
    if (value?.kind === 'param' && nameRule.test(value.name) && !params.has(value.name)) {
      params.add(value.name);
      addParams.push({ name: value.name, kind: 'param', description: '' });
    }
    if (value?.kind === 'secret' && nameRule.test(value.name) && !secrets.has(value.name)) {
      secrets.add(value.name);
      addSecrets.push(value.name);
    }
  };
  param(body.baseUrl);
  for (const step of body.steps) {
    param(step.value);
    param(step.url);
    step.expect.forEach((entry) => param(entry.text));
    param(step.when?.text);
  }
  if (!addParams.length && !addSecrets.length) return body;
  return { ...body, parameters: [...body.parameters, ...addParams], secrets: [...body.secrets, ...addSecrets] };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const fresh = (item: ScenarioItem): Edit => ({
  id: item.id, base: item.draftId, transcriptId: item.draft.transcriptId, body: item.draft.body, dirty: false,
});

// ---------------------------------------------------------------------------

export function ScenarioReview({ detail, time, run, refresh, seek, capabilities }: {
  detail: Detail; time: number; run: Run; refresh: () => void; seek: (us: number) => void; capabilities?: Capabilities;
}) {
  const { asset } = detail;
  const [version, setVersion] = useState(0);
  const jobKey = detail.jobs.map((job) => job.id + job.state + (job.scope === 'screen' ? job.progress : '')).join(',');
  const key = version + ':' + jobKey;
  const list = useRemote<ScenarioItem[]>(assetUrl(asset.id) + '/scenarios', key);
  const secretsResult = useRemote<SecretInfo[]>(projectUrl(asset.projectId) + '/secrets', key);
  const items = list?.value ?? [];
  const projectSecrets = secretsResult?.value ?? [];
  const [selected, setSelected] = useState<string | null>(null);
  const item = items.find((entry) => entry.id === selected) ?? (selected === null ? items[0] : undefined);
  const [edit, setEdit] = useState<Edit>();
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState<string>();
  const [approveError, setApproveError] = useState<string>();
  const [confirm, setConfirm] = useState(false);
  const track = detail.transcripts.find((entry) => entry.id === (edit?.transcriptId ?? asset.transcriptId));
  const segments = track?.segments ?? [];
  const latest = edit && items.find((entry) => entry.id === edit.id);
  const conflict = !!latest && !!edit?.dirty && latest.draftId !== edit.base;
  const reload = () => setVersion((value) => value + 1);

  useEffect(() => {
    if (!item) { setEdit(undefined); return; }
    setEdit((current) => current && current.id === item.id && (current.dirty || current.base === item.draftId) ? current : fresh(item));
  }, [item]);
  useEffect(() => {
    if (!edit?.dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [edit?.dirty]);

  const change = (body: ScenarioBody) => setEdit((current) => current ? { ...current, body, dirty: true } : current);

  function choose(id: string) {
    if (edit?.dirty && id !== edit.id && !window.confirm('未保存の変更があります。破棄して切り替えますか？')) return;
    setSelected(id); setConfirm(false); setStale(undefined); setApproveError(undefined);
    const next = items.find((entry) => entry.id === id);
    if (next) setEdit(fresh(next));
  }
  function create() {
    if (busy) return;
    setBusy(true);
    void run(async () => {
      const created = await send<ScenarioItem>(assetUrl(asset.id) + '/scenarios', 'POST', {
        base: null, transcriptId: asset.transcriptId, body: minimalBody(time, detail.evidence, segments),
      });
      setSelected(created.id);
      setEdit(fresh(created));
      reload();
    }, '操作手順を追加しました。タイトルと手順を入力してください。').finally(() => setBusy(false));
  }
  function save(next?: ScenarioBody) {
    if (!edit || busy) return;
    const body = cleanBody(reconcile(next ?? edit.body));
    setBusy(true);
    void run(async () => {
      try {
        const saved = await send<ScenarioItem>(assetUrl(asset.id) + '/scenarios/' + edit.id, 'PUT', {
          base: edit.base, transcriptId: edit.transcriptId, body,
        });
        setEdit(fresh(saved)); setStale(undefined); setConfirm(false); setApproveError(undefined);
        reload(); refresh();
      } catch (error) {
        if (error instanceof RequestError && error.status === 409) { setStale(error.message); reload(); }
        throw error;
      }
    }, '操作手順の下書きを保存しました。').finally(() => setBusy(false));
  }
  function approve(current: ScenarioItem) {
    if (!confirm || busy) return;
    setBusy(true);
    setApproveError(undefined);
    void run(async () => {
      try {
        await send<ScenarioItem>(scenarioUrl(current.id) + '/approve', 'POST', { revision: current.draftId });
        setConfirm(false); reload(); refresh();
      } catch (error) {
        if (error instanceof RequestError && error.status === 422) { setApproveError(error.message); return; }
        throw error;
      }
    }, '操作手順の版を承認しました。').finally(() => setBusy(false));
  }
  function remove(current: ScenarioItem) {
    if (!window.confirm('「' + current.draft.body.title + '」を削除しますか？')) return;
    void run(async () => {
      await send(scenarioUrl(current.id), 'DELETE');
      setSelected(null); setEdit(undefined); reload();
    }, '操作手順を削除しました。');
  }

  const editable = detail.role !== 'viewer';
  return <div className="stack scenario-review">
    <ScreenPanel detail={detail} run={run} refresh={refresh} capabilities={capabilities} />
    <section className="panel" aria-labelledby="scenario-heading">
      <div className="panel-heading"><h2 id="scenario-heading">操作手順</h2>
        {editable && <button className="primary" onClick={create} disabled={busy}>シナリオを追加</button>}</div>
      {list?.error && <p role="alert">{list.error}</p>}
      {!list && <p role="status">操作手順を読み込んでいます…</p>}
      {list?.value && !items.length && <p className="muted">操作手順はまだありません。画面録画を解析するか、現在の再生位置から追加します。</p>}
      {items.length > 0 && <ul className="scenario-list" aria-label="シナリオ一覧">
        {items.map((entry) => <li key={entry.id}><button type="button" className={entry.id === item?.id ? 'chosen' : ''}
          aria-pressed={entry.id === item?.id} onClick={() => choose(entry.id)}>
          <span>{entry.draft.body.title || '（無題）'}</span>
          <small><span className={'badge ' + (entry.status === 'approved' ? 'good' : entry.status === 'needs_review' ? 'warn' : '')}>
            {statusLabel[entry.status]}</span> {originLabel[entry.origin]} · {entry.draft.body.steps.length} ステップ</small>
        </button></li>)}
      </ul>}
    </section>
    {item && edit && edit.id === item.id && <>
      <section className="panel scenario-editor" aria-label="シナリオの編集">
        <div className="panel-heading">
          <div><h3>{item.draft.body.title || '（無題）'}</h3>
            <div className="tools"><span className={'badge ' + (item.status === 'approved' ? 'good' : item.status === 'needs_review' ? 'warn' : '')}>
              {statusLabel[item.status]}</span><span className="muted">{originLabel[item.origin]} · 版 {item.draftId}</span></div></div>
          <div className="tools">
            <a className="button" href={scenarioUrl(item.id) + '/export?audience=review'} download>レビュー用ZIP</a>
            {item.publishedId ? <a className="button" href={scenarioUrl(item.id) + '/export?audience=approved'} download>公開用ZIP</a>
              : <button disabled title="承認されると出力できます">公開用ZIP</button>}
          </div>
        </div>
        {(edit.dirty || stale) && <div className="notice" role="status">
          <span>{conflict || stale ? '未保存 · サーバーに新しい下書きがあります' : '未保存の変更があります'}</span></div>}
        {stale && <p role="alert" className="error-text">{stale}</p>}
        {(conflict || stale) && latest && latest.draftId !== edit.base && <div className="subpanel stack">
          <p>{latest.draft.actor} が {dateLabel(latest.draft.createdAt)} に保存した版があります（{latest.draft.body.steps.length} ステップ）。
            入力中の内容は残しています。</p>
          <div className="tools">
            <button type="button" onClick={() => { setEdit(fresh(latest)); setStale(undefined); }}>最新の下書きを読み込む（入力を破棄）</button>
            <button type="button" onClick={() => {
              if (window.confirm('最新の下書きを確認しました。入力中の内容でこの版を更新しますか？')) {
                setEdit({ ...edit, base: latest.draftId }); setStale(undefined);
              }
            }}>入力中の内容で更新する</button></div>
        </div>}
        <form className="stack" onSubmit={(event) => { event.preventDefault(); save(); }}>
          <ScenarioFields body={edit.body} onChange={change} secrets={projectSecrets} />
          <StepEditor body={edit.body} onChange={change} detail={detail} segments={segments} time={time} seek={seek}
            secrets={projectSecrets} />
          <div className="tools">
            <button className="primary" disabled={busy || !edit.dirty || conflict}>下書きを保存</button>
            {editable && <button type="button" className="danger" onClick={() => remove(item)}>シナリオを削除</button>}
          </div>
        </form>
        {canReview(detail.role) && item.status !== 'approved' && <div className="approval">
          <label className="check"><input type="checkbox" checked={confirm} onChange={(event) => setConfirm(event.target.checked)} />
            各ステップを原本と照合し、秘密情報が含まれないことを確認しました。</label>
          <button className="primary" disabled={!confirm || busy || edit.dirty} onClick={() => approve(item)}>この版を承認</button>
          {edit.dirty && <small>保存してから承認します。</small>}
        </div>}
        {approveError && <div role="alert" className="notice error"><div>
          <strong>承認できませんでした</strong>
          {approveError.split(/\n|、(?=[^、]{6,})/).map((line, i) => <p key={i}>{line}</p>)}</div></div>}
      </section>
      <CodePreview edit={edit} item={item} asset={detail.asset} secrets={projectSecrets} />
      <VerifyPanel item={item} edit={edit} detail={detail} secrets={projectSecrets} run={run} seek={seek}
        adopt={(stepId, target) => save({ ...edit.body, steps: edit.body.steps.map((step) =>
          step.id === stepId ? { ...step, resolved: target } : step) })}
        addQuestion={(text) => change({ ...edit.body, questions: [...edit.body.questions, text] })} runKey={key} onVerified={refresh} />
    </>}
  </div>;
}

// ---------------------------------------------------------------------------
// 画面録画の設定と解析

function ScreenPanel({ detail, run, refresh, capabilities }: {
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
  useEffect(() => {
    setCapture(savedCapture);
    setNavigationText(savedNavigation);
    setWhole(!savedRoi);
    if (savedRoi) setBox({ x: String(savedRoi.x), y: String(savedRoi.y), width: String(savedRoi.width), height: String(savedRoi.height) });
    setDirty(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
        {capture === 'screen' && !navigation.entries.length && <small>URLの記録がないと、解析後に最初に開くURLを手で指定する必要があります。</small>}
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
        <button className="primary" disabled={busy || !dirty || !boxValid || navigationInvalid}>設定を保存</button>
        {dirty && <span role="status" className="muted">未保存</span>}
      </div>
    </form>
    <div className="screen-analyze">
      <label>解析モード<select value={mode} onChange={(event) => setMode(event.target.value as Mode)}>
        {modeOptions.map((name) => <option key={name}>{name}</option>)}</select></label>
      <button className="primary" disabled={busy || active || savedCapture !== 'screen' || dirty} onClick={() => {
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

// ---------------------------------------------------------------------------
// シナリオの基本項目

function ScenarioFields({ body, onChange, secrets }: {
  body: ScenarioBody; onChange: (body: ScenarioBody) => void; secrets: SecretInfo[];
}) {
  const names = useId();
  const patch = (next: Partial<ScenarioBody>) => onChange({ ...body, ...next });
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
    <details open={body.parameters.length > 0 || undefined}><summary>パラメータ <span className="count">{body.parameters.length} 件</span></summary>
      <div className="stack">
        {body.parameters.map((entry, i) => <fieldset key={i} className="param-row">
          <legend>パラメータ {i + 1}</legend>
          <div className="fields">
            <label>名前<input value={entry.name} pattern={paramNamePattern} maxLength={64} required
              onChange={(event) => patch({ parameters: body.parameters.map((old, p) => p === i ? { ...old, name: event.target.value.toUpperCase() } : old) })} /></label>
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

function TextValueEditor({ label, value, paramNames, onChange, placeholder }: {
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

// ---------------------------------------------------------------------------
// ステップ

function StepEditor({ body, onChange, detail, segments, time, seek, secrets }: {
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

function Thumb({ id, alt }: { id?: string; alt: string }) {
  return id ? <a href={evidenceUrl(id)} target="_blank" rel="noreferrer" aria-label={alt + '（新しいタブで拡大）'}>
    <img src={evidenceUrl(id)} alt={alt} loading="lazy" className="step-thumb" /></a>
    : <div className="step-thumb empty" role="img" aria-label={alt + 'なし'}>画像なし</div>;
}

function StepContext({ step, label, segments, seek }: {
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

function describeCore(core: Record<string, unknown>) {
  return Object.entries(core).filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => key + '=' + String(value)).join(' ');
}

function StepFields({ step, label, onChange, detail, segments, secrets, paramNames }: {
  step: Step; label: string; onChange: (step: Step) => void; detail: Detail; segments: Segment[];
  secrets: SecretInfo[]; paramNames: string[];
}) {
  const patch = (next: Partial<Step>) => onChange({ ...step, ...next });
  function changeAction(action: ActionName) {
    const next: Step = { ...step, action };
    delete next.value; delete next.key;
    if (action === 'fill' || action === 'select' || action === 'upload') {
      next.value = step.value && step.value.kind !== 'human' ? step.value : { kind: 'literal', text: '' };
    }
    if (action === 'human') next.value = { kind: 'human', message: step.value?.kind === 'human' ? step.value.message : 'この操作を人が行ってください' };
    if (action === 'press') next.key = step.key || 'Enter';
    if (action === 'navigate') next.url = step.url ?? { kind: 'literal', text: '/' };
    onChange(next);
  }
  const images = detail.evidence.filter((entry) => entry.kind === 'image').sort((a, b) => a.startUs - b.startUs);
  const evidenceSelect = (which: 'before' | 'after', text: string) => <label>{text}
    <select value={step.evidence[which] ?? ''} onChange={(event) => {
      const { [which]: _old, ...rest } = step.evidence;
      patch({ evidence: event.target.value ? { ...rest, [which]: event.target.value } : rest });
    }}>
      <option value="">なし</option>
      {step.evidence[which] && !images.some((entry) => entry.id === step.evidence[which]) && <option value={step.evidence[which]}>{step.evidence[which]}</option>}
      {images.map((entry) => <option key={entry.id} value={entry.id}>{clock(entry.startUs, true)} · {entry.reason}</option>)}
    </select></label>;
  return <div className="step-fields stack">
    <div className="fields">
      <label>操作<select value={step.action} onChange={(event) => changeAction(event.target.value as ActionName)}>
        {stepActions.map((action) => <option key={action} value={action}>{actionLabel[action]}</option>)}</select></label>
      <label>出典の種別<select value={step.source} onChange={(event) => patch({ source: event.target.value as Source })}>
        {stepSources.map((source) => <option key={source}>{source}</option>)}</select></label>
    </div>
    {step.action === 'navigate' && <TextValueEditor label="遷移先" value={step.url ?? { kind: 'literal', text: '' }} paramNames={paramNames}
      onChange={(url) => patch({ url })} placeholder="/orders または https://…" />}
    {targetActions.includes(step.action) && <fieldset className="target-editor">
      <legend>{label} の対象</legend>
      <TargetFields target={step.target ?? {}} onChange={(target) => patch({ target })} />
      {step.target?.within?.length ? <p className="muted">範囲指定: {step.target.within.map(describeCore).join(' › ')}</p> : null}
      {step.target?.frame && <p className="muted">フレーム: {step.target.frame}</p>}
      {step.resolved && <div className="notice"><span>検証で採用した指定: {describeCore(step.resolved)}（コード生成では優先されます）</span>
        <button type="button" className="link" onClick={() => { const { resolved: _resolved, ...rest } = step; onChange(rest); }}>採用を解除</button></div>}
    </fieldset>}
    {step.action === 'press' && <label>キー<input value={step.key ?? ''} pattern="[A-Za-z0-9+_ ]+" maxLength={40} required
      placeholder="Enter、Control+S" onChange={(event) => patch({ key: event.target.value })} /></label>}
    {valueActions.includes(step.action) && <ValueEditor step={step} label={label} paramNames={paramNames} secrets={secrets}
      onChange={(value) => patch({ value })} />}
    <ExpectationList label={label + ' の期待状態'} list={step.expect} paramNames={paramNames} onChange={(expect) => patch({ expect })} />
    <div className="stack">
      <label className="check"><input type="checkbox" checked={!!step.when} onChange={(event) => {
        if (event.target.checked) patch({ when: { kind: 'visible', target: {} } });
        else { const { when: _when, ...rest } = step; onChange(rest); }
      }} />条件を満たすときだけ実行する</label>
      {step.when && <ExpectationEditor label={label + ' の実行条件'} value={step.when} paramNames={paramNames} onChange={(when) => patch({ when })} />}
    </div>
    <label className="check"><input type="checkbox" checked={step.destructive} onChange={(event) => patch({ destructive: event.target.checked })} />
      破壊的な操作（削除・送信・確定など。検証と実行で確認を挟む）</label>
    <label>意図<textarea rows={2} maxLength={500} value={step.intent} onChange={(event) => patch({ intent: event.target.value })} /></label>
    <details><summary>前後の画像と発話の紐付け</summary>
      <div className="fields">{evidenceSelect('before', '前の画像')}{evidenceSelect('after', '後の画像')}</div>
      <SegmentPicker step={step} segments={segments} onChange={(segmentIds) => patch({ segmentIds })} />
    </details>
    <details open={step.knowledgeIds.length > 0 || undefined}><summary>関連する知識 <span className="count">{step.knowledgeIds.length} 件</span></summary>
      {!detail.items.length && <p className="muted">この素材に知識はまだありません。</p>}
      <div className="source-picks">{detail.items.map((entry) => <div className="pick-row" key={entry.id}>
        <label className="check"><input type="checkbox" checked={step.knowledgeIds.includes(entry.id)} onChange={(event) =>
          patch({ knowledgeIds: event.target.checked ? [...new Set([...step.knowledgeIds, entry.id])].slice(0, 10)
            : step.knowledgeIds.filter((id) => id !== entry.id) })} />{entry.draft.body.kind} · {entry.draft.body.title}</label></div>)}</div>
    </details>
  </div>;
}

function SegmentPicker({ step, segments, onChange }: { step: Step; segments: Segment[]; onChange: (ids: string[]) => void }) {
  const [filter, setFilter] = useState('');
  const normalized = filter.normalize('NFKC').toLowerCase();
  const center = step.span?.startUs ?? null;
  const shown = segments.filter((segment) => step.segmentIds.includes(segment.id)
    || (normalized ? segment.text.normalize('NFKC').toLowerCase().includes(normalized)
      : center !== null && segment.endUs >= center - 30e6 && segment.startUs <= center + 30e6)).slice(0, 60);
  return <div className="stack">
    <label>発話を絞り込み<input type="search" value={filter} placeholder="発話の文字で検索（未入力なら前後30秒）" onChange={(event) => setFilter(event.target.value)} /></label>
    <div className="source-picks">{shown.map((segment) => <div className="pick-row" key={segment.id}>
      <label className="check"><input type="checkbox" checked={step.segmentIds.includes(segment.id)} onChange={(event) =>
        onChange(event.target.checked ? [...new Set([...step.segmentIds, segment.id])].slice(0, 20) : step.segmentIds.filter((id) => id !== segment.id))} />
        <span><span className="mono">{clock(segment.startUs)}</span> {segment.text}</span></label></div>)}
      {!shown.length && <p className="muted">該当する発話がありません。</p>}</div>
  </div>;
}

function TargetFields({ target, onChange }: { target: Target; onChange: (target: Target) => void }) {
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

function ValueEditor({ step, label, paramNames, secrets, onChange }: {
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

function ExpectationList({ label, list, paramNames, onChange }: {
  label: string; list: Expectation[]; paramNames: string[]; onChange: (list: Expectation[]) => void;
}) {
  return <fieldset className="expectation-list">
    <legend>{label}</legend>
    {list.map((entry, i) => <div className="expectation-row" key={i}>
      <ExpectationEditor label={label + ' ' + (i + 1)} value={entry} paramNames={paramNames}
        onChange={(next) => onChange(list.map((old, p) => p === i ? next : old))} />
      <button type="button" aria-label={label + ' ' + (i + 1) + ' を削除'} onClick={() => onChange(list.filter((_old, p) => p !== i))}>削除</button>
    </div>)}
    <button type="button" disabled={list.length >= 5} onClick={() => onChange([...list, { kind: 'visible', target: {} }])}>期待状態を追加</button>
  </fieldset>;
}

function ExpectationEditor({ label, value, paramNames, onChange }: {
  label: string; value: Expectation; paramNames: string[]; onChange: (value: Expectation) => void;
}) {
  const needsTarget = value.kind === 'visible' || value.kind === 'hidden' || value.kind === 'text';
  const needsText = value.kind === 'url' || value.kind === 'text' || value.kind === 'title';
  return <div className="stack expectation-editor">
    <label>{label} の種類<select value={value.kind} onChange={(event) => {
      const kind = event.target.value as Expectation['kind'];
      const next: Expectation = { kind };
      if (kind === 'visible' || kind === 'hidden' || kind === 'text') next.target = value.target ?? {};
      if (kind === 'url' || kind === 'text' || kind === 'title') next.text = value.text ?? { kind: 'literal', text: '' };
      onChange(next);
    }}>{expectationKinds.map((kind) => <option key={kind} value={kind}>{expectationLabel[kind]}</option>)}</select></label>
    {needsTarget && <TargetFields target={value.target ?? {}} onChange={(target) => onChange({ ...value, target })} />}
    {needsText && <TextValueEditor label={label + ' の文字'} value={value.text ?? { kind: 'literal', text: '' }} paramNames={paramNames}
      onChange={(text) => onChange({ ...value, text })} />}
  </div>;
}

// ---------------------------------------------------------------------------
// コードのプレビュー

function CodePreview({ edit, item, asset, secrets }: {
  edit: Edit; item: ScenarioItem; asset: Detail['asset']; secrets: SecretInfo[];
}) {
  const body = useDeferredValue(edit.body);
  const result = useMemo(() => {
    try {
      const cleaned = cleanBody(reconcile(body));
      const problems = lintScenario(cleaned, secrets.map((entry) => entry.name));
      const code = generateSpec(cleaned, {
        scenarioId: item.id, revisionId: edit.base, projectId: asset.projectId, sourceName: asset.name,
        secrets: secrets.map(({ name, kind, origins, passwordOnly }) => ({ name, kind, origins, passwordOnly })),
        audience: 'review', generatedAt: item.draft.createdAt,
      });
      return { code, problems, error: null as string | null };
    } catch (error) {
      return { code: '', problems: [] as string[], error: errorText(error) };
    }
  }, [body, secrets, item.id, item.draft.createdAt, edit.base, asset.projectId, asset.name]);
  return <section className="panel code-preview" aria-labelledby="code-heading">
    <div className="panel-heading"><h3 id="code-heading">生成コードのプレビュー</h3>
      <span className="muted">{edit.dirty ? '編集中の内容' : '保存済みの内容'}</span></div>
    {result.error && <p role="alert" className="error-text">プレビューを生成できません: {result.error}</p>}
    {result.problems.length > 0 && <div className="questions" role="status"><h4>確認が必要な点 {result.problems.length} 件</h4>
      <ul aria-label="コード生成の問題点">{result.problems.map((problem, i) => <li key={i}>{problem}</li>)}</ul></div>}
    {!result.error && result.problems.length === 0 && <p className="muted" role="status">コード生成の問題はありません。</p>}
    {result.code && <pre className="code" tabIndex={0} aria-label="生成されたPlaywrightコード"><code>{result.code}</code></pre>}
  </section>;
}

// ---------------------------------------------------------------------------
// 検証

function VerifyPanel({ item, edit, detail, secrets, run, seek, adopt, addQuestion, runKey, onVerified }: {
  item: ScenarioItem; edit: Edit; detail: Detail; secrets: SecretInfo[]; run: Run; seek: (us: number) => void;
  adopt: (stepId: string, target: Target) => void; addQuestion: (text: string) => void; runKey: string; onVerified: () => void;
}) {
  const saved = item.draft.body;
  const params = saved.parameters.filter((entry) => entry.kind === 'param');
  const vaulted = [...new Set([...saved.parameters.filter((entry) => entry.kind === 'sensitive').map((entry) => entry.name), ...saved.secrets])];
  const [values, setValues] = useState<Record<string, string>>({});
  const [headed, setHeaded] = useState(false);
  const [destructive, setDestructive] = useState(false);
  const [busy, setBusy] = useState(false);
  const owner = detail.role === 'owner';
  const verifyJob: Job | undefined = detail.jobs.find((job) => job.scope === 'verify' && job.target?.scenarioId === item.id);
  const running = verifyJob?.state === 'queued' || verifyJob?.state === 'running';
  const runs = useRemote<ScenarioRun[]>(scenarioUrl(item.id) + '/runs', runKey + ':' + (verifyJob ? verifyJob.id + verifyJob.state : ''));
  const stepLabel = (id: string) => {
    const index = saved.steps.findIndex((step) => step.id === id);
    return index < 0 ? id : 'ステップ ' + (index + 1);
  };
  const valueOf = (entry: ScenarioParameter) => values[entry.name] ?? entry.example ?? '';
  return <section className="panel verify-panel" aria-labelledby="verify-heading">
    <div className="panel-heading"><h3 id="verify-heading">検証</h3></div>
    <p className="muted">許可された接続先のテスト環境で、保存済みの版（{item.draftId}）を実行します。</p>
    {edit.dirty && <p role="status" className="notice">未保存の変更があります。保存した版が検証されます。</p>}
    <form className="stack" onSubmit={(event) => {
      event.preventDefault();
      if (busy || running) return;
      const parameters = Object.fromEntries(params.map((entry) => [entry.name, valueOf(entry)]));
      setBusy(true);
      void run(async () => {
        await send<Job>(scenarioUrl(item.id) + '/verify', 'POST', {
          revision: item.draftId, parameters, headed, allowDestructive: owner && destructive,
        });
        onVerified();
      }, '検証ジョブを登録しました。').finally(() => setBusy(false));
    }}>
      {params.length > 0 && <fieldset className="stack"><legend>パラメータ</legend>
        {params.map((entry) => <label key={entry.name}>{entry.name}{entry.description && <small>{entry.description}</small>}
          <input value={valueOf(entry)} maxLength={2000} autoComplete="off"
            onChange={(event) => setValues({ ...values, [entry.name]: event.target.value })} /></label>)}
      </fieldset>}
      {vaulted.length > 0 && <div className="vaulted"><h4>保管庫から入力</h4>
        <ul aria-label="保管庫から入力する項目">{vaulted.map((name) => {
          const info = secrets.find((entry) => entry.name === name);
          return <li key={name}><span className="mono">{name}</span>{' '}
            <span className={'badge ' + (info?.setAt ? 'good' : 'warn')}>{info ? info.setAt ? '設定済み' : '値が未設定' : '未登録'}</span></li>;
        })}</ul>
        <small>値はサーバーが保管庫から読み、画面には出しません。</small></div>}
      <label className="check"><input type="checkbox" checked={headed} onChange={(event) => setHeaded(event.target.checked)} />画面を表示して実行</label>
      <label className="check"><input type="checkbox" checked={owner && destructive} disabled={!owner}
        onChange={(event) => setDestructive(event.target.checked)} />破壊的操作を許可{!owner && <small>（所有者のみ）</small>}</label>
      <div className="tools"><button className="primary" disabled={busy || running}>{running ? '検証を実行中…' : '検証を実行'}</button>
        {verifyJob && <span className={'badge ' + (verifyJob.state === 'succeeded' ? 'good' : verifyJob.state === 'failed' ? 'warn' : '')}>
          {stageLabel[verifyJob.state]}{running ? ' ' + verifyJob.progress + '%' : ''}</span>}</div>
      {verifyJob?.error && <p role="alert" className="error-text">{verifyJob.error}</p>}
    </form>
    <h4 id="runs-heading">検証結果</h4>
    {runs?.error && <p role="alert">{runs.error}</p>}
    {runs?.value?.length === 0 && <p className="muted">検証はまだ実行されていません。</p>}
    <div aria-labelledby="runs-heading" className="run-list">
      {runs?.value?.map((entry, index) => <details key={entry.id} open={index === 0 || undefined} className="run">
        <summary>{dateLabel(entry.createdAt)} · 版 {entry.revisionId} · 成功 {entry.results.filter((r) => r.state === 'passed').length} / {entry.results.length}
          {entry.results.some((r) => r.state === 'failed') && <span className="badge warn">失敗あり</span>}</summary>
        <ol className="run-results">
          {entry.results.map((result) => {
            const step = saved.steps.find((candidate) => candidate.id === result.stepId);
            const adopted = !!result.repair && !!step?.resolved && same(step.resolved, result.repair.target);
            return <li key={result.stepId}><div className="run-row">
              <strong>{stepLabel(result.stepId)}</strong>
              {step?.span && <button type="button" className="time-link" onClick={() => seek(step.span!.startUs)}>{clock(step.span.startUs, true)}</button>}
              <span className={'badge ' + (result.state === 'passed' ? 'good' : result.state === 'failed' ? 'warn' : '')}>{runStateLabel[result.state]}</span>
              {result.beforeMatch !== null && <small>前の一致 {Math.round(result.beforeMatch * 100)}%</small>}
              {result.afterMatch !== null && <small>後の一致 {Math.round(result.afterMatch * 100)}%</small>}
              <small>{(result.elapsedMs / 1000).toFixed(1)} 秒</small></div>
              {result.message && <p className={result.state === 'failed' ? 'error-text' : 'muted'}>{result.message}</p>}
              {result.evidenceId && <a href={evidenceUrl(result.evidenceId)} target="_blank" rel="noreferrer" aria-label={stepLabel(result.stepId) + ' の実行画面（新しいタブで拡大）'}>
                <img className="step-thumb" src={evidenceUrl(result.evidenceId)} alt={stepLabel(result.stepId) + ' の実行画面'} loading="lazy" /></a>}
              {result.repair && <div className="notice"><span>修正候補: {describeCore(result.repair.target)}<br />{result.repair.reason}</span>
                {adopted ? <span className="badge good">採用済み</span>
                  : <button type="button" disabled={edit.dirty || !step} title={edit.dirty ? '先に下書きを保存してください' : undefined}
                    onClick={() => adopt(result.stepId, result.repair!.target)}>修正を採用</button>}</div>}
            </li>;
          })}
        </ol>
        {entry.questions.length > 0 && <div className="questions"><h4>追加質問の候補</h4><ul>{entry.questions.map((question, i) => <li key={i}>{question}
          {!edit.body.questions.includes(question) && <> <button type="button" className="link" onClick={() => addQuestion(question)}>質問に追加</button></>}</li>)}</ul></div>}
      </details>)}
    </div>
  </section>;
}
