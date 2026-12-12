import assert from 'node:assert/strict';
import test from 'node:test';
import { Value } from 'typebox/value';
import { Problem } from '../src/config.js';
import type { KnowledgeBody, KnowledgeItem, Transcript } from '../src/contracts.js';
import type { StoredEvidence, Term } from '../src/store.js';
import { defaultSettings, presentationSchema } from '../src/presentation/contracts.js';
import { draftPresentation, splitCaptions, type DraftInput } from '../src/presentation/draft.js';
import { lintPresentation } from '../src/presentation/lint.js';
import { validatePresentation } from '../src/presentation/ops.js';

function knowledge(id: string, body: Partial<KnowledgeBody> = {}, assetId = 'asset-1') {
  const full: KnowledgeBody = {
    kind: '手順', title: 'ポンプ点検', conditions: '', questions: [], related: [],
    claims: [{ text: '圧力が0.4MPaを下回ったらバルブを閉めます。', source: '発話', segmentIds: [], evidenceIds: [] }], ...body,
  };
  const revision = { id: 'rev-' + id, transcriptId: null, createdAt: '2026-12-01T00:00:00Z', actor: 'a', body: full };
  const item: KnowledgeItem = { id, assetId, draftId: revision.id, publishedId: revision.id, status: 'approved', origin: 'human', draft: revision };
  return { item, revision };
}
const evidence = (id: string, extra: Partial<StoredEvidence>): StoredEvidence => ({
  id, assetId: 'asset-1', kind: 'image', startUs: 1_000_000, endUs: null, pts: null, timeBase: null, reason: '', parentId: null, path: '/x', ...extra,
});
const transcript: Transcript = {
  id: 't', assetId: 'asset-1', createdAt: '', provider: '', timeSource: '', parent: null,
  segments: [
    { id: 'g1', startUs: 0, endUs: 2_000_000, text: 'a', speaker: 'S1' },
    { id: 'g2', startUs: 2_000_000, endUs: 5_000_000, text: 'b', speaker: 'S2' },
  ],
};
const term = (spelling: string, extra: Partial<Term> = {}): Term => ({ id: spelling, spelling, alias: '', reading: '', approved: true, ...extra });

function input(overrides: Partial<DraftInput> = {}): DraftInput {
  return {
    title: '設備点検の基本', items: [knowledge('item1')], evidence: new Map(), transcripts: new Map([['asset-1', transcript]]), terms: [],
    voiceAllowed: () => false, ...overrides,
  };
}

test('知識1件が1章になり、先頭にタイトル場面、記述ごとに場面ができる', () => {
  const item = knowledge('item1', { kind: '安全', title: '運転前の確認', claims: [
    { text: '一つ目。', source: '発話', segmentIds: [], evidenceIds: [] },
    { text: '二つ目。', source: '発話', segmentIds: [], evidenceIds: [] },
  ] });
  const body = draftPresentation(input({ items: [item, knowledge('item2')], description: '説明' }));
  assert.equal(body.title, '設備点検の基本');
  assert.equal(body.description, '説明');
  assert.deepEqual(body.settings, defaultSettings);
  assert.equal(body.chapters.length, 2);
  const chapter = body.chapters[0]!;
  assert.equal(chapter.title, '運転前の確認');
  assert.deepEqual(chapter.scenes.map((s) => s.id), ['sc-item1-title', 'sc-item1-0', 'sc-item1-1']);
  assert.deepEqual(chapter.scenes[0]!.visual, { kind: 'title', title: '運転前の確認', subtitle: '安全' });
  assert.deepEqual(chapter.scenes.map((s) => s.role), ['安全', '安全', '安全']);
  assert.deepEqual(chapter.scenes.map((s) => s.transition), ['fade', 'cut', 'cut']);
  assert.deepEqual(body.chapters[1]!.scenes.map((s) => s.transition), ['fade', 'cut']);
  assert.deepEqual(chapter.scenes[2]!.source, { itemId: 'item1', claimIndex: 1 });
  assert.ok(chapter.scenes.every((s) => s.pip === null && s.overlays.length === 0));
  assert.doesNotThrow(() => validatePresentation(body));
  assert.ok(Value.Check(presentationSchema, body));
});

test('同じ入力からは同じ出力になる（決定的）', () => {
  const claims = [
    { text: '圧力が0.4MPaを下回ったら、バルブを閉めます。必ず確認してください。', source: '発話' as const, segmentIds: ['g1'], evidenceIds: ['v1'] },
    { text: '説明のみ。', source: '推定' as const, segmentIds: [], evidenceIds: [] },
  ];
  const make = () => input({
    items: [knowledge('item1', { claims, conditions: '温度が高いとき。' })], terms: [term('バルブ', { reading: 'ばるぶ' })],
    evidence: new Map([['v1', evidence('v1', { kind: 'video' })]]), voiceAllowed: () => true,
  });
  assert.deepEqual(draftPresentation(make()), draftPresentation(make()));
  assert.equal(JSON.stringify(draftPresentation(make())), JSON.stringify(draftPresentation(make())));
});

