import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import type { MediaInfo, Segment } from '../src/contracts.js';
import type { PresentationBody, Scene } from '../src/presentation/contracts.js';
import { defaultSettings } from '../src/presentation/contracts.js';
import { Store } from '../src/store.js';
import { temporary, testConfig } from './fixtures.js';

const video: MediaInfo = {
  originUs: 0, durationUs: 60_000_000, format: 'matroska', audio: null,
  video: { index: 0, startUs: 0, timeBase: '1/1000', width: 1280, height: 720, codec: 'h264', frameRate: '30/1', vfr: false, rotation: 0 },
};
const segments: Segment[] = [
  { id: 'seg1', startUs: 1_000_000, endUs: 3_000_000, text: '圧力が0.4MPaを下回ったらバルブを閉めます', speaker: '山田' },
  { id: 'seg2', startUs: 3_500_000, endUs: 5_000_000, text: '閉めないとシールを傷めます', speaker: '山田' },
];

/** 素材と承認済みの知識を作る。素材は FFmpeg を使わずStoreの低レベルなメソッドで登録する。 */
async function createAsset(store: Store, project: string, label: string) {
  const assetId = randomUUID();
  const registered = store.registerAsset(project, 'owner', assetId, { name: label + '.mkv', path: 'original.mkv', size: 10, sha256: 'x' + label, info: video }, 'Fast', 'camera');
  store.cancel(registered.job.id);
  const transcriptId = store.addTranscript(assetId, segments, 'test', '原本時刻', null);
  const evidence = (kind: 'image' | 'video', name: string) => {
    const id = randomUUID();
    store.addEvidence({ id, assetId, kind, path: name, pts: null, timeBase: null, startUs: 1_000_000, endUs: kind === 'video' ? 4_000_000 : null,
      reason: name, parentId: null });
    return id;
  };
  const images = [evidence('image', 'a.png'), evidence('image', 'b.png')];
  const clip = evidence('video', 'clip.mp4');
  const saved = store.saveKnowledge(assetId, 'editor', { base: null, transcriptId, body: {
    kind: '手順', title: label + 'の手順', claims: [{ text: '圧力が下回ったらバルブを閉める', source: '発話', segmentIds: ['seg1'], evidenceIds: [images[0]] }],
    conditions: '', questions: [], related: [],
  } });
  store.approve(saved.id, 'reviewer', saved.draftId!);
  return { assetId, transcriptId, images, clip, itemId: saved.id };
}

async function world(t: TestContext) {
  const temp = await temporary();
  const config = testConfig(temp.path, { KI_VAULT: 'memory' });
  const store = new Store(config);
  t.after(async () => { store.close(); await temp.cleanup(); });
  const project = store.createProject('owner', { name: '設備点検' });
  for (const user of ['reviewer', 'editor', 'viewer'] as const) store.grant(project.id, 'owner', user, user);
  const a = await createAsset(store, project.id, '甲');
  const b = await createAsset(store, project.id, '乙');
  const person = store.createParticipant(project.id, 'editor', { name: '山田' });
  const other = store.createParticipant(project.id, 'editor', { name: '鈴木' });
  return { config, store, project, a, b, person, other };
}

type World = Awaited<ReturnType<typeof world>>;

function scene(id: string, evidenceId: string, extra: Partial<Scene> = {}): Scene {
  return {
    id, role: '手順', durationUs: 5_000_000, visual: { kind: 'still', evidenceId }, overlays: [], captions: [], narration: null,
    pip: null, glossary: [], transition: 'cut', source: { itemId: null, claimIndex: null }, ...extra,
  };
}
const bodyOf = (scenes: Scene[], title = '設備点検の基本'): PresentationBody => ({
  title, description: '', settings: defaultSettings, chapters: [{ id: 'ch1', title: '第1章', scenes }],
});
const sourced = (w: World, id: string, extra: Partial<Scene> = {}) =>
  scene(id, w.a.images[0], { source: { itemId: w.a.itemId, claimIndex: 0 }, ...extra });

