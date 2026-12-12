import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { Problem, configuration } from '../src/config.js';
import { composeProject } from '../src/presentation/compose.js';
import type { ComposeInput, LintIssue, PresentationBody, ResolvedMedia, Scene, Timeline } from '../src/presentation/contracts.js';
import { checkLayout } from '../src/presentation/layout.js';
import { renderBrowserPath } from '../src/presentation/render.js';

const config = configuration({});
const fps = 30;
const browser = renderBrowserPath(config) ?? config.chromium;
const skip = browser && existsSync(browser) ? false : 'ブラウザが見つかりません';
// KI_TEST_LAYOUT_FONT で字体を指定すると、環境に入っている字体より先に使う（別の字体で検査したいとき用）。
const fontCandidates = [
  ...(process.env.KI_TEST_LAYOUT_FONT ? [process.env.KI_TEST_LAYOUT_FONT] : []),
  '/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc', '/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc', '/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc',
];

const scene = (id: string, extra: Partial<Scene> = {}): Scene => ({
  id, role: '手順', durationUs: 3_000_000, visual: { kind: 'title', title: 'タイトル', subtitle: '' }, overlays: [], captions: [],
  narration: null, pip: null, glossary: [], transition: 'cut', source: { itemId: null, claimIndex: null }, ...extra,
});
const still = (id: string, extra: Partial<Scene> = {}) => scene(id, { visual: { kind: 'still', evidenceId: 'e' }, ...extra });
const place = (rect: [number, number, number, number]) => [{ atUs: 0, value: rect }];

function input(scenes: Scene[], font: ResolvedMedia['font']): ComposeInput {
  const body: PresentationBody = {
    title: '試験', description: '', settings: { width: 1920, height: 1080, fps, loudness: -16, bgm: null },
    chapters: [{ id: 'c1', title: '章', scenes }],
  };
  let cursor = 0;
  const placed = scenes.map((entry) => {
    const startUs = cursor;
    cursor += entry.durationUs;
    return { sceneId: entry.id, chapterId: 'c1', startUs, endUs: cursor };
  });
  const timeline: Timeline = { fps, totalUs: cursor, frames: Math.round(cursor * fps / 1e6), chapters: [{ id: 'c1', title: '章', startUs: 0, endUs: cursor }], scenes: placed };
  const media: ResolvedMedia = {
    scenes: Object.fromEntries(scenes.filter((entry) => entry.visual.kind === 'still')
      .map((entry) => [entry.id, { visual: { file: 'media/still.png', kind: 'image' as const, width: 640, height: 480 } }])),
    narration: {}, bgm: null, font,
  };
  return { body, timeline, media, watermark: null };
}

let work = '';
let font: ResolvedMedia['font'] = null;
before(async () => {
  if (skip) return;
  work = await mkdtemp(join(tmpdir(), 'ki-layout-test-'));
  if (fontCandidates.some((candidate) => existsSync(candidate))) font = { file: 'media/font.ttc', family: 'KiTest' };
});
after(async () => { if (work) await rm(work, { recursive: true, force: true }); });

async function check(name: string, composeInput: ComposeInput): Promise<LintIssue[]> {
  const dir = join(work, name);
  await mkdir(join(dir, 'media'), { recursive: true });
  const path = fontCandidates.find((candidate) => existsSync(candidate));
  if (path) await copyFile(path, join(dir, 'media/font.ttc'));
  await composeProject(dir, composeInput);
  return await checkLayout(config, dir, composeInput.body, composeInput.timeline, new AbortController().signal);
}
const summary = (issues: LintIssue[]) => issues.map((issue) => `${issue.code}:${issue.sceneId}`).sort();

test('a clean composition has no issues', { skip }, async () => {
  const issues = await check('clean', input([
    scene('title', { transition: 'fade' }),
    still('ok', {
      role: '安全', transition: 'slide',
      captions: [{ id: 'k1', startUs: 0, endUs: 1_500_000, text: 'ねじを回して固定します。' }, { id: 'k2', startUs: 1_500_000, endUs: 3_000_000, text: '次に確認します。' }],
      overlays: [
        { id: 'box', kind: 'box', startUs: 0, endUs: 3_000_000, text: 'ここ', area: place([0.3, 0.2, 0.3, 0.25]) },
        { id: 'call', kind: 'callout', startUs: 0, endUs: 3_000_000, text: '注意', area: place([0.65, 0.25, 0.2, 0.12]) },
        // 隠す注釈どうしの重なり、隠す注釈と字幕の重なりは問題にしない
        { id: 'mask', kind: 'mask', startUs: 0, endUs: 3_000_000, area: place([0.1, 0.7, 0.3, 0.3]) },
        { id: 'blur', kind: 'blur', startUs: 0, endUs: 3_000_000, area: place([0.2, 0.75, 0.3, 0.2]) },
      ],
      glossary: [{ term: 'トルク', note: '締め付ける力のこと' }],
    }),
    scene('slide', { visual: { kind: 'slide', heading: '判断基準', bullets: ['一つ目の基準', '二つ目の基準'] } }),
  ], font));
  assert.deepEqual(issues, []);
});

