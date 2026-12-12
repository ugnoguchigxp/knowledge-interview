import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultSettings, type GateInput, type LintIssue, type PresentationBody, type PresentationCheck, type Scene,
} from '../src/presentation/contracts.js';
import { evaluateGate, textsOf } from '../src/presentation/gate.js';

function scene(id: string, extra: Partial<Scene> = {}): Scene {
  return {
    id, role: '手順', durationUs: 5_000_000, visual: { kind: 'slide', heading: '見出し', bullets: ['項目'] }, overlays: [], captions: [],
    narration: null, pip: null, glossary: [], transition: 'cut', source: { itemId: 'item1', claimIndex: 0 }, ...extra,
  };
}
const body = (...scenes: Scene[]): PresentationBody => ({
  title: '題', description: '説明', settings: defaultSettings, chapters: [{ id: 'c1', title: '章', scenes }],
});
function input(scenes: Scene[] = [scene('s1')], overrides: Partial<GateInput> = {}, checks: PresentationCheck[] = []): GateInput {
  return {
    revision: {
      id: 'r1', presentationId: 'p', body: body(...scenes), checks, actor: 'a', createdAt: '',
      sources: { items: [{ assetId: 'asset-1', itemId: 'item1', revisionId: 'krev1' }], assets: ['asset-1'] },
    },
    approved: true, publishedItems: new Map([['item1', 'krev1']]), segmentSpeakers: new Map(), consent: new Map(), evidenceKinds: new Map(),
    secretHits: [], usesScreenCapture: false, ocrSecretHits: null, lint: [], ...overrides,
  };
}
const check = (sceneId: string, kind: 'people' | 'mask'): PresentationCheck => ({ sceneId, kind, actor: 'r', at: '' });
const problemCodes = (g: GateInput) => evaluateGate(g).problems.map((p) => p.code);

test('すべての条件を満たせば ok', () => {
  const report = evaluateGate(input());
  assert.equal(report.ok, true);
  assert.deepEqual(report.problems, []);
  assert.deepEqual(report.warnings, []);
});

test('1. 承認されていなければ not-approved', () => {
  assert.deepEqual(problemCodes(input([scene('s1')], { approved: false })), ['not-approved']);
});

test('2. 出典の知識の公開版が一致しなければ source-outdated（未公開・版違い・存在なし）', () => {
  for (const published of [new Map([['item1', 'other']]), new Map([['item1', null]]), new Map<string, string | null>()]) {
    assert.deepEqual(problemCodes(input([scene('s1')], { publishedItems: published })), ['source-outdated']);
  }
});

test('3. 原音の語りは話者の対応付けと声の同意が必要', () => {
  const original = scene('s1', { narration: { kind: 'original', assetId: 'asset-1', segmentIds: ['g1', 'g2'] } });
  assert.deepEqual(problemCodes(input([original])), ['voice-speaker-unknown']);
  const linked = new Map<string, string | null>([['asset-1:g1', 'p1'], ['asset-1:g2', null]]);
  assert.deepEqual(problemCodes(input([original], { segmentSpeakers: linked, consent: new Map([['p1', { face: true, voice: true }]]) })),
    ['voice-speaker-unknown']);
  const both = new Map<string, string | null>([['asset-1:g1', 'p1'], ['asset-1:g2', 'p2']]);
  const consent = new Map([['p1', { face: true, voice: true }], ['p2', { face: true, voice: false }]]);
  const report = evaluateGate(input([original], { segmentSpeakers: both, consent }));
  assert.deepEqual(report.problems.map((p) => p.code), ['voice-no-consent']);
  assert.equal(report.problems[0]!.sceneId, 's1');
  consent.set('p2', { face: false, voice: true });
  assert.equal(evaluateGate(input([original], { segmentSpeakers: both, consent })).ok, true);
  // 同意の記録がない参加者は不同意として扱う。
  assert.deepEqual(problemCodes(input([original], { segmentSpeakers: both, consent: new Map([['p1', { face: false, voice: true }]]) })),
    ['voice-no-consent']);
});

test('4. ワイプの参加者は顔の同意が必要', () => {
  const wipe = scene('s1', { pip: { participantId: 'p1', evidenceId: 'v1', inUs: 0 } });
  const kinds = new Map<string, 'image' | 'video' | 'audio'>([['v1', 'video']]);
  const checks = [check('s1', 'people')];
  assert.deepEqual(problemCodes(input([wipe], { evidenceKinds: kinds }, checks)), ['face-no-consent']);
  assert.deepEqual(problemCodes(input([wipe], { evidenceKinds: kinds, consent: new Map([['p1', { face: false, voice: true }]]) }, checks)), ['face-no-consent']);
  assert.deepEqual(problemCodes(input([wipe], { evidenceKinds: kinds, consent: new Map([['p1', { face: true, voice: false }]]) }, checks)), []);
});