test('証拠: 動画があればclip、なければ画像のstill、どちらもなければslide', () => {
  const claims = [
    { text: '動画あり。', source: '映像' as const, segmentIds: [], evidenceIds: ['i1', 'v1'] },
    { text: '動画の終端なし。', source: '映像' as const, segmentIds: [], evidenceIds: ['v2'] },
    { text: '画像のみ。', source: '映像' as const, segmentIds: [], evidenceIds: ['i1'] },
    { text: '派生の画像。', source: '映像' as const, segmentIds: [], evidenceIds: ['i2'] },
    { text: '見つからない証拠と音声。', source: '映像' as const, segmentIds: [], evidenceIds: ['none', 'a1'] },
    { text: '一つ目の文。二つ目の文。\n三つ目の文', source: '推定' as const, segmentIds: [], evidenceIds: [] },
  ];
  const ev = new Map([
    ['v1', evidence('v1', { kind: 'video', startUs: 10_000_000, endUs: 14_000_000 })],
    ['v2', evidence('v2', { kind: 'video', startUs: 20_000_000, endUs: null })],
    ['i1', evidence('i1', { kind: 'image' })], ['i2', evidence('i2', { kind: 'image', parentId: 'i1' })],
    ['a1', evidence('a1', { kind: 'audio' })],
  ]);
  const scenes = draftPresentation(input({ items: [knowledge('item1', { title: '見出し', claims })], evidence: ev })).chapters[0]!.scenes;
  assert.deepEqual(scenes[1]!.visual, { kind: 'clip', evidenceId: 'v1', inUs: 10_000_000, outUs: 14_000_000, rate: 1 });
  assert.deepEqual(scenes[2]!.visual, { kind: 'clip', evidenceId: 'v2', inUs: 20_000_000, outUs: 25_000_000, rate: 1 });
  assert.deepEqual(scenes[3]!.visual, { kind: 'still', evidenceId: 'i1' });
  assert.deepEqual(scenes[4]!.visual, { kind: 'still', evidenceId: 'i2' });
  assert.equal(scenes[5]!.visual.kind, 'slide');
  assert.deepEqual(scenes[6]!.visual, { kind: 'slide', heading: '見出し', bullets: ['一つ目の文', '二つ目の文', '三つ目の文'] });
});

test('slideの箇条書きは6件・200字までに収める', () => {
  const text = Array.from({ length: 9 }, (_, i) => '文' + i + '。').join('') ;
  const long = 'あ'.repeat(300) + '。';
  const body = draftPresentation(input({ items: [knowledge('item1', {
    claims: [{ text, source: '推定', segmentIds: [], evidenceIds: [] }, { text: long, source: '推定', segmentIds: [], evidenceIds: [] }],
  })] }));
  const [many, wide] = body.chapters[0]!.scenes.slice(1).map((s) => s.visual);
  assert.equal(many!.kind === 'slide' && many!.bullets.length, 6);
  assert.ok(wide!.kind === 'slide' && wide!.bullets[0]!.length === 200);
});

test('字幕は句読点と48字で分割し、場面の尺に隙間なく割り付ける', () => {
  assert.deepEqual(splitCaptions('短い文です。次の文です！\nもう一つ'), ['短い文です。', '次の文です！', 'もう一つ']);
  const clause = 'あ'.repeat(20) + '、';
  const parts = splitCaptions(clause.repeat(5) + 'おわり。');
  assert.ok(parts.every((p) => [...p].length <= 48));
  assert.equal(parts.join(''), clause.repeat(5) + 'おわり。');
  assert.deepEqual(splitCaptions('い'.repeat(100)).map((p) => [...p].length), [48, 48, 4]);
  assert.deepEqual(splitCaptions('  \n '), []);

  const text = 'ポンプの圧力が規定値を下回ったら、すぐに運転を止めてバルブを閉めます。その後、責任者に連絡してください。';
  const scene = draftPresentation(input({ items: [knowledge('item1', { claims: [{ text, source: '発話', segmentIds: [], evidenceIds: [] }] })] }))
    .chapters[0]!.scenes[1]!;
  assert.ok(scene.captions.length >= 2);
  assert.equal(scene.captions.map((c) => c.text).join(''), text);
  assert.equal(scene.captions[0]!.startUs, 0);
  assert.equal(scene.captions.at(-1)!.endUs, scene.durationUs);
  scene.captions.forEach((c, i) => {
    assert.equal(c.id, 'cap-' + scene.id + '-' + (i + 1));
    if (i) assert.equal(c.startUs, scene.captions[i - 1]!.endUs);
  });
});