/** 公開用の描画まで成功した、承認済みの解説動画。 */
function approvedWith(w: World, scenes: Scene[]) {
  const created = w.store.createPresentation(w.project.id, 'editor', bodyOf(scenes));
  w.store.approvePresentation(created.id, 'reviewer', created.draftId, []);
  const queued = w.store.enqueueRender(created.id, 'reviewer', { audience: 'approved' });
  const claimed = w.store.claimRender()!;
  assert.equal(claimed.id, queued.id);
  assert.ok(w.store.finishRender(claimed, 'succeeded', {
    output: { video: 'presentation.mp4', captions: 'captions.vtt', chapters: 'chapters.json', bytes: 3 }, cacheKey: 'key-' + created.id,
  }));
  return { id: created.id, renderId: queued.id };
}
const purged = (w: World, renderId: string) => w.store.pendingRenderPurge().includes(renderId);
const status = (w: World, id: string) => {
  try { const item = w.store.presentation(id); return { status: item.status, published: item.publishedId }; } catch { return null; }
};

test('creating a presentation pins the knowledge versions and the assets it uses', async (t) => {
  const w = await world(t);
  const created = w.store.createPresentation(w.project.id, 'editor', bodyOf([sourced(w, 's1')]));
  assert.equal(created.status, 'draft');
  assert.equal(created.origin, 'generated');
  assert.equal(created.publishedId, null);
  const published = w.store.item(w.a.itemId).publishedId;
  assert.deepEqual(created.draft.sources.items, [{ assetId: w.a.assetId, itemId: w.a.itemId, revisionId: published }]);
  assert.deepEqual(created.draft.sources.assets, [w.a.assetId]);
  assert.deepEqual(created.draft.checks, []);

  assert.throws(() => w.store.createPresentation(w.project.id, 'viewer', bodyOf([sourced(w, 's1')])), { statusCode: 403 });
  assert.throws(() => w.store.createPresentation(w.project.id, 'stranger', bodyOf([sourced(w, 's1')])), { statusCode: 404 });
  // 重複した識別子、別プロジェクトの素材、未承認の知識は受け付けない。
  assert.throws(() => w.store.createPresentation(w.project.id, 'editor', bodyOf([sourced(w, 's1'), sourced(w, 's1')])), { statusCode: 400 });
  assert.throws(() => w.store.createPresentation(w.project.id, 'editor', bodyOf([scene('s1', randomUUID())])), { statusCode: 400 });
  const stranger = w.store.createProject('owner', { name: '別の現場' });
  assert.throws(() => w.store.createPresentation(stranger.id, 'owner', bodyOf([scene('s1', w.a.images[0])])), { statusCode: 400 });
  const draftOnly = w.store.saveKnowledge(w.a.assetId, 'editor', { base: null, transcriptId: w.a.transcriptId, body: {
    kind: '注意', title: '未承認', claims: [{ text: '注意', source: '発話', segmentIds: ['seg1'], evidenceIds: [] }], conditions: '', questions: [], related: [],
  } });
  assert.throws(() => w.store.createPresentation(w.project.id, 'editor', bodyOf([scene('s1', w.a.images[0], { source: { itemId: draftOnly.id, claimIndex: 0 } })])), { statusCode: 422 });
  assert.throws(() => w.store.publishedKnowledge(w.project.id, [draftOnly.id]), { statusCode: 422 });
  assert.equal(w.store.publishedKnowledge(w.project.id, [w.a.itemId])[0].revision.id, published);
});

