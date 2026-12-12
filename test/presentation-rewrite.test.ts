import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { Problem } from '../src/config.js';
import { plainLanguage } from '../src/presentation/rewrite.js';
import { temporary, testConfig } from './fixtures.js';

/** 書き換えの依頼として送られる本文（system と user の2通）。 */
type ChatRequest = { model: string; messages: [{ content: string }, { content: string }] };

/** チャット補完APIを模した一時サーバー。固定の返答を返し、受け取った依頼を記録する。 */
async function withModel<T>(reply: string | number, run: (url: string, requests: { path: string; body: ChatRequest }[]) => Promise<T>) {
  const requests: { path: string; body: ChatRequest }[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
      requests.push({ path: request.url ?? '', body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as ChatRequest });
      if (typeof reply === 'number') { response.statusCode = reply; response.end('{}'); return; }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: reply } }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try { return await run('http://127.0.0.1:' + (server.address() as AddressInfo).port, requests); }
  finally { await new Promise<void>((resolve) => server.close(() => resolve())); }
}

async function configFor(url: string | null) {
  const dir = await temporary();
  const config = testConfig(dir.path, url ? { KI_LLM_URL: url, KI_LLM_MODEL: 'test-model' } : {});
  return { config, cleanup: dir.cleanup };
}

const original = '圧力が0.4MPaを下回ったら、必ずバルブを閉めてください。開けたまま運転することは禁止です。';
const context = { kind: '手順', title: 'ポンプ点検' };
const problem = (status: number) => (error: unknown) => error instanceof Problem && error.statusCode === status;

test('モデルがなければ503', async () => {
  const { config, cleanup } = await configFor(null);
  try { await assert.rejects(plainLanguage(config, original, context), problem(503)); } finally { await cleanup(); }
});

test('言い換えを返し、数値と否定が保たれていれば problems は空', async () => {
  const text = '水の圧力が0.4MPaより下がったときは、必ずバルブを閉めましょう。バルブを開けたまま動かすのは禁止です。';
  await withModel(JSON.stringify({ text }), async (url, requests) => {
    const { config, cleanup } = await configFor(url);
    try {
      const result = await plainLanguage(config, original, context);
      assert.deepEqual(result, { text, problems: [] });
      assert.equal(requests.length, 1);
      assert.equal(requests[0]!.path, '/chat/completions');
      assert.equal(requests[0]!.body.model, 'test-model');
      const [system, user] = requests[0]!.body.messages;
      assert.match(system.content, /やさしい日本語/);
      assert.match(system.content, /80〜200字/);
      assert.deepEqual(JSON.parse(user.content), { kind: '手順', title: 'ポンプ点検', text: original });
    } finally { await cleanup(); }
  });
});

test('コードフェンス付きのJSONも読み、前後の空白は取り除く', async () => {
  await withModel('```json\n{"text": "  圧力が0.4MPaを下回ったら、バルブを閉めます。開けたままにするのは禁止です。  "}\n```', async (url) => {
    const { config, cleanup } = await configFor(url);
    try {
      const result = await plainLanguage(config, original, context);
      assert.equal(result.text, '圧力が0.4MPaを下回ったら、バルブを閉めます。開けたままにするのは禁止です。');
      assert.deepEqual(result.problems, []);
    } finally { await cleanup(); }
  });
});

test('数値の欠落・追加と否定の反転を problems に入れ、text はそのまま返す', async () => {
  const text = '圧力が下がったら、バルブを閉めます。0.8MPaで運転を再開します。バルブは開けたまま運転してもよいです。';
  await withModel(JSON.stringify({ text }), async (url) => {
    const { config, cleanup } = await configFor(url);
    try {
      const result = await plainLanguage(config, original, context);
      assert.equal(result.text, text);
      assert.equal(result.problems.length, 3);
      assert.match(result.problems[0]!, /欠けて.*0\.4mpa/);
      assert.match(result.problems[1]!, /加わって.*0\.8mpa/);
      assert.match(result.problems[2]!, /否定/);
    } finally { await cleanup(); }
  });
});

test('モデルの出力が不正なら502', async () => {
  for (const reply of ['JSONではありません', JSON.stringify({ other: 1 }), JSON.stringify({ text: '   ' }), JSON.stringify({ text: 5 }), 'null']) {
    await withModel(reply, async (url) => {
      const { config, cleanup } = await configFor(url);
      try { await assert.rejects(plainLanguage(config, original, context), problem(502)); } finally { await cleanup(); }
    });
  }
});

test('モデルのサーバーがエラーなら502、接続先の許可の確認は呼び出し側の関数に渡る', async () => {
  await withModel(500, async (url) => {
    const { config, cleanup } = await configFor(url);
    try { await assert.rejects(plainLanguage(config, original, context), problem(502)); } finally { await cleanup(); }
  });
  await withModel(JSON.stringify({ text: original }), async (url) => {
    const { config, cleanup } = await configFor(url);
    const origins: string[] = [];
    try {
      await plainLanguage(config, original, context, undefined, (origin) => { origins.push(origin); });
      assert.deepEqual(origins, [url]);
      await assert.rejects(plainLanguage(config, original, context, undefined, () => { throw new Problem(403, '未許可'); }), problem(403));
    } finally { await cleanup(); }
  });
});

test('1500字を超える候補は切り詰める', async () => {
  await withModel(JSON.stringify({ text: 'あ'.repeat(2000) }), async (url) => {
    const { config, cleanup } = await configFor(url);
    try { assert.equal((await plainLanguage(config, 'あ', context)).text.length, 1500); } finally { await cleanup(); }
  });
});