test('overflowing text, overlapping annotations, caption overlaps and unsafe areas are detected', { skip }, async () => {
  const longText = 'とても長い字幕の文章です。'.repeat(10);
  const issues = await check('broken', input([
    still('long-caption', { captions: [{ id: 'k-long', startUs: 0, endUs: 3_000_000, text: longText.slice(0, 120) }] }),
    still('overlaps', {
      captions: [{ id: 'k-low', startUs: 0, endUs: 3_000_000, text: '字幕の帯' }],
      overlays: [
        { id: 'a', kind: 'box', startUs: 0, endUs: 3_000_000, area: place([0.3, 0.2, 0.3, 0.3]) },
        { id: 'b', kind: 'callout', startUs: 0, endUs: 3_000_000, text: '重なる', area: place([0.45, 0.3, 0.3, 0.2]) },
        { id: 'c', kind: 'box', startUs: 0, endUs: 3_000_000, area: place([0.4, 0.8, 0.2, 0.12]) },
      ],
    }),
    still('tight', {
      overlays: [
        { id: 'small', kind: 'callout', startUs: 0, endUs: 3_000_000, text: 'この文章は小さな吹き出しには長すぎて収まりません', area: place([0.4, 0.4, 0.08, 0.05]) },
        { id: 'edge', kind: 'arrow', startUs: 0, endUs: 3_000_000, text: '端', area: place([0.02, 0.5, 0.05, 0.05]) },
      ],
    }),
    scene('long-slide', {
      role: '判断基準', visual: { kind: 'slide', heading: '判断基準', bullets: Array.from({ length: 6 }, (_, i) => `${i + 1}つ目の基準は、現場の状況に応じて次の点を確認してから判断します。`.repeat(2)) },
    }),
    still('late', {
      captions: [{ id: 'k-first', startUs: 0, endUs: 1_000_000, text: '一つ目' }, { id: 'k-second', startUs: 1_000_000, endUs: 3_000_000, text: '二つ目' }],
      overlays: [{ id: 'w', kind: 'box', startUs: 2_000_000, endUs: 3_000_000, area: place([0.4, 0.82, 0.2, 0.1]) }],
    }),
  ], font));
  const found = summary(issues);
  assert.ok(found.includes('text-overflow:long-caption'), found.join());
  assert.ok(found.includes('overlay-overlap:overlaps'), found.join());
  assert.ok(found.includes('overlay-caption-overlap:overlaps'), found.join());
  assert.ok(found.includes('text-overflow:tight'), found.join());
  assert.ok(found.includes('unsafe-area:tight'), found.join());
  assert.ok(found.includes('text-overflow:long-slide'), found.join());
  // 字幕が替わっても、重なる時間帯の字幕だけが対象になる
  const late = issues.filter((issue) => issue.sceneId === 'late');
  assert.deepEqual(late.map((issue) => [issue.code, issue.captionId]), [['overlay-caption-overlap', 'k-second']]);
  const overlap = issues.find((issue) => issue.code === 'overlay-overlap')!;
  assert.deepEqual([overlap.level, overlap.chapterId, overlap.overlayId], ['warning', 'c1', 'a']);
  const caption = issues.find((issue) => issue.code === 'overlay-caption-overlap' && issue.sceneId === 'overlaps')!;
  assert.deepEqual([caption.captionId, caption.overlayId], ['k-low', 'c']);
  assert.equal(issues.find((issue) => issue.code === 'text-overflow' && issue.sceneId === 'long-caption')!.level, 'error');
  assert.equal(issues.find((issue) => issue.code === 'text-overflow' && issue.sceneId === 'long-caption')!.captionId, 'k-long');
  assert.ok(issues.every((issue) => issue.message.length > 5));
});

test('the transition at the head of a scene does not cause false findings', { skip }, async () => {
  const issues = await check('transition', input([
    still('first'),
    still('slid', { transition: 'slide', captions: [{ id: 'k', startUs: 0, endUs: 1_000_000, text: '入場中の字幕' }, { id: 'k2', startUs: 1_000_000, endUs: 3_000_000, text: '続き' }] }),
    still('faded', { transition: 'fade', overlays: [{ id: 'o', kind: 'box', startUs: 0, endUs: 600_000, text: '枠', area: place([0.3, 0.3, 0.2, 0.2]) }] }),
  ], font));
  assert.deepEqual(issues, []);
});

test('layout checks report a clear error when no browser is available and honor the abort signal', { skip }, async () => {
  const dir = join(work, 'abort');
  await mkdir(join(dir, 'media'), { recursive: true });
  const composeInput = input([still('s')], font);
  await composeProject(dir, composeInput);
  await assert.rejects(checkLayout(config, dir, composeInput.body, composeInput.timeline, AbortSignal.abort()),
    (error) => error instanceof Error && error.name === 'AbortError');
  const none = { ...configuration({ KI_RENDER_BROWSER: join(dir, 'missing') }), chromium: undefined };
  await assert.rejects(checkLayout(none, dir, composeInput.body, composeInput.timeline, new AbortController().signal),
    (error) => error instanceof Problem && error.statusCode === 503);
});
