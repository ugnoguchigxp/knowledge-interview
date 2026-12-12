import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Fastify from 'fastify';
import { createApi } from '../src/api.js';
import { Problem } from '../src/config.js';
import type { MediaInfo, Segment } from '../src/contracts.js';
import type {
  PresentationItem, PresentationOp, PresentationRevision, RenderJob, Scene,
} from '../src/presentation/contracts.js';
import { defaultDeps, renderDir } from '../src/presentation/job.js';
import { registerPresentationRoutes } from '../src/presentation/api.js';
import { run } from '../src/process.js';
import { Store } from '../src/store.js';
import { MemoryVault } from '../src/vault.js';
import { temporary, testConfig } from './fixtures.js';

const keys = {
  owner: 'test-owner-key-length-0123456789', reviewer: 'test-reviewer-key-length-0123456789',
  editor: 'test-editor-key-length-0123456789', viewer: 'test-viewer-key-length-0123456789',
};
type User = keyof typeof keys;
const as = (user: User) => ({ authorization: 'Bearer ' + keys[user] });
const video: MediaInfo = {
  originUs: 0, durationUs: 60_000_000, format: 'matroska', audio: null,
  video: { index: 0, startUs: 0, timeBase: '1/1000', width: 1280, height: 720, codec: 'h264', frameRate: '30/1', vfr: false, rotation: 0 },
};
const segments: Segment[] = [
  { id: 'seg1', startUs: 1_000_000, endUs: 3_000_000, text: '圧力が0.4MPaを下回ったらバルブを閉めます', speaker: '山田' },
  { id: 'seg2', startUs: 3_500_000, endUs: 5_000_000, text: '閉めないとシールを傷めます', speaker: '山田' },
];
const secretValue = 'Tr0ub4dor&3-horse';

async function setup(t: TestContext) {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_ACCESS_TOKENS: JSON.stringify(keys), KI_VAULT: 'memory' });
  const store = new Store(config);
  const vault = new MemoryVault();
  const app = createApi(config, store, join(temp.path, 'no-web'), vault);
  t.after(async () => { await app.close(); store.close(); await temp.cleanup(); });
  const project = store.createProject('owner', { name: '設備点検' });
  for (const user of ['reviewer', 'editor', 'viewer'] as const) store.grant(project.id, 'owner', user, user);
  const assetId = randomUUID();
  const registered = store.registerAsset(project.id, 'owner', assetId, { name: '点検.mkv', path: 'original.mkv', size: 10, sha256: 'x', info: video }, 'Fast', 'camera');
  store.cancel(registered.job.id);
  const transcriptId = store.addTranscript(assetId, segments, 'test', '原本時刻', null);
  const evidence: string[] = [];
  for (const name of ['a.png', 'b.png']) {
    const id = randomUUID();
    store.addEvidence({ id, assetId, kind: 'image', path: name, pts: null, timeBase: null, startUs: 1_000_000, endUs: null, reason: name, parentId: null });
    evidence.push(id);
  }
  const approvedItem = (title: string, text = '圧力が下回ったらバルブを閉める') => {
    const saved = store.saveKnowledge(assetId, 'editor', { base: null, transcriptId, body: {
      kind: '手順', title, claims: [{ text, source: '発話', segmentIds: ['seg1'], evidenceIds: [evidence[0]] }],
      conditions: '', questions: [], related: [],
    } });
    store.approve(saved.id, 'reviewer', saved.draftId!);
    return saved.id;
  };
  const itemId = approvedItem('ポンプの起動');
  const call = (user: User, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url, headers: { ...as(user), ...headers }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const created = async () => {
    const response = await call('editor', 'POST', '/api/projects/' + project.id + '/presentations', { title: '設備点検の基本', itemIds: [itemId] });
    assert.equal(response.statusCode, 201, response.payload);
    return response.json() as PresentationItem;
  };
  return { temp, config, store, vault, app, project, assetId, transcriptId, evidence, itemId, approvedItem, call, created };
}
type Setup = Awaited<ReturnType<typeof setup>>;
const scenesOf = (item: { draft: PresentationRevision }): Scene[] => item.draft.body.chapters.flatMap((chapter) => chapter.scenes);

/** 人の確認をすべて記録し、承認する。 */
async function approve(s: Setup, item: PresentationItem) {
  let current = item;
  for (const scene of scenesOf(current)) {
    for (const kind of ['people', 'mask'] as const) {
      const response = await s.call('reviewer', 'POST', '/api/presentations/' + item.id + '/checks', { base: current.draftId, sceneId: scene.id, kind });
      assert.equal(response.statusCode, 200, response.payload);
      current = response.json() as PresentationItem;
    }
  }
  return s.call('reviewer', 'POST', '/api/presentations/' + item.id + '/approve', { base: current.draftId });
}

