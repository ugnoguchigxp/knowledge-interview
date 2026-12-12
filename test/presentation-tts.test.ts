import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import test from 'node:test';
import { Problem } from '../src/config.js';
import { inspectMedia } from '../src/media.js';
import { run } from '../src/process.js';
import { hasTts, normalizeNarrationText, synthesize } from '../src/presentation/tts.js';
import { temporary, testConfig } from './fixtures.js';

const never = new AbortController().signal;
const hasSay = process.platform === 'darwin';

async function sineWav(ffmpeg: string, path: string, seconds: number, rate = 24000) {
  await run(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=300:r=' + rate + ':d=' + seconds, '-ac', '2', '-c:a', 'pcm_s16le', path]);
  return await readFile(path);
}
const bodyOf = (req: IncomingMessage) => new Promise<string>((resolve) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
});
async function serve(handler: (req: IncomingMessage, body: string) => { status?: number; body?: Buffer; headers?: Record<string, string> }) {
  const requests: { url: string; method: string; headers: IncomingMessage['headers']; body: string }[] = [];
  const server: Server = createServer(async (req, res) => {
    const body = await bodyOf(req);
    requests.push({ url: req.url || '', method: req.method || '', headers: req.headers, body });
    const reply = handler(req, body);
    res.writeHead(reply.status ?? 200, reply.headers ?? { 'content-type': 'audio/wav' });
    res.end(reply.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, requests,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

test('normalizeNarrationText は改行・制御文字を空白にして1500字に切る', () => {
  assert.equal(normalizeNarrationText('  こんにちは\n\r世界\u0000です\t。 '), 'こんにちは 世界 です 。');
  assert.equal(Array.from(normalizeNarrationText('あ'.repeat(2000))).length, 1500);
  assert.equal(normalizeNarrationText('\n\t'), '');
});

test('openai: 127.0.0.1 のサーバーへ JSON と Authorization を送り、48kHz monoのWAVを書く', { timeout: 60_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const wav = await sineWav('ffmpeg', join(temp.path, 'src.wav'), 1.5);
  const server = await serve(() => ({ body: wav }));
  t.after(server.close);
  const config = testConfig(temp.path, {
    KI_TTS: 'openai', KI_TTS_URL: server.origin + '/v1', KI_TTS_MODEL: 'tts-test', KI_TTS_VOICE: 'alloy', KI_PROVIDER_KEY: 'secret-key',
  });
  assert.equal(hasTts(config), true);
  const authorized: string[] = [];
  const out = join(temp.path, 'out', 'speech.wav');
  const { durationUs } = await synthesize(config, 'ランプが点灯したら\n運転を停止します。', out, (origin) => { authorized.push(origin); }, never);
  assert.deepEqual(authorized, [], 'ループバックでは authorize を呼ばない');
  assert.equal(server.requests.length, 1);
  const [request] = server.requests;
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/v1/audio/speech');
  assert.equal(request.headers.authorization, 'Bearer secret-key');
  assert.deepEqual(JSON.parse(request.body), {
    model: 'tts-test', voice: 'alloy', input: 'ランプが点灯したら 運転を停止します。', response_format: 'wav',
  });
  const info = await inspectMedia(config, out);
  assert.equal(info.audio?.rate, 48000);
  assert.equal(info.audio?.channels, 1);
  assert.ok(Math.abs(durationUs - 1_500_000) < 60_000, String(durationUs));
  assert.equal(durationUs, info.durationUs);
});

test('openai: Authorization は鍵がなければ付けない。エラー応答・空応答・巨大な応答は拒否する', { timeout: 60_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  let mode: 'error' | 'empty' | 'huge' = 'error';
  const server = await serve(() => mode === 'error' ? { status: 500, body: Buffer.from('x') }
    : mode === 'empty' ? { body: Buffer.alloc(0) }
      : { headers: { 'content-type': 'audio/wav', 'content-length': String(60 * 1024 * 1024) }, body: Buffer.alloc(0) });
  t.after(server.close);
  const config = testConfig(temp.path, { KI_TTS_URL: server.origin });
  assert.equal(config.tts, 'openai');
  const out = join(temp.path, 'a.wav');
  await assert.rejects(synthesize(config, 'テスト', out, () => {}, never), (e: Problem) => e.statusCode === 502);
  assert.equal(server.requests[0].headers.authorization, undefined);
  mode = 'empty';
  await assert.rejects(synthesize(config, 'テスト', out, () => {}, never), (e: Problem) => e.statusCode === 502);
  mode = 'huge';
  // content-length の宣言だけでは本体が足りないため、サーバー側は接続を切る。どちらでも成功してはならない。
  await assert.rejects(synthesize(config, 'テスト', out, () => {}, never));
});

test('openai: 許可されていない外部の接続先は拒否し、許可した接続先は送信前に authorize を通る', async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const out = join(temp.path, 'a.wav');
  const denied = testConfig(temp.path, { KI_TTS_URL: 'https://tts.example.invalid/v1' });
  await assert.rejects(synthesize(denied, 'テスト', out, () => assert.fail('呼ばれない'), never), (e: Problem) => e.statusCode === 403);
  const permitted = testConfig(temp.path, { KI_TTS_URL: 'https://tts.example.invalid/v1', KI_ALLOWED_PROVIDER_ORIGINS: 'https://tts.example.invalid' });
  const calls: unknown[][] = [];
  await assert.rejects(synthesize(permitted, 'テスト', out, (...args) => {
    calls.push(args);
    throw new Problem(403, '承認されていません。');
  }, never), (e: Problem) => e.statusCode === 403);
  assert.deepEqual(calls, [['https://tts.example.invalid', 'narration']]);
});

test('Providerがない、文が空、中止済みの場合', async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  assert.equal(hasTts(config), false);
  const out = join(temp.path, 'a.wav');
  await assert.rejects(synthesize(config, 'テスト', out, () => {}, never), (e: Problem) => e.statusCode === 503);
  const say = testConfig(temp.path, { KI_TTS: 'say' });
  await assert.rejects(synthesize(say, ' \n ', out, () => {}, never), (e: Problem) => e.statusCode === 422);
  const aborted = AbortSignal.abort();
  await assert.rejects(synthesize(say, 'テスト', out, () => {}, aborted));
});

test('say: macOS の声で48kHz monoのWAVを作る', { skip: !hasSay, timeout: 60_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path, { KI_TTS: 'say', KI_TTS_VOICE: 'Kyoko' });
  const out = join(temp.path, 'say.wav');
  const authorized: string[] = [];
  // 先頭がハイフンの文もオプションとして解釈されない。
  const { durationUs } = await synthesize(config, '-v 点灯を確認します。', out, (origin) => { authorized.push(origin); }, never);
  assert.deepEqual(authorized, []);
  const info = await inspectMedia(config, out);
  assert.equal(info.audio?.rate, 48000);
  assert.equal(info.audio?.channels, 1);
  assert.ok(durationUs > 500_000 && durationUs < 10_000_000, String(durationUs));
});
