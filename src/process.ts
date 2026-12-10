import { spawn } from 'node:child_process';
import { basename } from 'node:path';
import { Problem } from './config.js';

type Options = {
  signal?: AbortSignal;
  timeoutMs?: number;
  outputLimit?: number;
  input?: string;
  env?: NodeJS.ProcessEnv;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: string) => void;
};

export async function run(command: string, args: readonly string[], options: Options = {}) {
  options.signal?.throwIfAborted();
  return await new Promise<{ stdout: Buffer; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], env: options.env, windowsHide: true });
    const stdout: Buffer[] = [];
    let bytes = 0;
    let stderr = '';
    let error: unknown;
    let escalation: NodeJS.Timeout | undefined;
    const stop = (reason: unknown) => {
      if (error) return;
      error = reason;
      child.kill('SIGTERM');
      escalation = setTimeout(() => child.kill('SIGKILL'), 2000);
      escalation.unref();
    };
    const abort = () => stop(options.signal?.reason || new DOMException('中止', 'AbortError'));
    options.signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(() => stop(new Problem(504, basename(command) + ' が制限時間を超えました。')),
      options.timeoutMs ?? 30 * 60_000);
    timeout.unref();

    child.stdin.on('error', () => {});
    child.stdin.end(options.input);
    child.stdout.on('data', (chunk: Buffer) => {
      if (error) return;
      try {
        if (options.onStdout) {
          options.onStdout(chunk);
        } else {
          bytes += chunk.length;
          if (bytes > (options.outputLimit ?? 16 * 1024 * 1024)) {
            stop(new Problem(413, '解析結果が上限を超えました。'));
            return;
          }
          stdout.push(chunk);
        }
      } catch (failure) {
        stop(failure);
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-12_000);
      try {
        if (!error) options.onStderr?.(chunk);
      } catch (failure) {
        stop(failure);
      }
    });
    child.on('error', (failure: NodeJS.ErrnoException) => {
      error ||= new Problem(503, basename(command) + (failure.code === 'ENOENT' ? ' が見つかりません。' : ' を実行できません。'));
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      clearTimeout(escalation);
      options.signal?.removeEventListener('abort', abort);
      if (error) return reject(error);
      if (code !== 0) {
        const failure = new Problem(422, basename(command) + ' が終了コード ' + code + ' を返しました。');
        Object.defineProperty(failure, 'diagnostic', { value: stderr });
        return reject(failure);
      }
      resolve({ stdout: Buffer.concat(stdout), stderr });
    });
    if (options.signal?.aborted) abort();
  });
}
