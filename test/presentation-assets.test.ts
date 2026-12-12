import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import type { Problem, Config } from '../src/config.js';
import type { Transcript } from '../src/contracts.js';
import { assetDir, inspectMedia } from '../src/media.js';
import { run } from '../src/process.js';
import type { Asset, StoredEvidence } from '../src/store.js';
import { assetCacheDir, findFont, prepareAssets, type PrepareInput } from '../src/presentation/assets.js';
import type { PresentationBody, ResolvedMedia, Scene, Timeline } from '../src/presentation/contracts.js';
import { temporary, testConfig } from './fixtures.js';

const never = new AbortController().signal;
const us = (seconds: number) => Math.round(seconds * 1e6);
const hasSay = process.platform === 'darwin';

function scene(id: string, seconds: number, extra: Partial<Scene> = {}): Scene {
  return {
    id, role: '手順', durationUs: us(seconds), visual: { kind: 'title', title: id, subtitle: '' }, overlays: [], captions: [],
    narration: null, pip: null, glossary: [], transition: 'cut', source: { itemId: null, claimIndex: null }, ...extra,
  };
}

type Fixture = {
  temp: Awaited<ReturnType<typeof temporary>>;
  config: Config;
  asset: Asset;
  silent: Asset;
  evidence: Map<string, StoredEvidence>;
  transcript: Transcript;
  png: Buffer;
};
let fx: Fixture;

