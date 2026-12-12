import assert from 'node:assert/strict';
import test from 'node:test';
import { Problem } from '../src/config.js';
import { defaultSettings, type PresentationBody, type PresentationOp, type Scene } from '../src/presentation/contracts.js';
import { applyOps, validatePresentation } from '../src/presentation/ops.js';

function scene(id: string, extra: Partial<Scene> = {}): Scene {
  return {
    id, role: '手順', durationUs: 4_000_000, visual: { kind: 'title', title: id, subtitle: '' }, overlays: [], captions: [],
    narration: null, pip: null, glossary: [], transition: 'cut', source: { itemId: null, claimIndex: null }, ...extra,
  };
}
const sample = (): PresentationBody => ({
  title: '点検', description: '説明', settings: defaultSettings,
  chapters: [
    { id: 'c1', title: '章1', scenes: [scene('s1'), scene('s2')] },
    { id: 'c2', title: '章2', scenes: [scene('s3')] },
  ],
});
const run = (ops: PresentationOp[], body = sample()) => applyOps(body, ops);
const problem = (status: number) => (error: unknown) => error instanceof Problem && error.statusCode === status;
const ids = (body: PresentationBody) => body.chapters.map((c) => c.id + ':' + c.scenes.map((s) => s.id).join(','));
const overlay = (id: string, extra = {}) => ({
  id, kind: 'box' as const, startUs: 0, endUs: 1_000_000, area: [{ atUs: 0, value: [0.1, 0.1, 0.2, 0.2] as [number, number, number, number] }], ...extra,
});
const caption = (id: string, text = 'あ') => ({ id, startUs: 0, endUs: 2_000_000, text });

test('applyOps は入力を変更せず新しい本文を返す', () => {
  const base = sample();
  const snapshot = structuredClone(base);
  const op: PresentationOp = { op: 'setOverlay', sceneId: 's1', overlay: overlay('o1') };
  const next = applyOps(base, [{ op: 'setTitle', title: '新' }, op]);
  assert.deepEqual(base, snapshot);
  assert.equal(next.title, '新');
  assert.equal(next.chapters[0]!.scenes[0]!.overlays.length, 1);
  next.chapters[0]!.scenes[0]!.overlays[0]!.area[0]!.value[0] = 0.9;
  assert.equal((op as { overlay: { area: { value: number[] }[] } }).overlay.area[0]!.value[0], 0.1);
});

test('setTitle / setSettings / setChapter', () => {
  const next = run([
    { op: 'setTitle', title: 'T', description: 'D' }, { op: 'setSettings', settings: { ...defaultSettings, fps: 60 } },
    { op: 'setChapter', chapterId: 'c2', title: '改' },
  ]);
  assert.equal(next.title, 'T');
  assert.equal(next.description, 'D');
  assert.equal(next.settings.fps, 60);
  assert.equal(next.chapters[1]!.title, '改');
  assert.equal(run([{ op: 'setTitle', title: 'X' }]).description, '説明');
  assert.throws(() => run([{ op: 'setChapter', chapterId: 'nope', title: 'x' }]), problem(404));
});

test('章の挿入・移動・削除（index は範囲に丸める）', () => {
  const chapter = { id: 'c3', title: '章3', scenes: [scene('s9')] };
  assert.deepEqual(ids(run([{ op: 'insertChapter', index: 1, chapter }])), ['c1:s1,s2', 'c3:s9', 'c2:s3']);
  assert.deepEqual(ids(run([{ op: 'insertChapter', index: 99, chapter }])), ['c1:s1,s2', 'c2:s3', 'c3:s9']);
  assert.deepEqual(ids(run([{ op: 'moveChapter', chapterId: 'c2', index: 0 }])), ['c2:s3', 'c1:s1,s2']);
  assert.deepEqual(ids(run([{ op: 'moveChapter', chapterId: 'c1', index: 50 }])), ['c2:s3', 'c1:s1,s2']);
  assert.deepEqual(ids(run([{ op: 'removeChapter', chapterId: 'c1' }])), ['c2:s3']);
  assert.throws(() => run([{ op: 'moveChapter', chapterId: 'x', index: 0 }]), problem(404));
  assert.throws(() => run([{ op: 'removeChapter', chapterId: 'x' }]), problem(404));
  assert.throws(() => run([{ op: 'removeChapter', chapterId: 'c1' }, { op: 'removeChapter', chapterId: 'c2' }]), problem(400));
});

