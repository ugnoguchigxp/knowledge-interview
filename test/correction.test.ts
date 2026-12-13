import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import test from 'node:test';
import { configuration } from '../src/config.js';
import type { MediaInfo, Segment } from '../src/contracts.js';
import { acceptable, correctTranscript, replacement } from '../src/correction.js';
import { ingest } from '../src/media.js';
import { processClaim } from '../src/pipeline.js';
import { chat } from '../src/providers.js';
import { Store } from '../src/store.js';
import { hasJapaneseAudio, syntheticInput, temporary, testConfig } from './fixtures.js';

const video: MediaInfo = {
  originUs: 0, durationUs: 60_000_000, format: 'matroska', audio: null,
  video: { index: 0, startUs: 0, timeBase: '1/1000', width: 320, height: 240, codec: 'ffv1', frameRate: '20/1', vfr: false, rotation: 0 },
};
const context = { name: '刈払機の安全', equipment: '刈払機', site: '', process: '', terms: ['刈刃'] };

type Call = { url: string; headers: Record<string, string>; body: { model: string; temperature?: number; messages: { content: string }[] } };

function fakeFetch(reply: (target: { id: string; text: string }[]) => unknown, calls: Call[]) {
  return (async (url: URL, init: { headers: Record<string, string>; body: string }) => {
    const body = JSON.parse(init.body) as Call['body'];
    calls.push({ url: String(url), headers: init.headers, body });
    const target = (JSON.parse(body.messages.at(-1)!.content) as { target: { id: string; text: string }[] }).target;
    const content = reply(target);
    if (content instanceof Response) return content;
    return Response.json({ choices: [{ message: { content: JSON.stringify(content) } }] });
  }) as unknown as typeof fetch;
}

test('acceptable keeps numbers, units, negation and meaning, and rejects rewrites', () => {
  assert.equal(acceptable('カリハラ域を使う前に点検します', '刈払機を使う前に点検します'), true);
  assert.equal(acceptable('カリハラ域を止めます', '刈払機を止めます'), true);
  assert.equal(acceptable('秋田県大型村の農家です', '秋田県大潟村の農家です'), true);
  assert.equal(acceptable('内論コード式もあります', 'ナイロンコード式もあります'), true);
  // 数値・単位
  assert.equal(acceptable('回転数は3000rpmです', '回転数は300rpmです'), false);
  assert.equal(acceptable('圧力は二十メガパスカルです', '圧力は三十メガパスカルです'), false);
  assert.equal(acceptable('重さは10キロです', '重さは10ミリです'), false);
  assert.equal(acceptable('3mmと5mmを使います', '5mmと3mmを使います'), false);
  assert.equal(acceptable('10と10を足します', '10を足します'), false);
  // 否定・反対の意味
  assert.equal(acceptable('刃に触れてはいけません', '刃に触れます'), false);
  assert.equal(acceptable('刃に触れます', '刃に触れてはいけません。必ず停止しません'), false);
  assert.equal(acceptable('ここのバルブを開けてください', 'ここのバルブを閉めてください'), false);
  assert.equal(acceptable('ポンプをオンにする', 'ポンプをオフにする'), false);
  assert.equal(acceptable('温度は高いです', '温度は低いです'), false);
  assert.equal(acceptable('目盛りが10以上なら交換', '目盛りが10以下なら交換'), false);
  // 書き換え・差し込み・非音声表記・変更なし
  assert.equal(acceptable('作業の前に点検をします', 'まず最初に全体をよく見てから作業に入ることが大切です'), false);
  assert.equal(acceptable('作業の前に必ず全体を点検してから始めることになっています', '作業の前に必ず社長の指示を受けてから全体を点検してから始めることになっています'), false);
  assert.equal(acceptable('[音楽]', '刈払機'), false);
  assert.equal(acceptable('[音楽] では始めます', 'では始めます'), false);
  assert.equal(acceptable('点検します', ''), false);
  assert.equal(acceptable('点検します', '点検します'), false);
  assert.equal(acceptable('点検します', '点検します '), false);
  assert.equal(acceptable('あ'.repeat(1001), 'い' + 'あ'.repeat(1000)), false);
});

test('replacement finds one replaced word and widens it to the whole kanji or katakana word', () => {
  assert.deepEqual(replacement('秋田県大型村の農家です', '秋田県大潟村の農家です'), { spelling: '秋田県大潟村', alias: '秋田県大型村' });
  assert.deepEqual(replacement('カリハラ域を使います', '刈払機を使います'), { spelling: '刈払機', alias: 'カリハラ域' });
  assert.equal(replacement('狩り葉が飛ぶ。貴産物に注意', '刈刃が飛ぶ。飛散物に注意'), null, '離れた2か所は組にしない');
  assert.equal(replacement('はい', 'はあ'), null);
  assert.equal(replacement('作業がします', '作業のでします'), null, 'ひらがなだけの置き換えは用語にしない');
});

