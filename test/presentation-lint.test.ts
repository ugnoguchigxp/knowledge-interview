import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultSettings, type Caption, type LintIssue, type Overlay, type PresentationBody, type Scene } from '../src/presentation/contracts.js';
import { captionLines, captionNeedUs, charCount, lintPresentation, speechUs } from '../src/presentation/lint.js';

function scene(extra: Partial<Scene> = {}): Scene {
  return {
    id: 's1', role: '手順', durationUs: 10_000_000, visual: { kind: 'title', title: 't', subtitle: '' }, overlays: [], captions: [],
    narration: null, pip: null, glossary: [], transition: 'cut', source: { itemId: null, claimIndex: null }, ...extra,
  };
}
const lint = (...scenes: Scene[]) => lintPresentation({
  title: 't', description: '', settings: defaultSettings, chapters: [{ id: 'c1', title: '章', scenes }],
});
const caption = (id: string, text: string, startUs: number, endUs: number): Caption => ({ id, text, startUs, endUs });
const codes = (issues: LintIssue[]) => issues.map((i) => i.level + ':' + i.code);
const overlay = (extra: Partial<Overlay> = {}): Overlay => ({
  id: 'o1', kind: 'box', startUs: 0, endUs: 1_000_000, area: [{ atUs: 0, value: [0, 0, 1, 1] }], ...extra,
});

test('問題のない本文は指摘なし', () => {
  const issues = lint(scene({
    captions: [caption('k1', '圧力を確認します。', 0, 4_000_000), caption('k2', '次に弁を閉めます。', 4_000_000, 8_000_000)],
    narration: { kind: 'tts', text: '圧力を確認します。次に弁を閉めます。', origin: 'claim' },
  }));
  assert.deepEqual(issues, []);
});

test('文字数・行数・読み上げ時間の補助関数', () => {
  assert.equal(charCount('あ い\nう'), 3);
  assert.equal(captionLines('あ'.repeat(24)), 1);
  assert.equal(captionLines('あ'.repeat(25)), 2);
  assert.equal(captionLines('あ\nい\nう'), 3);
  assert.equal(captionLines(''), 1);
  assert.equal(speechUs('あ'.repeat(6)), 1_000_000);
  assert.equal(captionNeedUs('あ'), 1_500_000);
  assert.equal(captionNeedUs('あ'.repeat(40)), 10_000_000);
});

test('caption-too-fast / caption-fast は1秒あたりの文字数で判定する', () => {
  const at = (chars: number, seconds: number) => lint(scene({ captions: [caption('k', 'あ'.repeat(chars), 0, seconds * 1_000_000)] }));
  assert.deepEqual(codes(at(10, 2)), ['warning:caption-fast']); // 5.0 字/秒 ちょうどは error にしない
  assert.deepEqual(codes(at(9, 2)), ['warning:caption-fast']);  // 4.5
  assert.deepEqual(codes(at(8, 2)), []);                        // 4.0 ちょうどは warning にしない
  assert.deepEqual(codes(at(11, 2)), ['error:caption-too-fast']);
  // 空白は数えない。
  assert.deepEqual(codes(lint(scene({ captions: [caption('k', 'あ い う え お か き く', 0, 2_000_000)] }))), []);
  const [issue] = at(30, 2);
  assert.equal(issue!.captionId, 'k');
  assert.equal(issue!.sceneId, 's1');
  assert.equal(issue!.chapterId, 'c1');
  assert.match(issue!.message, /速すぎ/);
});

test('caption-too-short は1.5秒未満の字幕を警告する', () => {
  assert.deepEqual(codes(lint(scene({ captions: [caption('k', 'はい', 0, 1_499_999)] }))), ['warning:caption-too-short']);
  assert.deepEqual(codes(lint(scene({ captions: [caption('k', 'はい', 0, 1_500_000)] }))), []);
});