test('saving detects conflicts and carries confirmations over only for unchanged scenes', async (t) => {
  const w = await world(t);
  const created = w.store.createPresentation(w.project.id, 'editor', bodyOf([sourced(w, 's1'), sourced(w, 's2')]));
  const checked = w.store.recordPresentationCheck(created.id, 'reviewer', created.draftId, 's1', 'people');
  const both = w.store.recordPresentationCheck(created.id, 'reviewer', checked.draftId, 's2', 'people');
  assert.notEqual(both.draftId, created.draftId);
  assert.deepEqual(both.draft.checks.map((check) => [check.sceneId, check.kind, check.actor]).sort(), [['s1', 'people', 'reviewer'], ['s2', 'people', 'reviewer']]);
  // 確認できるのはレビュー担当者以上、場面は存在するものだけ。
  assert.throws(() => w.store.recordPresentationCheck(created.id, 'editor', both.draftId, 's1', 'mask'), { statusCode: 403 });
  assert.throws(() => w.store.recordPresentationCheck(created.id, 'reviewer', both.draftId, 'nope', 'mask'), { statusCode: 404 });
  assert.throws(() => w.store.recordPresentationCheck(created.id, 'reviewer', created.draftId, 's1', 'mask'), { statusCode: 409 });

  // 古い版を基にした保存は409。
  assert.throws(() => w.store.savePresentation(created.id, 'editor', created.draftId, both.draft.body), { statusCode: 409 });
  assert.throws(() => w.store.savePresentation(created.id, 'viewer', both.draftId, both.draft.body), { statusCode: 403 });

  const changed = structuredClone(both.draft.body);
  changed.chapters[0].scenes[1].captions = [{ id: 'c1', startUs: 0, endUs: 1_000_000, text: '字幕を足した' }];
  const saved = w.store.savePresentation(created.id, 'editor', both.draftId, changed);
  assert.deepEqual(saved.draft.checks.map((check) => check.sceneId), ['s1']);
  // 場面を並べ替えただけなら確認記録は残り、削除した場面の記録は消える。
  const removed = structuredClone(saved.draft.body);
  removed.chapters[0].scenes = [removed.chapters[0].scenes[0]];
  const trimmed = w.store.savePresentation(created.id, 'editor', saved.draftId, removed);
  assert.deepEqual(trimmed.draft.checks.map((check) => check.sceneId), ['s1']);
  assert.equal(w.store.presentationRevisions(created.id).length, 5);
  assert.equal(w.store.presentationRevisionOf(created.id, created.draftId).id, created.draftId);
  const foreign = w.store.createPresentation(w.project.id, 'editor', bodyOf([sourced(w, 's1')], '別'));
  assert.throws(() => w.store.presentationRevisionOf(created.id, foreign.draftId), { statusCode: 404 });
});

test('approval is for reviewers, needs the current base, and stops when a source knowledge changed', async (t) => {
  const w = await world(t);
  const created = w.store.createPresentation(w.project.id, 'editor', bodyOf([sourced(w, 's1')]));
  assert.throws(() => w.store.approvePresentation(created.id, 'editor', created.draftId, []), { statusCode: 403 });
  assert.throws(() => w.store.approvePresentation(created.id, 'reviewer', 'old', []), { statusCode: 409 });
  // 公開の条件の問題は422で理由を返し、承認しない。
  assert.throws(() => w.store.approvePresentation(created.id, 'reviewer', created.draftId, ['人の確認がありません。']),
    (error: Error & { statusCode?: number }) => error.statusCode === 422 && error.message.includes('人の確認がありません。'));
  assert.equal(w.store.presentation(created.id).publishedId, null);

  const approved = w.store.approvePresentation(created.id, 'reviewer', created.draftId, []);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.publishedId, created.draftId);

  // 出典の知識が新しい版で承認し直されたら、古い版を指す構成は承認できない。
  const next = w.store.createPresentation(w.project.id, 'editor', bodyOf([sourced(w, 's1')], '二本目'));
  const edited = w.store.saveKnowledge(w.a.assetId, 'editor', { base: w.store.item(w.a.itemId).draftId!, transcriptId: w.a.transcriptId, body: {
    kind: '手順', title: '甲の手順（改）', claims: [{ text: '改訂', source: '発話', segmentIds: ['seg1'], evidenceIds: [w.a.images[0]] }],
    conditions: '', questions: [], related: [],
  } }, w.a.itemId);
  w.store.approve(w.a.itemId, 'reviewer', edited.draftId!);
  assert.throws(() => w.store.approvePresentation(next.id, 'reviewer', next.draftId, []),
    (error: Error & { statusCode?: number }) => error.statusCode === 422 && error.message.includes('出典の知識'));
  // 承認済みだった構成も、出典の知識が新しい版で承認し直されたら要再確認になる。
  assert.equal(w.store.presentation(created.id).status, 'needs_review');
  assert.equal(w.store.presentation(created.id).publishedId, null);
});

