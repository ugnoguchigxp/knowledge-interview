import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { Value } from 'typebox/value';
import { createApi } from '../src/api.js';
import { lintScenario } from '../src/codegen.js';
import { scenarioSchema, type ScenarioItem } from '../src/contracts.js';
import { answerStep } from '../src/kt.js';
import { processClaim } from '../src/pipeline.js';
import { recordingOcr } from '../src/playwright-draft/ocr.js';
import { run } from '../src/process.js';
import { Store } from '../src/store.js';
import { multipart, temporary, testConfig } from './fixtures.js';

const cases = [
  { name: 'booking', title: 'Service desk', labels: ['Booking Code'], values: ['RIVER'], keys: ['BOOKING_CODE'], result: 'Available dates' },
  { name: 'library', title: '図書検索', labels: ['書籍番号', '著者名'], values: ['MANGO', 'SMITH'], keys: ['INPUT_1', 'INPUT_2'], button: '検索', result: '検索結果' },
];

// ブラウザやモデルを起動せず、異なるフォームの文字入力と結果画面を実際の MP4 にする。
async function film(dir: string, ffmpeg: string, c: typeof cases[number]) {
  const file = join(dir, c.name + '.mp4');
  const prefix = join(dir, c.name + '-');
  const frame = (typed: string[], done = false) => '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720">' +
    '<rect width="1280" height="720" fill="white"/><g font-family="Arial" font-size="30" fill="#182030">' +
    '<rect width="1280" height="80" fill="#223366"/><text x="60" y="53" fill="white">' + c.title + '</text>' +
    c.labels.map((label, i) => '<g transform="translate(' + (i * 520) + ' 0)"><text x="180" y="225">' + label + '</text>' +
      '<rect x="176" y="242" width="425" height="60" rx="6" fill="white" stroke="#557088" stroke-width="2"/>' +
      '<text x="192" y="282">' + (typed[i] || '') + '</text></g>').join('') +
    (!done && c.button ? '<rect x="176" y="362" width="158" height="68" rx="6" fill="#284987"/>' +
      '<text x="225" y="407" fill="white">' + c.button + '</text>' : '') +
    (done ? '<rect x="145" y="364" width="938" height="248" fill="#caefef"/><text x="180" y="450" font-size="38">' + c.result + '</text>' : '') +
    '</g></svg>';
  const frames: string[] = Array(4).fill(frame([]));
  for (const [i, value] of c.values.entries()) {
    const typed = c.values.slice(0, i);
    for (let j = 1; j <= value.length; j++) frames.push(frame([...typed, value.slice(0, j)]));
    frames.push(...Array(4).fill(frame([...typed, value])));
  }
  frames.push(...Array(5).fill(frame(c.values, true)));
  for (const [i, svg] of frames.entries()) await sharp(Buffer.from(svg)).png().toFile(prefix + i + '.png');
  await run(ffmpeg, ['-v', 'error', '-y', '-framerate', '3', '-i', prefix + '%d.png', '-r', '20',
    '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', file]);
  return readFile(file);
}

