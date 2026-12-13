import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { HTTPMethods } from 'fastify';
import { chromium } from 'playwright';
import { createApi } from '../../src/api.js';
import type { Keyframe } from '../../src/contracts.js';
import { assetDir, inspectMedia } from '../../src/media.js';
import { Store } from '../../src/store.js';
import { productionWeb, temporary, testConfig } from '../fixtures.js';
import { makeScreenVideo } from '../screen-fixtures/synthetic.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

test('Chrome plays a keyframe, creates and approves knowledge from it, shows reasons and records an exclusion', { timeout: 180_000 }, async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  await stat(join(productionWeb, 'index.html'));
  const store = new Store(config);
  const app = createApi(config, store, productionWeb);
  const browser = await chromium.launch({ executablePath: config.chromium });
  t.after(async () => { await browser.close(); await app.close(); store.close(); await temp.cleanup(); });

  const project = store.createProject('local', { name: '場面画像 試験' });
  const video = await makeScreenVideo(config, temp.path);
  const info = await inspectMedia(config, video);
  const assetId = randomUUID();
  const directory = assetDir(config, assetId);
  await mkdir(directory, { recursive: true });
  await copyFile(video, join(directory, 'original.mp4'));
  const registered = store.registerAsset(project.id, 'local', assetId,
    { name: '設備点検.mp4', path: 'original.mp4', size: (await stat(video)).size, sha256: 'x', info }, 'Fast', 'camera');
  store.cancel(registered.job.id);
  store.prepare(assetId, { playback: 'original.mp4', audio: null, playbackOffsetUs: 0 });
  const frames = [[2_000_000, 'cut', []], [5_000_000, 'overlay', [8_000_000]]] as const;
  const keyframes: Keyframe[] = [];
  for (const [timeUs, cause, appearances] of frames) {
    const id = randomUUID();
    await writeFile(join(directory, id + '.png'), png);
    store.addEvidence({ id, assetId, kind: 'image', path: id + '.png', pts: String(timeUs / 1000), timeBase: '1/1000', startUs: timeUs,
      endUs: null, reason: '場面画像 ' + cause, parentId: null });
    keyframes.push({ evidenceId: id, pts: String(timeUs / 1000), timeUs, appearances: [...appearances], cause, textness: 0.2 });
  }
  store.setKeyframes(assetId, keyframes);
  store.addCandidate(assetId, null, {
    kind: '注意', title: '画像だけの推定', conditions: '', related: [],
    claims: [{ text: '盤面の表示が停止している', source: '推定', segmentIds: [], evidenceIds: [keyframes[1]!.evidenceId] }],
    questions: ['OCRがなく画像の文字を検査できません。原本で確認してください。'],
  });

  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  page.setDefaultTimeout(18_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const origin = 'http://127.0.0.1:4318';
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.endsWith('/events')) return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: []\n\n' });
    const headers = { ...await req.allHeaders(), host: url.host };
    delete (headers as Record<string, string>)['content-length'];
    const response = await app.inject({ method: req.method() as HTTPMethods, url: url.pathname + url.search, headers,
      payload: req.postDataBuffer() || undefined });
    const responseHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) {
      responseHeaders[name] = Array.isArray(value) ? value.join(', ') : String(value);
    }
    await route.fulfill({ status: response.statusCode, headers: responseHeaders, body: response.rawPayload });
  });

  await page.goto(origin + '/#a/' + assetId);
  await page.getByRole('heading', { name: '設備点検.mp4' }).waitFor();
  const timeline = page.getByRole('region', { name: '場面画像のタイムライン' });
  await timeline.waitFor();
  const items = timeline.getByRole('listitem');
  assert.equal(await items.count(), 2);
  assert.match(await items.nth(0).textContent() ?? '', /カット/);
  assert.match(await items.nth(1).textContent() ?? '', /部分変化/);
  assert.match(await items.nth(1).textContent() ?? '', /再登場\s*00:08\.000/);

  // 場面画像から原本のその時刻へ移動する
  await timeline.getByRole('button', { name: '00:05.000 の場面へ移動' }).click();
  await page.getByLabel('原本の再生位置', { exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('output[aria-label="原本の再生位置"]')?.textContent === '00:05.000');
  await timeline.getByRole('button', { name: '00:08.000 の再登場へ移動' }).click();
  await page.waitForFunction(() => document.querySelector('output[aria-label="原本の再生位置"]')?.textContent === '00:08.000');

  // 画像から知識を作り、承認する（出典は映像、根拠は場面画像）
  await timeline.getByRole('button', { name: '00:02.000 の場面画像から知識を作る' }).click();
  const claim = page.getByRole('group', { name: '記述と根拠' });
  await claim.getByLabel('出典の種別').waitFor();
  assert.equal(await claim.getByLabel('出典の種別').inputValue(), '映像');
  assert.equal(await claim.getByRole('checkbox', { name: /画像/ }).count(), 2);
  assert.equal(await claim.getByRole('checkbox', { name: /場面画像 cut/ }).isChecked(), true);
  assert.equal(await claim.getByRole('checkbox', { name: /場面画像 overlay/ }).isChecked(), false);
  await page.getByRole('textbox', { name: 'タイトル' }).fill('起動直後の盤面');
  await claim.getByLabel('記述', { exact: true }).fill('起動直後は盤面に初期画面が表示される');
  await page.getByRole('button', { name: '知識を保存' }).click();
  await page.getByText('知識の下書きを保存しました。').waitFor();
  const saved = store.items(assetId).find((entry) => entry.draft.body.title === '起動直後の盤面');
  assert.ok(saved);
  assert.deepEqual(saved.draft.body.claims[0]!.evidenceIds, [keyframes[0]!.evidenceId]);
  assert.equal(saved.draft.body.claims[0]!.source, '映像');
  // 映像の記述は引用した画像と時刻を表示する
  const view = page.locator('.claim-view', { hasText: '起動直後は盤面に初期画面が表示される' });
  await view.getByText('引用した画像').waitFor();
  await view.getByRole('button', { name: '00:02.000' }).waitFor();
  await page.getByLabel('記述ごとの内容と根拠を原本で確認しました。').check();
  await page.getByRole('button', { name: 'この版を承認' }).click();
  await page.getByText('根拠を確認した知識の版を承認しました。').waitFor();
  assert.equal(store.items(assetId).find((entry) => entry.id === saved.id)!.status, 'approved');

  // 推定の記述は理由を目立つ位置に表示する
  await page.getByRole('button', { name: /画像だけの推定/ }).click();
  const reason = page.getByRole('note', { name: '推定の理由' });
  await reason.waitFor();
  assert.match(await reason.textContent() ?? '', /OCRがなく画像の文字を検査できません/);
  assert.match(await reason.textContent() ?? '', /承認には人の確認が必要/);

  // 場面画像を外す：ページ内の確認を経て、除外として記録される
  page.on('dialog', (dialog) => { errors.push('window dialog: ' + dialog.message()); void dialog.dismiss(); });
  await timeline.getByRole('button', { name: '00:05.000 の場面画像を外す' }).click();
  const confirm = page.getByRole('alertdialog', { name: /00:05\.000 の場面画像を外しますか/ });
  await confirm.waitFor();
  await confirm.getByRole('button', { name: 'やめる' }).click();
  assert.equal(store.asset(assetId).keyframes.length, 2, 'cancelling keeps the keyframe');
  await timeline.getByRole('button', { name: '00:05.000 の場面画像を外す' }).click();
  await confirm.getByRole('button', { name: '場面画像を外す' }).click();
  await page.getByText('場面画像を外しました。').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('.keyframe-item').length === 1);
  const after = store.asset(assetId);
  assert.deepEqual(after.keyframes.map((keyframe) => keyframe.evidenceId), [keyframes[0]!.evidenceId]);
  assert.deepEqual(after.keyframeExclusions, [{ pts: keyframes[1]!.pts, timeUs: 5_000_000 }]);
  assert.deepEqual(errors, []);
});
