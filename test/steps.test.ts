import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Value } from 'typebox/value';
import type { Config } from '../src/config.js';
import { scenarioSchema, type Step } from '../src/contracts.js';
import { containedPath, inspectMedia } from '../src/media.js';
import { run } from '../src/process.js';
import { Redactor } from '../src/redact.js';
import { detectRoi } from '../src/screen.js';
import type { Asset, StoredEvidence } from '../src/store.js';
import { analyzeScreen, groundStep, parseModelStep, type OcrLine, type ScreenAnalysisInput } from '../src/steps.js';
import { makeScreenVideo } from './screen-fixtures/synthetic.js';
import { temporary, testConfig } from './fixtures.js';

const line = (text: string, x: number, y: number, w: number, h: number): OcrLine => ({ text, box: [x, y, w, h], score: 0.95 });
const step = (overrides: Partial<Step>): Step => ({
  id: 'st-001', action: 'click', expect: [], intent: '', source: '映像', span: null, segmentIds: [], evidence: {},
  destructive: false, knowledgeIds: [], ...overrides,
});
const before = [line('ユーザー ID', 0.1, 0.2, 0.1, 0.03), line('保存', 0.1, 0.5, 0.05, 0.03), line('注文を削除', 0.1, 0.6, 0.1, 0.03)];
const after = [line('保存しました', 0.3, 0.1, 0.2, 0.04), line('user01', 0.3, 0.2, 0.1, 0.03)];

test('groundStep: target, fill value and expectations must appear in the OCR of the recording', () => {
  const ok = groundStep(step({
    action: 'click', target: { role: 'button', name: '保 存' },
    expect: [{ kind: 'visible', target: { text: '保存しました' } }, { kind: 'text', text: { kind: 'literal', text: '保存 しました' } }],
  }), before, after, []);
  assert.equal(ok.source, '映像');
  assert.equal(ok.note, undefined);

  const bad = groundStep(step({
    target: { name: 'ログイン' }, expect: [{ kind: 'visible', target: { text: '完了' } }],
  }), before, after, []);
  assert.equal(bad.source, '未確認');
  assert.match(bad.note!, /ログイン/);
  assert.match(bad.note!, /完了/);

  const fill = (value: Step['value']) => groundStep(step({ action: 'fill', target: { label: 'ユーザーID' }, value }), before, after, []);
  assert.equal(fill({ kind: 'literal', text: 'user01' }).source, '映像');
  assert.equal(fill({ kind: 'literal', text: 'user99' }).source, '未確認');
  for (const value of [{ kind: 'secret', name: 'PASSWORD' }, { kind: 'param', name: 'USER' }, { kind: 'human', message: '入力' }] as const) {
    assert.equal(fill(value).source, '映像', value.kind);
  }
});

test('groundStep: navigate URL must be in origins, unreadable screens leave claims unconfirmed, destructive words are flagged', () => {
  const navigate = (url: string, origins: string[]) => groundStep(step({ action: 'navigate', url: { kind: 'literal', text: url } }), [], [], origins);
  assert.equal(navigate('https://app.example.com/login', ['https://app.example.com']).source, '映像');
  assert.equal(navigate('/login', []).source, '映像');
  assert.equal(navigate('https://evil.example.net/x', ['https://app.example.com']).source, '未確認');

  assert.equal(groundStep(step({ target: { text: '保存' } }), [], [], []).source, '未確認');
  assert.equal(groundStep(step({ target: { box: [0.1, 0.1, 0.1, 0.1] } }), [], [], []).source, '映像');

  assert.equal(groundStep(step({ target: { role: 'button', name: '注文を削除' } }), before, after, []).destructive, true);
  assert.equal(groundStep(step({ action: 'click', target: { text: 'Submit' }, source: '推定' }), [line('Submit', 0, 0, 0.1, 0.1)], [], []).destructive, true);
  assert.equal(groundStep(step({ action: 'fill', target: { label: '削除する件名' }, value: { kind: 'literal', text: 'a' } }), before, after, []).destructive, false);
  assert.equal(groundStep(step({ target: { name: '保存' } }), before, after, []).destructive, false);
  assert.equal(groundStep(step({ destructive: true, target: { name: '保存' } }), before, after, []).destructive, true);
});