test('viewers only see the approved revision of a presentation', async (t) => {
  const w = await world(t);
  const created = w.store.createPresentation(w.project.id, 'editor', bodyOf([sourced(w, 's1')]));
  assert.deepEqual(w.store.presentations(w.project.id, 'viewer'), []);
  assert.throws(() => w.store.presentationFor(created.id, 'viewer'), { statusCode: 404 });
  assert.equal(w.store.presentations(w.project.id, 'editor').length, 1);

  w.store.approvePresentation(created.id, 'reviewer', created.draftId, []);
  const edited = structuredClone(created.draft.body);
  edited.title = '編集中のタイトル';
  const draft = w.store.savePresentation(created.id, 'editor', created.draftId, edited);
  assert.equal(draft.status, 'draft');
  const seen = w.store.presentationFor(created.id, 'viewer');
  assert.equal(seen.status, 'approved');
  assert.equal(seen.draft.body.title, '設備点検の基本');
  assert.equal(seen.draftId, created.draftId);
  assert.equal(w.store.presentations(w.project.id, 'viewer')[0].draft.body.title, '設備点検の基本');
  assert.equal(w.store.presentationFor(created.id, 'editor').draft.body.title, '編集中のタイトル');
  // 公開版の下書きへの保存は承認済みのまま。
  assert.throws(() => w.store.presentationFor(created.id, 'viewer', 'editor'), { statusCode: 403 });

  w.store.deletePresentation(created.id, 'editor');
  assert.throws(() => w.store.presentation(created.id), { statusCode: 404 });
  assert.deepEqual(w.store.presentations(w.project.id, 'editor'), []);
});

test('render jobs: who may enqueue, the lease, progress, cancellation and retry', async (t) => {
  const w = await world(t);
  const created = w.store.createPresentation(w.project.id, 'editor', bodyOf([sourced(w, 's1')]));
  assert.throws(() => w.store.enqueueRender(created.id, 'viewer', { audience: 'review' }), { statusCode: 403 });
  assert.throws(() => w.store.enqueueRender(created.id, 'editor', { audience: 'approved' }), { statusCode: 403 });
  assert.throws(() => w.store.enqueueRender(created.id, 'reviewer', { audience: 'approved' }), { statusCode: 422 });

  const review = w.store.enqueueRender(created.id, 'editor', { audience: 'review' });
  assert.equal(review.state, 'queued');
  assert.equal(review.quality, 'draft');
  assert.equal(review.revisionId, created.draftId);
  // 同じ版・対象者・品質の進行中の描画は重複させない。
  assert.equal(w.store.enqueueRender(created.id, 'editor', { audience: 'review' }).id, review.id);
  assert.notEqual(w.store.enqueueRender(created.id, 'editor', { audience: 'review', quality: 'high' }).id, review.id);
  assert.throws(() => w.store.enqueueRender(created.id, 'editor', { audience: 'review', revisionId: 'nope' }), { statusCode: 404 });

  const job = w.store.claimRender()!;
  assert.equal(job.id, review.id);
  assert.equal(job.state, 'running');
  assert.equal(job.attempts, 1);
  assert.ok(job.token);
  assert.ok(w.store.heartbeatRender(job));
  w.store.progressRender(job, '映像', 42);
  assert.deepEqual([w.store.render(job.id).stage, w.store.render(job.id).progress], ['映像', 42]);
  w.store.progressRender(job, '映像', 250);
  assert.equal(w.store.render(job.id).progress, 100);

  // 他の試行（トークンが違う）は記録できない。
  assert.equal(w.store.finishRender({ ...job, token: 'other' }, 'succeeded', {}), false);
  assert.ok(w.store.finishRender(job, 'succeeded', {
    output: { video: 'presentation.mp4', captions: 'captions.vtt', chapters: 'chapters.json', bytes: 9 },
    stats: { stagesMs: {}, frames: 1, effectiveFps: 1, maxRssMb: 1, bytes: 9, cached: false, notes: [] }, cacheKey: 'k1',
  }));
  const done = w.store.render(job.id);
  assert.equal(done.state, 'succeeded');
  assert.equal(done.progress, 100);
  assert.equal(done.cacheKey, 'k1');
  assert.equal(done.output?.bytes, 9);
  assert.equal(w.store.heartbeatRender(job), false);
  assert.throws(() => w.store.assertRender(job), { name: 'AbortError' });
  assert.equal(w.store.cachedRender('k1', 'review')?.id, job.id);
  assert.equal(w.store.cachedRender('k1', 'approved'), null);
  assert.equal(w.store.cachedRender('other', 'review'), null);
  // 編集者以上だけがレビュー用の描画を見られる。
  assert.equal(w.store.renders(created.id, 'editor').length, 2);
  assert.throws(() => w.store.renderFor(job.id, 'viewer'), { statusCode: 404 });
  assert.deepEqual(w.store.renders(created.id, 'viewer'), []);

  // 待機中のキャンセルは即座に確定する。実行中は要求を記録し、Workerが中断する。
  const high = w.store.render(w.store.enqueueRender(created.id, 'editor', { audience: 'review', quality: 'high' }).id);
  assert.equal(w.store.cancelRender(high.id, 'editor').state, 'cancelled');
  assert.throws(() => w.store.cancelRender(high.id, 'viewer'), { statusCode: 403 });
  assert.equal(w.store.claimRender(), null);
  const standard = w.store.enqueueRender(created.id, 'editor', { audience: 'review', quality: 'standard' });
  const running = w.store.claimRender()!;
  assert.equal(running.id, standard.id);
  const requested = w.store.cancelRender(running.id, 'editor');
  assert.equal(requested.state, 'running');
  assert.equal(requested.cancelRequested, true);
  assert.equal(w.store.heartbeatRender(running), false);
  assert.ok(w.store.finishRender(running, 'failed', { error: '途中' }));
  assert.equal(w.store.render(running.id).state, 'cancelled');

  // 失敗・キャンセルした描画だけ再実行できる。
  assert.throws(() => w.store.retryRender(done.id, 'editor'), { statusCode: 409 });
  const retried = w.store.retryRender(running.id, 'editor');
  assert.equal(retried.state, 'queued');
  assert.equal(retried.cancelRequested, false);
  assert.equal(retried.attempts, 0);
  const again = w.store.claimRender()!;
  assert.ok(w.store.finishRender(again, 'failed', { error: '日本語の理由' }));
  assert.equal(w.store.render(again.id).error, '日本語の理由');
  assert.equal(w.store.render(again.id).state, 'failed');
});

