import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createApi } from '../src/api.js';
import type { MediaInfo } from '../src/contracts.js';
import { Store } from '../src/store.js';
import { temporary, testConfig } from './fixtures.js';

const video: MediaInfo = {
  originUs: 0, durationUs: 8_000_000, format: 'matroska', audio: null,
  video: { index: 0, startUs: 0, timeBase: '1/1000', width: 320, height: 240, codec: 'ffv1',
    frameRate: '20/1', vfr: true, rotation: 0 },
};

/** 埋め込みの代わりに、文字列「警報」を含む候補へ高い点を返す偽のPython。 */
const fakeModel = `#!/usr/bin/env bun
const fs = require('node:fs');
if (fs.realpathSync(process.argv[2]) !== fs.realpathSync('models/infer.py')) throw new Error('Unexpected model adapter');
let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  const { texts } = JSON.parse(input);
  console.log('KI_JSON ' + JSON.stringify(texts.map((text) => (text.includes('警報') ? 1 : 0))));
});
`;

test('semantic search keeps approved knowledge from older assets and drops revoked revisions', async (t) => {
  const temp = await temporary();
  const python = join(temp.path, 'fake-python.mjs');
  await writeFile(python, fakeModel);
  await chmod(python, 0o755);
  const config = testConfig(temp.path, { KI_MODEL_PYTHON: python, KI_EMBEDDING_MODEL: 'fake-embedding' });
  const store = new Store(config);
  const app = createApi(config, store);
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const project = store.createProject('local', { name: '保全' });

  const publish = (text: string) => {
    const { asset } = store.registerAsset(project.id, 'local', randomUUID(), {
      name: 'test.mkv', path: 'original.mkv', size: 100, sha256: randomUUID(), info: video,
    }, 'Fast');
    const speech = [{ id: 'a', startUs: 0, endUs: 2_000_000, text }];
    const transcriptId = store.addTranscript(asset.id, speech, 'Whisper', '原本', null);
    const item = store.saveKnowledge(asset.id, 'local', { base: null, transcriptId, body: {
      kind: '判断基準', title: [...text].slice(0, 20).join(''), conditions: '',
      claims: [{ text, source: '発話', segmentIds: ['a'], evidenceIds: [] }], questions: [], related: [],
    } });
    store.approve(item.id, 'local', item.draftId!);
    return { item, asset, transcriptId, speech };
  };

  // 最も古い資料の知識。以前は「新しい順の上位250件」で絞り込んでいたため、意味検索の結果から消えていた。
  const oldest = publish('警報灯が点灯したらポンプを停止します。');
  const revoked = publish('警報音が続くときは弁を閉じます。');
  for (let i = 0; i < 260; i++) publish('定期点検の記録 ' + i + ' 番を保管します。');

  const url = '/api/search?q=' + encodeURIComponent('警報灯') + '&semantic=yes';
  const found = (await app.inject(url)).json();
  assert.equal(found.method, '意味検索', JSON.stringify(found));
  assert.equal(found.hits[0].id, oldest.item.id);
  assert.equal(found.hits[0].revisionId, oldest.item.draftId);

  // 文字起こしの変更で承認が失効した知識は、語句検索の候補に入らず、意味検索にも出ない。
  const both = '/api/search?q=' + encodeURIComponent('警報') + '&semantic=yes';
  assert.deepEqual(new Set((await app.inject(both)).json().hits.slice(0, 2).map((hit: { id: string }) => hit.id)),
    new Set([oldest.item.id, revoked.item.id]));
  store.saveTranscript(revoked.asset.id, 'local', { base: revoked.transcriptId,
    segments: [{ ...revoked.speech[0], text: '異音が続くときは弁を閉じます。' }] });
  const after = (await app.inject(both)).json();
  assert.ok(after.hits.some((hit: { id: string }) => hit.id === oldest.item.id));
  assert.ok(!after.hits.some((hit: { id: string }) => hit.id === revoked.item.id), JSON.stringify(after.hits));

  // 公開中かの照会は版の id で行い、他人の版や不明な版は返さない。
  assert.deepEqual(store.published('local', [oldest.item.draftId!, 'unknown']), new Set([oldest.item.draftId]));
  assert.deepEqual(store.published('stranger', [oldest.item.draftId!]), new Set());
});
