import assert from 'node:assert/strict';
import test from 'node:test';
import type { Config } from '../src/config.js';
import type { Keyframe } from '../src/contracts.js';
import { keyframeObservations, ocrChunkSize, ocrPrefix, ocrTimeoutMs, readKeyframes, visionBatchSize, visionTimeoutMs } from '../src/keyframe-reading.js';
import { Redactor } from '../src/redact.js';

const config = { python: '/py', ocrModel: 'ocr-m', visionModel: 'vlm-m' } as unknown as Config;
const images = (n: number) => Array.from({ length: n }, (_, i) => ({ evidenceId: 'e' + i, path: '/p/' + i + '.jpg', timeUs: i * 1000 }));
const none = new Redactor([]);
type Call = { task: string; model: string; input: { paths: string[]; requests: { path: string; query: string }[] }; timeoutMs: number };
const base = () => ({ ocr: true, vision: true, redactor: none, signal: new AbortController().signal, notices: [] as string[] });

function stub(calls: Call[], reply?: (call: Call) => unknown) {
  return async (task: string, model: string, input: object, timeoutMs: number) => {
    const call = { task, model, input: input as Call['input'], timeoutMs };
    calls.push(call);
    if (reply) return reply(call);
    return task === 'ocr'
      ? (input as { paths: string[] }).paths.map((p) => ['文字', p])
      : (input as { requests: { path: string }[] }).requests.map((r) => '説明 ' + r.path);
  };
}

test('OCRは20枚ずつ、VLMは10枚ずつ呼び出し、結果を証拠IDに結び付ける', async () => {
  const calls: Call[] = [];
  const out = await readKeyframes(config, images(45), { ...base(), run: stub(calls) });
  const ocr = calls.filter((c) => c.task === 'ocr');
  const vision = calls.filter((c) => c.task === 'vision');
  assert.deepEqual(ocr.map((c) => c.input.paths.length), [20, 20, 5]);
  assert.deepEqual(vision.map((c) => c.input.requests.length), [10, 10, 10, 10, 5]);
  assert.equal(ocrChunkSize, 20);
  assert.equal(visionBatchSize, 10);
  assert.equal(ocr[0].model, 'ocr-m');
  assert.equal(vision[0].model, 'vlm-m');
  assert.equal(out.size, 45);
  assert.deepEqual(out.get('e44'), { ocr: '文字 /p/44.jpg', description: '説明 /p/44.jpg' });
});

test('打ち切り時間は枚数に応じて増え、localModelの12分を超えない', async () => {
  assert.equal(visionTimeoutMs(10), 390_000);
  assert.ok(visionTimeoutMs(10) > visionTimeoutMs(5));
  assert.equal(visionTimeoutMs(1000), 12 * 60_000);
  assert.equal(ocrTimeoutMs(20), 320_000);
  assert.ok(ocrTimeoutMs(1000) <= 12 * 60_000);
  const calls: Call[] = [];
  await readKeyframes(config, images(12), { ...base(), run: stub(calls) });
  const vision = calls.filter((c) => c.task === 'vision');
  assert.deepEqual(vision.map((c) => c.timeoutMs), [visionTimeoutMs(10), visionTimeoutMs(2)]);
  assert.equal(calls.find((c) => c.task === 'ocr')!.timeoutMs, ocrTimeoutMs(12));
});

test('設定やフラグがなければ呼び出さない', async () => {
  const calls: Call[] = [];
  await readKeyframes(config, images(3), { ...base(), ocr: false, run: stub(calls) });
  assert.deepEqual([...new Set(calls.map((c) => c.task))], ['vision']);
  calls.length = 0;
  await readKeyframes({ ...config, python: undefined } as unknown as Config, images(3), { ...base(), run: stub(calls) });
  await readKeyframes({ ...config, ocrModel: undefined, visionModel: undefined } as unknown as Config, images(3), { ...base(), run: stub(calls) });
  assert.equal(calls.length, 0);
});

test('質問の既定と指定', async () => {
  const calls: Call[] = [];
  await readKeyframes(config, images(2), { ...base(), ocr: false, run: stub(calls) });
  assert.match(calls[0].input.requests[0].query, /画面上の文字/);
  calls.length = 0;
  await readKeyframes(config, images(2), { ...base(), ocr: false, run: stub(calls),
    query: (image) => image.evidenceId + '@' + image.timeUs });
  assert.deepEqual(calls[0].input.requests.map((r: { query: string }) => r.query), ['e0@0', 'e1@1000']);
});