/** 描画の成果物を手で置く（描画ジョブの代わり）。 */
async function finishedRender(s: Setup, presentationId: string, audience: 'review' | 'approved', notes: string[] = []) {
  const queued = s.store.enqueueRender(presentationId, 'reviewer', { audience });
  const job = s.store.claimRender()!;
  assert.equal(job.id, queued.id);
  const directory = renderDir(s.config, job.id);
  await mkdir(directory, { recursive: true });
  const mp4 = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
  await writeFile(join(directory, 'presentation.mp4'), mp4);
  await writeFile(join(directory, 'captions.vtt'), 'WEBVTT\n\n00:00:00.000 --> 00:00:03.000\n字幕\n');
  await writeFile(join(directory, 'chapters.json'), JSON.stringify([{ chapterId: 'ch', title: '<第1章>', startUs: 0, endUs: 3_000_000, itemIds: [] }]));
  assert.ok(s.store.finishRender(job, 'succeeded', {
    output: { video: 'presentation.mp4', captions: 'captions.vtt', chapters: 'chapters.json', bytes: mp4.length },
    stats: { stagesMs: {}, frames: 1, effectiveFps: 1, maxRssMb: 1, bytes: mp4.length, cached: false, notes }, cacheKey: 'key-' + job.id,
  }));
  return { id: job.id, mp4 };
}

test('presentation creation checks roles, input shape and that the knowledge is approved', async (t) => {
  const s = await setup(t);
  const url = '/api/projects/' + s.project.id + '/presentations';
  assert.equal((await s.call('viewer', 'POST', url, { title: 'a', itemIds: [s.itemId] })).statusCode, 403);
  assert.equal((await s.app.inject({ method: 'GET', url })).statusCode, 401);
  assert.equal((await s.call('editor', 'POST', url, { title: '', itemIds: [s.itemId] })).statusCode, 400);
  assert.equal((await s.call('editor', 'POST', url, { title: 'a', itemIds: [] })).statusCode, 400);
  assert.equal((await s.call('editor', 'POST', url, { title: 'a', itemIds: [s.itemId], extra: 1 })).statusCode, 400);
  const draftOnly = s.store.saveKnowledge(s.assetId, 'editor', { base: null, transcriptId: s.transcriptId, body: {
    kind: '注意', title: '未承認', claims: [{ text: '注意', source: '発話', segmentIds: ['seg1'], evidenceIds: [] }], conditions: '', questions: [], related: [],
  } });
  const unapproved = await s.call('editor', 'POST', url, { title: 'a', itemIds: [draftOnly.id] });
  assert.equal(unapproved.statusCode, 422);
  assert.match(unapproved.json().error, /承認済み/);
  assert.equal((await s.call('editor', 'POST', url, { title: 'a', itemIds: [randomUUID()] })).statusCode, 404);
  assert.deepEqual((await s.call('viewer', 'GET', url)).json(), []);
});

