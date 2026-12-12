import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { openVault } from '../src/vault.js';
import { configuration } from '../src/config.js';
import { temporary } from './fixtures.js';

const key = randomBytes(32).toString('base64');
const settings = (dir: string) => configuration({ KI_DATA_DIR: dir, KI_VAULT: 'file', KI_VAULT_KEY: key });
const vaultModule = fileURLToPath(new URL('../src/vault.js', import.meta.url));
const configModule = fileURLToPath(new URL('../src/config.js', import.meta.url));

const script = `
const { openVault } = await import(process.env.VAULT_MODULE);
const { configuration } = await import(process.env.CONFIG_MODULE);
const vault = openVault(configuration(process.env));
const id = process.env.WRITER;
await Promise.all(Array.from({ length: Number(process.env.COUNT) }, (_, i) => vault.set('p', id + '-' + i, 'value-' + id + '-' + i)));
`;

function child(dir: string, writer: string, count: number): Promise<void> {
  return new Promise((done, fail) => {
    const proc = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, KI_DATA_DIR: dir, KI_VAULT: 'file', KI_VAULT_KEY: key, VAULT_MODULE: 'file://' + vaultModule,
        CONFIG_MODULE: 'file://' + configModule, WRITER: writer, COUNT: String(count) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    proc.stderr.on('data', (chunk) => { err += chunk; });
    proc.on('error', fail);
    proc.on('exit', (code) => code === 0 ? done() : fail(new Error('writer ' + writer + ' exited ' + code + ': ' + err)));
  });
}

test('concurrent writes from several processes lose no entries', { timeout: 60_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const dir = join(temp.path, 'data');
  const writers = 5, count = 6;
  await Promise.all(Array.from({ length: writers }, (_, w) => child(dir, 'w' + w, count)));
  const vault = openVault(settings(dir));
  for (let w = 0; w < writers; w++) for (let i = 0; i < count; i++) {
    assert.equal(await vault.get('p', 'w' + w + '-' + i), 'value-w' + w + '-' + i);
  }
  const files = await readdir(dir);
  assert.deepEqual(files.filter((name) => name.endsWith('.tmp') || name.endsWith('.lock') || name.endsWith('.break')), []);
});

test('a lock left by a dead process is recovered', { timeout: 30_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const dir = join(temp.path, 'data');
  await mkdir(dir, { recursive: true });
  const dead = spawn(process.execPath, ['-e', '0']);
  await new Promise((done) => dead.on('exit', done));
  await writeFile(join(dir, 'vault.json.enc.lock'), JSON.stringify({ pid: dead.pid, nonce: 'x' }));
  const vault = openVault(settings(dir));
  await vault.set('p', 'a', 'one');
  assert.equal(await vault.get('p', 'a'), 'one');
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('.lock')), []);
});

test('an old lock held by a live pid is recovered by age', { timeout: 30_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const dir = join(temp.path, 'data');
  await mkdir(dir, { recursive: true });
  const lock = join(dir, 'vault.json.enc.lock');
  await writeFile(lock, JSON.stringify({ pid: process.pid, nonce: 'old' }));
  const past = new Date(Date.now() - 60_000);
  await utimes(lock, past, past);
  const vault = openVault(settings(dir));
  await vault.set('p', 'b', 'two');
  assert.equal(await vault.get('p', 'b'), 'two');
  assert.deepEqual((await readdir(dir)).filter((name) => name.includes('.lock')), []);
});

test('writes are atomic and leave no temporary files', async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const dir = join(temp.path, 'data');
  const vault = openVault(settings(dir));
  await Promise.all(Array.from({ length: 10 }, (_, i) => vault.set('p', 'n' + i, 'v' + i)));
  await vault.remove('p', 'n3');
  assert.equal(await vault.get('p', 'n3'), null);
  assert.equal(await vault.get('p', 'n4'), 'v4');
  assert.deepEqual(await readdir(dir), ['vault.json.enc']);
});
