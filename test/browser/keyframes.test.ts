import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { injectPage } from './in-memory.js';
import sharp from 'sharp';
import { chromium } from 'playwright';
import { createApi } from '../../src/api.js';
import type { Keyframe } from '../../src/contracts.js';
import { assetDir, inspectMedia } from '../../src/media.js';
import { Store } from '../../src/store.js';
import { productionWeb, temporary, testConfig } from '../fixtures.js';
import { makeScreenVideo } from '../screen-fixtures/synthetic.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

test('Chromium でレクチャーを確認・修正し、既存の画像引用と承認を維持する', { timeout: 180_000 }, async (t) => {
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
  const keyframeTimes = [[2_000_000, 'cut', []], [5_000_000, 'overlay', [8_000_000]]] as const;
  const keyframes: Keyframe[] = [];
  for (const [timeUs, cause, appearances] of keyframeTimes) {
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
  const origin = `http://${config.host}:${config.port}`;
  await injectPage(page, app, origin);

  await page.goto(origin + '/#a/' + assetId);
  await page.getByRole('heading', { name: '設備点検.mp4' }).waitFor();
  assert.equal(await page.locator('.keyframe-strip').count(), 0);
  assert.equal(await page.getByRole('button', { name: /知識を作る/ }).count(), 0);
  // 5.025 秒は 20fps のフレーム間。直前の 5.000 秒に戻ると前のポイントになってしまう。
  const segments = [0, 2, 5.025, 8].map((n, i) => ({
    id: 's' + i, startUs: n * 1e6, endUs: (n + 1) * 1e6, text: '説明 ' + i,
  }));
  store.addTranscript(assetId, segments, 'test', '原本時刻', null);
  const frames = segments.map(s => store.addEvidence({
    assetId, id: randomUUID(), path: 'frame-' + s.id + '.webp', kind: 'image', timeBase: '1/1000',
    startUs: s.startUs, pts: String(s.startUs / 1000), endUs: null, parentId: null, reason: '変化',
    scene: { kind: 'cut', capture: 'camera', roi: null },
  }));
  for (const frame of frames) await writeFile(join(directory, frame.path), await sharp(png).webp().toBuffer());
  store.saveLectures(assetId, store.lectureSource(assetId).key, [0, 2].map(i => {
    const images = frames.slice(i, i + 2).map(f => f.id);
    return { title: '説明の見出し' + i, note: 'ポイントの説明' + i, basis: 'multimodal',
      startUs: segments[i].startUs, endUs: segments[i + 2]?.startUs ?? info.durationUs,
      segmentIds: segments.slice(i, i + 2).map(s => s.id), imageIds: images, highlights: images };
  }));
  await page.reload();
  const panel = page.getByRole('region', { name: 'レクチャーの確認' });
  await panel.getByText('ポイントの説明0').waitFor();
  assert.equal(await panel.locator('.lecture-speech button').count(), 2);
  assert.equal(await panel.locator('.scene-shot').count(), 2);
  await panel.getByRole('button', { name: '00:02.000 の場面へ移動' }).click();
  await page.waitForFunction(() => document.querySelector('output[aria-label="原本の再生位置"]')?.textContent === '00:02.000');
  await panel.getByRole('button', { name: '合っている' }).click();
  await page.waitForFunction(() => {
    const video = document.querySelector('video');
    return video && !video.seeking && Math.abs(video.currentTime - 5.025) < .001;
  });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.locator('output[aria-label="原本の再生位置"]').filter({ hasText: '00:05.025' }).waitFor();
  await panel.getByText('ポイントの説明2').waitFor();
  await panel.getByRole('button', { name: /説明 3/ }).click();
  await page.waitForFunction(() => document.querySelector('output[aria-label="原本の再生位置"]')?.textContent === '00:08.000');
  await panel.getByRole('button', { name: '修正する' }).click();
  await panel.getByLabel('レクチャーの見出し').fill('手順の確認');
  await panel.getByLabel('注釈', { exact: true }).fill('修正した説明');
  await panel.getByRole('button', { name: '修正して保存' }).click();
  await panel.getByText('全 2 件を確認済み').waitFor();
  await page.reload();
  await panel.getByRole('button', { name: '次へ' }).click();
  await panel.getByText('修正した説明').waitFor();
  await panel.getByText('元の AI 注釈を見る').click();
  await panel.getByText('ポイントの説明2').waitFor();
  assert.deepEqual(store.lectures(assetId).map(p => p.status), ['accepted', 'edited']);
  assert.equal(store.items(assetId).length, 1);

  // 既存の画像参照への直リンクは維持する。
  await page.goto(origin + '/#a/' + assetId + '?evidence=' + keyframes[0]!.evidenceId);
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

  // 既存の除外 API は引き続き使える。
  const removed = await app.inject({ method: 'DELETE', url: '/api/evidence/' + keyframes[1]!.evidenceId });
  assert.equal(removed.statusCode, 200);
  const after = store.asset(assetId);
  assert.deepEqual(after.keyframes.map((keyframe) => keyframe.evidenceId), [keyframes[0]!.evidenceId]);
  assert.deepEqual(after.keyframeExclusions, [{ pts: keyframes[1]!.pts, timeUs: 5_000_000 }]);
  assert.deepEqual(errors, []);
});
