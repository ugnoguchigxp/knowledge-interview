import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/store.js';
import { temporary, testConfig } from './fixtures.js';

test('sessions persist across a reopened store and expire by the given clock', async (t) => {
  const temp = await temporary();
  t.after(() => temp.cleanup());
  const config = testConfig(temp.path);
  const first = new Store(config);
  first.saveSession('a'.repeat(64), 'alice', 10_000);
  first.saveSession('b'.repeat(64), 'bob', 5_000);
  assert.equal(first.sessionActor('a'.repeat(64), 9_999), 'alice');
  first.close();

  const store = new Store(config);
  t.after(() => store.close());
  assert.equal(store.sessionActor('a'.repeat(64), 9_999), 'alice');
  assert.equal(store.sessionActor('unknown', 0), null);
  // 期限を過ぎた行は参照時に消える。
  assert.equal(store.sessionActor('b'.repeat(64), 5_000), null);
  assert.equal(store.sessionActor('b'.repeat(64), 0), null);
  // 同じidの保存は上書きする。
  store.saveSession('a'.repeat(64), 'carol', 20_000);
  assert.equal(store.sessionActor('a'.repeat(64), 15_000), 'carol');
});

test('deleting and pruning sessions removes only the intended rows', async (t) => {
  const temp = await temporary();
  const store = new Store(testConfig(temp.path));
  t.after(async () => { store.close(); await temp.cleanup(); });
  store.saveSession('s1', 'alice', 1_000);
  store.saveSession('s2', 'alice', 2_000);
  store.saveSession('s3', 'bob', 3_000);
  store.deleteSession('s3');
  store.deleteSession('missing');
  assert.equal(store.sessionActor('s3', 0), null);
  store.pruneSessions(1_500);
  assert.equal(store.sessionActor('s1', 0), null);
  assert.equal(store.sessionActor('s2', 0), 'alice');
  store.pruneSessions(2_000);
  assert.equal(store.sessionActor('s2', 0), null);
});

test('pruneSessionsExcept keeps only the listed actors', async (t) => {
  const temp = await temporary();
  const store = new Store(testConfig(temp.path));
  t.after(async () => { store.close(); await temp.cleanup(); });
  store.saveSession('s1', 'alice', 9_000);
  store.saveSession('s2', 'bob', 9_000);
  store.saveSession('s3', 'carol', 9_000);
  store.pruneSessionsExcept(['alice', 'carol']);
  assert.equal(store.sessionActor('s1', 0), 'alice');
  assert.equal(store.sessionActor('s2', 0), null);
  assert.equal(store.sessionActor('s3', 0), 'carol');
  store.pruneSessionsExcept([]);
  assert.equal(store.sessionActor('s1', 0), null);
});