test('場面の挿入・置換・部分更新', () => {
  assert.deepEqual(ids(run([{ op: 'insertScene', chapterId: 'c1', index: 1, scene: scene('n') }])), ['c1:s1,n,s2', 'c2:s3']);
  assert.deepEqual(ids(run([{ op: 'insertScene', chapterId: 'c2', index: 99, scene: scene('n') }])), ['c1:s1,s2', 'c2:s3,n']);
  assert.throws(() => run([{ op: 'insertScene', chapterId: 'zz', index: 0, scene: scene('n') }]), problem(404));

  const replaced = run([{ op: 'setScene', scene: scene('s3', { role: '安全', durationUs: 9_000_000 }) }]);
  assert.equal(replaced.chapters[1]!.scenes[0]!.role, '安全');
  assert.throws(() => run([{ op: 'setScene', scene: scene('none') }]), problem(404));

  const patched = run([{ op: 'patchScene', sceneId: 's1', patch: { durationUs: 7_000_000, transition: 'fade' } }]);
  const s1 = patched.chapters[0]!.scenes[0]!;
  assert.equal(s1.durationUs, 7_000_000);
  assert.equal(s1.transition, 'fade');
  assert.equal(s1.role, '手順');
  assert.equal(s1.id, 's1');
  // id を差し込まれても書き換えない。
  const sneaky = run([{ op: 'patchScene', sceneId: 's1', patch: { id: 'x', role: '注意' } as never }]);
  assert.equal(sneaky.chapters[0]!.scenes[0]!.id, 's1');
  assert.equal(sneaky.chapters[0]!.scenes[0]!.role, '注意');
  assert.throws(() => run([{ op: 'patchScene', sceneId: 'none', patch: {} }]), problem(404));
});

test('場面の削除と移動。章が空になる操作は400', () => {
  assert.deepEqual(ids(run([{ op: 'removeScene', sceneId: 's1' }])), ['c1:s2', 'c2:s3']);
  assert.throws(() => run([{ op: 'removeScene', sceneId: 's3' }]), problem(400));
  assert.throws(() => run([{ op: 'removeScene', sceneId: 'none' }]), problem(404));
  assert.deepEqual(ids(run([{ op: 'moveScene', sceneId: 's2', chapterId: 'c1', index: 0 }])), ['c1:s2,s1', 'c2:s3']);
  assert.deepEqual(ids(run([{ op: 'moveScene', sceneId: 's1', chapterId: 'c2', index: 99 }])), ['c1:s2', 'c2:s3,s1']);
  assert.throws(() => run([{ op: 'moveScene', sceneId: 's3', chapterId: 'c1', index: 0 }]), problem(400));
  assert.deepEqual(ids(run([{ op: 'moveScene', sceneId: 's3', chapterId: 'c2', index: 0 }])), ['c1:s1,s2', 'c2:s3']);
  assert.throws(() => run([{ op: 'moveScene', sceneId: 's1', chapterId: 'zz', index: 0 }]), problem(404));
  assert.throws(() => run([{ op: 'moveScene', sceneId: 'none', chapterId: 'c1', index: 0 }]), problem(404));
});

test('注釈と字幕は id で upsert / 削除し、対象がなければ404', () => {
  let next = run([{ op: 'setOverlay', sceneId: 's1', overlay: overlay('o1') }, { op: 'setOverlay', sceneId: 's1', overlay: overlay('o2') }]);
  assert.deepEqual(next.chapters[0]!.scenes[0]!.overlays.map((o) => o.id), ['o1', 'o2']);
  next = run([{ op: 'setOverlay', sceneId: 's1', overlay: overlay('o1', { endUs: 3_000_000 }) }], next);
  assert.equal(next.chapters[0]!.scenes[0]!.overlays.length, 2);
  assert.equal(next.chapters[0]!.scenes[0]!.overlays[0]!.endUs, 3_000_000);
  next = run([{ op: 'removeOverlay', sceneId: 's1', overlayId: 'o1' }], next);
  assert.deepEqual(next.chapters[0]!.scenes[0]!.overlays.map((o) => o.id), ['o2']);
  assert.throws(() => run([{ op: 'removeOverlay', sceneId: 's1', overlayId: 'o1' }], next), problem(404));
  assert.throws(() => run([{ op: 'setOverlay', sceneId: 'none', overlay: overlay('o') }]), problem(404));
  assert.throws(() => run([{ op: 'removeOverlay', sceneId: 'none', overlayId: 'o' }]), problem(404));

  next = run([{ op: 'setCaption', sceneId: 's2', caption: caption('k1', '一') }, { op: 'setCaption', sceneId: 's2', caption: caption('k1', '二') }]);
  assert.deepEqual(next.chapters[0]!.scenes[1]!.captions.map((c) => c.text), ['二']);
  next = run([{ op: 'removeCaption', sceneId: 's2', captionId: 'k1' }], next);
  assert.equal(next.chapters[0]!.scenes[1]!.captions.length, 0);
  assert.throws(() => run([{ op: 'removeCaption', sceneId: 's2', captionId: 'k1' }], next), problem(404));
  assert.throws(() => run([{ op: 'setCaption', sceneId: 'none', caption: caption('k') }]), problem(404));
  assert.throws(() => run([{ op: 'removeCaption', sceneId: 'none', captionId: 'k' }]), problem(404));
});

