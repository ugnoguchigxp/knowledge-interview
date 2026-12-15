import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium, type BrowserContext } from 'playwright';
import { createApi } from '../../src/api.js';
import { processClaim } from '../../src/pipeline.js';
import { Store } from '../../src/store.js';
import { multipart, productionWeb, temporary, testConfig } from '../fixtures.js';
import { makeScreenVideo } from '../screen-fixtures/synthetic.js';
import { injectPage } from './in-memory.js';

test('KT に未回答の項目が残っていても URL とログインから選択・入力を自動作成し、別の下書きでコードと ZIP を開ける',
  { timeout: 120_000 }, async t => {
    const temp = await temporary();
    const config = testConfig(temp.path, { KI_VAULT: 'memory' });
    const store = new Store(config);
    const launch = () => chromium.launch({ executablePath: config.chromium });
    const browser = await launch();
    let context: BrowserContext;
    const prompts: string[] = [];
    const app = createApi(config, store, productionWeb, undefined, {
      launch,
      async prepare(c) {
        context = c;
        await c.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8',
          body: `<section><input type=password value="test-unrecorded"><button onclick="this.parentElement.remove();document.querySelector('main').hidden=false">認証</button></section>
            <main hidden><label>種類<select><option>未選択</option><option value="blue">青</option></select></label>
            <label>管理番号<input oninput="document.querySelector('output').textContent='照合済み';document.querySelector('p').textContent=this.value"></label>
            <output></output><p></p></main>` }));
      },
      async judge(r) {
        assert(r.live.image.length > 100);
        prompts.push(JSON.stringify({ items: r.live.candidates, history: r.history }));
        const byName = (name: string) => r.live.candidates.find(c => c.target.name === name || c.target.text === name)!.ref;
        if (r.verify) return { match: true, ref: byName(r.verify.includes('管理番号') ? '照合済み' : '種類'), reason: '録画の表示と一致' };
        if (r.history.some(x => x.includes('管理番号'))) return { action: 'done', frame: r.frames.length, ref: byName('照合済み') };
        if (r.history.some(x => x.includes('種類'))) return { action: 'fill', ref: byName('管理番号'), frame: 2 };
        return { action: 'select', ref: byName('種類'), option: '青', frame: 2 };
      },
    });
    t.after(async () => { await browser.close(); await app.close(); store.close(); await temp.cleanup(); });
    const project = store.createProject('local', { name: '照合' });
    const file = await makeScreenVideo(config, temp.path);
    const uploaded = await app.inject({ method: 'POST', url: '/api/projects/' + project.id + '/assets?consent=yes&capture=screen&scope=kt',
      ...multipart(await readFile(file), 'screen.mp4') });
    const id = uploaded.json().asset.id;
    await processClaim(config, store, store.claim()!);
    const original = store.scenarios(id)[0];
    assert(original.draft.body.steps.some(s => s.review?.state === 'open'));
    config.knowledgeMlx = true;
    config.mlxPython = config.knowledgeModel = 'fixture';
    const page = await browser.newPage({ viewport: { width: 1360, height: 980 } });
    page.setDefaultTimeout(8000);
    const errors: string[] = [];
    page.on('pageerror', e => errors.push(e.message));
    const base = 'http://' + config.host + ':' + config.port;
    await injectPage(page, app, base);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    await page.goto(base + '/#a/' + id + '?tab=kt');
    await page.getByLabel('開始 URL（検証環境）').fill('https://stage.invalid/test');
    assert.equal(prompts.length, 0);
    assert.deepEqual(store.verifyOriginList(project.id), []);
    await button('この接続先をプロジェクトの検証用に許可').click();
    await button('検証用ブラウザを開く').click();
    await button('この画面から自動作成').waitFor();
    assert.equal(prompts.length, 0);
    const target = context!.pages()[0];
    await target.getByRole('button', { name: '認証' }).click();
    await button('この画面から自動作成').click();
    const input = page.getByLabel('検証用の入力値');
    await input.waitFor();
    assert.equal(await target.getByLabel('種類').inputValue(), 'blue');
    await input.fill('demo-unrecorded');
    await button('続ける').click();
    const code = page.getByLabel('生成されたPlaywrightコード');
    await code.waitFor();
    const spec = await code.textContent();
    assert.match(spec!, /page\.goto\("https:\/\/stage.invalid\/test"\)/);
    assert.match(spec!, /askHuman\(page/);
    assert.match(spec!, /getByRole\("combobox".*\.selectOption\("青"\)/);
    assert.match(spec!, /option:checked.*toHaveJSProperty\('label', "青"\)/);
    assert.match(spec!, /getByRole\("textbox".*\.fill\(param\("INPUT_1"\)\)/);
    assert.match(spec!, /toHaveValue\(param\("INPUT_1"\)\)/);
    assert.match(spec!, /getByText\("照合済み".*toBeVisible/);
    assert.doesNotMatch(spec! + prompts.join(''), /test\.skip|demo-unrecorded|test-unrecorded/);
    assert.equal(prompts.length, 5);
    const url = await page.getByRole('link', { name: 'Playwright ZIP', exact: true }).getAttribute('href');
    const zip = await app.inject({ method: 'GET', url: url! });
    assert.equal(zip.statusCode, 200, zip.body.slice(0, 140));
    assert.equal(zip.rawPayload.subarray(0, 2).toString(), 'PK');
    assert.equal(store.scenarios(id).length, 2);
    assert.deepEqual(store.scenario(original.id), original);
    await page.reload();
    await code.waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    assert(await page.locator('.auto-draft').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    await button('手順の編集・検証へ').click();
    await button('検証を実行').waitFor();
    assert.deepEqual(errors, []);
  });
