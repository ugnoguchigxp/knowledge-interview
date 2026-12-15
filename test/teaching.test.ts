import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { createApi } from '../src/api.js';
import { assetDir, inspectMedia } from '../src/media.js';
import { run } from '../src/process.js';
import { generateKnowledge } from '../src/providers.js';
import { MemoryVault } from '../src/vault.js';
import { Store } from '../src/store.js';
import { arrange, editVideo, locate } from '../src/video-edit.js';
import { temporary, testConfig } from './fixtures.js';

const clips = [
  { id: 'end', startUs: 2_000_000, endUs: 3_000_000, caption: '完成図', muted: true },
  { id: 'start', startUs: 0, endUs: 1_000_000, caption: '色と奥行き', muted: false },
];

test('編集版の境界、並べ替えと再利用は原本の時刻を変えない', () => {
  const timeline = arrange([...clips, { ...clips[0], id: 'again' }]);
  assert.equal(locate(timeline, 999_999).sourceUs, 2_999_999);
  assert.equal(locate(timeline, 1_000_000).sourceUs, 0);
  assert.equal(locate(timeline, 2_000_000).sourceUs, 2_000_000);
  assert.equal(locate(timeline, 3_000_000).sourceUs, 3_000_000);
  const initial = { clips, timeUs: 500_000 };
  const split = editVideo(initial, { type: 'split', newId: 'part' });
  assert.equal(split.clips[1].startUs, 2_500_000);
  assert.equal(editVideo(split, { type: 'split', newId: 'bad' }), split);
  const moved = editVideo(split, { type: 'left' });
  assert.equal(moved.clips[0].id, 'part');
  assert.equal(moved.timeUs, 0);
  assert.equal(editedDuration(moved), 2_000_000);
  assert.equal(editedDuration(editVideo(moved, { type: 'remove' })), 1_500_000);
  assert.equal(clips[0].endUs, 3_000_000);
  function editedDuration(state: typeof initial) { return arrange(state.clips).totalUs; }
});

test('題材だけで開始でき、既存項目の保持とメモの権限・同時更新を検査する', async t => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  const store = new Store(config);
  const vault = new MemoryVault();
  const app = createApi(config, store, undefined, vault);
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const url = '/api/projects';
  assert.equal((await app.inject({ method: 'POST', url, payload: { name: '　 ' } })).statusCode, 400);
  const created = await app.inject({ method: 'POST', url, payload: { name: '  声をかけるタイミング ' } });
  assert.equal(created.statusCode, 201);
  assert.equal(created.json().name, '声をかけるタイミング');
  const project = store.createProject('local', { name: '点検', equipment: 'ポンプ', site: '名古屋', process: '仕上げ' });
  const path = url + '/' + project.id;
  const change = { method: 'PUT' as const, url: path, payload: { base: 1,
    project: { name: '見分け方', learners: '初めて見る人', goal: '違いを説明できる', about: '音に注目', tags: ['音', '音'] } } };
  assert.equal((await app.inject(change)).statusCode, 200);
  assert.equal((await app.inject(change)).statusCode, 409);
  const current = store.listProjects('local').find(p => p.id === project.id)!;
  assert.deepEqual([current.version, current.equipment, current.site, current.process, current.learners, current.goal, current.about, current.tags],
    [2, 'ポンプ', '名古屋', '仕上げ', '初めて見る人', '違いを説明できる', '音に注目', ['音']]);
  store.grant(project.id, 'local', 'reader', 'viewer');
  assert.throws(() => store.updateProject(project.id, 'reader', 2, { name: '変更' }));
  assert.throws(() => store.teachingNotes(project.id, 'reader'));
  const notes = path + '/notes';
  const body = { base: null, quote: '', point: '音の変化を聞く', reason: '', question: '例外は？' };
  const note = (await app.inject({ method: 'POST', url: notes, payload: body })).json();
  const update = { method: 'PUT' as const, url: notes + '/' + note.id, payload: { ...body, base: note.revision, reason: '違いを比べる' } };
  const saved = (await app.inject(update)).json();
  assert.equal(saved.reason, '違いを比べる');
  assert.equal((await app.inject(update)).statusCode, 409);
  assert.deepEqual((await app.inject(notes)).json(), [saved]);
  assert.equal((await app.inject({ method: 'DELETE', url: update.url + '?revision=' + saved.revision })).statusCode, 200);
  assert.deepEqual(store.teachingNotes(project.id, 'local'), []);
  store.putSecret(project.id, 'local', 'PIN', { kind: 'secret', description: '', origins: [], passwordOnly: false });
  await vault.set(project.id, 'PIN', 'privatecode');
  assert.equal((await app.inject({ method: 'POST', url: notes, payload: { ...body, quote: 'privatecode' } })).statusCode, 422);
  assert.equal((await app.inject({ method: 'PUT', url: path, payload: { base: 2, project: { name: 'privatecode' } } })).statusCode, 422);
});

