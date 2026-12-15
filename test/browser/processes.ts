import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout } from 'node:timers/promises';
import type { Config } from '../../src/config.js';

export async function eventually<T>(check: () => T | undefined | false, milliseconds = 50_000): Promise<T> {
  const expires = Date.now() + milliseconds;
  while (Date.now() < expires) {
    const value = check();
    if (value) return value;
    await setTimeout(30);
  }
  throw new Error('Timed out waiting for the test process to reach the expected state.');
}

export function testProcesses(config: Config) {
  let port = '0';
  let server: ChildProcessWithoutNullStreams | undefined;
  let worker: ChildProcessWithoutNullStreams | undefined;
  const start = (script: string) => spawn(process.execPath, [script], {
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('KI_'))),
      KI_HOST: '127.0.0.1', KI_PORT: port, KI_DATA_DIR: config.dataDir, KI_WHISPER_BIN: config.whisperBin,
      KI_JA_ASR_DIR: config.japaneseAsr?.root, KI_JA_ALIGNER: config.japaneseAsr?.aligner,
      KI_WHISPER_MODEL: config.whisperModel, KI_CHROMIUM: config.chromium, KI_FFMPEG: config.ffmpeg, KI_FFPROBE: config.ffprobe,
    },
  });
  async function stop(child: ChildProcessWithoutNullStreams | undefined, signal: NodeJS.Signals) {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill(signal);
      const result = await Promise.race([exited.then(() => true), setTimeout(8000, false, { ref: false })]);
      if (!result && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
    }
  }
  return {
    async startApi() {
      server = start('src/server.ts');
      let output = '';
      let error = '';
      server.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
      server.stderr.setEncoding('utf8').on('data', (chunk: string) => { error += chunk; });
      const child = server;
      const origin = await eventually(() => {
        if (child.exitCode !== null) throw new Error('API startup failed ' + error);
        return output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      }, 8000);
      port = new URL(origin).port;
      return origin;
    },
    startWorker() {
      worker = start('src/worker.ts');
      worker.stdout.resume();
      worker.stderr.resume();
    },
    stopApi: () => stop(server, 'SIGTERM'),
    stopWorker: (signal: NodeJS.Signals = 'SIGTERM') => stop(worker, signal),
    async dispose() { await Promise.all([stop(server, 'SIGTERM'), stop(worker, 'SIGTERM')]); },
  };
}