test('a generated draft can be listed, read, saved with conflict detection and edited by operations', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  assert.equal(item.status, 'draft');
  assert.equal(item.origin, 'generated');
  assert.equal(item.draft.sources.items[0].itemId, s.itemId);
  assert.ok(scenesOf(item).length >= 1);

  const detail = (await s.call('editor', 'GET', '/api/presentations/' + item.id)).json();
  assert.equal(detail.item.id, item.id);
  assert.equal(detail.revisions.length, 1);
  assert.ok(detail.revisions[0].body.chapters.length >= 1, '版には本文を含める');
  assert.deepEqual(detail.renders, []);
  assert.ok(Array.isArray(detail.lint));
  assert.equal(typeof detail.gate.ok, 'boolean');
  assert.ok(detail.gate.problems.every((problem: { code: string }) => !/ocr/.test(problem.code)));
  // 承認前は閲覧者に見せない。
  assert.equal((await s.call('viewer', 'GET', '/api/presentations/' + item.id)).statusCode, 404);
  assert.equal((await s.call('viewer', 'GET', '/api/projects/' + s.project.id + '/presentations')).json().length, 0);
  assert.equal((await s.call('editor', 'GET', '/api/projects/' + s.project.id + '/presentations')).json().length, 1);

  // 保存: 権限、入力、競合。
  const body = structuredClone(item.draft.body);
  body.title = '設備点検の基本（改）';
  const put = (user: User, base: string, payload = body) => s.call(user, 'PUT', '/api/presentations/' + item.id, { base, body: payload });
  assert.equal((await put('viewer', item.draftId)).statusCode, 403);
  assert.equal((await put('editor', 'old')).statusCode, 409);
  assert.equal((await s.call('editor', 'PUT', '/api/presentations/' + item.id, { base: item.draftId, body: { title: 'x' } })).statusCode, 400);
  const duplicated = structuredClone(body);
  duplicated.chapters.push(structuredClone(duplicated.chapters[0]));
  assert.equal((await put('editor', item.draftId, duplicated)).statusCode, 400, '識別子の重複');
  const saved = await put('editor', item.draftId);
  assert.equal(saved.statusCode, 200, saved.payload);
  const next = saved.json() as PresentationItem;
  assert.equal(next.draft.body.title, '設備点検の基本（改）');
  assert.notEqual(next.draftId, item.draftId);

  // 部分更新は1つの新しい版を作る。
  const ops = (base: string, list: unknown[]) => s.call('editor', 'POST', '/api/presentations/' + item.id + '/ops', { base, ops: list });
  assert.equal((await ops(item.draftId, [{ op: 'setTitle', title: 'x' }])).statusCode, 409);
  assert.equal((await ops(next.draftId, [{ op: 'unknown' }])).statusCode, 400);
  assert.equal((await ops(next.draftId, [])).statusCode, 400);
  assert.equal((await ops(next.draftId, [{ op: 'removeScene', sceneId: 'no-such-scene' }])).statusCode, 404);
  const edited = await ops(next.draftId, [{ op: 'setTitle', title: '部分更新後', description: '説明' }]);
  assert.equal(edited.statusCode, 200, edited.payload);
  assert.equal((edited.json() as PresentationItem).draft.body.title, '部分更新後');
  const history = (await s.call('editor', 'GET', '/api/presentations/' + item.id)).json();
  assert.equal(history.revisions.length, 3);
  assert.equal(history.revisions[0].id, (edited.json() as PresentationItem).draftId, '新しい順');

  // 版の取得は編集者から。別の解説動画の版は見えない。
  const revisionUrl = (id: string, revision: string) => '/api/presentations/' + id + '/revisions/' + revision;
  assert.equal((await s.call('editor', 'GET', revisionUrl(item.id, item.draftId))).json().id, item.draftId);
  assert.equal((await s.call('viewer', 'GET', revisionUrl(item.id, item.draftId))).statusCode, 403);
  const other = await s.created();
  assert.equal((await s.call('editor', 'GET', revisionUrl(item.id, other.draftId))).statusCode, 404);

  assert.equal((await s.call('viewer', 'DELETE', '/api/presentations/' + other.id)).statusCode, 403);
  assert.equal((await s.call('editor', 'DELETE', '/api/presentations/' + other.id)).statusCode, 204);
  assert.equal((await s.call('editor', 'GET', '/api/presentations/' + other.id)).statusCode, 404);
});

test('text with a registered secret value is not saved', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  s.store.putSecret(s.project.id, 'owner', 'DB_PASSWORD', { kind: 'secret', description: '', origins: [], passwordOnly: false });
  await s.vault.set(s.project.id, 'DB_PASSWORD', secretValue);
  const body = structuredClone(item.draft.body);
  body.title = 'パスワードは ' + secretValue;
  const response = await s.call('editor', 'PUT', '/api/presentations/' + item.id, { base: item.draftId, body });
  assert.equal(response.statusCode, 422);
  assert.match(response.json().error, /秘密情報/);
  assert.ok(!response.payload.includes(secretValue), '値を応答に含めない');
  const viaOps = await s.call('editor', 'POST', '/api/presentations/' + item.id + '/ops', { base: item.draftId, ops: [{ op: 'setTitle', title: secretValue }] });
  assert.equal(viaOps.statusCode, 422);
});

test('human confirmation is for reviewers, and approval explains what is missing', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const scene = scenesOf(item)[0];
  const check = (user: User, base: string, sceneId = scene.id, kind = 'people') =>
    s.call(user, 'POST', '/api/presentations/' + item.id + '/checks', { base, sceneId, kind });
  assert.equal((await check('editor', item.draftId)).statusCode, 403);
  assert.equal((await check('reviewer', 'old')).statusCode, 409);
  assert.equal((await check('reviewer', item.draftId, 'no-such')).statusCode, 404);
  assert.equal((await check('reviewer', item.draftId, scene.id, 'other')).statusCode, 400);
  const checked = (await check('reviewer', item.draftId)).json() as PresentationItem;
  assert.deepEqual(checked.draft.checks.map((entry) => [entry.sceneId, entry.kind, entry.actor]), [[scene.id, 'people', 'reviewer']]);

  const approveUrl = '/api/presentations/' + item.id + '/approve';
  assert.equal((await s.call('editor', 'POST', approveUrl, { base: checked.draftId })).statusCode, 403);
  assert.equal((await s.call('reviewer', 'POST', approveUrl, { base: item.draftId })).statusCode, 409);
  // 人物の確認がない場面があれば、理由を付けて422。
  const missing = scenesOf(checked).filter((entry) => entry.id !== scene.id);
  if (missing.length) {
    const refused = await s.call('reviewer', 'POST', approveUrl, { base: checked.draftId });
    assert.equal(refused.statusCode, 422);
    assert.match(refused.json().error, /^承認できません。/);
    assert.equal((await s.call('editor', 'GET', '/api/presentations/' + item.id)).json().item.status, 'draft');
  }
});