test('an expired lease is picked up again, up to three attempts', async (t) => {
  const w = await world(t);
  const created = w.store.createPresentation(w.project.id, 'editor', bodyOf([sourced(w, 's1')]));
  const queued = w.store.enqueueRender(created.id, 'editor', { audience: 'review' });
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const claimed = w.store.claimRender(-1)!;
    assert.equal(claimed.id, queued.id);
    assert.equal(claimed.attempts, attempt);
    assert.equal(w.store.finishRender(claimed, 'failed', {}), false);
  }
  assert.equal(w.store.claimRender(), null);
  const failed = w.store.render(queued.id);
  assert.equal(failed.state, 'failed');
  assert.match(failed.error ?? '', /再開上限/);
});

test('approved renders need the approved revision, and a new approval invalidates the running attempt', async (t) => {
  const w = await world(t);
  const created = w.store.createPresentation(w.project.id, 'editor', bodyOf([sourced(w, 's1')]));
  w.store.approvePresentation(created.id, 'reviewer', created.draftId, []);
  assert.throws(() => w.store.enqueueRender(created.id, 'reviewer', { audience: 'approved', revisionId: 'nope' }), { statusCode: 422 });
  assert.throws(() => w.store.enqueueRender(created.id, 'viewer', { audience: 'approved' }), { statusCode: 403 });
  const queued = w.store.enqueueRender(created.id, 'reviewer', { audience: 'approved' });
  assert.equal(queued.revisionId, created.draftId);
  assert.equal(queued.quality, 'standard');
  const running = w.store.claimRender()!;
  assert.ok(w.store.heartbeatRender(running));

  // 公開版が変わると、旧版の公開用の試行は失効し、成果物は削除待ちになる。
  const edited = structuredClone(created.draft.body);
  edited.title = '改訂版';
  const draft = w.store.savePresentation(created.id, 'editor', created.draftId, edited);
  w.store.approvePresentation(created.id, 'reviewer', draft.draftId, []);
  assert.equal(w.store.heartbeatRender(running), false);
  assert.throws(() => w.store.assertRender(running), { name: 'AbortError' });
  assert.equal(w.store.finishRender(running, 'succeeded', {}), false);
  assert.ok(purged(w, queued.id));
  assert.throws(() => w.store.render(queued.id), { statusCode: 404 });
  w.store.renderPurged(queued.id);
  assert.ok(!purged(w, queued.id));
  // 古い版の再実行は受け付けない（行は消えている）。
  assert.equal(w.store.enqueueRender(created.id, 'reviewer', { audience: 'approved' }).revisionId, draft.draftId);

  // 削除した解説動画の描画もすべて削除待ちになる。
  const last = w.store.claimRender()!;
  w.store.deletePresentation(created.id, 'editor');
  assert.ok(purged(w, last.id));
  assert.equal(w.store.heartbeatRender(last), false);
});

