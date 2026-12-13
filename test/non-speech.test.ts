import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { Segment } from '../src/contracts.js';
import { generateKnowledge, quotedKnowledge, speechText, transcribe } from '../src/providers.js';
import { temporary, testConfig } from './fixtures.js';

test('speechText removes subtitle markers such as [音楽], (拍手) and ♪', () => {
  assert.equal(speechText('[音楽]'), '');
  assert.equal(speechText('(♪エンディング)'), '');
  assert.equal(speechText('［拍手］ では始めます ♪♪'), 'では始めます');
  assert.equal(speechText('（車輪を押す音）エンジンを止めます'), 'エンジンを止めます');
  assert.equal(speechText('刈刃は10mm以上'), '刈刃は10mm以上');
  assert.equal(speechText('[音楽] 暗証番号は［伏字:PIN］です'), '暗証番号は［伏字:PIN］です');
});

test('ASR output drops marker-only utterances and strips markers from the rest', async (t) => {
  const { path: directory, cleanup } = await temporary();
  t.after(cleanup);
  const audio = join(directory, 'a.wav');
  await writeFile(audio, 'RIFF');
  const original = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({
    segments: [
      { start: 0, end: 2, text: '[音楽]' },
      { start: 2, end: 4, text: '(音楽) 。' },
      { start: 4, end: 6, text: '[音楽] では始めます' },
      { start: 6, end: 8, text: '刈刃を確認します' },
    ],
    words: [{ start: 4.5, end: 5, word: 'では' }, { start: 6.1, end: 6.5, word: '刈刃' }],
  })) as unknown as typeof fetch;
  try {
    const config = testConfig(directory, { KI_ASR_URL: 'http://127.0.0.1:9/v1' });
    const result = await transcribe(config, audio, 10_000_000, 0, join(directory, 'p'), () => undefined);
    assert.deepEqual(result.segments.map((s) => s.text), ['では始めます', '刈刃を確認します']);
    assert.equal(result.segments[0]!.words, undefined);
    assert.deepEqual(result.segments[1]!.words?.map((w) => w.text), ['刈刃']);
  } finally {
    globalThis.fetch = original;
  }
});

test('knowledge inputs skip marker-only utterances and send the text without markers', async () => {
  const segments: Segment[] = [
    { id: 'a', startUs: 0, endUs: 1, text: '[音楽]' },
    { id: 'b', startUs: 1, endUs: 2, text: '♪ 刈刃を確認します' },
  ];
  assert.deepEqual(quotedKnowledge(segments, new Map()).map((item) => item.claims[0]!.segmentIds), [['b']]);
  const original = globalThis.fetch;
  let sent: { id: string; text: string }[] = [];
  globalThis.fetch = (async (_url: URL, init: { body: string }) => {
    const body = JSON.parse(init.body) as { messages: { content: string }[] };
    sent = (JSON.parse(body.messages.at(-1)!.content) as { segments: { id: string; text: string }[] }).segments;
    return Response.json({ choices: [{ message: { content: '{"items":[]}' } }] });
  }) as unknown as typeof fetch;
  try {
    const config = testConfig('/tmp/unused', { KI_LLM_URL: 'http://127.0.0.1:9/v1', KI_LLM_MODEL: 'm' });
    assert.deepEqual((await generateKnowledge(config, segments, [], () => undefined)).bodies, []);
    assert.deepEqual(sent, [{ id: 's1', text: '刈刃を確認します' }]);
  } finally {
    globalThis.fetch = original;
  }
});