test('語りの編集で自動字幕が更新され、手で直した字幕は保護される。字幕を消すと再生成するまで承認できない', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const url = '/api/presentations/' + item.id;
  const sceneId = scenesOf(item).find((scene) => scene.narration?.kind === 'tts')!.id;
  const edit = async (...ops: PresentationOp[]) => {
    const response = await s.call('editor', 'POST', url + '/ops', { base: s.store.presentation(item.id).draftId, ops });
    assert.equal(response.statusCode, 200, response.payload);
    return response.json() as PresentationItem;
  };
  const captions = (current: PresentationItem) => scenesOf(current).find((scene) => scene.id === sceneId)!.captions;
  const spoken = await edit({ op: 'setNarration', sceneId, narration: { kind: 'tts', text: '番号を確認。記録。', origin: 'edited' } });
  assert.deepEqual(captions(spoken).map((caption) => caption.text), ['番号を確認。', '記録。']);
  const manual = await edit(
    { op: 'setCaption', sceneId, caption: { ...captions(spoken)[0]!, text: '番号を見る。' } },
    { op: 'setNarration', sceneId, narration: { kind: 'tts', text: '日付を確認。', origin: 'edited' } },
  );
  assert.equal(captions(manual)[0]!.text, '番号を見る。');
  const detail = (await s.call('editor', 'GET', url)).json();
  assert.equal(detail.gate.warnings.find((issue: { code: string }) => issue.code === 'captions-narration-mismatch').sceneId, sceneId);

  const empty = await edit(...captions(manual).map(({ id }) => ({ op: 'removeCaption' as const, sceneId, captionId: id })));
  const rejected = await approve(s, empty);
  assert.equal(rejected.statusCode, 422);
  assert.match(rejected.json().error, /captions-missing/);
  assert.equal((await s.call('editor', 'POST', url + '/renders', { audience: 'review' })).statusCode, 202);
  const repaired = await edit({ op: 'syncCaptions', sceneId });
  assert.deepEqual(captions(repaired).map((caption) => caption.text), ['日付を確認。']);
  const approved = await approve(s, repaired);
  assert.equal(approved.statusCode, 200, approved.payload);
});

test('an approved presentation is visible to viewers, and a newer knowledge version blocks approving the draft', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const approved = await approve(s, item);
  assert.equal(approved.statusCode, 200, approved.payload);
  const published = approved.json() as PresentationItem;
  assert.equal(published.status, 'approved');
  assert.equal(published.publishedId, published.draftId);
  const viewer = (await s.call('viewer', 'GET', '/api/presentations/' + item.id)).json();
  assert.equal(viewer.item.status, 'approved');
  assert.equal(viewer.revisions.length, 1);
  assert.equal(viewer.revisions[0].id, published.publishedId);
  assert.equal((await s.call('viewer', 'GET', '/api/projects/' + s.project.id + '/presentations')).json().length, 1);

  // 出典の知識が承認し直されたら、新しい下書きは承認できない。再生成で最新の版に追従する。
  const edited = s.store.saveKnowledge(s.assetId, 'editor', { base: s.store.item(s.itemId).draftId!, transcriptId: s.transcriptId, body: {
    kind: '手順', title: 'ポンプの起動（改）', claims: [{ text: '改訂した手順', source: '発話', segmentIds: ['seg1'], evidenceIds: [s.evidence[0]] }],
    conditions: '', questions: [], related: [],
  } }, s.itemId);
  s.store.approve(s.itemId, 'reviewer', edited.draftId!);
  const stale = await s.call('editor', 'POST', '/api/presentations/' + item.id + '/ops', { base: published.draftId, ops: [{ op: 'setTitle', title: '改訂' }] });
  assert.equal(stale.statusCode, 200);
  const draft = stale.json() as PresentationItem;
  const refused = await s.call('reviewer', 'POST', '/api/presentations/' + item.id + '/approve', { base: draft.draftId });
  assert.equal(refused.statusCode, 422);
  assert.equal((await s.call('editor', 'POST', '/api/presentations/' + item.id + '/redraft', { base: published.draftId })).statusCode, 409);
  assert.equal((await s.call('viewer', 'POST', '/api/presentations/' + item.id + '/redraft', { base: draft.draftId })).statusCode, 403);
  const redrafted = await s.call('editor', 'POST', '/api/presentations/' + item.id + '/redraft', { base: draft.draftId });
  assert.equal(redrafted.statusCode, 200, redrafted.payload);
  const fresh = redrafted.json() as PresentationItem;
  assert.equal(fresh.draft.body.title, '改訂', '題名と設定は引き継ぐ');
  assert.ok(fresh.draftId !== draft.draftId);
});