test('setNarration は語りを置き換える', () => {
  const next = run([{ op: 'setNarration', sceneId: 's1', narration: { kind: 'tts', text: 'こんにちは', origin: 'edited' } }]);
  assert.deepEqual(next.chapters[0]!.scenes[0]!.narration, { kind: 'tts', text: 'こんにちは', origin: 'edited' });
  assert.equal(run([{ op: 'setNarration', sceneId: 's1', narration: null }]).chapters[0]!.scenes[0]!.narration, null);
  assert.throws(() => run([{ op: 'setNarration', sceneId: 'none', narration: null }]), problem(404));
});

const speak = (text: string): PresentationOp => ({
  op: 'setNarration', sceneId: 's1', narration: { kind: 'tts', text, origin: 'edited' },
});
const first = (body: PresentationBody) => body.chapters[0]!.scenes[0]!;

test('合成音声の文と尺を変えると自動字幕も同じ版で更新する。語りを外しても字幕は残す', () => {
  const original = run([speak('確認。')]);
  assert.deepEqual(first(original).captions, [{ id: 'cap-s1-1', text: '確認。', startUs: 0, endUs: 4_000_000 }]);
  const edited = run([speak('記入。保存。'), { op: 'patchScene', sceneId: 's1', patch: { durationUs: 5_000_000 } }], original);
  assert.deepEqual(first(edited).captions, [
    { id: 'cap-s1-1', text: '記入。', startUs: 0, endUs: 2_500_000 },
    { id: 'cap-s1-2', text: '保存。', startUs: 2_500_000, endUs: 5_000_000 },
  ]);
  assert.equal(first(original).captions[0]!.text, '確認。');
  const silent = run([{ op: 'setNarration', sceneId: 's1', narration: null }], edited);
  assert.deepEqual(first(silent).captions, first(edited).captions);
  assert.throws(() => run([{ op: 'syncCaptions', sceneId: 's1' }], silent), problem(400));
});

test('文・時刻・IDの手直しと明示した字幕は優先する。syncCaptions でのみ上書きする', () => {
  const original = run([speak('確認。')]);
  for (const patch of [{ text: '要約' }, { startUs: 500_000 }, { id: 'custom' }]) {
    const manual = [{ ...first(original).captions[0]!, ...patch }];
    const edited = run([
      { op: 'patchScene', sceneId: 's1', patch: { captions: manual } },
      speak('新しい文。'),
    ], original);
    assert.deepEqual(first(edited).captions, manual);
    const synced = run([{ op: 'syncCaptions', sceneId: 's1' }], edited);
    assert.deepEqual(first(synced).captions, [{ id: 'cap-s1-1', text: '新しい文。', startUs: 0, endUs: 4_000_000 }]);
    assert.deepEqual(first(edited).captions, manual);
  }
  const narration = { kind: 'tts' as const, text: '候補。', origin: 'model' as const };
  const next = run([{ op: 'patchScene', sceneId: 's1', patch: { narration } }], original);
  assert.equal(first(next).captions[0]!.text, '候補。');
  const override = run([{ op: 'patchScene', sceneId: 's1', patch: { narration, captions: [] } }], original);
  assert.deepEqual(first(override).captions, []);
});

test('原音の要約は保持する。原音の発話や空白だけの合成音声から再生成しない', () => {
  const body = run([speak('要約。')]);
  const voice = run([{ op: 'setNarration', sceneId: 's1', narration: { kind: 'original', assetId: 'a', segmentIds: ['g'] } }], body);
  assert.deepEqual(first(voice).captions, first(body).captions);
  assert.throws(() => run([{ op: 'syncCaptions', sceneId: 's1' }], voice), problem(400));
  assert.throws(() => run([speak('  ')], body), problem(400));
  assert.deepEqual(first(run([speak('別の文。')], voice)).captions, first(body).captions);
});

