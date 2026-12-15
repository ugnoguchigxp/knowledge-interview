import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { configuration, type Config } from '../src/config.js';
import { run } from '../src/process.js';

export const utterance = 'ポンプの音を確認します。ランプが点灯したら運転を停止します。';

export async function temporary() {
  const path = await mkdtemp(join(tmpdir(), 'ki-test-'));
  return { path, cleanup: () => rm(path, { recursive: true, force: true }) };
}

export function testConfig(path: string, overrides: NodeJS.ProcessEnv = {}): Config {
  const local = configuration();
  return configuration({
    KI_DATA_DIR: join(path, 'data'), KI_WHISPER_BIN: local.whisperBin, KI_WHISPER_MODEL: local.whisperModel,
    KI_JA_ASR_DIR: local.japaneseAsr?.root, KI_JA_ALIGNER: local.japaneseAsr?.aligner,
    KI_CHROMIUM: local.chromium, ...overrides,
  });
}

export function hasJapaneseAudio() {
  return process.platform === 'darwin' || !!process.env.KI_TEST_JAPANESE_AUDIO;
}

export function hasLocalAsr() {
  const config = configuration();
  return !!config.japaneseAsr || (existsSync(config.whisperBin) && existsSync(config.whisperModel));
}

export async function syntheticInput(config: Config, path: string, options: { duration?: number; vertical?: boolean; noAudio?: boolean } = {}) {
  const duration = options.duration ?? 8;
  let voice = process.env.KI_TEST_JAPANESE_AUDIO;
  if (!voice && !options.noAudio) {
    voice = join(path, 'voice.aiff');
    await run('/usr/bin/say', ['-v', 'Kyoko', '-o', voice, utterance]);
  }
  const destination = join(path, '点灯確認.mkv');
  const size = options.vertical ? '240x320' : '320x240';
  await run(config.ffmpeg, [
    '-v', 'error', '-y', '-f', 'lavfi', '-i',
    'color=c=0x243b4e:s=' + size + ':r=20:d=' + duration
      + ",drawbox=x=188:y=70:w=35:h=35:color=yellow:t=fill:enable='gte(t,4.2)'",
    ...(!options.noAudio ? ['-itsoffset', '0.4', '-i', voice!, '-map', '0:v', '-map', '1:a', '-c:a', 'pcm_s16le'] : []),
    '-vf', "select='not(mod(n,2))+not(mod(n,7))'", '-fps_mode:v', 'vfr', '-c:v', 'ffv1', destination,
  ], { timeoutMs: 120_000 });
  return destination;
}

export function multipart(file: Buffer, filename: string, boundary = 'ki-fixture-7bdafa') {
  return {
    headers: { 'content-type': 'multipart/form-data; boundary=' + boundary },
    payload: Buffer.concat([
      Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="file"; filename="' + filename
        + '"\r\nContent-Type: application/octet-stream\r\n\r\n'),
      file, Buffer.from('\r\n--' + boundary + '--\r\n'),
    ]),
  };
}

export const productionWeb = resolve('web/dist');
export const fileBytes = readFile;
