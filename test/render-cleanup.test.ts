import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { existsSync, rmSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { removeSettledRenderDir, removingPrefix, renderDir } from '../src/presentation/job.js';
import { Store } from '../src/store.js';
import { temporary, testConfig } from './fixtures.js';

test('removeSettledRender removes only renders that are still failed or cancelled at the moment of removal', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  const store = new Store(config);
  const db = new Database(join(config.dataDir, 'knowledge.sqlite'));
  t.after(async () => { db.close(); store.close(); await temp.cleanup(); });
  db.pragma('foreign_keys = OFF');
  const insert = (id: string, state: string) => db.prepare(
    `INSERT INTO renders(id,presentation_id,revision_id,audience,quality,state,stage,progress,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,0,?,?)`).run(id, 'p', 'r', 'review', 'draft', state, 's', 1, 1);
  insert('failed-one', 'failed');
  insert('running-one', 'running');
  insert('queued-one', 'queued');
  const dir = (id: string) => join(temp.path, 'renders', id);
  for (const id of ['failed-one', 'running-one', 'queued-one']) {
    await mkdir(join(dir(id), 'attempt-aaaa'), { recursive: true });
    await writeFile(join(dir(id), 'attempt-aaaa', 'x'), 'x');
  }
  const remove = (id: string) => store.removeSettledRender(id, () => { rmSync(dir(id), { recursive: true, force: true }); });
  assert.deepEqual(store.settledRenderIds(), ['failed-one']);
  // 取得済み（running）・再実行済み（queued）の描画は、スナップショットが古くても消えない。
  assert.equal(remove('running-one'), false);
  assert.equal(remove('queued-one'), false);
  assert.equal(existsSync(join(dir('running-one'), 'attempt-aaaa', 'x')), true);
  assert.equal(existsSync(join(dir('queued-one'), 'attempt-aaaa', 'x')), true);
  assert.equal(remove('failed-one'), true);
  assert.equal(existsSync(dir('failed-one')), false);
  assert.equal(remove('missing'), false);
});

test('removeSettledRenderDir moves the directory aside under the lock and deletes it outside', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  const store = new Store(config);
  const db = new Database(join(config.dataDir, 'knowledge.sqlite'));
  t.after(async () => { db.close(); store.close(); await temp.cleanup(); });
  db.pragma('foreign_keys = OFF');
  const failed = randomUUID();
  const running = randomUUID();
  for (const [id, state] of [[failed, 'failed'], [running, 'running']]) {
    db.prepare(`INSERT INTO renders(id,presentation_id,revision_id,audience,quality,state,stage,progress,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,0,?,?)`).run(id, 'p', 'r', 'review', 'draft', state, 's', 1, 1);
    await mkdir(join(renderDir(config, id), 'attempt-aaaa'), { recursive: true });
    await writeFile(join(renderDir(config, id), 'attempt-aaaa', 'x'), 'x');
  }
  assert.equal(await removeSettledRenderDir(store, config, running), false);
  assert.equal(existsSync(join(renderDir(config, running), 'attempt-aaaa', 'x')), true);
  assert.equal(await removeSettledRenderDir(store, config, failed), true);
  assert.equal(existsSync(renderDir(config, failed)), false);
  const left = (await readdir(join(config.dataDir, 'renders'))).filter((name) => name.startsWith(removingPrefix));
  assert.deepEqual(left, []);
  assert.equal(await removeSettledRenderDir(store, config, failed), false);
});
