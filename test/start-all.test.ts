import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { realpathSync } from 'node:fs';
import test from 'node:test';
import { configuration } from '../src/config.js';
import { defaultSpecs, supervise, workerCount, type ChildSpec } from '../src/start-all.js';

test('既定の待受は127.0.0.1:4518で、KI_PORTで上書きできる', () => {
  const config = configuration({});
  assert.equal(config.host, '127.0.0.1');
  assert.equal(config.port, 4518);
  assert.equal(configuration({ KI_PORT: '4519' }).port, 4519);
  assert.equal(configuration({ KI_PORT: '0' }).port, 0);
});

function node(name: string, script: string): ChildSpec {
  return { name, command: process.execPath, args: ['-e', script] };
}

/** 出力を溜め、指定の文字列が現れるまで待てる書き込み先。 */
function collector() {
  let text = '';
  const waiters: { needle: string; resolve: () => void }[] = [];
  return {
    write(chunk: string) {
      text += chunk;
      for (const waiter of [...waiters]) {
        if (text.includes(waiter.needle)) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(); }
      }
    },
    get text() { return text; },
    waitFor(needle: string) {
      return text.includes(needle) ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ needle, resolve }));
    },
  };
}

const waitForSignal = (ready: string, extra = '') =>
  `process.on('SIGTERM', () => { console.log('got SIGTERM'); ${extra} process.exit(0); });
   process.on('SIGINT', () => { console.log('got SIGINT'); process.exit(0); });
   console.log(${JSON.stringify(ready)});
   setInterval(() => {}, 1000);`;

test('各行に子プロセスの名前を付け、標準出力と標準エラーを分ける', async () => {
  const out = collector();
  const err = collector();
  const code = await supervise([
    node('a', `console.log('one'); console.error('oops'); process.stdout.write('tail'); process.exit(3);`),
    node('b', `setTimeout(() => process.exit(0), 5000)`),
  ], { stdout: out, stderr: err, signals: new EventEmitter(), stopTimeoutMs: 5000 });
  assert.match(out.text, /^\[a\] one$/m);
  assert.match(out.text, /^\[a\] tail$/m);
  assert.match(err.text, /^\[a\] oops$/m);
  assert.notEqual(code, 0);
});

test('1つが異常終了したら残りを止め、その終了コードで終わる', async () => {
  const out = collector();
  const err = collector();
  const signals = new EventEmitter();
  const run = supervise([
    node('server', waitForSignal('server ready')),
    node('worker', `console.log('worker ready'); setTimeout(() => process.exit(7), 800);`),
  ], { stdout: out, stderr: err, signals, stopTimeoutMs: 5000 });
  const code = await run;
  assert.equal(code, 7);
  assert.match(out.text, /\[server\] got SIGTERM/);
  assert.match(err.text, /worker が予期せず終了しました/);
  assert.equal(signals.listenerCount('SIGTERM'), 0, '監視を解除する');
});

test('終了コード0の予期しない終了も非0にして残りを止める', async () => {
  const out = collector();
  const code = await supervise([
    node('server', waitForSignal('server ready')),
    node('worker', `setTimeout(() => process.exit(0), 800);`),
  ], { stdout: out, stderr: collector(), signals: new EventEmitter(), stopTimeoutMs: 5000 });
  assert.notEqual(code, 0);
  assert.match(out.text, /\[server\] got SIGTERM/);
});

test('終了要求を全員に転送し、全員の終了を待って0で終わる', async () => {
  const out = collector();
  const signals = new EventEmitter();
  const run = supervise([
    node('server', waitForSignal('server ready', `console.log('server bye');`)),
    node('worker', waitForSignal('worker ready', `console.log('worker bye');`)),
  ], { stdout: out, stderr: collector(), signals, stopTimeoutMs: 5000 });
  await Promise.all([out.waitFor('[server] server ready'), out.waitFor('[worker] worker ready')]);
  signals.emit('SIGTERM');
  assert.equal(await run, 0);
  assert.match(out.text, /\[server\] server bye/);
  assert.match(out.text, /\[worker\] worker bye/);
  assert.equal(signals.listenerCount('SIGINT'), 0);
});

test('SIGINTも転送する', async () => {
  const out = collector();
  const signals = new EventEmitter();
  const run = supervise([
    node('server', waitForSignal('server ready')),
    node('worker', waitForSignal('worker ready')),
  ], { stdout: out, stderr: collector(), signals, stopTimeoutMs: 5000 });
  await Promise.all([out.waitFor('server ready'), out.waitFor('worker ready')]);
  signals.emit('SIGINT');
  assert.equal(await run, 0);
  assert.match(out.text, /\[server\] got SIGINT/);
  assert.match(out.text, /\[worker\] got SIGINT/);
});

test('起動できない子プロセスがあれば他を止めて非0で終わる', async () => {
  const out = collector();
  const err = collector();
  const code = await supervise([
    node('server', waitForSignal('server ready')),
    { name: 'worker', command: '/nonexistent/ki-command', args: [] },
  ], { stdout: out, stderr: err, signals: new EventEmitter(), stopTimeoutMs: 5000 });
  assert.notEqual(code, 0);
  assert.match(err.text, /\[start-all\] worker/);
});

test('停止に応じない子プロセスは待ち時間の後に強制終了する', async () => {
  const out = collector();
  const signals = new EventEmitter();
  const run = supervise([
    node('stubborn', `process.on('SIGTERM', () => console.log('ignoring')); console.log('stubborn ready'); setInterval(() => {}, 1000);`),
  ], { stdout: out, stderr: collector(), signals, stopTimeoutMs: 300 });
  await out.waitFor('stubborn ready');
  const started = Date.now();
  signals.emit('SIGTERM');
  const code = await run;
  assert.notEqual(code, 0);
  assert.match(out.text, /\[stubborn\] ignoring/);
  assert.ok(Date.now() - started < 4000);
});

test('KI_WORKERS の解釈と既定の子プロセス', () => {
  assert.equal(workerCount({}), 1);
  assert.equal(workerCount({ KI_WORKERS: ' 3 ' }), 3);
  for (const bad of ['0', '-1', '1.5', 'abc', '17']) {
    assert.throws(() => workerCount({ KI_WORKERS: bad }), /KI_WORKERS/);
  }
  const env = { KI_DATA_DIR: '/data', KI_WORKERS: '2' };
  const specs = defaultSpecs(env);
  assert.deepEqual(specs.map((spec) => spec.name), ['server', 'worker-1', 'worker-2']);
  assert.equal(realpathSync(specs[0]!.args[0]!), realpathSync('src/server.ts'));
  assert.equal(realpathSync(specs[1]!.args[0]!), realpathSync('src/worker.ts'));
  assert.ok(specs.every((spec) => spec.env === env && spec.command === process.execPath));
  assert.deepEqual(defaultSpecs({}).map((spec) => spec.name), ['server', 'worker']);
});