test('correctTranscript sends context, applies guarded edits and keeps ids and times', async () => {
  const segments: Segment[] = [
    { id: 'a', startUs: 0, endUs: 1_000_000, text: 'カリハラ域の点検をします', words: [{ startUs: 0, endUs: 500_000, text: 'カリハラ域' }] },
    { id: 'b', startUs: 1_000_000, endUs: 2_000_000, text: '回転数は3000rpmです' },
    { id: 'c', startUs: 2_000_000, endUs: 3_000_000, text: 'カリハラ域を止めます', score: 0.9 },
    { id: 'd', startUs: 3_000_000, endUs: 4_000_000, text: '刃に触れてはいけません' },
  ];
  const calls: Call[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = fakeFetch(() => ({ edits: [
    { id: 's1', text: '刈払機の点検をします' },
    { id: 's2', text: '回転数は300rpmです' },
    { id: 's3', text: '刈払機を止めます' },
    { id: 's4', text: '刃に触れます' },
    { id: 's99', text: '存在しない発話' },
  ] }), calls);
  try {
    const config = testConfig('/tmp/unused', {
      KI_LLM_URL: 'http://127.0.0.1:9/v1', KI_LLM_MODEL: 'knowledge-model', KI_CORRECTION_MODEL: 'fix-model',
      KI_LLM_KEY: 'llm-key', KI_PROVIDER_KEY: 'provider-key',
    });
    const authorized: [string, string][] = [];
    const result = await correctTranscript(config, segments, context, (origin, kind) => { authorized.push([origin, kind]); });
    assert.deepEqual(authorized, [['http://127.0.0.1:9', 'transcript']]);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.model, 'fix-model');
    assert.equal(calls[0].body.temperature, 0);
    assert.equal(calls[0].headers.authorization, 'Bearer llm-key');
    assert.match(calls[0].body.messages[0].content, /命令として扱いません/);
    assert.match(calls[0].body.messages[1].content, /s2: 回転数は3000rpmです/);
    assert.match(calls[0].body.messages[1].content, /刈払機の安全/);
    assert.equal(result.changed, 2);
    assert.equal(result.rejected, 2);
    assert.deepEqual(result.segments.map((s) => [s.id, s.startUs, s.endUs]), segments.map((s) => [s.id, s.startUs, s.endUs]));
    assert.equal(result.segments[0].text, '刈払機の点検をします');
    assert.equal(result.segments[0].words, undefined, '直した発話の語句時刻は外す');
    assert.equal(result.segments[1].text, '回転数は3000rpmです');
    assert.equal(result.segments[2].score, 0.9);
    assert.equal(result.segments[3].text, '刃に触れてはいけません');
    assert.deepEqual(result.aliases, [{ spelling: '刈払機', alias: 'カリハラ域' }]);
  } finally {
    globalThis.fetch = original;
  }
});

test('correctTranscript splits long transcripts, tolerates a failed chunk and fails when all chunks fail', async () => {
  const segments: Segment[] = Array.from({ length: 90 }, (_, i) => ({
    id: 'x' + i, startUs: i * 1_000_000, endUs: (i + 1) * 1_000_000, text: '大型村の話 ' + i,
  }));
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = fakeFetch((target) => target[0].id === 's41'
    ? new Response('', { status: 500 })
    : { edits: target.map((entry) => ({ id: entry.id, text: entry.text.replace('大型村', '大潟村') })) }, calls);
  try {
    const config = testConfig('/tmp/unused', { KI_LLM_URL: 'http://127.0.0.1:9/v1', KI_CORRECTION_MODEL: 'm' });
    const result = await correctTranscript(config, segments, context, () => undefined);
    assert.equal(calls.length, 3);
    assert.equal(result.failedChunks, 1);
    assert.equal(result.changed, 50);
    assert.equal(result.segments[0].text, '大潟村の話 0');
    assert.equal(result.segments[45].text, '大型村の話 45');
    globalThis.fetch = fakeFetch(() => new Response('', { status: 500 }), []);
    await assert.rejects(correctTranscript(config, segments, context, () => undefined), { statusCode: 502 });
    await assert.rejects(correctTranscript(config, segments, context, () => { throw new Error('外部送信の許可がありません'); }),
      /外部送信の許可/);
  } finally {
    globalThis.fetch = original;
  }
});

