import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { composeHtml, composeProject, escapeHtml } from '../src/presentation/compose.js';
import type { ComposeInput, PresentationBody, ResolvedMedia, Scene, Timeline } from '../src/presentation/contracts.js';
import { roleStyle } from '../src/presentation/theme.js';

const fps = 30;
const scene = (id: string, extra: Partial<Scene> = {}): Scene => ({
  id, role: '手順', durationUs: 2_000_000, visual: { kind: 'title', title: 'タイトル', subtitle: '' }, overlays: [], captions: [],
  narration: null, pip: null, glossary: [], transition: 'cut', source: { itemId: null, claimIndex: null }, ...extra,
});

function fixture(options: { watermark?: string | null; font?: boolean } = {}): ComposeInput {
  const scenes: Scene[] = [
    scene('s1', { visual: { kind: 'title', title: '点検 <script>alert(1)</script>', subtitle: '"安全" & \'確認\'' } }),
    scene('s2', {
      role: '安全', durationUs: 3_000_000, transition: 'fade',
      visual: { kind: 'clip', evidenceId: 'e1', inUs: 0, outUs: 3_000_000, rate: 2, view: [
        { atUs: 0, value: [0, 0, 1, 1] }, { atUs: 3_000_000, value: [0.25, 0.25, 0.5, 0.5] }] },
      overlays: [
        { id: 'o-box', kind: 'box', startUs: 500_000, endUs: 2_500_000, text: 'ここ <b>', area: [
          { atUs: 0, value: [0.1, 0.2, 0.2, 0.2] }, { atUs: 3_000_000, value: [0.6, 0.2, 0.2, 0.2] }] },
        { id: 'o-arrow', kind: 'arrow', startUs: 0, endUs: 3_000_000, area: [{ atUs: 0, value: [0.5, 0.5, 0.1, 0.1] }] },
        { id: 'o-call', kind: 'callout', startUs: 0, endUs: 3_000_000, text: '注意して', area: [{ atUs: 0, value: [0.55, 0.55, 0.25, 0.12] }] },
        { id: 'o-blur', kind: 'blur', startUs: 0, endUs: 3_000_000, area: [{ atUs: 0, value: [0.05, 0.6, 0.2, 0.15] }] },
        { id: 'o-mask', kind: 'mask', startUs: 0, endUs: 3_000_000, area: [{ atUs: 0, value: [0.3, 0.6, 0.1, 0.1] }] },
      ],
      captions: [
        { id: 'k1', startUs: 0, endUs: 1_500_000, text: '字幕 "一" & <二>' },
        { id: 'k2', startUs: 1_500_000, endUs: 3_000_000, text: '次の字幕' },
      ],
      glossary: [{ term: 'トルク', note: '締め付ける力' }],
      pip: { participantId: 'p1', evidenceId: 'e2', inUs: 0 },
    }),
    scene('s3', { transition: 'slide', visual: { kind: 'slide', heading: '判断基準', bullets: ['一つ目', '二つ目'] }, role: '判断基準' }),
    scene('s4', { role: '注意', visual: { kind: 'still', evidenceId: 'e3' }, transition: 'fade' }),
  ];
  const body: PresentationBody = {
    title: '試験', description: '', settings: { width: 1920, height: 1080, fps, loudness: -16, bgm: null },
    chapters: [{ id: 'c1', title: '第1章', scenes: scenes.slice(0, 2) }, { id: 'c2', title: '第2章', scenes: scenes.slice(2) }],
  };
  const starts = [0, 2_000_000, 5_000_000, 7_000_000, 9_000_000];
  const timeline: Timeline = {
    fps, totalUs: 9_000_000, frames: 270,
    chapters: [{ id: 'c1', title: '第1章', startUs: 0, endUs: 5_000_000 }, { id: 'c2', title: '第2章', startUs: 5_000_000, endUs: 9_000_000 }],
    scenes: scenes.map((entry, index) => ({
      sceneId: entry.id, chapterId: index < 2 ? 'c1' : 'c2', startUs: starts[index]!, endUs: starts[index + 1]!,
    })),
  };
  const media: ResolvedMedia = {
    scenes: {
      s2: {
        visual: { file: 'media/clip a.mp4', kind: 'video', width: 1280, height: 720 },
        pip: { file: 'media/pip.mp4', blur: true },
      },
      s4: { visual: { file: 'media/still.png', kind: 'image', width: 640, height: 480 } },
    },
    narration: {}, bgm: null,
    font: options.font === false ? null : { file: 'media/font.ttc', family: 'KiTest' },
  };
  return { body, timeline, media, watermark: options.watermark ?? null };
}

const count = (text: string, pattern: RegExp) => (text.match(pattern) ?? []).length;
const attributeOf = (html: string, id: string, name: string) =>
  new RegExp(`<[a-z]+ [^>]*id="${id}"[^>]*`).exec(html)?.[0].match(new RegExp(` ${name}="([^"]*)"`))?.[1];

