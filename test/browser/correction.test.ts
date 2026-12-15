import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { createApi } from '../../src/api.js';
import { processClaim } from '../../src/pipeline.js';
import { Store } from '../../src/store.js';
import { productionWeb, temporary, testConfig } from '../fixtures.js';
import { injectPage } from './in-memory.js';

test('既存の文字起こしを文脈で補正し、差分の一部だけを採用する', { timeout: 90_000 }, async t => {
  const temp = await temporary();
  const runner = join(temp.path, 'model');
  const config = testConfig(temp.path, { KI_KNOWLEDGE_MODEL: 'example', KI_KNOWLEDGE_RUNTIME: 'mlx',
    KI_MLX_PYTHON: runner, KI_JA_ASR_DIR: '0' });
  const store = new Store(config);
  const app = createApi(config, store, productionWeb);
  const browser = await chromium.launch({ executablePath: config.chromium });
  t.after(async () => { await browser.close(); await app.close(); store.close(); await temp.cleanup(); });
  await writeFile(runner, `#!/usr/bin/env bun
const {batches} = await Bun.stdin.json()
const input=JSON.parse(batches[0][1].content)
if (process.argv[3] !== 'correction-mlx' || !input.校正対象.includes('最後に確認します') ||
    input.候補.length !== 2 || input.資料.name !== '記録の読み方' || input.資料.glossary[0].reading !== 'かいとう') throw Error()
console.log('KI_JSON ' + JSON.stringify([JSON.stringify({accept:['c1','c2'],edits:[]})]))
`, { mode: 0o700 });
  const project = store.createProject('local', { name: '記録の読み方' });
  store.setTerms(project.id, 'local', [{ spelling: '回答', reading: 'かいとう', alias: '解答', approved: true }]);
  const id = randomUUID();
  const segments = ['最初の解答です。', '次の解答です。', 'インフォディカを最後に確認します。'].map((text, i) =>
    ({ id: 'segment-' + i, text, startUs: i * 1e6, endUs: (i + 1) * 1e6 }));
  const { job, asset } = store.registerTranscriptAsset(project.id, 'local', id,
    { name: '字幕.srt', path: 'text.srt', size: 4, sha256: 'test' },
    { provider: '字幕', timeSource: '原本時刻', segments, timed: true, speakers: [] });
  store.cancel(job.id);
  const endpoint = '/api/assets/' + id;
  assert.equal((await app.inject({ method: 'POST', url: endpoint + '/jobs',
    payload: { scope: 'correction', mode: 'Balanced', base: 'old' } })).statusCode, 409);
  const page = await browser.newPage();
  const origin = 'http://127.0.0.1:4518';
  await injectPage(page, app, origin);
  await page.goto(origin + '/#a/' + id + '?tab=transcript');
  await page.getByRole('button', { name: 'LLMで補正' }).click();
  await page.getByText('補正案を作成中…', { exact: true }).waitFor();
  const claim = store.claim()!;
  assert.equal(claim.scope, 'correction');
  await processClaim(config, store, claim);
  assert.equal(store.job(claim.id).state, 'succeeded', store.job(claim.id).error ?? '');
  assert.equal(store.asset(id).transcriptId, asset.transcriptId);
  assert.equal(store.transcripts(id).length, 2);
  const candidate = store.transcripts(id)[0];
  assert.equal((await app.inject({ method: 'POST', url: endpoint + '/transcripts/' + candidate.id + '/adopt',
    payload: { base: asset.transcriptId, selected: ['segment-2'] } })).statusCode, 422);
  await page.reload();
  const review = page.locator('.correction-review');
  await review.getByText('次の回答です。').waitFor();
  await review.getByRole('checkbox', { name: '採用' }).last().uncheck();
  await review.getByRole('button', { name: '選んだ 1 件を採用' }).click();
  await review.getByText(/採用したLLM補正/).waitFor();
  const final = store.transcript(id, store.asset(id).transcriptId)!;
  assert.equal(final.parent, asset.transcriptId);
  assert.deepEqual(final.segments, [{ ...segments[0], text: '最初の回答です。' }, ...segments.slice(1)]);
  assert.deepEqual(store.transcript(id, asset.transcriptId)!.segments, segments);

  await page.getByText('名寄せ辞書・再補正').click();
  const dictionary = page.locator('.term-editor');
  await dictionary.getByRole('button', { name: '用語を追加' }).click();
  await dictionary.getByLabel('正式表記').last().fill('Informatica');
  await dictionary.getByLabel('別名・誤認識').last().fill('インフォディカ');
  await dictionary.getByLabel('読み', { exact: true }).last().fill('インフォマティカ');
  await dictionary.getByRole('button', { name: '保存して辞書だけで名寄せ' }).click();
  await page.getByText('保存済みの辞書で補正案を作成します。').waitFor();
  const normalization = store.claim()!;
  assert.equal(normalization.scope, 'dictionary');
  await processClaim(config, store, normalization);
  assert.equal(store.job(normalization.id).state, 'succeeded');
  await page.reload();
  await review.getByText('Informaticaを最後に確認します。').waitFor();
  assert.equal(store.approvedTerms(project.id).length, 2);
  assert.equal(store.asset(id).transcriptId, final.id);
});
