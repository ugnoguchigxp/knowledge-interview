import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { createApi } from '../src/api.js';
import { Store } from '../src/store.js';
import { temporary, testConfig } from './fixtures.js';

const owner = 'test-owner-key-length-0123456789';
const viewer = 'test-viewer-key-length-0123456789';
const keys = JSON.stringify({ owner, viewer });

async function login(app: ReturnType<typeof createApi>, token: string, url = '/api/session') {
  return app.inject({ method: 'POST', url, payload: { token } });
}
const cookieOf = (setCookie: unknown) => String(setCookie).split(';')[0];

test('token lookup accepts exactly the configured tokens', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_ACCESS_TOKENS: keys });
  const store = new Store(config);
  const app = createApi(config, store);
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const bearer = (token: string) => app.inject({ url: '/api/session', headers: { authorization: 'Bearer ' + token } });
  assert.equal((await bearer(owner)).json().actor, 'owner');
  assert.equal((await bearer(viewer)).json().actor, 'viewer');
  for (const wrong of [
    owner.slice(0, -1), owner + 'x', 'x', 'test-owner-key-length-012345678X', owner.toUpperCase(), 'z'.repeat(5000),
  ]) assert.equal((await bearer(wrong)).statusCode, 401, wrong.slice(0, 40));
  assert.equal((await app.inject('/api/session')).statusCode, 401);
  assert.equal((await login(app, owner)).json().actor, 'owner');
  assert.equal((await login(app, viewer)).json().actor, 'viewer');
  assert.equal((await login(app, owner.slice(0, -1) + 'x')).statusCode, 401);
  assert.equal((await login(app, 'short')).statusCode, 400);
  assert.equal((await login(app, owner + 'x')).statusCode, 401);
});

test('session cookie is Secure on https or with KI_SECURE_COOKIE', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_ACCESS_TOKENS: keys });
  const forced = testConfig(temp.path, { KI_ACCESS_TOKENS: keys, KI_SECURE_COOKIE: '1' });
  assert.equal(config.secureCookie, false);
  assert.equal(forced.secureCookie, true);
  const store = new Store(config);
  const plain = createApi(config, store);
  const strict = createApi(forced, store);
  t.after(async () => { await plain.close(); await strict.close(); store.close(); await temp.cleanup(); });
  // inject は TLS を持たないため、試験ではソケットを暗号化済みに見せる
  plain.addHook('onRequest', async (req) => {
    if (req.headers['x-test-tls']) (req.raw.socket as unknown as { encrypted: boolean }).encrypted = true;
  });

  const http = await login(plain, owner);
  assert.equal(http.statusCode, 200);
  const httpCookie = String(http.headers['set-cookie']);
  assert.match(httpCookie, /HttpOnly/);
  assert.match(httpCookie, /SameSite=Strict/);
  assert.doesNotMatch(httpCookie, /Secure/);

  const https = await plain.inject({ method: 'POST', url: '/api/session', payload: { token: owner }, headers: { 'x-test-tls': '1' } });
  assert.equal(https.statusCode, 200, https.payload);
  const httpsCookie = String(https.headers['set-cookie']);
  assert.match(httpsCookie, /; Secure/);
  assert.match(httpsCookie, /HttpOnly/);
  assert.match(httpsCookie, /SameSite=Strict/);

  const proxied = await login(strict, owner);
  const proxiedCookie = String(proxied.headers['set-cookie']);
  assert.match(proxiedCookie, /; Secure/);
  assert.match(proxiedCookie, /HttpOnly; SameSite=Strict/);

  const out = await strict.inject({ method: 'DELETE', url: '/api/session', headers: { cookie: cookieOf(proxied.headers['set-cookie']) } });
  const cleared = String(out.headers['set-cookie']);
  assert.match(cleared, /^ki_session=;/);
  assert.match(cleared, /Max-Age=0/);
  assert.match(cleared, /HttpOnly; SameSite=Strict/);
  assert.match(cleared, /; Secure/);
  const plainOut = String((await plain.inject({ method: 'DELETE', url: '/api/session' })).headers['set-cookie']);
  assert.match(plainOut, /HttpOnly; SameSite=Strict/);
  assert.doesNotMatch(plainOut, /Secure/);
});

