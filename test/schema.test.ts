import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { baselineSchema, latestVersion } from '../src/schema.js';
import { Store } from '../src/store.js';
import { temporary, testConfig } from './fixtures.js';

const info = JSON.stringify({ originUs: 0, durationUs: 5_000_000, format: 'matroska', video: null, audio: null });

test('a database created before versioning is upgraded in place without losing data', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  t.after(temp.cleanup);
  mkdirSync(config.dataDir, { recursive: true });
  const old = new Database(join(config.dataDir, 'knowledge.sqlite'));
  old.exec(baselineSchema);
  assert.equal(old.pragma('user_version', { simple: true }), 0);
  old.prepare("INSERT INTO projects VALUES ('p1','既存の案件','ポンプ','東京','点検','[]','2026-01-01T00:00:00.000Z')").run();
  old.prepare("INSERT INTO members VALUES ('p1','local','owner')").run();
  old.prepare("INSERT INTO assets(id,project_id,name,path,sha256,size,info,created_at) VALUES ('a1','p1','録画.mkv','original.mkv','h',9,?,'2026-01-01T00:00:00.000Z')").run(info);
  old.prepare("INSERT INTO jobs(id,asset_id,mode,scope,section,state,stage,progress,created_at,updated_at) VALUES ('j1','a1','Fast','all','null','queued','待機',0,'2026-01-01','2026-01-01')").run();
  old.close();

  const store = new Store(config);
  t.after(() => store.close());
  const asset = store.asset('a1');
  assert.equal(asset.name, '録画.mkv');
  assert.equal(asset.capture, 'camera');
  assert.deepEqual(asset.screen, { roi: null });
  assert.equal(store.job('j1').target, null);
  const oldProject = store.listProjects('local')[0];
  assert.equal(oldProject.name, '既存の案件');
  assert.deepEqual([oldProject.version, oldProject.learners, oldProject.goal, oldProject.about], [1, '', '', '']);
  assert.deepEqual([oldProject.equipment, oldProject.site, oldProject.process], ['ポンプ', '東京', '点検']);
  store.updateProject('p1', 'local', oldProject.version, { name: oldProject.name, learners: '新人' });
  // 新しい機能が既存の素材に対して使える。
  assert.equal(store.scenarios('a1').length, 0);
  assert.deepEqual(store.secrets('p1', 'local'), []);
  store.close();

  const check = new Database(join(config.dataDir, 'knowledge.sqlite'), { readonly: true });
  assert.equal(check.pragma('user_version', { simple: true }), latestVersion);
  const tables = check.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((row) => (row as { name: string }).name);
  for (const name of ['scenarios', 'scenario_revisions', 'scenario_runs', 'secrets', 'verify_origins']) assert.ok(tables.includes(name), name);
  check.close();
  // 再度開いても何も変わらない。
  const again = new Store(config);
  assert.equal(again.asset('a1').capture, 'camera');
  assert.deepEqual(again.projectContext('p1'), {
    name: '既存の案件', equipment: 'ポンプ', site: '東京', process: '点検', learners: '新人',
  });
  again.close();
});

test('a fresh database starts at the latest version and a newer one is refused', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  t.after(temp.cleanup);
  new Store(config).close();
  const db = new Database(join(config.dataDir, 'knowledge.sqlite'));
  assert.equal(db.pragma('user_version', { simple: true }), latestVersion);
  db.pragma('user_version = ' + (latestVersion + 1));
  db.close();
  assert.throws(() => new Store(config), /新しい版/);
});
