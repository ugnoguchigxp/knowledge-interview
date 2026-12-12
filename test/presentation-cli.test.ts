import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { MediaInfo, Segment } from '../src/contracts.js';
import type { PresentationItem, RenderJob, Scene } from '../src/presentation/contracts.js';
import { presentationCli } from '../src/presentation/cli.js';
import { renderDir } from '../src/presentation/job.js';
import { Store } from '../src/store.js';
import { MemoryVault } from '../src/vault.js';
import { temporary, testConfig } from './fixtures.js';

const video: MediaInfo = {
  originUs: 0, durationUs: 60_000_000, format: 'matroska', audio: null,
  video: { index: 0, startUs: 0, timeBase: '1/1000', width: 1280, height: 720, codec: 'h264', frameRate: '30/1', vfr: false, rotation: 0 },
};
const segments: Segment[] = [{ id: 'seg1', startUs: 1_000_000, endUs: 3_000_000, text: '圧力が下回ったらバルブを閉めます', speaker: '山田' }];

async function setup(t: TestContext) {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_VAULT: 'memory' });
  const store = new Store(config);
  const vault = new MemoryVault();
  t.after(async () => { store.close(); await temp.cleanup(); });
  const project = store.createProject('owner', { name: '設備点検' });
  for (const user of ['reviewer', 'editor', 'viewer'] as const) store.grant(project.id, 'owner', user, user);
  const assetId = randomUUID();
  const registered = store.registerAsset(project.id, 'owner', assetId, { name: '点検.mkv', path: 'original.mkv', size: 10, sha256: 'x', info: video }, 'Fast', 'camera');
  store.cancel(registered.job.id);
  const transcriptId = store.addTranscript(assetId, segments, 'test', '原本時刻', null);
  const evidenceId = randomUUID();
  store.addEvidence({ id: evidenceId, assetId, kind: 'image', path: 'a.png', pts: null, timeBase: null, startUs: 1_000_000, endUs: null, reason: 'a', parentId: null });
  const saved = store.saveKnowledge(assetId, 'editor', { base: null, transcriptId, body: {
    kind: '手順', title: 'ポンプの起動', claims: [{ text: 'バルブを閉める。圧力を確認する。', source: '発話', segmentIds: ['seg1'], evidenceIds: [evidenceId] }],
    conditions: '', questions: [], related: [],
  } });
  store.approve(saved.id, 'reviewer', saved.draftId!);
  const prints: unknown[] = [];
  const run = async (actor: string, ...args: string[]) => {
    prints.length = 0;
    const handled = await presentationCli(args, { config, store, vault, actor, print: (value) => prints.push(value) });
    return { handled, out: prints[0] as never as Record<string, unknown> & unknown[] };
  };
  const json = async (name: string, value: unknown) => {
    const path = join(temp.path, name);
    await writeFile(path, JSON.stringify(value));
    return path;
  };
  const created = async () => (await run('editor', 'presentation', 'new', project.id, '--title', '設備点検の基本', '--items', saved.id)).out as unknown as PresentationItem;
  return { temp, config, store, vault, project, assetId, itemId: saved.id, evidenceId, run, json, created };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const scenesOf = (item: PresentationItem): Scene[] => item.draft.body.chapters.flatMap((chapter) => chapter.scenes);
const failure = (code: number, pattern?: RegExp) => (error: Error & { statusCode?: number }) =>
  error.statusCode === code && (!pattern || pattern.test(error.message));

test('only the presentation commands are handled', async (t) => {
  const s = await setup(t);
  assert.equal((await s.run('editor', 'import')).handled, false);
  assert.equal((await s.run('editor', 'presentation', 'frobnicate')).handled, false);
  assert.equal((await s.run('editor', 'presentation')).handled, false);
  for (const command of ['render', 'render-status', 'publish-consent']) {
    await assert.rejects(s.run('editor', command), failure(400), command + ' の引数がなければ使い方を返す');
  }
});