// Store の不足: savePresentation は同じ知識の出典を以前の版に固定したままにするため、再生成しても新しい版に追従しない。
test('redraft pins the sources to the current published knowledge', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const edited = s.store.saveKnowledge(s.assetId, 'editor', { base: s.store.item(s.itemId).draftId!, transcriptId: s.transcriptId, body: {
    kind: '手順', title: 'ポンプの起動（改）', claims: [{ text: '改訂した手順', source: '発話', segmentIds: ['seg1'], evidenceIds: [s.evidence[0]] }],
    conditions: '', questions: [], related: [],
  } }, s.itemId);
  s.store.approve(s.itemId, 'reviewer', edited.draftId!);
  const redrafted = await s.call('editor', 'POST', '/api/presentations/' + item.id + '/redraft', { base: item.draftId });
  assert.equal(redrafted.statusCode, 200, redrafted.payload);
  assert.equal((redrafted.json() as PresentationItem).draft.sources.items[0].revisionId, s.store.item(s.itemId).publishedId);
});

test('rewrite needs a narration and a text model', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const url = '/api/presentations/' + item.id + '/rewrite';
  assert.equal((await s.call('viewer', 'POST', url, { sceneId: scenesOf(item)[0].id })).statusCode, 403);
  assert.equal((await s.call('editor', 'POST', url, { sceneId: 'no-such' })).statusCode, 404);
  const narrated = scenesOf(item).find((scene) => scene.narration?.kind === 'tts');
  if (narrated) assert.equal((await s.call('editor', 'POST', url, { sceneId: narrated.id })).statusCode, 503, 'モデル未設定');
});

test('render jobs are registered by audience and readable by the right roles', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const url = '/api/presentations/' + item.id + '/renders';
  assert.equal((await s.call('viewer', 'POST', url, { audience: 'review' })).statusCode, 403);
  assert.equal((await s.call('editor', 'POST', url, { audience: 'approved' })).statusCode, 403);
  assert.equal((await s.call('reviewer', 'POST', url, { audience: 'approved' })).statusCode, 422, '未承認');
  assert.equal((await s.call('editor', 'POST', url, { audience: 'nobody' })).statusCode, 400);
  assert.equal((await s.call('editor', 'POST', url, { audience: 'review', quality: 'ultra' })).statusCode, 400);
  const queued = await s.call('editor', 'POST', url, { audience: 'review' });
  assert.equal(queued.statusCode, 202, queued.payload);
  const job = queued.json() as RenderJob;
  assert.deepEqual([job.state, job.quality, job.audience, job.revisionId], ['queued', 'draft', 'review', item.draftId]);
  assert.equal((await s.call('editor', 'POST', url, { audience: 'review' })).json().id, job.id, '同じ条件の進行中は重複させない');
  assert.equal((await s.call('editor', 'GET', '/api/renders/' + job.id)).json().id, job.id);
  assert.equal((await s.call('viewer', 'GET', '/api/renders/' + job.id)).statusCode, 403, 'レビュー用は編集者から');
  assert.equal((await s.call('editor', 'GET', '/api/renders/' + randomUUID())).statusCode, 404);
  const detail = (await s.call('editor', 'GET', '/api/presentations/' + item.id)).json();
  assert.equal(detail.renders.length, 1);
  // 完了前の成果物は取れない。
  assert.equal((await s.call('editor', 'GET', '/api/renders/' + job.id + '/video')).statusCode, 409);
  assert.equal((await s.call('editor', 'GET', '/api/renders/' + job.id + '/package')).statusCode, 409);

  assert.equal((await s.call('viewer', 'POST', '/api/renders/' + job.id + '/cancel')).statusCode, 403);
  const cancelled = (await s.call('editor', 'POST', '/api/renders/' + job.id + '/cancel')).json() as RenderJob;
  assert.equal(cancelled.state, 'cancelled');
  assert.equal((await s.call('editor', 'POST', '/api/renders/' + job.id + '/retry')).json().state, 'queued');
  assert.equal((await s.call('editor', 'POST', '/api/renders/' + job.id + '/retry')).statusCode, 409);

  // 承認後は公開用を登録できる。再実行は reviewer から。
  s.store.cancelRender(job.id, 'editor');
  const approved = await approve(s, item);
  assert.equal(approved.statusCode, 200, approved.payload);
  const pub = await s.call('reviewer', 'POST', url, { audience: 'approved', quality: 'high' });
  assert.equal(pub.statusCode, 202, pub.payload);
  const publicJob = pub.json() as RenderJob;
  assert.equal(publicJob.quality, 'high');
  assert.equal((await s.call('viewer', 'GET', '/api/renders/' + publicJob.id)).statusCode, 404, '完了前の公開用は閲覧者に見せない');
  assert.equal((await s.call('viewer', 'POST', '/api/renders/' + publicJob.id + '/cancel')).statusCode, 403);
  const claimed = s.store.claimRender()!;
  s.store.finishRender(claimed.id === publicJob.id ? claimed : s.store.claimRender()!, 'failed', { error: '失敗' });
  assert.equal((await s.call('editor', 'POST', '/api/renders/' + publicJob.id + '/retry')).statusCode, 403, '公開用の再実行はレビュー担当者から');
  const viewerDetail = (await s.call('viewer', 'GET', '/api/presentations/' + item.id)).json();
  assert.deepEqual(viewerDetail.renders, [], '失敗した描画とその理由は閲覧者に見せない');
  assert.deepEqual([viewerDetail.gate.problems, viewerDetail.lint], [[], []]);
  assert.equal((await s.call('reviewer', 'POST', '/api/renders/' + publicJob.id + '/retry')).json().state, 'queued');
});