for (const audio of [false, true]) test('編集版の保存・再開、透かし、同意の撤回とMP4 ' + (audio ? '原音あり' : '無音'), { timeout: 60_000 }, async t => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  const store = new Store(config);
  const vault = new MemoryVault();
  const app = createApi(config, store, undefined, vault);
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const project = store.createProject('local', { name: '遠近感の描き方' });
  const asset = randomUUID();
  const directory = assetDir(config, asset);
  await mkdir(directory, { recursive: true });
  const original = join(directory, 'original.mp4');
  await run(config.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', "color=c=red:s=320x180:r=30:d=3,drawbox=color=blue:t=fill:enable='gte(t,1)'",
    ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:a', 'aac'] : []), '-c:v', 'libx264', original]);
  const info = await inspectMedia(config, original);
  const { job } = store.registerAsset(project.id, 'local', asset,
    { name: '実演', path: 'original.mp4', size: (await stat(original)).size, sha256: 'hash', info }, 'Fast');
  store.cancel(job.id);
  store.prepare(asset, { playback: 'original.mp4', audio: null, playbackOffsetUs: 0 });
  store.grant(project.id, 'local', 'editor', 'editor');
  store.grant(project.id, 'local', 'reader', 'viewer');
  const url = '/api/assets/' + asset + '/video-edit';
  const save = { method: 'PUT' as const, url, payload: { base: null, clips } };
  assert.throws(() => store.saveVideoEdit(asset, 'reader', save.payload));
  assert.throws(() => store.videoEdit(asset, 'reader'));
  assert.throws(() => store.saveVideoEdit(asset, 'editor', { base: null, clips: [clips[0], clips[0]] }));
  assert.throws(() => store.saveVideoEdit(asset, 'editor', { base: null, clips: [{ ...clips[0], endUs: info.durationUs + 1 }] }));
  const saved = await app.inject(save);
  assert.equal(saved.statusCode, 200, saved.payload);
  const revision = saved.json().id;
  assert.deepEqual((await app.inject(url)).json().edit.clips, clips);
  assert.equal((await app.inject(save)).statusCode, 409);
  const output = (audience: 'approved' | 'review') => app.inject({ method: 'POST', url: url + '/export', payload: { revision, audience } });
  assert.equal((await output('approved')).statusCode, 409);
  const person = store.createParticipant(project.id, 'local', { name: '講師' });
  const approval = { revision, faces: [person.id], peopleChecked: true as const, privacyChecked: true as const };
  const approve = () => app.inject({ method: 'POST', url: url + '/approve', payload: approval });
  assert.throws(() => store.approveVideoEdit(asset, 'editor', approval));
  assert.equal((await approve()).statusCode, 422);
  store.setPublishConsent(person.id, 'local', { face: true, voice: false, note: '顔のみ' });
  if (audio) {
    assert.equal((await approve()).statusCode, 422);
    store.addTranscript(asset, [{ id: 'one', startUs: 0, endUs: 1_000_000, text: '色と奥行き', speaker: 'A' }], 'manual', 'manual', null);
    store.linkSpeaker(asset, 'local', 'A', person.id);
    assert.equal((await approve()).statusCode, 422);
    store.setPublishConsent(person.id, 'local', { face: true, voice: true, note: '確認済み' });
  }
  const preview = await output('review');
  assert.equal(preview.statusCode, 200, preview.payload.slice(0, 160));
  const ok = await approve();
  assert.equal(ok.statusCode, 200, ok.payload);
  const shared = await output('approved');
  assert.equal(shared.statusCode, 200, shared.payload.slice(0, 160));
  const check = async (file: string, data: Buffer) => {
    const path = join(temp.path, file);
    await writeFile(path, data);
    const movie = await inspectMedia(config, path);
    assert.ok(Math.abs(movie.durationUs - 2_000_000) < 100_000);
    assert.equal(!!movie.audio, audio);
    const pixel = async (time: string, x: number, y: number) => (await run(config.ffmpeg, ['-v', 'error', '-ss', time, '-i', path,
      '-vf', 'crop=4:4:' + x + ':' + y, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'])).stdout;
    assert.ok((await pixel('0.4', 512, 256))[2] > 200);
    assert.ok((await pixel('1.4', 512, 256))[0] > 200);
    assert.ok((await pixel('0.4', 110, 640))[2] < 120);
    if (audio) {
      const pcm = (await run(config.ffmpeg, ['-v', 'error', '-i', path, '-vn', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1'])).stdout;
      assert.ok(!pcm.subarray(1500, 14000).some(Boolean));
      assert.ok(pcm.subarray(18000, 30000).some(Boolean));
    }
    return (await pixel('0.4', 36, 36))[0];
  };
  assert.ok(await check('preview.mp4', preview.rawPayload) > 100);
  assert.ok(await check('shared.mp4', shared.rawPayload) < 20);
  store.setPublishConsent(person.id, 'local', { face: audio, voice: false, note: '撤回' });
  assert.equal(store.videoEdit(asset, 'local')?.approved, false);
  assert.equal((await output('approved')).statusCode, 409);
  store.setPublishConsent(person.id, 'local', { face: true, voice: true, note: '再同意' });
  assert.equal((await output('approved')).statusCode, 409);
  assert.equal((await approve()).statusCode, 200);
  if (!audio) {
    // 書き出し前後の秘密情報検査の間で承認を取り消し、同じ版を再承認する。
    store.putSecret(project.id, 'local', 'EXAMPLE', { kind: 'secret', description: '', origins: [], passwordOnly: false });
    assert.equal((await approve()).statusCode, 200);
    const get = vault.get.bind(vault);
    let inspections = 0;
    vault.get = async (id, key) => {
      if (++inspections === 2) {
        store.setPublishConsent(person.id, 'local', { face: false, voice: false, note: '撤回' });
        store.setPublishConsent(person.id, 'local', { face: true, voice: false, note: '再同意' });
        store.approveVideoEdit(asset, 'local', approval);
      }
      return get(id, key);
    };
    const interrupted = await output('approved');
    assert.equal(interrupted.statusCode, 409);
    assert.match(interrupted.json().error, /承認が変更/);
    vault.get = get;
  }
  store.setScreen(asset, 'editor', 'screen', { roi: null });
  assert.equal((await output('approved')).statusCode, 409);
  assert.equal((await approve()).statusCode, 200);
  assert.equal((await output('approved')).statusCode, 422, '画面録画の共有はOCRなしで許可しない');
  store.setScreen(asset, 'editor', 'camera', { roi: null });
  assert.equal((await approve()).statusCode, 200);
  store.putSecret(project.id, 'local', 'PIN', { kind: 'secret', description: '', origins: [], passwordOnly: false });
  await vault.set(project.id, 'PIN', '色と奥行き');
  store.markSecretSet(project.id, 'local', 'PIN');
  assert.equal(store.videoEdit(asset, 'local')?.approved, false);
  assert.equal((await approve()).statusCode, 422);
  assert.equal((await output('review')).statusCode, 422);
  assert.equal((await app.inject({ method: 'PUT', url, payload: { base: revision, clips } })).statusCode, 422);
  const next = store.saveVideoEdit(asset, 'editor', { base: revision, clips: [clips[0]] });
  assert.equal(next.approved, false);
  assert.equal((await output('review')).statusCode, 409);
  store.deleteAsset(asset, 'local');
  assert.throws(() => store.videoEdit(asset, 'local'));
});

test('発言から教えるポイントを抽出するとき、学ぶ人と目標を参考情報として分けて送る', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const config = testConfig('/tmp/unused', { KI_LLM_URL: 'http://127.0.0.1:9/v1', KI_LLM_MODEL: 'fake' });
  const requests: { content: string }[][] = [];
  globalThis.fetch = (async (_url: URL, init: { body: string }) => {
    requests.push(JSON.parse(init.body).messages);
    return Response.json({ choices: [{ message: { content: '{"items":[]}' } }] });
  }) as unknown as typeof fetch;
  const authorized: string[] = [];
  const project = { name: '声をかける時機', learners: '接客を始めた人', goal: '様子を見て判断できる' };
  await generateKnowledge(config, [{ id: 'one', startUs: 1, endUs: 3, text: '二足を何度も履き替えていました。' }], [],
    (_origin, kind) => { authorized.push(kind); }, undefined, 'grounded', undefined, { ...project, equipment: '', about: '' });
  assert.deepEqual(authorized, ['transcript']);
  assert.match(requests[0][0].content, /事実の根拠には使わず/);
  const payload = JSON.parse(requests[0][1].content);
  assert.deepEqual(payload.project, project);
  assert.deepEqual(payload.segments, [{ id: 's1', text: '二足を何度も履き替えていました。' }]);
});