test('最長の場面IDと多数の短文でも、生成した字幕を保存できる', () => {
  const body = sample();
  const sceneId = 'a'.repeat(100);
  first(body).id = sceneId;
  const text = '次。'.repeat(45) + 'あ'.repeat(90);
  const next = run([{ op: 'setNarration', sceneId, narration: { kind: 'tts', text, origin: 'edited' } }], body);
  validatePresentation(next);
  assert.equal(first(next).captions.map((c) => c.text).join(''), text);
  assert.ok(first(next).captions.every((c) => [...c.text].length <= 48));
});

test('途中の操作が失敗すれば例外になる（入力は変わらない）', () => {
  const base = sample();
  const snapshot = structuredClone(base);
  assert.throws(() => applyOps(base, [{ op: 'setTitle', title: 'a' }, { op: 'removeScene', sceneId: 'none' }]), problem(404));
  assert.deepEqual(base, snapshot);
});

test('validatePresentation は正しい本文を通す', () => {
  assert.doesNotThrow(() => validatePresentation(sample()));
  const full = sample();
  full.chapters[0]!.scenes[0] = scene('s1', {
    captions: [caption('k1')], overlays: [overlay('o1')],
    visual: { kind: 'clip', evidenceId: 'e', inUs: 0, outUs: 1, rate: 1, view: [{ atUs: 4_000_000, value: [0, 0, 1, 1] }] },
  });
  assert.doesNotThrow(() => validatePresentation(full));
});

function invalid(change: (body: PresentationBody) => void, pattern: RegExp, maxUs?: number) {
  const body = sample();
  change(body);
  assert.throws(() => validatePresentation(body, maxUs), (error) => problem(400)(error) && pattern.test((error as Error).message));
}

test('validatePresentation はスキーマ違反を400にする', () => {
  invalid((b) => { b.title = ''; }, /形式/);
  invalid((b) => { (b.chapters[0]!.scenes[0] as { durationUs: number }).durationUs = 10; }, /形式/);
  invalid((b) => { (b as unknown as { extra: number }).extra = 1; }, /形式/);
  invalid((b) => { b.chapters = []; }, /形式/);
});

test('validatePresentation は識別子の重複を章・場面・注釈・字幕の全体で検出する', () => {
  invalid((b) => { b.chapters[1]!.id = 'c1'; }, /重複/);
  invalid((b) => { b.chapters[1]!.scenes[0]!.id = 's1'; }, /重複/);
  invalid((b) => { b.chapters[0]!.scenes[0]!.captions = [caption('x'), caption('x')]; }, /重複/);
  invalid((b) => { b.chapters[0]!.scenes[0]!.overlays = [overlay('x')]; b.chapters[0]!.scenes[1]!.overlays = [overlay('x')]; }, /重複/);
  invalid((b) => { b.chapters[0]!.scenes[0]!.captions = [caption('s2')]; }, /重複/);
  invalid((b) => { b.chapters[0]!.scenes[0]!.overlays = [overlay('c2')]; }, /重複/);
});

test('validatePresentation は時間範囲を検査する', () => {
  invalid((b) => { b.chapters[0]!.scenes[0]!.captions = [{ ...caption('k'), startUs: 5, endUs: 5 }]; }, /字幕.*前/);
  invalid((b) => { b.chapters[0]!.scenes[0]!.captions = [{ ...caption('k'), endUs: 4_000_001 }]; }, /字幕.*超え/);
  invalid((b) => { b.chapters[0]!.scenes[0]!.overlays = [overlay('o', { startUs: 9, endUs: 3 })]; }, /注釈.*前/);
  invalid((b) => { b.chapters[0]!.scenes[0]!.overlays = [overlay('o', { endUs: 4_000_001 })]; }, /注釈.*超え/);
  invalid((b) => {
    b.chapters[0]!.scenes[0]!.overlays = [overlay('o', { area: [{ atUs: 4_000_001, value: [0, 0, 1, 1] }] })];
  }, /キーフレーム/);
  invalid((b) => {
    b.chapters[0]!.scenes[0]!.visual = { kind: 'still', evidenceId: 'e', view: [{ atUs: 5_000_000, value: [0, 0, 1, 1] }] };
  }, /キーフレーム/);
  invalid((b) => {
    b.chapters[0]!.scenes[0]!.visual = { kind: 'clip', evidenceId: 'e', inUs: 100, outUs: 100, rate: 1 };
  }, /クリップ/);
});

test('validatePresentation は総尺の上限を検査する', () => {
  invalid(() => undefined, /総尺/, 11_000_000);
  assert.doesNotThrow(() => validatePresentation(sample(), 12_000_000));
  const long = sample();
  long.chapters[0]!.scenes = Array.from({ length: 10 }, (_, i) => scene('L' + i, { durationUs: 200_000_000 }));
  assert.throws(() => validatePresentation(long), problem(400));
});