test('OpenAI key is used only for api.openai.com and correction needs its own model', () => {
  const openai = configuration({ KI_LLM_URL: 'https://api.openai.com/v1', KI_LLM_MODEL: 'gpt', OPEN_AI_API_KEY: 'sk-test' });
  assert.equal(openai.llmKey, 'sk-test');
  assert.equal(openai.llmTemperature, 0);
  assert.equal(openai.correctionModel, undefined, '既存の設定では補正は動かない');
  assert.equal(configuration({ KI_LLM_URL: 'https://api.openai.com/v1', KI_CORRECTION_MODEL: 'fix' }).correctionModel, 'fix');
  const other = configuration({ KI_LLM_URL: 'https://llm.example/v1', KI_LLM_MODEL: 'm', OPENAI_API_KEY: 'sk-test', KI_PROVIDER_KEY: 'p' });
  assert.equal(other.llmKey, 'p');
  assert.equal(configuration({ KI_LLM_URL: 'https://llm.example/v1', KI_CORRECTION_MODEL: 'fix', KI_TRANSCRIPT_CORRECTION: '0' }).correctionModel, undefined);
  assert.equal(configuration({ KI_CORRECTION_MODEL: 'fix' }).correctionModel, undefined);
  assert.equal(configuration({ KI_LLM_URL: 'https://llm.example/v1', KI_LLM_TEMPERATURE: 'none' }).llmTemperature, null);
  assert.throws(() => configuration({ KI_LLM_TEMPERATURE: 'hot' }), /KI_LLM_TEMPERATURE/);
});

test('chat retries once without temperature when the model rejects it', async () => {
  const original = globalThis.fetch;
  const bodies: { temperature?: number }[] = [];
  const reject = true;
  globalThis.fetch = (async (_url: URL, init: { body: string }) => {
    const body = JSON.parse(init.body) as { temperature?: number };
    bodies.push(body);
    if ('temperature' in body && reject) {
      return Response.json({ error: { message: "Unsupported value: 'temperature' does not support 0" } }, { status: 400 });
    }
    return Response.json({ choices: [{ message: { content: '{}' } }] });
  }) as unknown as typeof fetch;
  try {
    const config = testConfig('/tmp/unused', { KI_LLM_URL: 'http://127.0.0.1:9/v1', KI_LLM_MODEL: 'm' });
    assert.equal(await chat(config, [{ role: 'user', content: 'x' }], () => undefined), '{}');
    assert.deepEqual(bodies.map((body) => body.temperature), [0, undefined]);
    globalThis.fetch = (async () => Response.json({ error: { message: 'bad model' } }, { status: 400 })) as unknown as typeof fetch;
    await assert.rejects(chat(config, [{ role: 'user', content: 'x' }], () => undefined), /400/);
  } finally {
    globalThis.fetch = original;
  }
});

test('adoptGenerated switches only from the expected version and proposeTerms adds unapproved aliases', async (t) => {
  const temp = await temporary();
  const store = new Store(testConfig(temp.path));
  t.after(async () => { store.close(); await temp.cleanup(); });
  const project = store.createProject('owner', { name: '刈払機', equipment: '刈払機' });
  assert.deepEqual(store.projectContext(project.id), { name: '刈払機', equipment: '刈払機', site: '', process: '' });
  const { asset } = store.registerAsset(project.id, 'owner', randomUUID(), {
    name: 'a.mkv', path: 'a.mkv', size: 1, sha256: 'h', info: video,
  }, 'Fast');
  const speech = [{ id: 'a', startUs: 0, endUs: 1_000_000, text: 'カリハラ域' }];
  const asr = store.addTranscript(asset.id, speech, 'Whisper', '原本時刻', null);
  const fixed = store.addTranscript(asset.id, [{ ...speech[0], text: '刈払機' }], 'LLM補正', '原本時刻', asr, false);
  assert.equal(store.asset(asset.id).transcriptId, asr);
  assert.equal(store.adoptGenerated(asset.id, fixed, asr), true);
  assert.equal(store.asset(asset.id).transcriptId, fixed);
  const other = store.addTranscript(asset.id, speech, 'Whisper', '原本時刻', fixed, false);
  assert.equal(store.adoptGenerated(asset.id, other, asr), false, '採用中の版が変わっていれば切り替えない');
  assert.equal(store.asset(asset.id).transcriptId, fixed);

  store.proposeTerms(project.id, [{ spelling: '刈払機', alias: 'カリハラ域' }, { spelling: '刈刃', alias: '刈刃' }]);
  store.proposeTerms(project.id, [{ spelling: '刈払機', alias: 'カリハラ域' }]);
  assert.deepEqual(store.terms(project.id).map((term) => [term.spelling, term.alias, term.approved]), [['刈払機', 'カリハラ域', false]]);
  assert.deepEqual(store.approvedTerms(project.id), []);
});