async function meanLuma(config: Config, path: string, x: number, y: number, width: number, height: number) {
  const { stdout } = await run(config.ffmpeg, ['-v', 'error', '-i', path, '-vf', `crop=${width}:${height}:${x}:${y},format=gray`, '-f', 'rawvideo', 'pipe:1']);
  return stdout.reduce((sum, value) => sum + value, 0) / stdout.length;
}

async function setup(t: test.TestContext, overrides: (path: string) => NodeJS.ProcessEnv = () => ({})) {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path, overrides(temp.path));
  const video = await makeScreenVideo(config, temp.path);
  const info = await inspectMedia(config, video);
  const settings = { roi: await detectRoi(config, video, info) };
  const directory = join(temp.path, 'asset');
  await mkdir(directory);
  const asset = { id: randomUUID(), projectId: 'p', name: '受注登録.mp4', path: 'original.mp4', sha256: '', size: 0, info, prepared: null,
    transcriptId: null, groups: [], createdAt: '', deleted: false } as unknown as Asset;
  const notices: string[] = [];
  const input: ScreenAnalysisInput = {
    config, asset, settings, original: video, segments: [
      { id: 'seg-1', startUs: 1_000_000, endUs: 3_500_000, text: '保存ボタンを押します。' },
      { id: 'seg-9', startUs: 11_000_000, endUs: 11_900_000, text: '以上です。' },
    ], mode: 'Fast', directory, prefix: 'p1', signal: new AbortController().signal, notices, redactor: new Redactor([]),
    secretNames: [], existing: [], authorize: () => { throw new Error('外部送信は許可されていません'); },
  };
  return { config, directory, input, notices, root: temp.path };
}

// 作成した動画の共有範囲(80,40,1120x640)に対する0〜1の位置
const rel = (x: number, y: number, w: number, h: number): [number, number, number, number] => [(x - 80) / 1120, (y - 40) / 640, w / 1120, h / 640];

test('analyzeScreen without models builds a valid scenario draft with existing evidence files', { timeout: 180_000 }, async (t) => {
  const { directory, input, notices } = await setup(t);
  const { evidence, body } = await analyzeScreen(input);
  assert.equal(Value.Check(scenarioSchema, body), true, JSON.stringify([...Value.Errors(scenarioSchema, body)].slice(0, 3)));
  assert.equal(body.title, '受注登録.mp4 の操作');
  assert.deepEqual(body.baseUrl, { kind: 'param', name: 'BASE_URL' });
  assert.deepEqual(body.parameters.map((p) => p.name), ['BASE_URL']);
  assert.ok(body.questions.includes('接続先（origins）を設定してください。'));
  assert.deepEqual(body.steps.map((s) => s.id), ['st-001', 'st-002']);
  assert.ok(notices.some((n) => n.includes('文字の読み取りモデルが未設定')));
  assert.equal(evidence.length, 4);
  for (const entry of evidence) {
    assert.equal(entry.kind, 'image');
    assert.ok(entry.pts && entry.timeBase && entry.streamIndex === 0);
    assert.ok((await stat(containedPath(directory, entry.path))).size > 1000, entry.path);
  }
  assert.deepEqual(evidence.map((e) => e.reason), ['操作前の画面', '操作後の画面', '操作前の画面', '操作後の画面']);
  const [click, fill] = body.steps;
  assert.equal(click.action, 'click');
  assert.equal(click.source, '未確認');
  assert.deepEqual(click.segmentIds, ['seg-1']);
  assert.equal(click.intent, '保存ボタンを押します。');
  assert.ok(click.span && Math.abs(click.span.startUs - 4_000_000) <= 500_000);
  assert.equal(click.evidence.before, evidence[0].id);
  assert.equal(click.evidence.after, evidence[1].id);
  assert.equal(fill.action, 'fill');
  assert.equal(fill.value?.kind, 'human');
  assert.equal(fill.source, '未確認');
  assert.ok(evidence.every((entry) => entry.startUs <= fill.span!.endUs + 1_000_000));
});