test('4. 動画・画像の証拠を使う場面は人物の確認（people）が必要。slide / title は不要', () => {
  const clip = scene('s1', { visual: { kind: 'clip', evidenceId: 'v1', inUs: 0, outUs: 1, rate: 1 } });
  const still = scene('s2', { visual: { kind: 'still', evidenceId: 'i1' } });
  const kinds = new Map<string, 'image' | 'video' | 'audio'>([['v1', 'video'], ['i1', 'image']]);
  const report = evaluateGate(input([clip, still, scene('s3'), scene('s4', { visual: { kind: 'title', title: 't', subtitle: '' } })], { evidenceKinds: kinds }));
  assert.deepEqual(report.problems.map((p) => p.code + ':' + p.sceneId), ['people-unchecked:s1', 'people-unchecked:s2']);
  const done = [check('s1', 'people'), check('s2', 'people')];
  assert.equal(evaluateGate(input([clip, still], { evidenceKinds: kinds }, done)).ok, true);
  // 別の場面・別の種類の確認では足りない。
  assert.deepEqual(problemCodes(input([clip], { evidenceKinds: kinds }, [check('s2', 'people'), check('s1', 'mask')])), ['people-unchecked']);
  // 種類が分からない証拠は、人物が映りうるものとして確認を求める。
  assert.deepEqual(problemCodes(input([clip])), ['people-unchecked']);
  assert.deepEqual(problemCodes(input([clip], { evidenceKinds: new Map([['v1', 'audio']]) })), []);
});

test('5. mask / blur の注釈がある場面には mask の確認が必要', () => {
  const masked = scene('s1', { overlays: [{ id: 'o', kind: 'blur', startUs: 0, endUs: 1, area: [{ atUs: 0, value: [0, 0, 1, 1] }] }] });
  assert.deepEqual(problemCodes(input([masked])), ['mask-unchecked']);
  assert.deepEqual(problemCodes(input([masked], {}, [check('s1', 'people')])), ['mask-unchecked']);
  assert.deepEqual(problemCodes(input([masked], {}, [check('s1', 'mask')])), []);
  const arrow = scene('s2', { overlays: [{ id: 'o2', kind: 'arrow', startUs: 0, endUs: 1, area: [{ atUs: 0, value: [0, 0, 1, 1] }] }] });
  assert.deepEqual(problemCodes(input([arrow])), []);
});

test('モデルの言い換え候補（origin: model）は人が採用するまで公開できない', () => {
  const tts = (origin: 'claim' | 'edited' | 'model') => scene('s1', { narration: { kind: 'tts', text: 'あ', origin } });
  assert.deepEqual(problemCodes(input([tts('model')])), ['narration-unreviewed']);
  assert.deepEqual(problemCodes(input([tts('edited')])), []);
  assert.deepEqual(problemCodes(input([tts('claim')])), []);
});

test('6. 秘密情報とOCR', () => {
  assert.deepEqual(problemCodes(input([scene('s1')], { secretHits: ['API_KEY'] })), ['secret-in-text']);
  assert.match(evaluateGate(input([scene('s1')], { secretHits: ['API_KEY', 'TOKEN'] })).problems[0]!.message, /API_KEY、TOKEN/);
  assert.deepEqual(problemCodes(input([scene('s1')], { usesScreenCapture: true, ocrSecretHits: null })), ['ocr-required']);
  assert.deepEqual(problemCodes(input([scene('s1')], { usesScreenCapture: true, ocrSecretHits: [] })), []);
  assert.deepEqual(problemCodes(input([scene('s1')], { usesScreenCapture: true, ocrSecretHits: ['PASSWORD'] })), ['secret-in-image']);
  assert.deepEqual(problemCodes(input([scene('s1')], { usesScreenCapture: false, ocrSecretHits: ['PASSWORD'] })), ['secret-in-image']);
  assert.deepEqual(problemCodes(input([scene('s1')], { usesScreenCapture: false, ocrSecretHits: null })), []);
});

test('7. lint のエラーは公開不可、警告は warnings に載る', () => {
  const error: LintIssue = { level: 'error', code: 'caption-too-fast', message: '速い', sceneId: 's1' };
  const warning: LintIssue = { level: 'warning', code: 'caption-fast', message: 'やや速い', sceneId: 's1' };
  const report = evaluateGate(input([scene('s1')], { lint: [warning, error] }));
  assert.equal(report.ok, false);
  assert.deepEqual(report.problems, [{ code: 'lint-error', message: '[caption-too-fast] 速い', sceneId: 's1' }]);
  assert.deepEqual(report.warnings, [warning]);
  const warned = evaluateGate(input([scene('s1')], { lint: [warning] }));
  assert.equal(warned.ok, true);
  assert.deepEqual(warned.warnings, [warning]);
});

test('複数の条件違反はまとめて報告する', () => {
  const report = evaluateGate(input([scene('s1')], { approved: false, secretHits: ['K'], publishedItems: new Map() }));
  assert.deepEqual(report.problems.map((p) => p.code), ['not-approved', 'source-outdated', 'secret-in-text']);
  assert.equal(report.ok, false);
});

test('textsOf は本文のすべての文字を返す', () => {
  const texts = textsOf(body(
    scene('s1', {
      captions: [{ id: 'k', startUs: 0, endUs: 1, text: '字幕' }],
      overlays: [{ id: 'o', kind: 'callout', startUs: 0, endUs: 1, area: [{ atUs: 0, value: [0, 0, 1, 1] }], text: '注釈' },
        { id: 'o2', kind: 'box', startUs: 0, endUs: 1, area: [{ atUs: 0, value: [0, 0, 1, 1] }] }],
      narration: { kind: 'tts', text: '語り', origin: 'claim' }, glossary: [{ term: '用語', note: '注記' }],
    }),
    scene('s2', { visual: { kind: 'title', title: 'タイトル場面', subtitle: '副題' }, narration: { kind: 'original', assetId: 'a', segmentIds: ['g'] } }),
  ));
  for (const expected of ['題', '説明', '章', '字幕', '注釈', '見出し', '項目', '語り', '用語', '注記', 'タイトル場面', '副題']) {
    assert.ok(texts.includes(expected), expected);
  }
  assert.equal(texts.filter((t) => t === '注釈').length, 1);
});