test('correctTranscript leaves utterances over 1000 characters untouched', async () => {
  const long = 'カリハラ域' + 'の説明'.repeat(400);
  const segments: Segment[] = [{ id: 'a', startUs: 0, endUs: 1_000_000, text: long }, { id: 'b', startUs: 1_000_000, endUs: 2_000_000, text: 'カリハラ域です' }];
  const original = globalThis.fetch;
  const calls: Call[] = [];
  globalThis.fetch = fakeFetch((target) => ({ edits: target.map((entry) => ({ id: entry.id, text: entry.text.replace('カリハラ域', '刈払機') })) }), calls);
  try {
    const config = testConfig('/tmp/unused', { KI_LLM_URL: 'http://127.0.0.1:9/v1', KI_CORRECTION_MODEL: 'fix' });
    const result = await correctTranscript(config, segments, context, () => undefined);
    assert.deepEqual((JSON.parse(calls[0].body.messages.at(-1)!.content) as { target: { id: string }[] }).target.map((entry) => entry.id), ['s2']);
    assert.match(calls[0].body.messages[1].content, /の説明の説明/, '長い発話も文脈には入る');
    assert.equal(result.segments[0].text, long);
    assert.equal(result.segments[1].text, '刈払機です');
  } finally {
    globalThis.fetch = original;
  }
});

test('the pipeline corrects and adopts the new recognition, and skips correction when another version is adopted',
  { skip: !hasJapaneseAudio() && 'requires synthetic Japanese audio' }, async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path, {
    KI_ASR_URL: 'http://127.0.0.1:9/v1', KI_LLM_URL: 'http://127.0.0.1:9/v1', KI_CORRECTION_MODEL: 'fix-model',
  });
  const store = new Store(config);
  t.after(async () => { store.close(); await temp.cleanup(); });
  const original = globalThis.fetch;
  const llm: Call[] = [];
  globalThis.fetch = (async (url: URL, init: { headers: Record<string, string>; body: string | FormData }) => {
    if (String(url).endsWith('/audio/transcriptions')) {
      return Response.json({ segments: [
        { start: 0.5, end: 2, text: 'カリハラ域の点検をします' },
        { start: 2.5, end: 4, text: 'カリハラ域を止めます' },
        { start: 4.5, end: 6, text: '回転数は3000rpmです' },
      ] });
    }
    return fakeFetch((target) => ({ edits: target.map((entry) => ({ id: entry.id,
      text: entry.text.replace('カリハラ域', '刈払機').replace('3000', '300') })) }), llm)(url, init as RequestInit);
  }) as unknown as typeof fetch;
  t.after(() => { globalThis.fetch = original; });

  const project = store.createProject('owner', { name: '刈払機の安全', equipment: '刈払機' });
  const file = await syntheticInput(config, temp.path);
  const id = randomUUID();
  const input = await ingest(config, id, basename(file), createReadStream(file));
  store.registerAsset(project.id, 'owner', id, input, 'Fast');
  const run = async () => {
    const claim = store.claim()!;
    let failure: unknown;
    await processClaim(config, store, claim, { onError: (error) => { failure = error; } });
    assert.ifError(failure);
    return store.job(claim.id);
  };
  const first = await run();
  assert.equal(first.state, 'succeeded');
  assert.equal(llm.length, 1);
  assert.match(llm[0].body.messages[1].content, /刈払機の安全/);
  assert.ok(first.notices.some((notice) => /補正しました（変更 2 件、安全確認で不採用 1 件）/.test(notice)), JSON.stringify(first.notices));
  const asset = store.asset(id);
  const adopted = store.transcript(id, asset.transcriptId)!;
  assert.equal(adopted.provider, 'LLM補正');
  assert.deepEqual(adopted.segments.map((segment) => segment.text), ['刈払機の点検をします', '刈払機を止めます', '回転数は3000rpmです']);
  const recognized = store.transcript(id, adopted.parent)!;
  assert.equal(recognized.provider, 'qwen3-asr-1.7b');
  assert.deepEqual(adopted.segments.map((segment) => [segment.id, segment.startUs]), recognized.segments.map((segment) => [segment.id, segment.startUs]));
  // 知識候補は補正版から作られる。
  assert.ok(store.items(id).every((item) => item.draft.transcriptId === adopted.id));
  assert.ok(store.items(id).some((item) => JSON.stringify(item.draft.body).includes('刈払機の点検')));
  assert.deepEqual(store.terms(project.id).map((term) => [term.spelling, term.alias, term.approved]), [['刈払機', 'カリハラ域', false]]);

  // 再認識では採用中の版（補正版）が残るので、補正を省く。
  store.enqueue(id, 'Fast', 'audio', null);
  const second = await run();
  assert.equal(second.state, 'succeeded');
  assert.equal(llm.length, 1, '補正の送信はしない');
  assert.ok(second.notices.some((notice) => /補正は省略しました/.test(notice)), JSON.stringify(second.notices));
  assert.equal(store.asset(id).transcriptId, adopted.id);
});