test('knowledge, evidence and asset changes send approved presentations back to review', async (t) => {
  const w = await world(t);
  // 出典の知識が要再確認になる（根拠の証拠を外す）。証拠は構成にも使われている。
  const byEvidence = approvedWith(w, [sourced(w, 's1')]);
  const unaffected = approvedWith(w, [scene('s1', w.b.images[1], { source: { itemId: w.b.itemId, claimIndex: 0 } })]);
  w.store.detachEvidence(w.a.assetId, w.a.images[0], 'editor');
  assert.deepEqual(status(w, byEvidence.id), { status: 'needs_review', published: null });
  assert.ok(purged(w, byEvidence.renderId));
  assert.deepEqual(status(w, unaffected.id)?.status, 'approved');
  assert.ok(!purged(w, unaffected.renderId));
  // 下書きは残り、公開用の描画だけが消える。要再確認の構成は承認し直すまで公開用に描画できない。
  assert.equal(w.store.presentation(byEvidence.id).draft.body.title, '設備点検の基本');
  assert.throws(() => w.store.enqueueRender(byEvidence.id, 'reviewer', { audience: 'approved' }), { statusCode: 422 });
  assert.deepEqual(w.store.presentations(w.project.id, 'viewer').map((item) => item.id), [unaffected.id]);

  // 出典の知識とは関係のない、構成だけが使う証拠を外す。
  const own = approvedWith(w, [scene('s1', w.b.clip, { source: { itemId: w.b.itemId, claimIndex: 0 } })]);
  w.store.detachEvidence(w.b.assetId, w.b.clip, 'editor');
  assert.equal(status(w, own.id)?.status, 'needs_review');
  assert.ok(purged(w, own.renderId));
  assert.equal(status(w, unaffected.id)?.status, 'approved');
});

test('adopting another transcript only affects presentations that use the original voice', async (t) => {
  const w = await world(t);
  const voice = approvedWith(w, [sourced(w, 's1', { narration: { kind: 'original', assetId: w.a.assetId, segmentIds: ['seg1'] } })]);
  const tts = approvedWith(w, [sourced(w, 's1', { narration: { kind: 'tts', text: '読み上げ', origin: 'claim' } })]);
  const next = w.store.addTranscript(w.a.assetId, segments, 'test2', '原本時刻', w.a.transcriptId, false);
  w.store.adoptTranscript(w.a.assetId, 'editor', next, w.a.transcriptId);
  assert.equal(status(w, voice.id)?.status, 'needs_review');
  assert.ok(purged(w, voice.renderId));
  assert.equal(status(w, tts.id)?.status, 'approved');
  assert.ok(!purged(w, tts.renderId));
});

