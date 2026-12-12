/** APIサーバーとWorkerを1つのコマンドで起動する監督プロセス。 */
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export type ChildSpec = {
  name: string;
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
};

type Sink = { write(chunk: string): unknown };
type SignalSource = {
  on(signal: NodeJS.Signals, listener: () => void): unknown;
  off(signal: NodeJS.Signals, listener: () => void): unknown;
};

export type SuperviseOptions = {
  stdout?: Sink;
  stderr?: Sink;
  /** 終了要求（SIGINT/SIGTERM）の受信元。既定は process。 */
  signals?: SignalSource;
  /** 停止を要求してから強制終了（SIGKILL）するまでの待ち時間。既定30秒。 */
  stopTimeoutMs?: number;
  spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
};

const forwarded = ['SIGINT', 'SIGTERM'] as const;

/** 出力を行単位で `[name] ` を付けて流す。改行までの断片は次の出力まで持ち越す。 */
function prefixer(name: string, sink: Sink) {
  let pending = '';
  return {
    push(chunk: Buffer | string) {
      pending += chunk.toString();
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      if (lines.length) sink.write(lines.map((line) => '[' + name + '] ' + line + '\n').join(''));
    },
    flush() {
      if (pending) sink.write('[' + name + '] ' + pending + '\n');
      pending = '';
    },
  };
}

/**
 * 子プロセスをすべて起動し、全部が終わるまで待つ。戻り値はこのプロセスの終了コード。
 * - 終了要求を受けたら全員へ転送し、全員の終了を待つ。正常に止まれば 0。
 * - どれかが予期せず終了したら残りを止め、非0で戻る。
 */
export async function supervise(specs: ChildSpec[], options: SuperviseOptions = {}): Promise<number> {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const signals = options.signals ?? process;
  const spawnChild = options.spawn ?? nodeSpawn;
  const stopTimeoutMs = options.stopTimeoutMs ?? 30_000;

  type Entry = { spec: ChildSpec; child: ChildProcess; closed: boolean };
  const entries: Entry[] = [];
  let stopRequested = false;
  let failure: number | null = null;
  let killTimer: NodeJS.Timeout | undefined;

  const stopAll = (signal: NodeJS.Signals) => {
    for (const entry of entries) {
      if (!entry.closed) { try { entry.child.kill(signal); } catch { /* 既に終了 */ } }
    }
    if (!killTimer) {
      killTimer = setTimeout(() => {
        for (const entry of entries) {
          if (!entry.closed) { try { entry.child.kill('SIGKILL'); } catch { /* 既に終了 */ } }
        }
      }, stopTimeoutMs);
    }
  };

  const listeners = forwarded.map((signal) => {
    const listener = () => {
      if (stopRequested) {
        // 2回目の要求は待たずに強制終了する。
        for (const entry of entries) {
          if (!entry.closed) { try { entry.child.kill('SIGKILL'); } catch { /* 既に終了 */ } }
        }
        return;
      }
      stopRequested = true;
      stdout.write('[start-all] ' + signal + ' を受け取りました。停止します。\n');
      stopAll(signal);
    };
    signals.on(signal, listener);
    return [signal, listener] as const;
  });

  const finished = specs.map((spec) => new Promise<void>((done) => {
    let child: ChildProcess;
    try {
      child = spawnChild(spec.command, spec.args, {
        env: spec.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      stderr.write('[start-all] ' + spec.name + ' を起動できません: ' + (error instanceof Error ? error.message : String(error)) + '\n');
      failure ??= 1;
      stopAll('SIGTERM');
      done();
      return;
    }
    const entry: Entry = { spec, child, closed: false };
    entries.push(entry);
    const out = prefixer(spec.name, stdout);
    const err = prefixer(spec.name, stderr);
    child.stdout?.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr?.on('data', (chunk: Buffer) => err.push(chunk));
    let settled = false;
    const settle = (code: number | null, signal: NodeJS.Signals | null, reason?: string) => {
      if (settled) return;
      settled = true;
      entry.closed = true;
      out.flush();
      err.flush();
      if (reason) stderr.write('[start-all] ' + spec.name + ' ' + reason + '\n');
      if (!stopRequested && failure === null) {
        // 要求していない終了は、正常終了でも異常として扱い、残りを止める。
        failure = code !== null && code !== 0 ? code : 1;
        stderr.write('[start-all] ' + spec.name + ' が予期せず終了しました（' +
          (signal ? 'signal ' + signal : 'code ' + code) + '）。残りを停止します。\n');
        stopAll('SIGTERM');
      } else if (stopRequested && failure === null && code !== 0 && !(code === null && signal && forwarded.includes(signal as 'SIGINT'))) {
        failure = code ?? 1;
      }
      done();
    };
    child.once('error', (error) => settle(null, null, '起動または制御に失敗しました: ' + error.message));
    child.once('close', (code, signal) => settle(code, signal));
  }));

  try {
    await Promise.all(finished);
  } finally {
    if (killTimer) clearTimeout(killTimer);
    for (const [signal, listener] of listeners) signals.off(signal, listener);
  }
  return failure ?? 0;
}

/** KI_WORKERS の解釈。未指定は1。 */
export function workerCount(env: NodeJS.ProcessEnv): number {
  const raw = env.KI_WORKERS?.trim();
  if (!raw) return 1;
  const count = Number(raw);
  if (!/^\d+$/.test(raw) || count < 1 || count > 16) {
    throw new Error('KI_WORKERS には1から16の整数を指定してください。');
  }
  return count;
}

/** 既定の子プロセス（ビルド済みのserver.jsとworker.js）。同じ環境変数を渡す。 */
export function defaultSpecs(env: NodeJS.ProcessEnv = process.env): ChildSpec[] {
  const server = fileURLToPath(new URL('./server.js', import.meta.url));
  const worker = fileURLToPath(new URL('./worker.js', import.meta.url));
  const workers = workerCount(env);
  return [
    { name: 'server', command: process.execPath, args: [server], env },
    ...Array.from({ length: workers }, (_, index) => ({
      name: workers === 1 ? 'worker' : 'worker-' + (index + 1),
      command: process.execPath, args: [worker], env,
    })),
  ];
}

function invokedDirectly(): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch { return false; }
}

if (invokedDirectly()) {
  let specs: ChildSpec[];
  try {
    specs = defaultSpecs();
  } catch (error) {
    process.stderr.write('[start-all] ' + (error instanceof Error ? error.message : String(error)) + '\n');
    process.exit(2);
  }
  process.exitCode = await supervise(specs);
}