test('composition has one clip per scene with start and duration from the timeline', () => {
  const html = composeHtml(fixture());
  assert.equal(count(html, /data-composition-id="presentation"/g), 1);
  assert.match(html, /<div id="root" data-composition-id="presentation" data-start="0" data-duration="9" data-width="1920" data-height="1080">/);
  assert.equal(count(html, /class="clip scene"/g), 4);
  const expected: [string, string, string][] = [['s0', '0', '2'], ['s1', '2', '3'], ['s2', '5', '2'], ['s3', '7', '2']];
  for (const [id, start, duration] of expected) {
    assert.equal(attributeOf(html, id, 'data-start'), start, id);
    assert.equal(attributeOf(html, id, 'data-duration'), duration, id);
    assert.equal(attributeOf(html, id, 'data-track-index'), '0');
  }
  // 場面は重ならない
  const windows = [...html.matchAll(/class="clip scene" data-start="([\d.]+)" data-duration="([\d.]+)"/g)].map((m) => [Number(m[1]), Number(m[2])]);
  for (let i = 1; i < windows.length; i++) assert.ok(windows[i]![0]! >= windows[i - 1]![0]! + windows[i - 1]![1]! - 1e-9);
  assert.equal(count(html, /<html lang="ja">/g), 1);
  assert.match(html, /line-break:strict/);
  assert.match(html, /overflow-wrap:anywhere/);
});

