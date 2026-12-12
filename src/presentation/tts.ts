/** 合成音声のProvider（OpenAI互換の /audio/speech、macOSのsay）。担当: media */
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Problem, providerEndpoint, type Config } from '../config.js';
import { ffmpegBase, inspectMedia } from '../media.js';
import { run } from '../process.js';

/** 外部のTTSに語りの文を送る前の許可（Providerの接続先とプロジェクト所有者の承認）。 */
export type NarrationAuthorization = (origin: string, kind: 'narration') => void;

export const hasTts = (config: Config) => !!config.tts;

export const maxNarrationChars = 1500;
const maxResponseBytes = 50 * 1024 * 1024;
const requestTimeoutMs = 120_000;
const loopbackHosts = ['127.0.0.1', 'localhost', '[::1]'];

/** 制御文字・改行を空白にまとめ、前後を除き、最大文字数に切る。 */
export function normalizeNarrationText(text: string): string {
  const value = text.normalize('NFKC').replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s{2,}/g, ' ').trim();
  return Array.from(value).slice(0, maxNarrationChars).join('');
}

/** text を読み上げた WAV（48kHz mono）を outWav に書き、長さを返す。Providerがなければ Problem(503)。 */
export async function synthesize(config: Config, text: string, outWav: string, authorize: NarrationAuthorization,
  signal: AbortSignal): Promise<{ durationUs: number }> {
  if (!config.tts) throw new Problem(503, '音声合成のProviderが設定されていません。');
  const input = normalizeNarrationText(text);
  if (!input) throw new Problem(422, '読み上げる文がありません。');
  signal.throwIfAborted();
  await mkdir(dirname(outWav), { recursive: true });
  if (config.tts === 'openai') await speakOpenAi(config, input, outWav, authorize, signal);
  else await speakSay(config, input, outWav, signal);
  const info = await inspectMedia(config, outWav, signal);
  return { durationUs: info.durationUs };
}

const toMonoWav = (config: Config, source: string, format: 'wav' | 'aiff', outWav: string, signal: AbortSignal) => run(config.ffmpeg, [
  ...ffmpegBase, '-protocol_whitelist', 'file,pipe', '-f', format, '-i', source, '-vn', '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', outWav,
], { signal, timeoutMs: 120_000 });

async function speakOpenAi(config: Config, text: string, outWav: string, authorize: NarrationAuthorization, signal: AbortSignal) {
  if (!config.ttsUrl) throw new Problem(503, '音声合成のURL（KI_TTS_URL）が設定されていません。');
  const url = providerEndpoint(config, config.ttsUrl, '/audio/speech');
  if (!loopbackHosts.includes(url.hostname)) authorize(url.origin, 'narration');
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (config.providerKey) headers.authorization = 'Bearer ' + config.providerKey;
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', headers,
    body: JSON.stringify({ model: config.ttsModel, voice: config.ttsVoice, input: text, response_format: 'wav' }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Problem(502, '音声合成のProviderが応答エラーを返しました（' + response.status + '）。');
  }
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxResponseBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Problem(413, '音声合成の応答が上限を超えました。');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.length;
    if (size > maxResponseBytes) throw new Problem(413, '音声合成の応答が上限を超えました。');
    chunks.push(Buffer.from(chunk));
  }
  if (size === 0) throw new Problem(502, '音声合成の応答が空です。');
  const raw = outWav + '.' + randomUUID() + '.raw.wav';
  try {
    await writeFile(raw, Buffer.concat(chunks), { mode: 0o600 });
    await toMonoWav(config, raw, 'wav', outWav, signal);
  } finally { await rm(raw, { force: true }); }
}

async function speakSay(config: Config, text: string, outWav: string, signal: AbortSignal) {
  if (process.platform !== 'darwin') throw new Problem(503, 'say による音声合成は macOS でのみ使えます。');
  const base = outWav + '.' + randomUUID();
  const script = base + '.txt';
  const aiff = base + '.aiff';
  const configured = config.ttsVoice && /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,60}$/u.test(config.ttsVoice) ? config.ttsVoice : null;
  try {
    // 文は引数ではなく一時ファイルで渡す（先頭がハイフンの文などをオプションと取り違えない）。
    await writeFile(script, text, { mode: 0o600 });
    const say = (voice: string | null) => run('/usr/bin/say',
      [...(voice ? ['-v', voice] : []), '-o', aiff, '-f', script], { signal, timeoutMs: 120_000 });
    try { await say(configured ?? 'Kyoko'); } catch (error) {
      if (signal.aborted || configured) throw error;
      await say(null); // 既定の声（Kyoko）が入っていない環境
    }
    await toMonoWav(config, aiff, 'aiff', outWav, signal);
  } finally { await rm(script, { force: true }); await rm(aiff, { force: true }); }
}