test('sessions persist across API instances and logout deletes them', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_ACCESS_TOKENS: keys });
  const store = new Store(config);
  const first = createApi(config, store);
  const second = createApi(config, store);
  t.after(async () => { await first.close(); await second.close(); store.close(); await temp.cleanup(); });

  const signed = await login(first, viewer);
  const cookie = cookieOf(signed.headers['set-cookie']);
  const token = cookie.slice('ki_session='.length);
  assert.ok(token.length >= 32);
  // 再作成したAPI（再起動相当）でも同じCookieで認証できる
  assert.equal((await second.inject({ url: '/api/session', headers: { cookie } })).json().actor, 'viewer');
  assert.equal((await second.inject({ url: '/api/session', headers: { cookie: 'ki_session=bogus' } })).statusCode, 401);

  // DBには生のCookie値を置かない
  assert.equal(store.sessionActor(token, Date.now()), null);

  const out = await second.inject({ method: 'DELETE', url: '/api/session', headers: { cookie } });
  assert.equal(out.statusCode, 200);
  assert.equal((await first.inject({ url: '/api/session', headers: { cookie } })).statusCode, 401);
});

test('expired sessions are rejected', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_ACCESS_TOKENS: keys });
  const store = new Store(config);
  const app = createApi(config, store);
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const cookie = cookieOf((await login(app, owner)).headers['set-cookie']);
  const realNow = Date.now;
  Date.now = () => realNow() + 12 * 60 * 60_000 + 1000;
  try {
    assert.equal((await app.inject({ url: '/api/session', headers: { cookie } })).statusCode, 401);
  } finally { Date.now = realNow; }
});

test('sessions of actors whose key was removed are rejected and deleted; configured actors keep working', async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_ACCESS_TOKENS: keys });
  const store = new Store(config);
  const first = createApi(config, store);
  const apps = [first];
  t.after(async () => { for (const app of apps) await app.close(); store.close(); await temp.cleanup(); });

  const ownerCookie = cookieOf((await login(first, owner)).headers['set-cookie']);
  const viewerCookie = cookieOf((await login(first, viewer)).headers['set-cookie']);
  const ownerId = createHash('sha256').update(ownerCookie.slice('ki_session='.length)).digest('hex');
  const viewerId = createHash('sha256').update(viewerCookie.slice('ki_session='.length)).digest('hex');
  assert.equal(store.sessionActor(ownerId, Date.now()), 'owner');

  // owner の鍵を外した設定でAPIを再作成（再起動相当）。起動時に owner のセッション行が消える。
  const reduced = createApi(testConfig(temp.path, { KI_ACCESS_TOKENS: JSON.stringify({ viewer }) }), store);
  apps.push(reduced);
  assert.equal(store.sessionActor(ownerId, Date.now()), null);
  assert.equal((await reduced.inject({ url: '/api/session', headers: { cookie: ownerCookie } })).statusCode, 401);
  assert.equal((await reduced.inject({ url: '/api/session', headers: { cookie: viewerCookie } })).json().actor, 'viewer');
  assert.equal(store.sessionActor(viewerId, Date.now()), 'viewer');

  // 起動後に作られた行でも、リクエスト時に鍵のない利用者なら拒否して消す。
  store.saveSession('f'.repeat(64), 'owner', Date.now() + 60_000);
  assert.equal(store.sessionActor('f'.repeat(64), Date.now()), 'owner');
  const stray = 'stray-cookie-value-0123456789abcdef';
  store.saveSession(createHash('sha256').update(stray).digest('hex'), 'owner', Date.now() + 60_000);
  assert.equal((await reduced.inject({ url: '/api/session', headers: { cookie: 'ki_session=' + stray } })).statusCode, 401);
  assert.equal(store.sessionActor(createHash('sha256').update(stray).digest('hex'), Date.now()), null);
});