test('analyzeScreen infers click, fill and expectation from injected OCR, grounds them, and reuses evidence', { timeout: 180_000 }, async (t) => {
  const { config, directory, input } = await setup(t);
  const key = 'sk-live-ABCDEF1234';
  const ocr = async (paths: string[]): Promise<OcrLine[][]> => paths.map((path) => [
    line(key, ...rel(102, 53, 224, 20)),
    line('Save', ...rel(200, 120, 160, 48)),
    line('Name', ...rel(200, 470, 80, 10)),
    line('https://app.example.com/orders', ...rel(700, 42, 300, 20)),
    line('http://docs.example.net/help', ...rel(300, 600, 300, 20)),
    ...(path.includes('001-after') ? [line('Saved', ...rel(530, 180, 220, 14))] : []),
    ...(path.includes('002-after') ? [line('Hello', ...rel(210, 512, 90, 16))] : []),
  ]);
  const redactor = new Redactor([{ name: 'API_KEY', value: key }]);
  const first = await analyzeScreen({ ...input, ocr, redactor });
  const body = first.body;
  assert.equal(Value.Check(scenarioSchema, body), true);
  assert.equal(JSON.stringify(body).includes(key), false);
  assert.deepEqual(body.origins, ['https://app.example.com']);
  assert.equal(body.parameters[0].example, 'https://app.example.com');
  assert.equal(body.questions.some((q) => q.includes('origins')), false);
  const [click, fill] = body.steps;
  assert.equal(click.action, 'click');
  assert.deepEqual(click.target && { role: click.target.role, name: click.target.name }, { role: 'button', name: 'Save' });
  assert.equal(click.source, '推定');
  assert.deepEqual(click.expect, [{ kind: 'visible', target: { text: 'Saved' } }]);
  assert.equal(fill.action, 'fill');
  assert.equal(fill.target?.label, 'Name');
  assert.deepEqual(fill.value, { kind: 'literal', text: 'Hello' });
  assert.equal(fill.source, '推定');
  assert.equal(body.secrets.length, 0);

  // 登録済みの値を描いた領域は、保存した画像で塗りつぶされている
  assert.equal(first.evidence.length, 4);
  for (const entry of first.evidence) {
    const path = containedPath(directory, entry.path);
    assert.ok(await meanLuma(config, path, 25, 15, 200, 15) < 8, 'painted ' + entry.path);
    assert.ok(await meanLuma(config, path, 400, 300, 200, 100) > 200, 'rest untouched ' + entry.path);
  }

  // 塗りつぶし済みの画像からは値が読めない。塗るものがなければ、再解析で画像を使い回す
  const painted = async (paths: string[]) => (await ocr(paths)).map((lines) => lines.filter((entry) => entry.text !== key));
  const second = await analyzeScreen({ ...input, ocr: painted, redactor, existing: first.evidence as StoredEvidence[] });
  assert.equal(second.evidence.length, 0);
  assert.deepEqual(second.body.steps.map((s) => s.evidence), body.steps.map((s) => s.evidence));
  // 以前の画像に値が読める（秘密情報を後から登録した等）なら、使い回さずに塗り直す
  const repainted = await analyzeScreen({ ...input, ocr, redactor, prefix: 'p2', existing: first.evidence as StoredEvidence[] });
  assert.equal(repainted.evidence.length, 4);
});