test('応答は伏字を通し、これまでと同じ長さに切り詰める', async () => {
  const redactor = new Redactor([{ name: '鍵', value: 'SECRET-123' }]);
  const calls: Call[] = [];
  const out = await readKeyframes(config, images(1), { ...base(), redactor, run: stub(calls, (call) =>
    call.task === 'ocr' ? [['値は', 'SECRET-123', 'x'.repeat(600)]] : ['SECRET-123 ' + 'y'.repeat(700)]) });
  const value = out.get('e0')!;
  assert.ok(!value.ocr!.includes('SECRET-123'));
  assert.ok(value.ocr!.includes('［伏字:鍵］'));
  assert.equal([...value.ocr!].length, 500);
  assert.ok(!value.description!.includes('SECRET-123'));
  assert.equal([...value.description!].length, 650);
});

test('伏字は切り詰めの前に通す（境界をまたぐ秘密情報の断片を残さない）', async () => {
  const redactor = new Redactor([{ name: '鍵', value: 'SECRET-123' }]);
  const text = 'a'.repeat(495) + 'SECRET-123';
  const out = await readKeyframes(config, images(1), { ...base(), vision: false, redactor, run: stub([], () => [[text]]) });
  assert.ok(!out.get('e0')!.ocr!.includes('SECRET'));
});

test('応答の形が違う塊は通知にして捨て、不正な要素だけを読み飛ばす', async () => {
  const notices: string[] = [];
  const out = await readKeyframes(config, images(3), { ...base(), notices, run: stub([], (call) =>
    call.task === 'ocr' ? { not: 'array' } : ['説明', 42, '  ']) });
  assert.equal(notices.length, 1);
  assert.match(notices[0], /文字の読み取り/);
  assert.deepEqual([...out], [['e0', { description: '説明' }]]);
  const short = await readKeyframes(config, images(3), { ...base(), vision: false, notices, run: stub([], () => [['a']]) });
  assert.equal(short.size, 0);
  assert.equal(notices.length, 2);
});

test('OCRの要素の形が混ざっていても、文字列だけを使う。文字のない画像は空文字で記録する', async () => {
  const out = await readKeyframes(config, images(3), { ...base(), vision: false,
    run: stub([], () => [['a', 7, 'b'], 'x', []]) });
  // 'x' は配列でないので読めなかった扱い（記録しない）。[] は読めたが文字がない（空文字、再解析で読み直さない）。
  assert.deepEqual([...out], [['e0', { ocr: 'a b' }], ['e2', { ocr: '' }]]);
});

test('ある塊が失敗しても通知して残りを続ける', async () => {
  const notices: string[] = [];
  let visionCalls = 0;
  const out = await readKeyframes(config, images(25), { ...base(), notices, run: async (task, _model, input) => {
    if (task === 'ocr') throw new Error('OCRが落ちました');
    if (++visionCalls === 2) throw new Error('メモリ不足');
    return (input as { requests: unknown[] }).requests.map(() => '説明');
  } });
  assert.equal(notices.length, 3);
  assert.match(notices[0], /画面内文字の読み取り（1回目）/);
  assert.match(notices[0], /OCRが落ちました/);
  assert.match(notices[2], /画像の確認（2回目）.*メモリ不足/);
  assert.ok(out.get('e0')!.description);
  assert.equal(out.get('e10'), undefined);
  assert.ok(out.get('e20')!.description);
});

test('中断は握りつぶさず伝える', async () => {
  const controller = new AbortController();
  const notices: string[] = [];
  let calls = 0;
  await assert.rejects(readKeyframes(config, images(40), { ...base(), signal: controller.signal, notices,
    run: async () => { calls++; controller.abort(); throw new Error('killed'); } }), { name: 'AbortError' });
  assert.equal(calls, 1);
  assert.deepEqual(notices, []);
  // 開始前に中断済みなら呼び出さない。
  await assert.rejects(readKeyframes(config, images(1), { ...base(), signal: controller.signal, run: async () => { calls++; return []; } }));
  assert.equal(calls, 1);
});

test('keyframeObservations は保存済みのOCRと説明を時刻付きの観測にする', () => {
  const frame = (over: Partial<Keyframe>): Keyframe => ({ evidenceId: 'e', pts: '1', timeUs: 5, appearances: [], cause: 'change' as Keyframe['cause'], textness: 0, ...over });
  assert.deepEqual(keyframeObservations([
    frame({ evidenceId: 'a', timeUs: 10, ocr: '点検', description: '制御盤' }),
    frame({ evidenceId: 'b', timeUs: 20 }),
    frame({ evidenceId: 'c', timeUs: 30, description: '警告灯' }),
  ]), [
    { segmentId: null, evidenceId: 'a', timeUs: 10, text: ocrPrefix + '点検' },
    { segmentId: null, evidenceId: 'a', timeUs: 10, text: '制御盤' },
    { segmentId: null, evidenceId: 'c', timeUs: 30, text: '警告灯' },
  ]);
});