test('presentation new creates a draft from approved knowledge and validates its arguments', async (t) => {
  const s = await setup(t);
  await assert.rejects(s.run('editor', 'presentation', 'new', s.project.id, '--items', s.itemId), failure(400, /--title/));
  await assert.rejects(s.run('editor', 'presentation', 'new', s.project.id, '--title', 'x', '--items', s.itemId + ',' + s.itemId), failure(400));
  await assert.rejects(s.run('editor', 'presentation', 'new', s.project.id, '--title', 'x', '--bogus', '1'), failure(400, /引数を確認/));
  await assert.rejects(s.run('viewer', 'presentation', 'new', s.project.id, '--title', 'x', '--items', s.itemId), failure(403));
  await assert.rejects(s.run('editor', 'presentation', 'new', s.project.id, '--title', 'x', '--items', randomUUID()), failure(404));
  const draftOnly = s.store.saveKnowledge(s.assetId, 'editor', { base: null, transcriptId: s.store.asset(s.assetId).transcriptId, body: {
    kind: '注意', title: '未承認', claims: [{ text: '注意', source: '発話', segmentIds: ['seg1'], evidenceIds: [] }], conditions: '', questions: [], related: [],
  } });
  await assert.rejects(s.run('editor', 'presentation', 'new', s.project.id, '--title', 'x', '--items', draftOnly.id), failure(422));

  const { handled, out } = await s.run('editor', 'presentation', 'new', s.project.id, '--title', '設備点検の基本', '--items', s.itemId, '--description', '新人向け');
  assert.equal(handled, true);
  const item = out as unknown as PresentationItem;
  assert.equal(item.draft.body.title, '設備点検の基本');
  assert.equal(item.draft.body.description, '新人向け');
  assert.equal(item.status, 'draft');
  const listed = (await s.run('editor', 'presentation', 'list', s.project.id)).out as unknown as PresentationItem[];
  assert.deepEqual(listed.map((entry) => entry.id), [item.id]);
  assert.deepEqual((await s.run('viewer', 'presentation', 'list', s.project.id)).out, []);
});

test('show and lint report the draft, its lint and the publication conditions', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const shown = (await s.run('editor', 'presentation', 'show', item.id)).out as unknown as { item: PresentationItem; lint: unknown[]; gate: { ok: boolean; problems: unknown[] } };
  assert.equal(shown.item.id, item.id);
  assert.ok(Array.isArray(shown.lint));
  assert.equal(typeof shown.gate.ok, 'boolean');
  assert.deepEqual((await s.run('editor', 'presentation', 'lint', item.id)).out, shown.lint);
  await assert.rejects(s.run('viewer', 'presentation', 'show', item.id), failure(404), '承認前は閲覧者に見せない');
  await assert.rejects(s.run('editor', 'presentation', 'show'), failure(400, /使い方/));
});

test('edit accepts an ops array or { base, ops } and refuses a stale base', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const array = await s.json('ops-array.json', [{ op: 'setTitle', title: '配列で更新' }]);
  const second = (await s.run('editor', 'presentation', 'edit', item.id, array)).out as unknown as PresentationItem;
  assert.equal(second.draft.body.title, '配列で更新');
  assert.notEqual(second.draftId, item.draftId);
  const wrapped = await s.json('ops-wrapped.json', { base: second.draftId, ops: [{ op: 'setTitle', title: 'ラップして更新' }] });
  const third = (await s.run('editor', 'presentation', 'edit', item.id, wrapped)).out as unknown as PresentationItem;
  assert.equal(third.draft.body.title, 'ラップして更新');
  const stale = await s.json('ops-stale.json', { base: item.draftId, ops: [{ op: 'setTitle', title: '古い' }] });
  await assert.rejects(s.run('editor', 'presentation', 'edit', item.id, stale), failure(409));
  await assert.rejects(s.run('editor', 'presentation', 'edit', item.id, await s.json('empty.json', [])), failure(400));
  await assert.rejects(s.run('editor', 'presentation', 'edit', item.id, await s.json('bad.json', 'x')), failure(400));
  await assert.rejects(s.run('editor', 'presentation', 'edit', item.id, await s.json('missing.json', [{ op: 'removeScene', sceneId: 'none' }])), failure(404));
  await assert.rejects(s.run('editor', 'presentation', 'edit', item.id, join(s.temp.path, 'nope.json')), /ENOENT/);
  await assert.rejects(s.run('viewer', 'presentation', 'edit', item.id, array), failure(403));
});