test('analyzeScreen treats masked or password-labelled input as a secret and never stores or reads its value', { timeout: 180_000 }, async (t) => {
  const { config, directory, input } = await setup(t);
  const ocr = async (paths: string[]): Promise<OcrLine[][]> => paths.map((path) => [
    line('Save', ...rel(200, 120, 160, 48)),
    line('パスワード', ...rel(200, 470, 80, 10)),
    ...(path.includes('002-after') ? [line('●●●●●', ...rel(210, 512, 90, 16))] : []),
  ]);
  const { evidence, body } = await analyzeScreen({ ...input, ocr });
  const fill = body.steps.find((s) => s.action === 'fill')!;
  assert.deepEqual(fill.value, { kind: 'secret', name: 'PASSWORD' });
  assert.equal(fill.target?.label, 'パスワード');
  assert.deepEqual(body.secrets, ['PASSWORD']);
  assert.ok(body.questions.some((q) => q.includes('録画で値を読み取れない入力があります')));
  assert.equal(Value.Check(scenarioSchema, body), true);
  const after = evidence.find((e) => e.path.includes('002-after'))!;
  assert.ok(await meanLuma(config, containedPath(directory, after.path), 130, 472, 90, 16) < 8);

  const registered = await analyzeScreen({ ...input, ocr, secretNames: ['LOGIN_PASSWORD'], prefix: 'p2' });
  assert.deepEqual(registered.body.steps.find((s) => s.action === 'fill')!.value, { kind: 'secret', name: 'LOGIN_PASSWORD' });
});

test('analyzeScreen does not store screen images when registered secrets cannot be located', { timeout: 180_000 }, async (t) => {
  const { input, notices } = await setup(t);
  const { evidence, body } = await analyzeScreen({ ...input, redactor: new Redactor([{ name: 'API_KEY', value: 'sk-live-ABCDEF1234' }]) });
  assert.equal(evidence.length, 0);
  assert.ok(body.steps.every((s) => s.evidence.before === undefined && s.evidence.after === undefined));
  assert.ok(notices.some((n) => n.includes('画面画像を保存せず')));
  assert.equal(Value.Check(scenarioSchema, body), true);
});

test('parseModelStep accepts only output that fits pieces of stepSchema', () => {
  const redactor = new Redactor([{ name: 'API_KEY', value: 'sk-live-ABCDEF1234' }]);
  const good = { action: 'fill', target: { label: 'Name', role: null, name: null }, value: 'Hello', expect: [{ kind: 'visible', text: 'Saved' }, { kind: 'url', text: '/done' }], intent: '名前を入力' };
  assert.deepEqual(parseModelStep(good, redactor), {
    action: 'fill', target: { label: 'Name' }, value: { kind: 'literal', text: 'Hello' },
    expect: [{ kind: 'visible', target: { text: 'Saved' } }, { kind: 'url', text: { kind: 'literal', text: '/done' } }], intent: '名前を入力',
  });
  assert.deepEqual(parseModelStep({ ...good, value: 'sk-live-ABCDEF1234' }, redactor)?.value, { kind: 'secret', name: 'API_KEY' });
  for (const bad of [
    null, 'click', { ...good, action: 'navigate' }, { ...good, action: 'drop-table' }, { ...good, extra: 1 },
    { ...good, target: { label: 'Name', css: '#x' } }, { ...good, value: null }, { ...good, expect: [{ kind: 'visible' }] },
    { ...good, expect: [{ kind: 'bogus', text: 'x' }] }, { ...good, intent: 'x'.repeat(501) }, { ...good, action: 'click', value: 'x' },
    { ...good, action: 'click', target: undefined, value: null }, { ...good, action: 'press', value: null },
  ]) assert.equal(parseModelStep(bad, redactor), null, JSON.stringify(bad));
  assert.equal(parseModelStep({ action: 'press', target: { role: 'textbox' }, key: 'Control+S', value: null, expect: [], intent: '' }, redactor)?.key, 'Control+S');
});