test('字幕が40枚を超える極端な記述でもスキーマに収まる', () => {
  const text = Array.from({ length: 70 }, (_, i) => '長めの文が続きます' + i + '。').join('');
  const body = draftPresentation(input({ items: [knowledge('item1', { claims: [{ text, source: '推定', segmentIds: [], evidenceIds: [] }] })] }));
  const scene = body.chapters[0]!.scenes[1]!;
  assert.equal(scene.captions.length, 40);
  assert.equal(scene.captions.map((caption) => caption.text).join(''), text, '40枚にまとめても末尾を失わない');
  assert.ok(scene.captions.every((caption) => [...caption.text].length <= 48));
  assert.equal(scene.durationUs, 60_000_000);
  assert.doesNotThrow(() => validatePresentation(body));
});

test('語り: 全発話の話者が同意していればoriginal、そうでなければtts', () => {
  const claims = [
    { text: '原音で伝える。', source: '発話' as const, segmentIds: ['g1', 'g2'], evidenceIds: [] },
    { text: '同意なし。', source: '発話' as const, segmentIds: ['g1', 'g2'], evidenceIds: [] },
    { text: '発話なし。', source: '推定' as const, segmentIds: [], evidenceIds: [] },
    { text: '文字起こしにない発話。', source: '発話' as const, segmentIds: ['zz'], evidenceIds: [] },
  ];
  const calls: string[] = [];
  const allowedFor = (id: string) => (_asset: string, segment: string) => { calls.push(segment); return id === 'all' || segment === 'g1'; };
  const allowed = draftPresentation(input({ items: [knowledge('item1', { claims })], voiceAllowed: allowedFor('all') }));
  assert.deepEqual(allowed.chapters[0]!.scenes[1]!.narration, { kind: 'original', assetId: 'asset-1', segmentIds: ['g1', 'g2'] });
  // 原音の語りの推定時間は発話の合計（5秒）+ 前後0.5秒。字幕の必要時間より長い。
  assert.equal(allowed.chapters[0]!.scenes[1]!.durationUs, 6_000_000);
  assert.equal(allowed.chapters[0]!.scenes[4]!.narration?.kind, 'tts');

  const partial = draftPresentation(input({ items: [knowledge('item1', { claims })], voiceAllowed: allowedFor('partial') }));
  assert.deepEqual(partial.chapters[0]!.scenes[1]!.narration, { kind: 'tts', text: '原音で伝える。', origin: 'claim' });
  assert.deepEqual(partial.chapters[0]!.scenes[3]!.narration, { kind: 'tts', text: '発話なし。', origin: 'claim' });
  assert.ok(calls.length > 0);

  const noTranscript = draftPresentation(input({ items: [knowledge('item1', { claims })], transcripts: new Map(), voiceAllowed: () => true }));
  assert.equal(noTranscript.chapters[0]!.scenes[1]!.narration?.kind, 'tts');
});

test('場面の尺は語りの推定+前後0.5秒と字幕の必要時間の大きい方（3〜60秒）', () => {
  const short = draftPresentation(input({ items: [knowledge('item1', { claims: [{ text: 'はい。', source: '推定', segmentIds: [], evidenceIds: [] }] })] }));
  assert.equal(short.chapters[0]!.scenes[1]!.durationUs, 3_000_000);
  // 60字: 語り 10秒+1秒 = 11秒、字幕 15秒（4字/秒）
  const text = 'あ'.repeat(60);
  const mid = draftPresentation(input({ items: [knowledge('item1', { claims: [{ text, source: '推定', segmentIds: [], evidenceIds: [] }] })] }));
  const scene = mid.chapters[0]!.scenes[1]!;
  assert.equal(scene.durationUs, 15_000_000);
  const long = draftPresentation(input({ items: [knowledge('item1', { claims: [{ text: 'あ'.repeat(1000), source: '推定', segmentIds: [], evidenceIds: [] }] })] }));
  assert.equal(long.chapters[0]!.scenes[1]!.durationUs, 60_000_000);
  assert.equal(long.chapters[0]!.scenes[1]!.narration?.kind === 'tts' && long.chapters[0]!.scenes[1]!.narration.text.length, 1000);
});

test('下書きの字幕は読みやすさの検査でエラーにならない', () => {
  const claims = [
    { text: '圧力が0.4MPaを下回ったら、バルブを閉めて、責任者に連絡し、記録を残します。確認後に再開します。', source: '発話' as const, segmentIds: [], evidenceIds: [] },
    { text: '短い。', source: '発話' as const, segmentIds: [], evidenceIds: [] },
  ];
  const body = draftPresentation(input({ items: [knowledge('item1', { claims, conditions: '温度が高いときは使わないでください。' })] }));
  assert.deepEqual(lintPresentation(body).filter((issue) => issue.level === 'error'), []);
});