test('changing speaker links or revoking publish consent invalidates what depends on the person', async (t) => {
  const w = await world(t);
  assert.throws(() => w.store.setPublishConsent(w.person.id, 'editor', { face: true, voice: true, note: '書面' }), { statusCode: 403 });
  const granted = w.store.setPublishConsent(w.person.id, 'reviewer', { face: true, voice: true, note: '2026-12 書面' });
  assert.deepEqual([granted.publishFace, granted.publishVoice, granted.publishNote, granted.publishActor], [true, true, '2026-12 書面', 'reviewer']);
  assert.ok(granted.publishAt);
  w.store.linkSpeaker(w.a.assetId, 'editor', '山田', w.person.id);
  const facts = w.store.presentationFacts(w.store.createPresentation(w.project.id, 'editor', bodyOf([
    sourced(w, 's1', { narration: { kind: 'original', assetId: w.a.assetId, segmentIds: ['seg1'] } }),
  ])).draft);
  assert.equal(facts.segmentSpeakers.get(w.a.assetId + ':seg1'), w.person.id);
  assert.deepEqual(facts.consent.get(w.person.id), { face: true, voice: true });
  assert.equal(facts.usesScreenCapture, false);

  const voice = () => approvedWith(w, [sourced(w, 's1', { narration: { kind: 'original', assetId: w.a.assetId, segmentIds: ['seg1', 'seg2'] } })]);
  const face = () => approvedWith(w, [sourced(w, 's1', { pip: { participantId: w.person.id, evidenceId: w.a.clip, inUs: 0 } })]);

  // 同意を維持したまま記録を更新しても失効しない。
  const keepVoice = voice();
  w.store.setPublishConsent(w.person.id, 'reviewer', { face: true, voice: true, note: '更新' });
  assert.equal(status(w, keepVoice.id)?.status, 'approved');
  // 顔の同意だけを外すと、声だけを使う構成はそのまま、ワイプを使う構成は要再確認になる。
  const wipe = face();
  w.store.setPublishConsent(w.person.id, 'reviewer', { face: false, voice: true, note: '顔のみ撤回' });
  assert.equal(status(w, wipe.id)?.status, 'needs_review');
  assert.ok(purged(w, wipe.renderId));
  assert.equal(status(w, keepVoice.id)?.status, 'approved', '声だけを使う構成は、顔の同意の撤回では失効しない');
});

test('revoking voice consent, relinking a speaker and deleting a participant invalidate affected presentations', async (t) => {
  const w = await world(t);
  w.store.setPublishConsent(w.person.id, 'reviewer', { face: true, voice: true, note: '書面' });
  w.store.linkSpeaker(w.a.assetId, 'editor', '山田', w.person.id);
  const voice = () => approvedWith(w, [sourced(w, 's1', { narration: { kind: 'original', assetId: w.a.assetId, segmentIds: ['seg1'] } })]);
  const other = approvedWith(w, [sourced(w, 's1', { narration: { kind: 'tts', text: 'TTS', origin: 'claim' } })]);

  const revoked = voice();
  w.store.setPublishConsent(w.person.id, 'reviewer', { face: true, voice: false, note: '声の撤回' });
  assert.equal(status(w, revoked.id)?.status, 'needs_review');
  assert.ok(purged(w, revoked.renderId));
  assert.equal(status(w, other.id)?.status, 'approved');

  w.store.setPublishConsent(w.person.id, 'reviewer', { face: true, voice: true, note: '再同意' });
  const relinked = voice();
  w.store.linkSpeaker(w.a.assetId, 'editor', '山田', w.other.id);
  assert.equal(status(w, relinked.id)?.status, 'needs_review');
  assert.ok(purged(w, relinked.renderId));
  assert.equal(w.store.presentationFacts(w.store.presentation(relinked.id).draft).segmentSpeakers.get(w.a.assetId + ':seg1'), w.other.id);
  // 対応を外した発話は同意なしとして扱う。
  w.store.linkSpeaker(w.a.assetId, 'editor', '山田', null);
  assert.equal(w.store.presentationFacts(w.store.presentation(relinked.id).draft).segmentSpeakers.get(w.a.assetId + ':seg1'), null);

  const wipe = approvedWith(w, [sourced(w, 's1', { pip: { participantId: w.person.id, evidenceId: w.a.clip, inUs: 0 } })]);
  w.store.deleteParticipant(w.person.id, 'owner');
  assert.equal(status(w, wipe.id)?.status, 'needs_review');
  assert.ok(purged(w, wipe.renderId));
});