test('video is served with byte ranges and attachments; captions and chapters are served as files', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const render = await finishedRender(s, item.id, 'review');
  const video = '/api/renders/' + render.id + '/video';
  const whole = await s.call('editor', 'GET', video);
  assert.equal(whole.statusCode, 200);
  assert.equal(whole.headers['content-type'], 'video/mp4');
  assert.equal(whole.headers['accept-ranges'], 'bytes');
  assert.equal(whole.headers['content-length'], String(render.mp4.length));
  assert.ok(!whole.headers['content-disposition']);
  assert.deepEqual(whole.rawPayload, render.mp4);

  const part = await s.call('editor', 'GET', video, undefined, { range: 'bytes=2-5' });
  assert.equal(part.statusCode, 206);
  assert.equal(part.headers['content-range'], 'bytes 2-5/' + render.mp4.length);
  assert.equal(part.payload, '2345');
  const tail = await s.call('editor', 'GET', video, undefined, { range: 'bytes=-4' });
  assert.equal(tail.statusCode, 206);
  assert.equal(tail.payload, 'wxyz');
  const open = await s.call('editor', 'GET', video, undefined, { range: 'bytes=30-' });
  assert.equal(open.payload, render.mp4.subarray(30).toString());
  const outside = await s.call('editor', 'GET', video, undefined, { range: 'bytes=999-' });
  assert.equal(outside.statusCode, 416);
  assert.equal(outside.headers['content-range'], 'bytes */' + render.mp4.length);

  const download = await s.call('editor', 'GET', video + '?download=1');
  assert.match(String(download.headers['content-disposition']), /^attachment; filename\*=UTF-8''presentation-/);
  assert.equal((await s.call('editor', 'GET', video + '?download=2')).statusCode, 400);
  const captions = await s.call('editor', 'GET', '/api/renders/' + render.id + '/captions.vtt');
  assert.match(String(captions.headers['content-type']), /^text\/vtt/);
  assert.match(captions.payload, /^WEBVTT/);
  const chapters = await s.call('editor', 'GET', '/api/renders/' + render.id + '/chapters.json');
  assert.match(String(chapters.headers['content-type']), /^application\/json/);
  assert.equal(chapters.json()[0].title, '<第1章>');
  // レビュー用の成果物は閲覧者に見せない。
  for (const path of ['video', 'captions.vtt', 'chapters.json', 'package']) {
    assert.equal((await s.call('viewer', 'GET', '/api/renders/' + render.id + '/' + path)).statusCode, 403, path);
  }
});

