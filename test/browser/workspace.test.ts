import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import type { HTTPMethods } from 'fastify';
import { createApi } from '../../src/api.js';
import { processClaim } from '../../src/pipeline.js';
import { run } from '../../src/process.js';
import { Store } from '../../src/store.js';
import { hasJapaneseAudio, hasLocalAsr, multipart, productionWeb, syntheticInput, temporary, testConfig } from '../fixtures.js';
import { eventually, testProcesses } from './processes.js';

const live = process.env.KI_TEST_LIVE_SERVER === '1';
test('Chrome reviews and approves real analysis, then opens the offline package ' + (live ? '(live HTTP)' : '(in-memory HTTP)'), {
  skip: !hasJapaneseAudio() || !hasLocalAsr() ? 'Local ASR and Japanese fixture audio are required' : false,
  timeout: 180_000,
}, async (t) => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  await stat(join(productionWeb, 'index.html'));
  const path = await syntheticInput(config, temp.path);
  const bytes = await readFile(path);
  let store = new Store(config);
  let app = live ? undefined : createApi(config, store);
  const processes = live ? testProcesses(config) : undefined;
  const browser = await chromium.launch({ executablePath: config.chromium });
  t.after(async () => {
    await browser.close();
    await processes?.dispose();
    await app?.close();
    store.close();
    await temp.cleanup();
  });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1050 } });
  page.setDefaultTimeout(18_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const origin = processes ? await processes.startApi() : `http://${config.host}:${config.port}`;
  // Chrome loads the production build. The test adapter routes HTTP to Fastify inject without a listener.
  if (!live) await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname.endsWith('/events')) {
      return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: []\n\n' });
    }
    const headers = { ...await req.allHeaders(), host: url.host };
    delete (headers as Record<string, string>)['content-length'];
    let payload = req.postDataBuffer() || undefined;
    if (req.method() === 'POST' && url.pathname.endsWith('/assets')) {
      const type = (headers as Record<string, string>)['content-type'];
      const boundary = type?.match(/boundary=(.*)/)?.[1];
      assert.ok(boundary);
      // CDP may omit body bytes for multipart files. Supply the same file selected in Chrome.
      if (!payload?.includes(bytes)) payload = multipart(bytes, '点灯確認.mkv', boundary).payload;
    }
    const response = await app!.inject({ method: req.method() as HTTPMethods, url: url.pathname + url.search, headers, payload });
    const responseHeaders: Record<string, string> = {};
    for (const [name, value] of Object.entries(response.headers)) if (value !== undefined) {
      responseHeaders[name] = Array.isArray(value) ? value.join(', ') : String(value);
    }
    await route.fulfill({ status: response.statusCode, headers: responseHeaders, body: response.rawPayload });
  });

  await page.goto(origin);
  await page.getByRole('button', { name: '＋ 新規プロジェクト' }).click();
  await page.getByLabel('プロジェクト名').fill('設備保全 実ブラウザ試験');
  await page.getByLabel('何ができるようになってほしいですか？').fill('ポンプ AX-12 の点灯を確認できる');
  await page.getByRole('button', { name: '作成', exact: true }).click();
  await page.getByRole('heading', { name: '設備保全 実ブラウザ試験' }).waitFor();
  await page.getByText('目標　ポンプ AX-12 の点灯を確認できる').waitFor();
  await page.getByRole('button', { name: '用語辞書' }).click();
  await page.getByRole('button', { name: '用語を追加' }).click();
  await page.getByLabel('表記', { exact: true }).fill('点灯');
  await page.getByLabel('読み', { exact: true }).fill('てんとう');
  await page.getByLabel('承認済み', { exact: true }).check();
  await page.getByRole('button', { name: '辞書を保存' }).click();
  await page.getByText('用語辞書を保存しました。').waitFor();
  await page.getByRole('button', { name: '素材', exact: true }).click();
  await page.getByLabel('動画・音声ファイル').setInputFiles(path);
  await page.getByLabel('撮影・録音した内容をこのプロジェクトで使う同意を得ています。').check();
  await page.getByRole('button', { name: '取り込んで解析' }).click();
  await page.getByRole('heading', { name: '点灯確認.mkv' }).waitFor();
  const assetId = new URL(page.url()).hash.slice(3).split('?')[0];
  assert.ok(assetId);
  const job = store.jobs(assetId)[0];
  if (processes) {
    processes.startWorker();
    await eventually(() => store.job(job.id).stage === '文字起こし');
    await processes.stopWorker('SIGKILL');
    assert.equal(store.job(job.id).state, 'running');
    const prepared = store.step(job.id, 'media');
    assert.ok(prepared);
    processes.startWorker();
    await eventually(() => store.job(job.id).state === 'succeeded');
    assert.equal(store.job(job.id).attempts, 2);
    assert.deepEqual(store.step(job.id, 'media'), prepared);
  } else {
    let failure: unknown;
    await processClaim(config, store, store.claim()!, { onError(error) { failure = error; } });
    assert.ifError(failure);
  }
  const asset = store.asset(assetId);
  assert.ok(asset.groups.some((group) => group.evidenceIds.length));
  const transcript = store.transcript(assetId, asset.transcriptId)!;
  if (config.japaneseAsr) assert.match(transcript.provider, /ja-t3-160/);
  else assert.equal(transcript.timeSource, 'ASR発話区間');
  await page.getByText(transcript.provider + ' · ' + transcript.timeSource, { exact: true }).waitFor();
  const player = page.getByLabel('閲覧用動画');
  await page.waitForFunction(() => {
    const video = document.querySelector<HTMLVideoElement>('video[aria-label="閲覧用動画"]');
    return !!video && video.readyState >= 2 && video.duration >= 7;
  });
  const at = await page.getByRole('button', { name: /の発話へ移動/ }).first().getAttribute('aria-label');
  assert.ok(at);
  await page.getByRole('button', { name: /の発話へ移動/ }).first().click();
  await page.locator('.transcript-row.current').first().waitFor();

  await page.getByRole('button', { name: '文字起こしを編集' }).click();
  const editable = page.getByLabel('発話', { exact: true });
  const corrected = (await editable.inputValue()).replace('転倒', '点灯') + ' 対象 AX-12。';
  await editable.fill(corrected);
  await page.getByRole('button', { name: '採用版を保存' }).click();
  await page.getByText('文字起こしの採用版を保存しました。').waitFor();
  assert.match(store.transcript(asset.id, store.asset(asset.id).transcriptId)!.segments[0].text, /対象 AX-12/);

  await page.getByRole('button', { name: '根拠候補', exact: true }).click();
  await page.getByRole('button', { name: '採用', exact: true }).first().click();
  await page.getByText('画像候補を採用しました。').waitFor();
  await page.getByRole('button', { name: '採用済み', exact: true }).waitFor();
  const capture = page.getByRole('heading', { name: '根拠の切り出し' }).locator('..').locator('..');
  await capture.getByText('動画・音声の区間を指定').click();
  await capture.getByLabel('種類').selectOption('video');
  await capture.getByLabel('開始（秒）').fill('3.8');
  await capture.getByLabel('終了（秒）').fill('5.3');
  await capture.getByRole('button', { name: 'クリップを保存' }).click();
  await page.getByText('原本から根拠を切り出しました。').waitFor();
  await capture.getByLabel('種類').selectOption('audio');
  await capture.getByLabel('開始（秒）').fill('0.45');
  await capture.getByLabel('終了（秒）').fill('1.2');
  await capture.getByRole('button', { name: 'クリップを保存' }).click();
  await page.getByText('原本から根拠を切り出しました。').waitFor();
  const candidates = page.getByLabel('対象の発話・映像区間');
  const firstGroup = await candidates.locator('option').first().getAttribute('value');
  assert.ok(firstGroup);
  await candidates.selectOption(firstGroup);
  await page.getByRole('button', { name: '知識に追加', exact: true }).first().click();
  await page.getByLabel('知識の型').selectOption('判断基準');
  await page.getByLabel('タイトル', { exact: true }).fill('警報灯 AX-12 が点灯したときの判断');
  await page.getByLabel('記述', { exact: true }).fill('警報灯が点灯したら運転を停止する。');
  await page.getByRole('checkbox', { name: /原音 · 担当者が指定した時刻/ }).check();
  await page.getByRole('checkbox', { name: /動画 · 担当者が指定した時刻/ }).check();
  await page.getByRole('button', { name: '知識を保存' }).click();
  await page.getByText('知識の下書きを保存しました。').waitFor();
  await page.getByLabel('記述ごとの内容と根拠を原本で確認しました。').check();
  await page.getByRole('button', { name: 'この版を承認' }).click();
  await page.getByText('根拠を確認した知識の版を承認しました。').waitFor();

  // 動画と原音はアプリ内で確認する。原音は preload="none" なので読み込みを開始する。
  for (const kind of ['video', 'audio']) {
    const duration = await page.locator('.knowledge-body .claim-media').locator(kind).evaluate(async (media: HTMLMediaElement) => {
      if (!media.readyState) await new Promise<void>((resolve, reject) => {
        media.addEventListener('loadedmetadata', () => resolve(), { once: true });
        media.addEventListener('error', () => reject(new Error('根拠を読み込めません。')), { once: true });
        media.preload = 'metadata';
        media.load();
      });
      return media.duration;
    });
    assert.ok(duration > .5, kind);
  }

  const output = process.env.KI_TEST_OUTPUT;
  if (output) {
    await mkdir(output, { recursive: true });
    await page.screenshot({ path: join(output, 'knowledge-review.png'), fullPage: true });
  }
  await page.getByRole('button', { name: '資料出力', exact: true }).click();
  await page.getByLabel('出力対象').selectOption('approved');
  await page.getByLabel('ファイル形式').selectOption('zip');
  const link = page.getByRole('link', { name: '資料をダウンロード' });
  const archive = join(temp.path, 'package.zip');
  if (live) {
    const pending = page.waitForEvent('download');
    await link.click();
    const download = await pending;
    await download.saveAs(archive);
  } else {
    // Native downloads use a separate connection. Read the same link inside Chrome's routed context.
    const data = await link.evaluate(async (element: HTMLAnchorElement) => {
      const response = await fetch(element.href);
      return { status: response.status, name: response.headers.get('content-disposition'),
        contents: Array.from(new Uint8Array(await response.arrayBuffer())) };
    });
    assert.equal(data.status, 200);
    assert.match(data.name || '', /\.zip/);
    assert.deepEqual(data.contents.slice(0, 4), [80, 75, 3, 4]);
    await writeFile(archive, Uint8Array.from(data.contents));
  }
  const unzip = join(temp.path, 'unzip');
  await mkdir(unzip);
  await run('unzip', ['-q', archive, '-d', unzip]);
  const offline = await browser.newContext({ offline: true });
  const report = await offline.newPage();
  await report.goto(pathToFileURL(resolve(unzip, 'index.html')).href);
  await report.getByRole('heading', { name: '警報灯 AX-12 が点灯したときの判断' }).waitFor();
  assert.equal(await report.locator('img').first().evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0), true);
  // 公開用の資料では、両方のクリップを原本の時刻と抽出理由からたどれること。
  assert.equal(await report.locator('video, audio').count(), 0);
  assert.deepEqual((await report.locator('.claim p').filter({ hasText: /^原本 / }).allTextContents()).sort(), [
    '原本 00:00:00.450 · 担当者が指定した時刻',
    '原本 00:00:03.800 · 担当者が指定した時刻',
  ]);
  await offline.close();

  if (processes) {
    await processes.stopApi();
    await page.getByText('再接続中').waitFor();
    await processes.stopWorker();
    assert.equal(await processes.startApi(), origin);
    processes.startWorker();
    await page.getByText('再接続中').waitFor({ state: 'hidden' });
  } else {
    await page.goto('about:blank');
    await app!.close();
    store.close();
    store = new Store(config);
    app = createApi(config, store);
  }
  await page.goto(origin + '/#search');
  await page.getByLabel('検索語').fill('点灯');
  await page.getByRole('button', { name: '検索', exact: true }).click();
  const hit = page.getByRole('link', { name: '警報灯 AX-12 が点灯したときの判断' });
  await hit.click();
  await page.getByRole('heading', { name: '警報灯 AX-12 が点灯したときの判断' }).waitFor();
  await player.waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  if (output) await page.screenshot({ path: join(output, 'mobile-review.png'), fullPage: true });
  assert.deepEqual(errors, []);
});