test('知識だけを引用した解説動画でも、素材の削除で編集版と旧形式の版が消える', async t => {
  const w = await world(t);
  const body = bodyOf([sourced(w, 's1', { visual: { kind: 'slide', heading: '手順', bullets: ['確認する'] } })]);
  const first = w.store.createPresentation(w.project.id, 'editor', body);
  const edited = w.store.savePresentation(first.id, 'editor', first.draftId, { ...body, title: '編集版' });
  assert.deepEqual(edited.draft.sources.assets, [w.a.assetId]);
  const other = approvedWith(w, [scene('other', w.b.images[0])]);
  const render = w.store.enqueueRender(first.id, 'editor', { audience: 'review' });

  // 旧形式の編集版では、出典の素材 ID が sources.items にだけ記録されている。
  const db = new Database(join(w.config.dataDir, 'knowledge.sqlite'));
  try {
    db.prepare("UPDATE presentation_revisions SET sources=json_set(sources,'$.assets',json_array()) WHERE id=?").run(edited.draftId);
  } finally { db.close(); }

  assert.deepEqual(w.store.deleteAsset(w.a.assetId, 'owner').renderIds, [render.id]);
  assert.deepEqual(w.store.presentationRevisions(first.id), []);
  assert.deepEqual(w.store.presentations(w.project.id, 'owner').map(p => p.id), [other.id]);
  assert.ok(purged(w, render.id));
  assert.equal(w.store.render(other.renderId).state, 'succeeded');
});

test('deleting an asset removes the revisions that use it, and the presentation when none remain', async (t) => {
  const w = await world(t);
  // 版1は甲だけ、版2は乙の素材も使う。乙を削除すると版2だけが消える。
  const created = w.store.createPresentation(w.project.id, 'editor', bodyOf([sourced(w, 's1')]));
  const both = structuredClone(created.draft.body);
  both.chapters[0].scenes.push(scene('s2', w.b.images[1]));
  const second = w.store.savePresentation(created.id, 'editor', created.draftId, both);
  assert.deepEqual([...second.draft.sources.assets].sort(), [w.a.assetId, w.b.assetId].sort());
  w.store.approvePresentation(created.id, 'reviewer', second.draftId, []);
  const queued = w.store.enqueueRender(created.id, 'reviewer', { audience: 'approved' });
  const review = w.store.enqueueRender(created.id, 'editor', { audience: 'review', revisionId: created.draftId });
  const running = w.store.claimRender()!;
  assert.equal(running.id, queued.id);

  w.store.deleteAsset(w.b.assetId, 'owner');
  const after = w.store.presentation(created.id);
  assert.equal(after.draftId, created.draftId);
  assert.equal(after.publishedId, null);
  assert.equal(after.status, 'needs_review');
  assert.equal(w.store.presentationRevisions(created.id).length, 1);
  assert.ok(purged(w, queued.id));
  assert.ok(!purged(w, review.id), '残った版のレビュー用の描画は削除しない');
  assert.equal(w.store.heartbeatRender(running), false);

  // 残る版もすべて削除する素材なら、解説動画ごと消える。
  const only = w.store.createPresentation(w.project.id, 'editor', bodyOf([scene('s1', w.a.images[1])], '甲だけ'));
  const job = w.store.enqueueRender(only.id, 'editor', { audience: 'review' });
  w.store.deleteAsset(w.a.assetId, 'owner');
  assert.throws(() => w.store.presentation(only.id), { statusCode: 404 });
  assert.throws(() => w.store.presentation(created.id), { statusCode: 404 });
  assert.ok(purged(w, job.id));
  assert.deepEqual(w.store.presentations(w.project.id, 'owner'), []);
});

test('the audit trail records presentation and consent operations', async (t) => {
  const w = await world(t);
  const created = w.store.createPresentation(w.project.id, 'editor', bodyOf([sourced(w, 's1')]));
  w.store.approvePresentation(created.id, 'reviewer', created.draftId, []);
  w.store.setPublishConsent(w.person.id, 'reviewer', { face: true, voice: false, note: '書面' });
  w.store.enqueueRender(created.id, 'reviewer', { audience: 'approved' });
  const actions = w.store.auditTrail(w.project.id, 'owner').map((entry) => entry.action);
  for (const action of ['presentation.create', 'presentation.approve', 'participant.publish', 'render.enqueue']) {
    assert.ok(actions.includes(action), action);
  }
});