test('the Knowledge Package of a review render holds the video, captions, chapters, manifest and an escaped index', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const renamed = await s.call('editor', 'POST', '/api/presentations/' + item.id + '/ops', { base: item.draftId, ops: [
    { op: 'setTitle', title: '<script>alert(1)</script>点検' },
  ] });
  assert.equal(renamed.statusCode, 200, renamed.payload);
  const render = await finishedRender(s, item.id, 'review');
  const response = await s.call('editor', 'GET', '/api/renders/' + render.id + '/package');
  assert.equal(response.statusCode, 200, response.payload);
  assert.equal(response.headers['content-type'], 'application/zip');
  assert.match(String(response.headers['content-disposition']), /^attachment; filename="presentation-/);
  const zip = response.rawPayload;
  assert.equal(zip.subarray(0, 2).toString(), 'PK');
  for (const name of ['index.html', 'presentation.mp4', 'captions.vtt', 'chapters.json', 'manifest.json']) {
    assert.ok(zip.includes(Buffer.from(name)), name);
  }
  const audit = s.store.auditTrail(s.project.id, 'owner').map((entry) => entry.action);
  assert.ok(audit.includes('presentation.export'));
});

test('a package is refused when a registered secret value is in the text', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const render = await finishedRender(s, item.id, 'review');
  s.store.putSecret(s.project.id, 'owner', 'DB_PASSWORD', { kind: 'secret', description: '', origins: [], passwordOnly: false });
  // 描画後に登録された値が、版の本文（タイトル）にあれば出力しない。
  await s.vault.set(s.project.id, 'DB_PASSWORD', item.draft.body.title.slice(0, 6));
  const response = await s.call('editor', 'GET', '/api/renders/' + render.id + '/package');
  assert.equal(response.statusCode, 422);
  assert.match(response.json().error, /秘密情報/);
});

test('viewers see only finished approved renders without failure details, and a secret registered later stops delivery', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const approved = await approve(s, item);
  assert.equal(approved.statusCode, 200, approved.payload);
  const render = await finishedRender(s, item.id, 'approved', ['vision:x 注記']);
  const seen = (await s.call('viewer', 'GET', '/api/renders/' + render.id)).json() as RenderJob;
  assert.deepEqual([seen.state, seen.error, seen.stats, seen.cacheKey], ['succeeded', null, null, null]);
  assert.equal((await s.call('viewer', 'GET', '/api/renders/' + render.id + '/video')).statusCode, 200);
  assert.ok((await s.call('reviewer', 'GET', '/api/renders/' + render.id)).json().stats, '編集者以上には統計を見せる');

  // 本文にある値を後から秘密情報として登録すると、公開中の構成は要再確認になり、公開用の動画は消える。
  const secret = '/api/projects/' + s.project.id + '/secrets/PUMP_CODE';
  assert.equal((await s.call('owner', 'PUT', secret, { kind: 'secret', description: '', origins: [], passwordOnly: false })).statusCode, 200);
  assert.equal((await s.call('owner', 'PUT', secret + '/value', { value: item.draft.body.title.slice(0, 6) })).statusCode, 204);
  assert.equal(s.store.presentation(item.id).status, 'needs_review');
  assert.equal((await s.call('viewer', 'GET', '/api/renders/' + render.id + '/video')).statusCode, 404);
});

test('review renders are not delivered while their text holds a registered secret value', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const render = await finishedRender(s, item.id, 'review');
  s.store.putSecret(s.project.id, 'owner', 'DB_PASSWORD', { kind: 'secret', description: '', origins: [], passwordOnly: false });
  await s.vault.set(s.project.id, 'DB_PASSWORD', item.draft.body.title.slice(0, 6));
  for (const path of ['video', 'captions.vtt', 'chapters.json']) {
    const response = await s.call('editor', 'GET', '/api/renders/' + render.id + '/' + path);
    assert.equal(response.statusCode, 409, path);
    assert.match(response.json().error, /秘密情報/);
  }
});

test('an approved package re-checks the publication conditions, including the OCR result of the render', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  assert.equal((await approve(s, item)).statusCode, 200);
  const render = await finishedRender(s, item.id, 'approved', ['ocr:clean']);
  const response = await s.call('viewer', 'GET', '/api/renders/' + render.id + '/package');
  assert.equal(response.statusCode, 200);
  const archive = join(s.temp.path, 'published.zip');
  await writeFile(archive, response.rawPayload);
  const index = (await run('unzip', ['-p', archive, 'index.html'])).stdout.toString();
  assert.match(index, /<track\b[^>]*src="captions\.vtt"/);
  assert.doesNotMatch(index, /<track\b[^>]*\bdefault\b/i, '焼き込み字幕と二重に表示しない');
  assert.match((await run('unzip', ['-p', archive, 'captions.vtt'])).stdout.toString(), /^WEBVTT[\s\S]+字幕/);
  // 出力の直前に秘密情報が本文に見つかれば、公開の条件を満たさないとして409。
  s.store.putSecret(s.project.id, 'owner', 'DB_PASSWORD', { kind: 'secret', description: '', origins: [], passwordOnly: false });
  await s.vault.set(s.project.id, 'DB_PASSWORD', item.draft.body.title);
  const refused = await s.call('viewer', 'GET', '/api/renders/' + render.id + '/package');
  assert.equal(refused.statusCode, 409);
  assert.match(refused.json().error, /公開の条件/);
});