test('analyzeScreen uses a model result when it validates and falls back to rules when it does not', { timeout: 180_000 }, async (t) => {
  const key = 'sk-live-ABCDEF1234';
  const { input, notices, root } = await setup(t, (path) => ({ KI_MODEL_PYTHON: join(path, 'fake-python.sh'), KI_VISION_MODEL: 'fake-model' }));
  const script = join(root, 'fake-python.sh');
  const answer = [{ action: 'click', target: { role: 'button', name: 'Save', label: null }, value: null,
    expect: [{ kind: 'visible', text: 'Saved' }], intent: '保存する' }, { action: 'fill', unknown: true }];
  await writeFile(script, '#!/bin/sh\ncat > "$(dirname "$0")/request.json"\necho \'KI_JSON ' + JSON.stringify(answer) + '\'\n');
  await chmod(script, 0o755);
  const ocr = async (paths: string[]): Promise<OcrLine[][]> => paths.map((path) => [
    line(key, ...rel(102, 53, 224, 20)), line('Save', ...rel(200, 120, 160, 48)), line('Name', ...rel(200, 470, 80, 10)),
    ...(path.includes('001-after') ? [line('Saved', ...rel(530, 180, 220, 14))] : []),
    ...(path.includes('002-after') ? [line('Hello', ...rel(210, 512, 90, 16))] : []),
  ]);
  const { body, evidence } = await analyzeScreen({ ...input, mode: 'Balanced', ocr, redactor: new Redactor([{ name: 'API_KEY', value: key }]) });
  const [click, fill] = body.steps;
  assert.equal(click.source, '映像');
  assert.deepEqual(click.target?.role, 'button');
  assert.equal(click.intent, '保存する');
  assert.deepEqual(click.expect, [{ kind: 'visible', target: { text: 'Saved' } }]);
  assert.equal(fill.source, '推定');
  assert.deepEqual(fill.value, { kind: 'literal', text: 'Hello' });
  assert.ok(notices.some((n) => n.includes('1 件の手順は、規則で推定')));
  assert.equal(Value.Check(scenarioSchema, body), true);
  const request = await readFile(join(root, 'request.json'), 'utf8');
  assert.equal(request.includes(key), false);
  assert.equal(JSON.parse(request).requests.length, 2);
  assert.equal(evidence.length, 4);
  assert.deepEqual(await Promise.all(evidence.map((entry) => stat(containedPath(input.directory, entry.path)).then(() => true))), [true, true, true, true]);
  assert.equal(await stat(containedPath(input.directory, 'p1-step-001-before.model.png')).catch(() => null), null);
});

test('analyzeScreen reads a click into a search box followed by typing as fill, even when a suggestion list opens', { timeout: 180_000 }, async (t) => {
  const { input } = await setup(t);
  // 1件目の遷移（約4秒、クリック位置 267,147）: クリックした行の placeholder「検索」が消え、入力した文字（左に虫眼鏡を「Q」と読む）が現れる
  const ocr = async (paths: string[]): Promise<OcrLine[][]> => paths.map((path) => [
    line('ホーム', ...rel(100, 300, 60, 16)), line('設定', ...rel(100, 340, 60, 16)),
    line('ヘルプ', ...rel(100, 380, 60, 16)), line('ログイン', ...rel(900, 140, 80, 16)),
    ...(path.includes('001-before') ? [line('検索', ...rel(230, 140, 40, 16))] : []),
    ...(path.includes('001-after') || path.includes('002') ? [line('Q Playwright', ...rel(210, 140, 120, 16)), line('playwright tutorial', ...rel(230, 190, 200, 16))] : []),
  ]);
  const { body } = await analyzeScreen({ ...input, ocr });
  const fill = body.steps[0]!;
  assert.equal(fill.action, 'fill', JSON.stringify(body.steps));
  assert.equal(fill.target?.placeholder, '検索');
  assert.deepEqual(fill.value, { kind: 'literal', text: 'Playwright' });

  // 押したボタンの文字の読み違い（「検索」→「検褱」）は入力ではない
  const misread = async (paths: string[]): Promise<OcrLine[][]> => paths.map((path) => [
    line('ホーム', ...rel(100, 300, 60, 16)), line('設定', ...rel(100, 340, 60, 16)), line('ヘルプ', ...rel(100, 380, 60, 16)),
    line(path.includes('001-after') ? '検褱' : '検索', ...rel(250, 140, 40, 16)),
  ]);
  const second = await analyzeScreen({ ...input, ocr: misread, prefix: 'p2' });
  assert.equal(second.body.steps[0]!.action, 'click', JSON.stringify(second.body.steps));
  assert.equal(second.body.steps[0]!.target?.name, '検索');
});