test('captions and overlays are separate clips at absolute times', () => {
  const html = composeHtml(fixture());
  assert.equal(attributeOf(html, 'c1_0', 'data-start'), '2');
  assert.equal(attributeOf(html, 'c1_0', 'data-duration'), '1.5');
  assert.equal(attributeOf(html, 'c1_1', 'data-start'), '3.5');
  assert.equal(attributeOf(html, 'o1_0', 'data-start'), '2.5');
  assert.equal(attributeOf(html, 'o1_0', 'data-duration'), '2');
  assert.equal(count(html, /data-ki-caption="/g), 2);
  assert.equal(count(html, /data-ki-overlay="/g), 5);
  // 場面ごとの時刻 → 注釈は自分の開始が 0、場面の clip の中の要素は場面の先頭が 0 になる
  assert.match(html, /@keyframes ov1_0\{0%\{left:10%;top:20%;width:20%;height:20%\}100%\{left:60%/);
  assert.match(html, /#o1_0\{animation:ov1_0 3s linear -0\.5s both\}/);
  assert.match(html, /#o1_1\{left:50%;top:50%;width:10%;height:10%\}/);
  assert.match(html, /@keyframes view1\{0%\{transform:translate\(0px,0px\) scale\(1\)\}100%\{transform:translate\(/);
  assert.match(html, /#v1\{animation:view1 3s linear 0s both\}/);
});

test('untrusted strings are HTML-escaped', () => {
  const html = composeHtml(fixture());
  assert.equal(html.includes('<script'), false);
  assert.equal(html.includes('alert(1)</'), false);
  assert.ok(html.includes('点検 &lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&quot;安全&quot; &amp; &#39;確認&#39;'));
  assert.ok(html.includes('字幕 &quot;一&quot; &amp; &lt;二&gt;'));
  assert.ok(html.includes('ここ &lt;b&gt;'));
  assert.equal(escapeHtml(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  const hostile = fixture();
  hostile.body.chapters[0]!.scenes[1]!.id = 'x"><img src=x onerror=alert(1)>';
  hostile.timeline.scenes[1]!.sceneId = hostile.body.chapters[0]!.scenes[1]!.id;
  hostile.media.scenes[hostile.body.chapters[0]!.scenes[1]!.id] = hostile.media.scenes.s2!;
  const out = composeHtml(hostile);
  assert.equal(out.includes('<img src=x'), false);
  assert.ok(out.includes('x&quot;&gt;&lt;img src=x onerror=alert(1)&gt;'));
});

test('only relative media references appear: no http, file:, absolute paths, or external fonts', () => {
  for (const input of [fixture(), fixture({ font: false }), fixture({ watermark: 'レビュー用' })]) {
    const html = composeHtml(input);
    assert.equal(/https?:\/\//i.test(html), false, 'http(s)');
    assert.equal(/file:/i.test(html), false, 'file:');
    assert.equal(/(?:src|href)="\//.test(html), false, 'absolute path');
    assert.equal(/url\(\s*["']?\//.test(html), false, 'absolute url()');
    assert.equal(/<link\b/i.test(html), false);
    assert.equal(/@import/i.test(html), false);
    assert.equal(/<script\b/i.test(html), false);
    const urls = [...html.matchAll(/(?:src="|url\(")([^"]+)"/g)].map((m) => m[1]!);
    assert.ok(urls.length >= 3);
    for (const url of urls) assert.ok(/^media\//.test(url) || url.startsWith('local('), url);
  }
  assert.ok(composeHtml(fixture()).includes('src="media/clip%20a.mp4"'), 'file names are URL-encoded');
});

test('the font family is always declared with @font-face and used everywhere', () => {
  const html = composeHtml(fixture());
  assert.match(html, /@font-face\{font-family:"KiTest";src:url\("media\/font\.ttc"\)/);
  assert.match(html, /#root\{[^}]*font-family:"KiTest"/);
  assert.equal(/font-family:(?!"KiTest"|inherit)/.test(html.replace(/@font-face\{[^}]*\}/, '')), false, 'every other font-family is the declared one');
  assert.equal(/sans-serif|serif|monospace/.test(html), false, 'no generic families (HyperFrames would fetch a web font)');
  // フォントなし: ローカルのフォントだけを指す @font-face を宣言する
  const local = composeHtml(fixture({ font: false }));
  assert.match(local, /@font-face\{font-family:"KiLocalJapanese";src:local\("Hiragino Sans W6"\)/);
  assert.match(local, /#root\{[^}]*font-family:"KiLocalJapanese"/);
  assert.equal(/url\(/.test(local.match(/@font-face\{[^}]*\}/)![0]), false);
  // family に引用符などが入っても宣言を壊さない
  const hostile = fixture();
  hostile.media.font = { file: 'media/font.ttc', family: 'A"};body{display:none}/*' };
  const safe = composeHtml(hostile);
  assert.equal(safe.includes('display:none'), false);
  assert.match(safe, /@font-face\{font-family:"Abodydisplaynone"/);
});

test('watermark appears only for review renders', () => {
  assert.equal(composeHtml(fixture()).includes('data-ki-watermark'), false);
  const html = composeHtml(fixture({ watermark: 'レビュー用 <未承認>' }));
  assert.equal(count(html, /data-ki-watermark="1"/g), 1);
  assert.equal(attributeOf(html, 'wm', 'data-start'), '0');
  assert.equal(attributeOf(html, 'wm', 'data-duration'), '9');
  assert.ok(html.includes('レビュー用 &lt;未承認&gt;'));
});

test('mask is opaque, blur uses backdrop-filter, and role bands use the theme colors', () => {
  const html = composeHtml(fixture());
  assert.match(html, /\.ov-mask\{background:#000000\}/);
  assert.match(html, /\.ov-blur\{backdrop-filter:blur\(44px\)/);
  assert.match(html, /data-ki-kind="mask"/);
  assert.match(html, /data-ki-kind="blur"/);
  for (const role of ['安全', '判断基準', '注意'] as const) {
    assert.ok(html.includes(`style="background:${roleStyle(role).color}"`), role);
  }
  assert.equal(roleStyle('安全').color, '#b42318');
  assert.equal(roleStyle('判断基準').color, '#175cd3');
  assert.notEqual(roleStyle('注意').color, roleStyle('安全').color);
});

test('transitions animate only the first half second of a scene', () => {
  const html = composeHtml(fixture());
  assert.match(html, /#s1\{animation:enter-fade 0\.5s linear 0s both\}/);
  assert.match(html, /#s2\{animation:enter-slide 0\.5s cubic-bezier\([^)]*\) 0s both\}/);
  assert.match(html, /#s3\{animation:enter-fade 0\.5s linear 0s both\}/);
  assert.equal(/#s0\{animation/.test(html), false, 'cut has no animation');
  assert.match(html, /@keyframes enter-slide\{from\{transform:translateX\(1920px\)\}to\{transform:translateX\(0\)\}\}/);
});

test('sizes scale with the output height and keep text readable', () => {
  const html = composeHtml(fixture());
  assert.match(html, /\.caption-text\{[^}]*font-size:46px/);
  assert.match(html, /\.glossary-item\{[^}]*font-size:28px/);
  assert.match(html, /\.ov-text\{[^}]*font-size:28px/);
  const small = fixture();
  small.body.settings = { ...small.body.settings, width: 1280, height: 720 };
  const html720 = composeHtml(small);
  assert.match(html720, /data-width="1280" data-height="720"/);
  assert.match(html720, /\.caption-text\{[^}]*font-size:30\.67px/);
});

test('composeProject writes index.html and reports the timeline length', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ki-compose-'));
  try {
    const result = await composeProject(join(dir, 'project'), fixture());
    assert.deepEqual(result, { entry: 'index.html', frames: 270, durationUs: 9_000_000 });
    assert.equal(await readFile(join(dir, 'project', 'index.html'), 'utf8'), composeHtml(fixture()));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('unsafe media references and missing materials are rejected', () => {
  for (const file of ['http://example.com/a.mp4', 'https://x/a.png', '/etc/passwd', 'file:///etc/passwd', '../a.mp4', 'media/../../a.mp4',
    'C:\\a.mp4', 'media\\a.mp4', '//host/a.mp4', 'data:text/html,x']) {
    const input = fixture();
    input.media.scenes.s4!.visual!.file = file;
    assert.throws(() => composeHtml(input), /素材のファイル参照が不正/, file);
  }
  const bad = fixture();
  bad.media.font = { file: 'https://fonts.example/a.woff2', family: 'X' };
  assert.throws(() => composeHtml(bad), /不正/);
  const missing = fixture();
  delete missing.media.scenes.s2;
  assert.throws(() => composeHtml(missing), /映像の素材が用意されていません/);
  const unplaced = fixture();
  unplaced.timeline.scenes = unplaced.timeline.scenes.slice(1);
  assert.throws(() => composeHtml(unplaced), /配置/);
});
