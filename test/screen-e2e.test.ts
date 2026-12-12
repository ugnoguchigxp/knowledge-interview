import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Value } from 'typebox/value';
import { generateSpec, lintScenario } from '../src/codegen.js';
import type { Config } from '../src/config.js';
import { scenarioSchema, type ScenarioBody, type Step, type Target } from '../src/contracts.js';
import { inspectMedia } from '../src/media.js';
import { run } from '../src/process.js';
import { Redactor } from '../src/redact.js';
import { detectRoi } from '../src/screen.js';
import { analyzeScreen, type OcrLine } from '../src/steps.js';
import type { Asset } from '../src/store.js';
import { verifyScenario } from '../src/verify.js';
import { temporary, testConfig } from './fixtures.js';
import { DEMO_ORIGIN, DEMO_PASSWORD, serveDemo } from './screen/demo.js';
import { recordDemo, type Snapshot } from './screen/record.js';
import { demoValues, editQuantity } from './screen/scenarios.js';

/** 縮小した濃淡画像。録画のフレームと画面写真の対応づけに使う。 */
async function thumbnail(config: Config, path: string) {
  const { stdout } = await run(config.ffmpeg, ['-v', 'error', '-i', path, '-vf', 'scale=96:54,format=gray', '-f', 'rawvideo', 'pipe:1']);
  return stdout;
}

/**
 * 完全なOCRの代わり。録画時に残した画面写真のうち最も似たものを選び、その時の文字と位置を返す。
 * 文字認識の精度ではなく、区切り・操作推定・裏付け・コード生成・検証のつながりを試す。
 */
async function oracleOcr(config: Config, snapshots: Snapshot[]) {
  const known = await Promise.all(snapshots.map(async (snapshot) => ({ snapshot, thumb: await thumbnail(config, snapshot.file) })));
  return async (paths: string[]): Promise<OcrLine[][]> => Promise.all(paths.map(async (path) => {
    const thumb = await thumbnail(config, path);
    let best = known[0]!;
    let bestError = Infinity;
    for (const candidate of known) {
      let error = 0;
      for (let i = 0; i < thumb.length; i++) error += (thumb[i]! - candidate.thumb[i]!) ** 2;
      if (error < bestError) { bestError = error; best = candidate; }
    }
    return best.snapshot.lines;
  }));
}

const normalize = (text: string | undefined) => (text ?? '').normalize('NFKC').replace(/\s+/g, '');
const targetName = (target: Target | undefined) => normalize(target?.name ?? target?.label ?? target?.text ?? target?.placeholder);

/** 録画から作ったステップを正解に対応づけて指標を出す。対応はスパンの重なりで決める。 */
function score(truth: { stepId: string; startUs: number; endUs: number }[], expected: ScenarioBody, actual: Step[]) {
  const matched: { truth: Step; actual: Step }[] = [];
  const used = new Set<string>();
  for (const item of truth) {
    const want = expected.steps.find((s) => s.id === item.stepId)!;
    const hit = actual.find((s) => !used.has(s.id) && s.span
      && s.span.startUs <= item.endUs + 500_000 && s.span.endUs >= item.startUs - 500_000);
    if (hit) { used.add(hit.id); matched.push({ truth: want, actual: hit }); }
  }
  const precision = actual.length ? used.size / actual.length : 0;
  const recall = truth.length ? matched.length / truth.length : 0;
  const f1 = precision + recall ? 2 * precision * recall / (precision + recall) : 0;
  const action = matched.filter((m) => m.truth.action === m.actual.action).length / Math.max(1, matched.length);
  const named = matched.filter((m) => targetName(m.truth.target));
  const target = named.filter((m) => {
    const want = targetName(m.truth.target);
    const got = targetName(m.actual.target);
    return got.length > 0 && (got.includes(want) || want.includes(got));
  }).length / Math.max(1, named.length);
  return { precision, recall, f1, action, target, matched };
}