before(async () => {
  const temp = await temporary();
  const config = testConfig(temp.path);
  const make = async (name: string, withAudio: boolean) => {
    const id = randomUUID();
    const dir = assetDir(config, id);
    await mkdir(dir, { recursive: true });
    const path = join(dir, 'original.mp4');
    await run(config.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=1920x1080:r=30:d=5',
      ...(withAudio ? ['-f', 'lavfi', '-i', 'sine=f=440:r=44100:d=5', '-c:a', 'aac'] : []),
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', path]);
    const info = await inspectMedia(config, path);
    return { id, projectId: 'p', name, path: 'original.mp4', sha256: randomUUID(), size: 1, info, prepared: null, transcriptId: null,
      groups: [], createdAt: '', deleted: false, capture: 'camera', screen: {} } as unknown as Asset;
  };
  const asset = await make('a', true);
  const silent = await make('silent', false);
  await run(config.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=800x450:d=1', '-frames:v', '1', join(assetDir(config, asset.id), 'shot.png')]);
  const png = await readFile(join(assetDir(config, asset.id), 'shot.png'));
  const ev = (id: string, kind: 'video' | 'image', path: string, assetId = asset.id): [string, StoredEvidence] =>
    [id, { id, assetId, kind, startUs: 0, endUs: null, pts: null, timeBase: null, reason: '', parentId: null, path }];
  const evidence = new Map<string, StoredEvidence>([
    ev('ev-video', 'video', 'unused.mp4'), ev('ev-image', 'image', 'shot.png'), ev('ev-audio', 'video', 'unused.mp4', silent.id),
    ev('ev-evil', 'image', '../../../escape.png'),
  ]);
  const transcript: Transcript = {
    id: 't1', assetId: asset.id, createdAt: '', provider: 'test', timeSource: 'test', parent: null,
    segments: [
      { id: 'seg-a', startUs: us(0.5), endUs: us(1.5), text: 'ポンプの音を確認します。' },
      { id: 'seg-b', startUs: us(2.5), endUs: us(3), text: 'ランプが点灯したら停止します。' },
    ],
  };
  fx = { temp, config, asset, silent, evidence, transcript, png };
});
after(async () => { await fx.temp.cleanup(); });

/** 場面を1つずつ並べた構成と、それに合わせた Timeline。 */
function build(scenes: Scene[], bgm: string | null = null) {
  const body: PresentationBody = {
    title: 't', description: '', settings: { width: 1280, height: 720, fps: 30, loudness: -16, bgm: bgm ? { assetId: bgm } : null },
    chapters: [{ id: 'c1', title: 'c', scenes }],
  };
  let at = 0;
  const timeline: Timeline = {
    fps: 30, totalUs: 0, frames: 0, chapters: [],
    scenes: scenes.map((s) => { const placed = { sceneId: s.id, chapterId: 'c1', startUs: at, endUs: at + s.durationUs }; at += s.durationUs; return placed; }),
  };
  timeline.totalUs = at;
  timeline.frames = Math.round(at * 30 / 1e6);
  timeline.chapters = [{ id: 'c1', title: 'c', startUs: 0, endUs: at }];
  return { body, timeline };
}

async function prepare(dir: string, scenes: Scene[], options: {
  config?: Config; audience?: 'review' | 'approved'; bgm?: string | null; voice?: boolean; face?: boolean;
  transcripts?: Map<string, Transcript | null>; assets?: Map<string, Asset>; evidence?: Map<string, StoredEvidence>;
  progress?: [number, string][]; authorize?: PrepareInput['authorize']; signal?: AbortSignal;
} = {}): Promise<{ media: ResolvedMedia; projectDir: string; workDir: string; cacheDir: string }> {
  const { body, timeline } = build(scenes, options.bgm ?? null);
  const projectDir = join(dir, 'project');
  const workDir = join(dir, 'work');
  const cacheDir = join(fx.temp.path, 'cache');
  const media = await prepareAssets(options.config ?? fx.config, {
    body, timeline, audience: options.audience ?? 'review', projectDir, workDir, cacheDir,
    evidence: options.evidence ?? fx.evidence,
    assets: options.assets ?? new Map([[fx.asset.id, fx.asset], [fx.silent.id, fx.silent]]),
    transcripts: options.transcripts ?? new Map([[fx.asset.id, fx.transcript]]),
    voiceAllowed: () => options.voice ?? true, faceAllowed: () => options.face ?? true,
    authorize: options.authorize ?? (() => assert.fail('外部へは送らない')),
    onProgress: (percent, message) => options.progress?.push([percent, message]),
  }, options.signal ?? never);
  return { media, projectDir, workDir, cacheDir };
}
const sandbox = async (name: string) => { const dir = join(fx.temp.path, name); await mkdir(dir, { recursive: true }); return dir; };

async function freezeStart(config: Config, file: string) {
  const { stderr } = await run(config.ffmpeg, ['-nostdin', '-hide_banner', '-nostats', '-i', file, '-vf', 'freezedetect=n=-60dB:d=0.3', '-an', '-f', 'null', '-']);
  const found = /freeze_start: ([\d.]+)/.exec(stderr);
  return found ? Number(found[1]) : null;
}

test('clip: 無音のH.264で、出力解像度以下に縮小し、場面の尺まで最後のフレームで延長する', { timeout: 120_000 }, async () => {
  const dir = await sandbox('clip');
  const progress: [number, string][] = [];
  const { media, projectDir } = await prepare(dir, [
    scene('s1', 4, { visual: { kind: 'clip', evidenceId: 'ev-video', inUs: us(1), outUs: us(3), rate: 1 } }),
    scene('s2', 4, { visual: { kind: 'clip', evidenceId: 'ev-video', inUs: us(1), outUs: us(3), rate: 2 } }),
    scene('s3', 1, { visual: { kind: 'clip', evidenceId: 'ev-video', inUs: us(0), outUs: us(4), rate: 1 } }),
    scene('s4', 1, { visual: { kind: 'title', title: 'x', subtitle: '' } }),
  ], { progress });
  const first = media.scenes.s1.visual!;
  assert.equal(first.kind, 'video');
  assert.match(first.file, /^media\/[a-f0-9]{64}\.mp4$/);
  assert.ok(first.width <= 1280 && first.height <= 720, first.width + 'x' + first.height);
  assert.equal(first.width, 1280);
  const path = join(projectDir, first.file);
  const info = await inspectMedia(fx.config, path);
  assert.equal(info.audio, null);
  assert.equal(info.video?.codec, 'h264');
  assert.ok(Math.abs(info.durationUs - us(4)) < 100_000, String(info.durationUs));
  assert.equal(first.durationUs, info.durationUs);
  const { stdout } = await run(fx.config.ffprobe, ['-v', 'error', '-show_entries', 'stream=pix_fmt', '-of', 'csv=p=0', path]);
  assert.equal(stdout.toString().trim(), 'yuv420p');
  // 2秒の素材が rate=1 なら 2秒、rate=2 なら 1秒で止まる（残りは最後のフレーム）。
  const normal = await freezeStart(fx.config, path);
  const fast = await freezeStart(fx.config, join(projectDir, media.scenes.s2.visual!.file));
  assert.ok(normal !== null && Math.abs(normal - 2) < 0.2, 'rate1 ' + normal);
  assert.ok(fast !== null && Math.abs(fast - 1) < 0.2, 'rate2 ' + fast);
  // 素材が場面より長ければ場面の尺で切る。
  assert.ok(Math.abs(media.scenes.s3.visual!.durationUs! - us(1)) < 100_000);
  assert.equal(media.scenes.s4, undefined);
  assert.equal(media.font === null || media.font.family === 'KI Sans', true);
  // 進捗は単調増加で、最後は100。
  assert.ok(progress.length > 3);
  assert.ok(progress.every(([p], i) => i === 0 || p >= progress[i - 1][0]));
  assert.equal(progress.at(-1)![0], 100);
  assert.ok(progress.every(([, message]) => /[぀-ヿ一-鿿]/.test(message)));
});

test('still: 証拠の画像をそのままコピーし、幅と高さを返す', { timeout: 60_000 }, async () => {
  const dir = await sandbox('still');
  const { media, projectDir } = await prepare(dir, [scene('s1', 2, { visual: { kind: 'still', evidenceId: 'ev-image' } })]);
  const visual = media.scenes.s1.visual!;
  assert.equal(visual.kind, 'image');
  assert.equal(visual.width, 800);
  assert.equal(visual.height, 450);
  assert.match(visual.file, /^media\/[a-f0-9]{32}\.png$/);
  assert.deepEqual(await readFile(join(projectDir, visual.file)), fx.png);
});

test('pip: 同意のない顔はレビュー用ではぼかし、公開用では422', { timeout: 120_000 }, async () => {
  const dir = await sandbox('pip');
  const scenes = [scene('s1', 2, { pip: { participantId: 'person', evidenceId: 'ev-video', inUs: us(0.5) } })];
  const allowed = await prepare(dir, scenes, { face: true });
  assert.equal(allowed.media.scenes.s1.pip!.blur, false);
  const info = await inspectMedia(fx.config, join(allowed.projectDir, allowed.media.scenes.s1.pip!.file));
  assert.equal(info.audio, null);
  assert.ok(info.video!.width <= 640 && info.video!.height <= 360);
  assert.ok(Math.abs(info.durationUs - us(2)) < 100_000);
  const review = await prepare(dir, scenes, { face: false, audience: 'review' });
  assert.equal(review.media.scenes.s1.pip!.blur, true);
  await assert.rejects(prepare(dir, scenes, { face: false, audience: 'approved' }), (e: Problem) => e.statusCode === 422 && /顔/.test(e.message));
  const approved = await prepare(dir, scenes, { face: true, audience: 'approved' });
  assert.equal(approved.media.scenes.s1.pip!.blur, false);
});

test('original の語り: 発話区間の原音を連結した48kHz mono のWAV。発話がなければ409', { timeout: 120_000 }, async () => {
  const dir = await sandbox('original');
  const scenes = [scene('s1', 4, { narration: { kind: 'original', assetId: fx.asset.id, segmentIds: ['seg-a', 'seg-b'] } })];
  const { media } = await prepare(dir, scenes);
  const narration = media.narration.s1;
  assert.equal(narration.kind, 'original');
  assert.equal(narration.replaced, false);
  const info = await inspectMedia(fx.config, narration.file);
  assert.equal(info.audio?.rate, 48000);
  assert.equal(info.audio?.channels, 1);
  assert.equal(info.audio?.codec, 'pcm_s16le');
  assert.ok(Math.abs(info.durationUs - us(1.5)) < 80_000, String(info.durationUs));
  assert.equal(narration.durationUs, info.durationUs);
  assert.ok(narration.file.startsWith(join(dir, 'work')));

  const missing = [scene('s1', 4, { narration: { kind: 'original', assetId: fx.asset.id, segmentIds: ['seg-a', 'seg-gone'] } })];
  await assert.rejects(prepare(dir, missing), (e: Problem) => e.statusCode === 409 && /文字起こし/.test(e.message));
  await assert.rejects(prepare(dir, scenes, { transcripts: new Map([[fx.asset.id, null]]) }), (e: Problem) => e.statusCode === 409);
  await assert.rejects(prepare(dir, [scene('s1', 4, { narration: { kind: 'original', assetId: fx.silent.id, segmentIds: ['seg-a'] } })],
    { transcripts: new Map([[fx.silent.id, { ...fx.transcript, assetId: fx.silent.id }]]) }), (e: Problem) => e.statusCode === 422);
});

test('同意のない声: 公開用は422、レビュー用はTTSに置き換え、TTSがなければ語りを省略して知らせる', { timeout: 120_000 }, async () => {
  const dir = await sandbox('voice');
  const scenes = [scene('s1', 4, { narration: { kind: 'original', assetId: fx.asset.id, segmentIds: ['seg-a'] } })];
  await assert.rejects(prepare(dir, scenes, { voice: false, audience: 'approved' }), (e: Problem) => e.statusCode === 422 && /声/.test(e.message));

  const progress: [number, string][] = [];
  const omitted = await prepare(dir, scenes, { voice: false, progress });
  assert.equal(omitted.media.narration.s1, undefined);
  assert.ok(progress.some(([, message]) => message.includes('字幕だけ')));

  const tts = await prepare(dir, [scene('s2', 3, { narration: { kind: 'tts', text: '点灯を確認します。', origin: 'claim' } })], { progress });
  assert.equal(tts.media.narration.s2, undefined, 'TTSがなければ語りは入らない');

  if (!hasSay) return;
  const config = testConfig(fx.temp.path, { KI_TTS: 'say', KI_TTS_VOICE: 'Kyoko' });
  const replaced = await prepare(dir, scenes, { voice: false, config });
  const narration = replaced.media.narration.s1;
  assert.equal(narration.kind, 'tts');
  assert.equal(narration.replaced, true);
  const info = await inspectMedia(config, narration.file);
  assert.equal(info.audio?.rate, 48000);
  assert.ok(info.durationUs > 500_000);
  const made = await prepare(dir, [scene('s2', 3, { narration: { kind: 'tts', text: '点灯を確認します。', origin: 'claim' } })], { config });
  assert.equal(made.media.narration.s2.kind, 'tts');
  assert.equal(made.media.narration.s2.replaced, false);
  await assert.rejects(prepare(dir, scenes, { voice: false, audience: 'approved', config }), (e: Problem) => e.statusCode === 422);
});

test('BGM: 総尺に合わせてループしたWAV。フォントはコピーして family を返す', { timeout: 120_000 }, async () => {
  const dir = await sandbox('bgm');
  const font = join(fx.temp.path, 'custom.ttf');
  await writeFile(font, 'not really a font');
  const config = testConfig(fx.temp.path, { KI_RENDER_FONT: font });
  assert.equal(findFont(config), font);
  const { media, projectDir } = await prepare(dir, [scene('s1', 8)], { bgm: fx.asset.id, config });
  assert.ok(media.bgm);
  const info = await inspectMedia(config, media.bgm.file);
  assert.equal(info.audio?.rate, 48000);
  assert.equal(info.audio?.channels, 2);
  assert.ok(Math.abs(info.durationUs - us(8)) < 50_000, '5秒の原本を8秒にループ: ' + info.durationUs);
  assert.equal(media.bgm.durationUs, info.durationUs);
  assert.deepEqual(media.font, { file: 'media/font.ttf', family: 'KI Sans' });
  assert.equal(await readFile(join(projectDir, 'media/font.ttf'), 'utf8'), 'not really a font');
  await assert.rejects(prepare(dir, [scene('s1', 2)], { bgm: fx.silent.id }), (e: Problem) => e.statusCode === 422);
  await assert.rejects(prepare(dir, [scene('s1', 2)], { bgm: randomUUID() }), (e: Problem) => e.statusCode === 409);
  // 存在しない指定でも例外にならず、OSの既定か null。
  const fallback = findFont(testConfig(fx.temp.path, { KI_RENDER_FONT: join(fx.temp.path, 'none.ttf') }));
  assert.ok(fallback === null || typeof fallback === 'string');
});

test('キャッシュ: 2回目はFFmpegを呼ばずに同じ素材を返し、キャッシュに一時ファイルを残さない', { timeout: 180_000 }, async () => {
  const scenes = [
    scene('s1', 3, { visual: { kind: 'clip', evidenceId: 'ev-video', inUs: us(1), outUs: us(2.5), rate: 1.5 },
      pip: { participantId: 'person', evidenceId: 'ev-video', inUs: 0 },
      narration: { kind: 'original', assetId: fx.asset.id, segmentIds: ['seg-b'] } }),
    scene('s2', 3),
  ];
  const withTts = hasSay ? { KI_TTS: 'say', KI_TTS_VOICE: 'Kyoko' } : {};
  const config = testConfig(fx.temp.path, withTts);
  const all = hasSay ? [...scenes, scene('s3', 2, { narration: { kind: 'tts', text: 'キャッシュの確認です。', origin: 'edited' } })] : scenes;
  const first = await prepare(await sandbox('cache1'), all, { config, bgm: fx.asset.id });
  const walk = async (dir: string): Promise<string[]> => (await readdir(dir, { withFileTypes: true })).flatMap((entry) =>
    entry.isDirectory() ? [] : [entry.name]).concat(...await Promise.all((await readdir(dir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory()).map(async (entry) => (await walk(join(dir, entry.name))).map((name) => entry.name + '/' + name))));
  const files = async () => Promise.all((await walk(first.cacheDir)).sort().map(async (name) => [name, (await stat(join(first.cacheDir, name))).mtimeMs] as const));
  const before = await files();
  assert.ok(before.length >= 4, JSON.stringify(before));
  assert.ok(before.every(([name]) => !name.includes('.tmp')));
  // 配置: 原本由来は assets/<assetId>/<sha256>.<ext>、TTSは tts/<sha256>.wav。
  const owned = before.filter(([name]) => name.startsWith('assets/'));
  assert.ok(owned.length >= 4, JSON.stringify(before));
  assert.ok(owned.every(([name]) => new RegExp('^assets/' + fx.asset.id + '/[a-f0-9]{64}\\.(mp4|wav)$').test(name)), JSON.stringify(owned));
  assert.ok(before.every(([name]) => name.startsWith('assets/') || /^tts\/[a-f0-9]{64}\.wav$/.test(name)), JSON.stringify(before));
  assert.equal(before.some(([name]) => name.startsWith('tts/')), hasSay);
  assert.equal(assetCacheDir(first.cacheDir, fx.asset.id), join(first.cacheDir, 'assets', fx.asset.id));
  for (const bad of ['..', '../x', 'a/b', '', 'a\\b', '.']) assert.throws(() => assetCacheDir(first.cacheDir, bad), (e: Problem) => e.statusCode === 400, bad);
  await new Promise((resolve) => setTimeout(resolve, 30));
  // FFmpegを呼べない設定でも、キャッシュから同じ結果が返る（ffprobe は使える）。
  const broken = testConfig(fx.temp.path, { ...withTts, KI_FFMPEG: join(fx.temp.path, 'no-such-ffmpeg') });
  const second = await prepare(await sandbox('cache2'), all, { config: broken, bgm: fx.asset.id });
  assert.deepEqual(await files(), before);
  const names = (media: ResolvedMedia, dir: string) => JSON.parse(JSON.stringify(media).replaceAll(dir, '<dir>')) as unknown;
  assert.deepEqual(names(second.media, join(fx.temp.path, 'cache2')), names(first.media, join(fx.temp.path, 'cache1')));
  assert.ok((await stat(join(second.projectDir, second.media.scenes.s1.visual!.file))).size > 0);
  // 素材が変われば（原本の sha256 が違えば）別のキャッシュになる。
  const other = { ...fx.asset, sha256: randomUUID() } as Asset;
  await prepare(await sandbox('cache3'), scenes.slice(0, 1), { config, assets: new Map([[other.id, other]]) });
  assert.ok((await files()).length > before.length);
  // 素材のキャッシュは assets/<assetId> を丸ごと消せて、TTS には影響しない。
  await rm(assetCacheDir(first.cacheDir, fx.asset.id), { recursive: true, force: true });
  assert.ok((await files()).every(([name]) => name.startsWith('tts/') || name.startsWith('assets/' + other.id + '/')));
});

test('パストラバーサル: 証拠のパスや素材IDが範囲外を指す構成は拒否する', { timeout: 60_000 }, async () => {
  const dir = await sandbox('evil');
  await assert.rejects(prepare(dir, [scene('s1', 2, { visual: { kind: 'still', evidenceId: 'ev-evil' } })]),
    (e: Problem) => e.statusCode === 400);
  const evil = { ...fx.asset, id: '../../outside' } as Asset;
  const evidence = new Map(fx.evidence);
  evidence.set('ev-id', { ...fx.evidence.get('ev-image')!, assetId: evil.id });
  await assert.rejects(prepare(dir, [scene('s1', 2, { visual: { kind: 'still', evidenceId: 'ev-id' } })],
    { evidence, assets: new Map([[evil.id, evil]]) }), (e: Problem) => e.statusCode === 400);
  const escaped = { ...fx.asset, path: '../../escape.mp4' } as Asset;
  await assert.rejects(prepare(dir, [scene('s1', 2, { visual: { kind: 'clip', evidenceId: 'ev-video', inUs: 0, outUs: us(1), rate: 1 } })],
    { assets: new Map([[escaped.id, escaped]]) }), (e: Problem) => e.statusCode === 400);
  // 参照先がない・種類が違う
  await assert.rejects(prepare(dir, [scene('s1', 2, { visual: { kind: 'still', evidenceId: 'nothing' } })]), (e: Problem) => e.statusCode === 409);
  await assert.rejects(prepare(dir, [scene('s1', 2, { visual: { kind: 'still', evidenceId: 'ev-video' } })]), (e: Problem) => e.statusCode === 422);
  await assert.rejects(prepare(dir, [scene('s1', 2, { visual: { kind: 'clip', evidenceId: 'ev-image', inUs: 0, outUs: us(1), rate: 1 } })]),
    (e: Problem) => e.statusCode === 422);
  await assert.rejects(prepare(dir, [scene('s1', 2, { visual: { kind: 'clip', evidenceId: 'ev-video', inUs: us(9), outUs: us(10), rate: 1 } })]),
    (e: Problem) => e.statusCode === 422);
});

test('中止: 中止済みの signal では何も作らずに拒否する', async () => {
  const dir = await sandbox('abort');
  await assert.rejects(prepare(dir, [scene('s1', 2, { visual: { kind: 'still', evidenceId: 'ev-image' } })], { signal: AbortSignal.abort() }));
});