for (const c of cases) test('録画から変数付き ZIP まで ' + c.name, { timeout: 120_000 }, async t => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path, { KI_VAULT: 'memory', KI_LLM_URL: 'https://ai.invalid', KI_LLM_MODEL: 'unavailable',
    KI_LLM_VISION: '1', KI_ASR_URL: 'https://ai.invalid', KI_ALLOWED_PROVIDER_ORIGINS: 'https://ai.invalid', KI_KT_LOCAL_MODEL: '0' });
  const store = new Store(config);
  const app = createApi(config, store);
  t.after(async () => { await app.close(); store.close(); });
  const project = store.createProject('local', { name: c.name });
  const stages: string[] = [];
  let providers = 0;
  store.allowProvider = () => { providers++; throw new Error('外部サービスへの送信を試みました'); };
  const runJob = async () => {
    const job = store.claim()!;
    await processClaim(config, store, job, { onStage: name => stages.push(name) });
    assert.equal(store.job(job.id).state, 'succeeded', store.job(job.id).error || '');
  };
  const direct = c.name === 'booking';
  const response = await app.inject({ method: 'POST', url: '/api/projects/' + project.id +
    '/assets?consent=yes&capture=screen&scope=' + (direct ? 'playwright' : 'media'),
    ...multipart(await film(temp.path, config.ffmpeg, c), c.name + '.mp4') });
  assert.equal(response.statusCode, 201);
  const id = response.json().asset.id;
  const endpoint = '/api/assets/' + id;
  const origin = 'https://example.invalid';
  const startUrl = origin + '/' + c.name;
  await runJob();
  if (!direct) {
    const create = (url: string) => app.inject({ method: 'POST', url: endpoint + '/jobs', payload: { scope: 'playwright', mode: 'Fast', startUrl: url } });
    assert.equal((await create(startUrl + '?token=test')).statusCode, 422);
    const first = await create(startUrl);
    assert.equal(first.statusCode, 202);
    assert.equal((await create(startUrl)).json().id, first.json().id);
    assert.equal((await create(origin + '/elsewhere')).statusCode, 409);
    await runJob();
  }
  assert.deepEqual(stages, ['media', 'screen']);
  assert.equal(providers, 0);
  assert.equal(store.transcripts(id).length, 0);
  assert.equal(store.items(id).length, 0);
  assert.deepEqual(store.verifyOriginList(project.id), []);
  let item = store.scenarios(id)[0];
  if (direct) {
    const next = answerStep(item.draft.body, 'kt-start', { action: 'url', text: startUrl });
    const saved = await app.inject({ method: 'PUT', url: endpoint + '/scenarios/' + item.id,
      payload: { base: item.draftId, transcriptId: null, body: next } });
    assert.equal(saved.statusCode, 200, saved.body.slice(0, 120));
    item = saved.json() as ScenarioItem;
  }
  const body = item.draft.body;
  assert(Value.Check(scenarioSchema, body));
  assert.equal(body.recordingRange?.method, 'recording');
  assert.deepEqual(body.steps[0].url, { kind: 'literal', text: '/' + c.name });
  if (recordingOcr(config) !== 'macos') {
    assert(body.steps.some(s => s.review?.state === 'open'));
    return;
  }
  assert.deepEqual(lintScenario(body, []), []);
  assert.deepEqual(body.steps.map(s => s.action), ['navigate', ...c.keys.map(() => 'fill'), c.button ? 'click' : 'assert']);
  if (c.button) {
    assert.equal(body.steps.at(-1)?.target?.role, 'button');
    assert.equal(body.steps.at(-1)?.target?.name, c.button);
  }
  assert.deepEqual(body.parameters.map(p => p.name), ['BASE_URL', ...c.keys]);
  assert.deepEqual(body.steps.filter(s => s.action === 'fill').map(s => s.target?.label), c.labels);
  assert.equal(body.steps.at(-1)?.expect[0].target?.text, c.result);
  const zip = await app.inject({ method: 'GET', url: '/api/scenarios/' + item.id + '/export?audience=review&format=script' });
  assert.equal(zip.statusCode, 200);
  const path = join(temp.path, c.name + '.zip');
  await writeFile(path, zip.rawPayload);
  const files = (await run('unzip', ['-Z1', path])).stdout.toString();
  assert.doesNotMatch(files, /evidence\/|[.](png|webp|mp4)$/m);
  assert.match(files, /^brave\.mjs$/m);
  const all = (await run('unzip', ['-p', path])).stdout.toString();
  for (const value of c.values) assert(!all.includes(value));
  if (c.button) assert.match(all, /getByRole\("button".*\.click\(\)/);
  for (const key of c.keys) {
    assert(all.includes('.fill(param("' + key + '"))'));
    assert(all.includes('.toHaveValue(param("' + key + '"))'));
  }
  await run('unzip', ['-q', path, '-d', join(temp.path, 'bundle')]);
  const env = Object.fromEntries(c.keys.map((key, i) => ['KI_PARAM_' + key, '0' + i + 'NEW']));
  const args = [join(temp.path, 'bundle', 'brave.mjs'), '--check'];
  const checked = await run(process.execPath, args, { env: { ...env, KI_PARAM_BASE_URL: origin } });
  assert(checked.stdout.toString().includes('手順数 ' + (2 + c.keys.length)));
  await assert.rejects(run(process.execPath, args, { env: { KI_PARAM_BASE_URL: origin } }));
  if (c.button) {
    const endUs = store.asset(id).info.durationUs;
    const prior = store.saveTranscript(id, 'local', { base: null, segments: [
      { id: 'voice', text: '発話専用の識別子', startUs: 0, endUs },
    ] });
    const section = { startUs: body.steps[2].span!.startUs, endUs };
    const queued = await app.inject({ method: 'POST', url: endpoint + '/jobs',
      payload: { scope: 'playwright', mode: 'Fast', section, startUrl } });
    assert.equal(queued.statusCode, 202);
    await runJob();
    assert.deepEqual(stages, ['media', 'screen', 'screen']);
    assert.equal(providers, 0);
    assert.equal(store.asset(id).transcriptId, prior.id);
    const [part, previous] = store.scenarios(id);
    assert.equal(previous.draftId, item.draftId);
    assert.deepEqual(part.draft.body.recordingRange, { ...section, method: 'recording' });
    assert.deepEqual(part.draft.body.steps.filter(s => s.action === 'fill').map(s => s.target?.label), [c.labels[1]]);
    assert.doesNotMatch(JSON.stringify(part.draft.body), /発話専用の識別子|MANGO|SMITH/);
    assert.deepEqual(lintScenario(part.draft.body, []), []);
  }
});