test('screen recording → scenario → code → verification against the demo app', { timeout: 300_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const expected = editQuantity();
  const recording = await recordDemo({ config, dir: temp.path, body: expected, name: 'edit', snapshots: true });
  const info = await inspectMedia(config, recording.video);
  const settings = { roi: await detectRoi(config, recording.video, info) };
  const directory = join(temp.path, 'asset');
  await mkdir(directory);
  const asset = { id: randomUUID(), projectId: 'p', name: '数量変更.mp4', path: 'original.mp4', sha256: '', size: 0, info, prepared: null,
    transcriptId: null, groups: [], createdAt: '', deleted: false, capture: 'screen', screen: settings } as unknown as Asset;
  const redactor = new Redactor([{ name: 'SALES_PASSWORD', value: DEMO_PASSWORD }]);
  const notices: string[] = [];
  const { evidence, body } = await analyzeScreen({
    config, asset, settings, original: recording.video, segments: [], mode: 'Fast', directory, prefix: 'e2e',
    signal: new AbortController().signal, notices, redactor, secretNames: ['SALES_PASSWORD'], existing: [],
    authorize: () => { throw new Error('外部送信は許可されていません'); }, ocr: await oracleOcr(config, recording.snapshots),
  });
  assert.equal(Value.Check(scenarioSchema, body), true, JSON.stringify([...Value.Errors(scenarioSchema, body)].slice(0, 3)));

  // 秘密の値は、シナリオ・通知・証拠画像のどこにも出ない
  assert.deepEqual(redactor.contains(JSON.stringify(body)), []);
  assert.deepEqual(redactor.contains(notices.join('\n')), []);
  for (const entry of evidence) assert.deepEqual(redactor.contains(await readFile(join(directory, entry.path))), [], entry.path);

  const metrics = score(recording.truth, expected, body.steps);
  t.diagnostic('steps: ' + body.steps.map((s) => s.action + ':' + (targetName(s.target) || '-') + ':' + s.source).join(' | '));
  t.diagnostic(`segmentation P=${metrics.precision.toFixed(2)} R=${metrics.recall.toFixed(2)} F1=${metrics.f1.toFixed(2)}`
    + ` action=${metrics.action.toFixed(2)} target=${metrics.target.toFixed(2)}`);
  t.diagnostic('notices: ' + notices.join(' / '));
  assert.ok(metrics.f1 >= 0.8, 'segmentation F1 ' + metrics.f1);
  assert.ok(metrics.action >= 0.8, 'action accuracy ' + metrics.action);
  assert.ok(metrics.target >= 0.7, 'target accuracy ' + metrics.target);

  const password = body.steps.find((s) => s.action === 'fill' && s.value?.kind === 'secret');
  assert.ok(password, 'the password entry becomes a secret reference');
  assert.equal(password.value?.kind === 'secret' && password.value.name, 'SALES_PASSWORD');

  // レビューで人が直す最小限: 開くURLと接続先。それ以外は録画から作ったまま検証する。
  const reviewed: ScenarioBody = {
    ...body,
    baseUrl: { kind: 'literal', text: DEMO_ORIGIN }, origins: [DEMO_ORIGIN],
    parameters: body.parameters.filter((p) => p.name !== 'BASE_URL'),
    steps: [
      { id: 'open', action: 'navigate', url: { kind: 'literal', text: '/login.html' }, expect: [], intent: 'ログイン画面を開く', source: '推定',
        span: null, segmentIds: [], evidence: {}, destructive: false, knowledgeIds: [] },
      ...body.steps.filter((s, i) => !(i === 0 && (s.action === 'wait' || s.action === 'navigate'))),
    ],
  };
  const problems = lintScenario(reviewed, ['SALES_PASSWORD']);
  t.diagnostic('lint: ' + problems.join(' / '));
  const spec = generateSpec(reviewed, {
    scenarioId: 's', revisionId: 'r', projectId: 'p', sourceName: asset.name, audience: 'review', generatedAt: '2026-12-12T00:00:00Z',
    secrets: [{ name: 'SALES_PASSWORD', kind: 'secret', origins: [DEMO_ORIGIN], passwordOnly: true }],
  });
  assert.ok(!spec.includes(DEMO_PASSWORD));
  assert.match(spec, /fillSecret\(/);

  const output = await verifyScenario({
    config, body: reviewed, parameters: Object.fromEntries(reviewed.parameters.filter((p) => p.kind === 'param').map((p) => [p.name, demoValues[p.name] ?? p.example ?? ''])),
    secretPolicies: { SALES_PASSWORD: { origins: [DEMO_ORIGIN], passwordOnly: true } },
    resolveSecret: async (name) => name === 'SALES_PASSWORD' ? DEMO_PASSWORD : null,
    allowedOrigins: [DEMO_ORIGIN], headed: false, allowDestructive: false, redactor, recording: {},
    outputDir: join(temp.path, 'verify'), signal: new AbortController().signal, prepare: (context) => serveDemo(context),
  });
  const states = output.results.map((r) => r.state);
  t.diagnostic('verify: ' + output.results.map((r) => r.stepId + '=' + r.state + (r.message ? '(' + r.message + ')' : '')).join(' | '));
  assert.deepEqual(redactor.contains(JSON.stringify(output)), []);
  const passed = states.filter((s) => s === 'passed').length;
  t.diagnostic(`replay without repair: ${passed}/${states.length}`);
  assert.ok(!states.includes('failed'), 'every step replays against the demo app');
});

test('the ground-truth scenarios replay against the demo app through verifyScenario', { timeout: 120_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const body = editQuantity();
  const redactor = new Redactor([{ name: 'SALES_PASSWORD', value: DEMO_PASSWORD }]);
  const output = await verifyScenario({
    config, body, parameters: { SALES_USER: demoValues.SALES_USER! },
    secretPolicies: { SALES_PASSWORD: { origins: [DEMO_ORIGIN], passwordOnly: true } },
    resolveSecret: async () => DEMO_PASSWORD, allowedOrigins: [DEMO_ORIGIN], headed: false, allowDestructive: false, redactor, recording: {},
    outputDir: join(temp.path, 'verify'), signal: new AbortController().signal, prepare: (context) => serveDemo(context),
  });
  assert.deepEqual(output.results.map((r) => r.state), body.steps.map(() => 'passed'), JSON.stringify(output.results.map((r) => r.message)));
  assert.deepEqual(redactor.contains(JSON.stringify(output)), []);
});