test('publish consent is recorded by reviewers and returned on the participant', async (t) => {
  const s = await setup(t);
  const person = s.store.createParticipant(s.project.id, 'editor', { name: '山田' });
  const url = '/api/participants/' + person.id + '/publish-consent';
  const input = { face: true, voice: false, note: '2026-12 書面で同意' };
  assert.equal((await s.call('editor', 'PUT', url, input)).statusCode, 403);
  assert.equal((await s.call('reviewer', 'PUT', url, { face: true })).statusCode, 400);
  assert.equal((await s.call('reviewer', 'PUT', url, { ...input, note: 'x'.repeat(501) })).statusCode, 400);
  assert.equal((await s.call('reviewer', 'PUT', '/api/participants/' + randomUUID() + '/publish-consent', input)).statusCode, 404);
  const response = await s.call('reviewer', 'PUT', url, input);
  assert.equal(response.statusCode, 200, response.payload);
  const body = response.json();
  assert.deepEqual([body.publishFace, body.publishVoice, body.publishNote, body.publishActor], [true, false, '2026-12 書面で同意', 'reviewer']);
  assert.ok(body.publishAt);
});

// 静止画は専用のFastifyに依存を差し替えて確かめる（実際のブラウザは使わない）。
test('a still image is rendered for one scene, one at a time, and cleaned up', async (t) => {
  const s = await setup(t);
  const item = await s.created();
  const app = Fastify();
  app.setErrorHandler((error, _req, reply) => {
    const status = (error as { statusCode?: number }).statusCode;
    reply.code(error instanceof Problem || status ? status! : 500).send({ error: (error as Error).message });
  });
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const calls: { at: number; scenes: number; audience: string; watermark: string | null }[] = [];
  let release: () => void = () => {};
  let started: () => void = () => {};
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let hold = true;
  const directories: string[] = [];
  registerPresentationRoutes(app, s.config, s.store, s.vault, (req) => String(req.headers['x-user'] || 'editor'), {
    ...defaultDeps,
    async prepareAssets(_config, input) {
      directories.push(input.projectDir);
      calls.push({ at: -1, scenes: input.body.chapters.flatMap((chapter) => chapter.scenes).length, audience: input.audience, watermark: null });
      if (hold) { started(); await gate; }
      return { scenes: {}, narration: {}, bgm: null, font: null };
    },
    async composeProject(_dir, input) { calls[calls.length - 1].watermark = input.watermark; return { entry: 'index.html', frames: 1, durationUs: 1 }; },
    async renderStill(_config, _dir, atUs, _fps, out) { calls[calls.length - 1].at = atUs; await writeFile(out, png); },
  });
  t.after(() => app.close());
  const url = (at: number | string, extra = '') => '/api/presentations/' + item.id + '/still?at=' + at + extra;
  const timeline = defaultDeps.buildTimeline(item.draft.body);
  const second = timeline.scenes[1];

  assert.equal((await app.inject({ method: 'GET', url: url('abc') })).statusCode, 400);
  assert.equal((await app.inject({ method: 'GET', url: url(timeline.totalUs + 1) })).statusCode, 400, '範囲外');
  assert.equal((await app.inject({ method: 'GET', url: url(0), headers: { 'x-user': 'viewer' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: url(0, '&revision=nope') })).statusCode, 404);

  const first = app.inject({ method: 'GET', url: url(0) });
  await entered;
  assert.equal((await app.inject({ method: 'GET', url: url(0) })).statusCode, 429, '混んでいれば待たせない');
  hold = false;
  release();
  const done = await first;
  assert.equal(done.statusCode, 200);
  assert.equal(done.headers['content-type'], 'image/png');
  assert.deepEqual(done.rawPayload, png);
  assert.deepEqual([calls[0].at, calls[0].scenes, calls[0].audience, calls[0].watermark], [0, 1, 'review', 'レビュー用 — 未承認']);
  if (second) {
    const later = await app.inject({ method: 'GET', url: url(second.startUs + 500_000) });
    assert.equal(later.statusCode, 200);
    assert.equal(calls.at(-1)!.at, 500_000, '場面の中の時刻で撮る');
  }
  // 作業ディレクトリは残さない。
  const { existsSync } = await import('node:fs');
  assert.ok(directories.every((directory) => !existsSync(directory)));
  // 処理が終わったら次の要求を受け付ける。
  assert.equal((await app.inject({ method: 'GET', url: url(0) })).statusCode, 200);
});