test('caption-too-long は2行×24字を超える字幕をエラーにする', () => {
  const long = (text: string) => lint(scene({ durationUs: 30_000_000, captions: [caption('k', text, 0, 20_000_000)] }));
  assert.deepEqual(codes(long('あ'.repeat(48))), []);
  assert.deepEqual(codes(long('あ'.repeat(49))), ['error:caption-too-long']);
  assert.deepEqual(codes(long('あ\nい\nう')), ['error:caption-too-long']);
});

test('caption-overlap は字幕同士の時間の重なりをエラーにする（順不同でも検出）', () => {
  const issues = lint(scene({ captions: [caption('b', 'いい', 2_000_000, 5_000_000), caption('a', 'ああ', 0, 3_000_000), caption('c', 'うう', 5_000_000, 8_000_000)] }));
  assert.deepEqual(codes(issues), ['error:caption-overlap']);
  assert.equal(issues[0]!.captionId, 'b');
  assert.deepEqual(codes(lint(scene({ captions: [caption('a', 'ああ', 0, 3_000_000), caption('b', 'いい', 3_000_000, 6_000_000)] }))), []);
});

test('字幕の範囲外・逆転', () => {
  assert.deepEqual(codes(lint(scene({ captions: [caption('k', 'ああ', 9_000_000, 10_000_001)] }))), ['error:caption-out-of-range', 'warning:caption-too-short']);
  assert.deepEqual(codes(lint(scene({ captions: [caption('k', 'ああ', 5_000_000, 5_000_000)] }))), ['error:caption-invalid-range']);
  assert.deepEqual(codes(lint(scene({ captions: [caption('k', 'ああ', 6_000_000, 5_000_000)] }))), ['error:caption-invalid-range']);
});

test('注釈と表示範囲のキーフレームの範囲外', () => {
  assert.deepEqual(codes(lint(scene({ overlays: [overlay({ endUs: 10_000_001 })] }))), ['error:overlay-out-of-range']);
  assert.deepEqual(codes(lint(scene({ overlays: [overlay({ startUs: 5, endUs: 5 })] }))), ['error:overlay-invalid-range']);
  const bad = lint(scene({ overlays: [overlay({ area: [{ atUs: 0, value: [0, 0, 1, 1] }, { atUs: 10_000_001, value: [0, 0, 1, 1] }] })] }));
  assert.deepEqual(codes(bad), ['error:overlay-keyframe-out-of-range']);
  assert.equal(bad[0]!.overlayId, 'o1');
  assert.deepEqual(codes(lint(scene({ visual: { kind: 'still', evidenceId: 'e', view: [{ atUs: 11_000_000, value: [0, 0, 1, 1] }] } }))),
    ['error:view-keyframe-out-of-range']);
  assert.deepEqual(codes(lint(scene({ visual: { kind: 'clip', evidenceId: 'e', inUs: 0, outUs: 1, rate: 1, view: [{ atUs: 10_000_001, value: [0, 0, 1, 1] }] } }))),
    ['error:view-keyframe-out-of-range']);
  assert.deepEqual(codes(lint(scene({ visual: { kind: 'clip', evidenceId: 'e', inUs: 5, outUs: 5, rate: 1 } }))), ['error:clip-invalid-range']);
});

test('mask / blur の注釈は人の確認が必要という警告を出す', () => {
  assert.deepEqual(codes(lint(scene({ overlays: [overlay({ kind: 'mask' })] }))), ['warning:mask-needs-check']);
  assert.deepEqual(codes(lint(scene({ overlays: [overlay({ kind: 'blur' }), overlay({ id: 'o2', kind: 'mask' })] }))), ['warning:mask-needs-check']);
  assert.deepEqual(codes(lint(scene({ overlays: [overlay({ kind: 'arrow' })] }))), []);
});

test('glossary-too-many は6件以上をエラーにする', () => {
  const entry = (i: number) => ({ term: '用語' + i, note: '注' });
  assert.deepEqual(codes(lint(scene({ glossary: [1, 2, 3, 4, 5].map(entry) }))), []);
  assert.deepEqual(codes(lint(scene({ glossary: [1, 2, 3, 4, 5, 6].map(entry) }))), ['error:glossary-too-many']);
});