test('conditions があれば章の最後に「判断基準」のslideを足す', () => {
  const body = draftPresentation(input({ items: [knowledge('item1', { kind: '手順', conditions: '温度が80度を超えたら停止する。\n圧力が低いときも停止する。' })] }));
  const last = body.chapters[0]!.scenes.at(-1)!;
  assert.equal(last.id, 'sc-item1-cond');
  assert.equal(last.role, '判断基準');
  assert.deepEqual(last.visual, { kind: 'slide', heading: '判断基準', bullets: ['温度が80度を超えたら停止する', '圧力が低いときも停止する'] });
  assert.equal(last.narration?.kind === 'tts' && last.narration.origin, 'claim');
  assert.deepEqual(last.source, { itemId: 'item1', claimIndex: null });
  assert.equal(draftPresentation(input({ items: [knowledge('item1', { conditions: '  \n ' })] })).chapters[0]!.scenes.length, 2);
});

test('用語: 承認済みで本文に含まれるものを、綴りと別名の両方で照合し、注記を作る', () => {
  const terms = [
    term('バルブ', { reading: 'ばるぶ', alias: '弁' }),
    term('バルブ', { alias: 'ヴァルブ' }),
    term('MPA', { alias: '' }),               // 注記の元がない（読みも別名もない）ので付けない
    term('ポンプ', { alias: '送水機', reading: 'ぽんぷ', approved: false }),
    term('シール', { alias: 'パッキン' }),
    term('', { alias: 'x' }),
  ];
  const claims = [
    { text: '弁を閉めます。', source: '推定' as const, segmentIds: [], evidenceIds: [] },
    { text: 'パッキンを交換します。0.4mpa を確認。', source: '推定' as const, segmentIds: [], evidenceIds: [] },
    { text: '関係のない記述です。', source: '推定' as const, segmentIds: [], evidenceIds: [] },
  ];
  const scenes = draftPresentation(input({ items: [knowledge('item1', { title: 'ポンプ点検', claims })], terms })).chapters[0]!.scenes;
  assert.deepEqual(scenes[1]!.glossary, [{ term: 'バルブ', note: '読み: ばるぶ / 別名: 弁、ヴァルブ' }]);
  assert.deepEqual(scenes[2]!.glossary, [{ term: 'シール', note: '別名: パッキン' }]);
  assert.deepEqual(scenes[3]!.glossary, []);
  // 承認されていない用語はタイトルに含まれていても付けない。
  assert.deepEqual(scenes[0]!.glossary, []);
});

test('用語の注記は場面ごとに最大5件', () => {
  const names = ['あ1', 'い2', 'う3', 'え4', 'お5', 'か6', 'き7'];
  const terms = names.map((n) => term(n, { reading: 'よみ' }));
  const scenes = draftPresentation(input({ items: [knowledge('item1', { claims: [{ text: names.join('、'), source: '推定', segmentIds: [], evidenceIds: [] }] })], terms }))
    .chapters[0]!.scenes;
  assert.deepEqual(scenes[1]!.glossary.map((g) => g.term), names.slice(0, 5));
});

test('settings は指定があればそれを使う', () => {
  const settings = { ...defaultSettings, fps: 24 as const };
  assert.equal(draftPresentation(input({ settings })).settings.fps, 24);
});

test('総尺が上限を超えたら後ろの章を落とさず422にする', () => {
  const longClaim = { text: 'あ'.repeat(300), source: '推定' as const, segmentIds: [], evidenceIds: [] };
  const items = [knowledge('item1', { claims: [longClaim, longClaim] }), knowledge('item2', { claims: [longClaim] })];
  assert.throws(() => draftPresentation(input({ items, maxUs: 60_000_000 })), (error) => error instanceof Problem && error.statusCode === 422);
  const ok = draftPresentation(input({ items, maxUs: 600_000_000 }));
  assert.equal(ok.chapters.length, 2);
});

test('知識が0件・61件・場面が40を超える知識は422', () => {
  const status = (error: unknown) => error instanceof Problem && error.statusCode === 422;
  assert.throws(() => draftPresentation(input({ items: [] })), status);
  assert.throws(() => draftPresentation(input({ items: Array.from({ length: 61 }, (_, i) => knowledge('k' + i)) })), status);
  const claims = Array.from({ length: 40 }, (_, i) => ({ text: '記述' + i, source: '推定' as const, segmentIds: [], evidenceIds: [] }));
  assert.throws(() => draftPresentation(input({ items: [knowledge('item1', { claims })] })), status);
});