test('save accepts a body or { base, body } and validates it', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const body = structuredClone(item.draft.body);
  body.title = '本文を保存';
  const saved = (await s.run('editor', 'presentation', 'save', item.id, await s.json('body.json', body))).out as unknown as PresentationItem;
  assert.equal(saved.draft.body.title, '本文を保存');
  const again = structuredClone(body);
  again.title = '版を指定して保存';
  const wrapped = (await s.run('editor', 'presentation', 'save', item.id, await s.json('wrapped.json', { base: saved.draftId, body: again }))).out as unknown as PresentationItem;
  assert.equal(wrapped.draft.body.title, '版を指定して保存');
  await assert.rejects(s.run('editor', 'presentation', 'save', item.id, await s.json('old.json', { base: item.draftId, body: again })), failure(409));
  await assert.rejects(s.run('editor', 'presentation', 'save', item.id, await s.json('invalid.json', { title: 'x' })), failure(400));
  const duplicated = structuredClone(again);
  duplicated.chapters.push(structuredClone(duplicated.chapters[0]));
  await assert.rejects(s.run('editor', 'presentation', 'save', item.id, await s.json('dup.json', duplicated)), failure(400));
});

test('check, approve and render follow the roles and the publication rules', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const scene = scenesOf(item)[0];
  await assert.rejects(s.run('editor', 'presentation', 'check', item.id, scene.id, 'people'), failure(403));
  await assert.rejects(s.run('reviewer', 'presentation', 'check', item.id, scene.id, 'face'), failure(400));
  await assert.rejects(s.run('reviewer', 'presentation', 'check', item.id, 'none', 'people'), failure(404));
  await assert.rejects(s.run('editor', 'presentation', 'approve', item.id), failure(403));
  await assert.rejects(s.run('reviewer', 'presentation', 'approve', item.id), failure(422, /^承認できません。/));

  let current = item;
  for (const target of scenesOf(item)) {
    for (const kind of ['people', 'mask']) {
      current = (await s.run('reviewer', 'presentation', 'check', item.id, target.id, kind)).out as unknown as PresentationItem;
    }
  }
  assert.ok(current.draft.checks.length >= 2);
  const approved = (await s.run('reviewer', 'presentation', 'approve', item.id)).out as unknown as PresentationItem;
  assert.equal(approved.status, 'approved');

  await assert.rejects(s.run('editor', 'render', item.id), failure(400, /--audience/));
  await assert.rejects(s.run('editor', 'render', item.id, '--audience', 'public'), failure(400, /--audience/));
  await assert.rejects(s.run('editor', 'render', item.id, '--audience', 'review', '--quality', 'ultra'), failure(400, /--quality/));
  await assert.rejects(s.run('editor', 'render', item.id, '--audience', 'approved'), failure(403));
  const review = (await s.run('editor', 'render', item.id, '--audience', 'review')).out as unknown as RenderJob;
  assert.deepEqual([review.state, review.audience, review.quality], ['queued', 'review', 'draft']);
  const publication = (await s.run('reviewer', 'render', item.id, '--audience', 'approved', '--quality', 'high')).out as unknown as RenderJob;
  assert.deepEqual([publication.audience, publication.quality, publication.revisionId], ['approved', 'high', approved.publishedId]);
  assert.equal(((await s.run('editor', 'render-status', review.id)).out as unknown as RenderJob).id, review.id);
  await assert.rejects(s.run('viewer', 'render-status', publication.id), failure(404), '完了前の公開用は閲覧者に見せない');
  await assert.rejects(s.run('viewer', 'render-status', review.id), failure(403));
  await assert.rejects(s.run('editor', 'render-status', randomUUID()), failure(404));
});