test('narration-too-long は tts の推定時間が場面の尺を超えるとエラー。original は対象外', () => {
  const tts = (chars: number) => ({ kind: 'tts' as const, text: 'あ'.repeat(chars), origin: 'edited' as const });
  const base = { durationUs: 5_000_000, captions: [caption('k', 'ああ', 0, 2_000_000)] };
  assert.deepEqual(codes(lint(scene({ ...base, narration: tts(30) }))), ['warning:captions-narration-mismatch']);
  assert.deepEqual(codes(lint(scene({ ...base, narration: tts(31) }))), ['error:narration-too-long', 'warning:captions-narration-mismatch']);
  assert.deepEqual(codes(lint(scene({ ...base, narration: { kind: 'original', assetId: 'a', segmentIds: ['g'] } }))), []);
});

test('語りがある場面は原音・合成音声ともに字幕が必須。空白だけの字幕は無効', () => {
  const narration = { kind: 'tts' as const, text: '確認します。', origin: 'edited' as const };
  assert.deepEqual(codes(lint(scene())), []);
  assert.deepEqual(codes(lint(scene({ narration }))), ['error:captions-missing']);
  assert.deepEqual(codes(lint(scene({ narration: { kind: 'original', assetId: 'a', segmentIds: ['g'] } }))), ['error:captions-missing']);
  const empty = lint(scene({ narration, captions: [caption('k', '　 \n\t\u200b', 0, 2_000_000)] }));
  assert.deepEqual(codes(empty), ['error:caption-empty']);
  assert.equal(empty[0]!.captionId, 'k');
});

test('合成音声と字幕は表示順に照合し、空白・改行・字幕の区切りだけの違いは無視する', () => {
  const narration = { kind: 'tts' as const, text: '番号を確認。 記録します。', origin: 'edited' as const };
  const captions = [caption('b', '記録します。', 3_000_000, 6_000_000), caption('a', '番号を\n確認。', 0, 3_000_000)];
  assert.deepEqual(lint(scene({ narration, captions })), []);
  assert.equal(captions[0]!.id, 'b');
  captions[0]!.text = '削除します。';
  assert.deepEqual(codes(lint(scene({ narration, captions }))), ['warning:captions-narration-mismatch']);
});

test('slide / title の詰め込みは警告', () => {
  const bullets = Array.from({ length: 7 }, (_, i) => '項目' + i);
  assert.deepEqual(codes(lint(scene({ visual: { kind: 'slide', heading: '見出し', bullets: bullets.slice(0, 6) } }))), []);
  assert.deepEqual(codes(lint(scene({ visual: { kind: 'slide', heading: '見出し', bullets } }))), ['warning:slide-too-many-bullets']);
  assert.deepEqual(codes(lint(scene({ visual: { kind: 'slide', heading: 'あ'.repeat(61), bullets: [] } }))), ['warning:slide-heading-too-long']);
  assert.deepEqual(codes(lint(scene({ visual: { kind: 'slide', heading: 'h', bullets: ['あ'.repeat(101)] } }))), ['warning:slide-bullet-too-long']);
  assert.deepEqual(codes(lint(scene({ visual: { kind: 'title', title: 'あ'.repeat(61), subtitle: '' } }))), ['warning:title-too-long']);
});

test('複数の章・場面の指摘に章と場面のIDが付く', () => {
  const body: PresentationBody = {
    title: 't', description: '', settings: defaultSettings,
    chapters: [
      { id: 'c1', title: '1', scenes: [scene({ id: 'a' })] },
      { id: 'c2', title: '2', scenes: [scene({ id: 'b', glossary: Array.from({ length: 6 }, (_, i) => ({ term: 't' + i, note: 'n' })) })] },
    ],
  };
  const [issue] = lintPresentation(body);
  assert.equal(issue!.chapterId, 'c2');
  assert.equal(issue!.sceneId, 'b');
  assert.match(issue!.message, /場面「b」/);
});