test('publish-consent records face and voice consent with a note', async (t) => {
  const s = await setup(t);
  const person = s.store.createParticipant(s.project.id, 'editor', { name: '山田' });
  await assert.rejects(s.run('reviewer', 'publish-consent', person.id, '--face'), failure(400, /--note/));
  await assert.rejects(s.run('editor', 'publish-consent', person.id, '--face', '--note', '書面'), failure(403));
  const both = (await s.run('reviewer', 'publish-consent', person.id, '--face', '--voice', '--note', '2026-12 書面で同意')).out as unknown as Record<string, unknown>;
  assert.deepEqual([both.publishFace, both.publishVoice, both.publishNote, both.publishActor], [true, true, '2026-12 書面で同意', 'reviewer']);
  const faceOnly = (await s.run('reviewer', 'publish-consent', person.id, '--face', '--note', '声は撤回')).out as unknown as Record<string, unknown>;
  assert.deepEqual([faceOnly.publishFace, faceOnly.publishVoice], [true, false]);
  const none = (await s.run('reviewer', 'publish-consent', person.id, '--note', '全撤回')).out as unknown as Record<string, unknown>;
  assert.deepEqual([none.publishFace, none.publishVoice], [false, false]);
});

test('still validates its arguments and refuses to overwrite a file', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const out = join(s.temp.path, 'still.png');
  await assert.rejects(s.run('editor', 'presentation', 'still', item.id, out), failure(400, /--at/));
  await assert.rejects(s.run('editor', 'presentation', 'still', item.id, '--at', 'x', out), failure(400, /--at/));
  await assert.rejects(s.run('editor', 'presentation', 'still', item.id, '--at', '-1', out), failure(400, /--at/));
  await assert.rejects(s.run('viewer', 'presentation', 'still', item.id, '--at', '1', out), failure(403));
  await assert.rejects(s.run('editor', 'presentation', 'still', item.id, '--at', '99999', out), failure(400, /長さ/));
  await assert.rejects(s.run('editor', 'presentation', 'still', item.id, '--at', '1', '--revision', 'none', out), failure(404));
});

test('export writes the Knowledge Package without overwriting an existing file', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const queued = s.store.enqueueRender(item.id, 'editor', { audience: 'review' });
  const out = join(s.temp.path, 'package.zip');
  await assert.rejects(s.run('editor', 'presentation', 'export', queued.id, out), failure(409), '完了前は出力できない');
  const job = s.store.claimRender()!;
  const directory = renderDir(s.config, job.id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'presentation.mp4'), 'mp4');
  await writeFile(join(directory, 'captions.vtt'), 'WEBVTT\n');
  await writeFile(join(directory, 'chapters.json'), '[]');
  assert.ok(s.store.finishRender(job, 'succeeded', { output: { video: 'presentation.mp4', captions: 'captions.vtt', chapters: 'chapters.json', bytes: 3 }, cacheKey: 'k' }));
  await assert.rejects(s.run('viewer', 'presentation', 'export', job.id, out), failure(403));
  const result = (await s.run('editor', 'presentation', 'export', job.id, out)).out as unknown as { path: string; bytes: number };
  assert.equal(result.path, out);
  const zip = await readFile(out);
  assert.equal(zip.subarray(0, 2).toString(), 'PK');
  assert.equal(zip.length, result.bytes);
  for (const name of ['index.html', 'presentation.mp4', 'captions.vtt', 'chapters.json', 'manifest.json']) assert.ok(zip.includes(Buffer.from(name)), name);
  await assert.rejects(s.run('editor', 'presentation', 'export', job.id, out), /EEXIST/);
  assert.deepEqual(await readFile(out), zip, '既存のファイルは変えない');
});

test('rewrite needs a narrated scene and a text model', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  await assert.rejects(s.run('editor', 'presentation', 'rewrite', item.id, 'none'), failure(404));
  await assert.rejects(s.run('viewer', 'presentation', 'rewrite', item.id, scenesOf(item)[0].id), failure(403));
  const narrated = scenesOf(item).find((scene) => scene.narration?.kind === 'tts');
  if (narrated) await assert.rejects(s.run('editor', 'presentation', 'rewrite', item.id, narrated.id), failure(503));
});
