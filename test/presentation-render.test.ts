import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { Problem, configuration } from '../src/config.js';
import { composeProject } from '../src/presentation/compose.js';
import type { ComposeInput, PresentationBody, ResolvedMedia, Scene, Timeline } from '../src/presentation/contracts.js';
import { probeOutput } from '../src/presentation/inspect.js';
import { renderBrowserPath, renderFrames, renderStill, renderVideo } from '../src/presentation/render.js';

const config = configuration({});
const fps = 30;
const hasFfmpeg = spawnSync(config.ffmpeg, ['-version']).status === 0 && spawnSync(config.ffprobe, ['-version']).status === 0;
const browser = renderBrowserPath(config);
const skip = !hasFfmpeg ? 'ffmpeg / ffprobe が必要です' : !browser ? 'chrome-headless-shell が見つかりません' : false;

const fontCandidates = [
  '/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc', '/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc',
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc', '/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc',
];

const scene = (id: string, extra: Partial<Scene> = {}): Scene => ({
  id, role: '手順', durationUs: 1_000_000, visual: { kind: 'title', title: '点検の手順', subtitle: '安全にそろえる' }, overlays: [],
  captions: [], narration: null, pip: null, glossary: [], transition: 'cut', source: { itemId: null, claimIndex: null }, ...extra,
});

/** 3.5 秒（105 フレーム）: タイトル 1 秒、動画 1.5 秒、静止画 1 秒。 */
function buildInput(font: ResolvedMedia['font']): ComposeInput {
  const scenes: Scene[] = [
    scene('s1'),
    scene('s2', {
      role: '安全', durationUs: 1_500_000, transition: 'fade',
      visual: { kind: 'clip', evidenceId: 'e1', inUs: 0, outUs: 1_500_000, rate: 1, view: [
        { atUs: 0, value: [0, 0, 1, 1] }, { atUs: 1_500_000, value: [0.25, 0.25, 0.5, 0.5] }] },
      overlays: [
        { id: 'box', kind: 'box', startUs: 0, endUs: 1_500_000, text: 'ここ', area: [
          { atUs: 0, value: [0.1, 0.2, 0.2, 0.2] }, { atUs: 1_500_000, value: [0.6, 0.2, 0.2, 0.2] }] },
        { id: 'blur', kind: 'blur', startUs: 0, endUs: 1_500_000, area: [{ atUs: 0, value: [0.05, 0.6, 0.2, 0.15] }] },
        { id: 'mask', kind: 'mask', startUs: 0, endUs: 1_500_000, area: [{ atUs: 0, value: [0.3, 0.6, 0.1, 0.1] }] },
      ],
      captions: [{ id: 'k1', startUs: 0, endUs: 1_500_000, text: '回すと止まります。日本語の字幕です。' }],
      glossary: [{ term: 'トルク', note: '締め付ける力' }],
    }),
    scene('s3', { role: '注意', transition: 'slide', visual: { kind: 'still', evidenceId: 'e2' } }),
  ];
  const body: PresentationBody = {
    title: '試験', description: '', settings: { width: 1920, height: 1080, fps, loudness: -16, bgm: null },
    chapters: [{ id: 'c1', title: '章', scenes }],
  };
  const starts = [0, 1_000_000, 2_500_000, 3_500_000];
  const timeline: Timeline = {
    fps, totalUs: 3_500_000, frames: 105, chapters: [{ id: 'c1', title: '章', startUs: 0, endUs: 3_500_000 }],
    scenes: scenes.map((entry, index) => ({ sceneId: entry.id, chapterId: 'c1', startUs: starts[index]!, endUs: starts[index + 1]! })),
  };
  const media: ResolvedMedia = {
    scenes: {
      s2: { visual: { file: 'media/clip.mp4', kind: 'video', width: 1280, height: 720 } },
      s3: { visual: { file: 'media/still.png', kind: 'image', width: 640, height: 480 } },
    },
    narration: {}, bgm: null, font,
  };
  return { body, timeline, media, watermark: null };
}

let work = '';
let project = '';
let isolatedTmp = '';
let originalTmp: string | undefined;
let isolatedRuntime = false;
let input: ComposeInput;

const sha = (buffer: Buffer) => createHash('sha256').update(buffer).digest('hex');
const frameFile = (dir: string, frame: number) => join(dir, `frame_${String(frame + 1).padStart(6, '0')}.png`);
const never = () => new AbortController().signal;

/** この試験プロセスの子孫のうち、ブラウザと ffmpeg のもの。 */
function descendants(): string[] {
  const ps = spawnSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3]! }] : [];
  });
  const family = new Set<number>([process.pid]);
  for (let changed = true; changed;) {
    changed = false;
    for (const entry of ps) if (family.has(entry.ppid) && !family.has(entry.pid)) { family.add(entry.pid); changed = true; }
  }
  return ps.filter((entry) => family.has(entry.pid) && entry.pid !== process.pid && !/\bps\b/.test(entry.command) &&
    /chrome|ffmpeg|headless/i.test(entry.command)).map((entry) => entry.command.slice(0, 120));
}
/** 描画用の一時ディレクトリに残っているもの（HyperFrames が終了時に消す空の作業ディレクトリは除く）。 */
async function leftovers(): Promise<string[]> {
  const names = await readdir(isolatedTmp);
  const remaining: string[] = [];
  for (const name of names) {
    if (/^hf-ffmpeg-cwd-/.test(name) && !(await readdir(join(isolatedTmp, name))).length) continue;
    remaining.push(name);
  }
  return remaining;
}
async function settled(): Promise<string[]> {
  for (let i = 0; i < 20; i++) {
    const remaining = descendants();
    if (!remaining.length) return remaining;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return descendants();
}

/** 描画中の標準出力・標準エラーを集める（HyperFrames のコンパイラは自前のロガーで出力する）。 */
async function captured<T>(action: () => Promise<T>): Promise<{ value: T; output: string }> {
  let output = '';
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  const wrap = (original: typeof process.stdout.write) => ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    output += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
    return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  process.stdout.write = wrap(stdout);
  process.stderr.write = wrap(stderr);
  try { return { value: await action(), output }; } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
}

before(async () => {
  if (skip) return;
  work = await mkdtemp(join(tmpdir(), 'ki-render-test-'));
  // 描画が使う一時ディレクトリを専用にして、終了後に空であることを確かめる。
  isolatedTmp = join(work, 'tmp');
  await mkdir(isolatedTmp);
  originalTmp = process.env.TMPDIR;
  process.env.TMPDIR = isolatedTmp;
  // LinuxコンテナーではPulseAudioがソケット用ディレクトリをTMPDIRに作るため、描画の一時ファイルと分ける。
  if (process.platform === 'linux' && process.env.XDG_RUNTIME_DIR === undefined) {
    process.env.XDG_RUNTIME_DIR = await mkdtemp(join(work, 'xdg-'));
    isolatedRuntime = true;
  }
  project = join(work, 'project');
  await mkdir(join(project, 'media'), { recursive: true });
  const make = (args: string[]) => assert.equal(spawnSync(config.ffmpeg, ['-y', '-v', 'error', ...args], { encoding: 'utf8' }).status, 0);
  make(['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-t', '2', '-pix_fmt', 'yuv420p', '-g', '15', join(project, 'media/clip.mp4')]);
  make(['-f', 'lavfi', '-i', 'testsrc2=size=640x480:rate=30', '-frames:v', '1', join(project, 'media/still.png')]);
  const fontPath = fontCandidates.find((path) => existsSync(path));
  if (fontPath) await copyFile(fontPath, join(project, 'media/font.ttc'));
  input = buildInput(fontPath ? { file: 'media/font.ttc', family: 'KiTest' } : null);
  await composeProject(project, input);
});

after(async () => {
  if (!work) return;
  if (isolatedRuntime) delete process.env.XDG_RUNTIME_DIR;
  if (originalTmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = originalTmp;
  await rm(work, { recursive: true, force: true });
});

test('renderBrowserPath prefers KI_RENDER_BROWSER and returns null for a missing file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ki-browser-'));
  try {
    const fake = join(directory, 'chrome-headless-shell');
    await writeFile(fake, '#!/bin/sh\n');
    assert.equal(renderBrowserPath(configuration({ KI_RENDER_BROWSER: fake })), fake);
    assert.equal(renderBrowserPath(configuration({ KI_RENDER_BROWSER: join(directory, 'none') })), null);
    const missing = configuration({ KI_RENDER_BROWSER: join(directory, 'none') });
    await assert.rejects(renderStill(missing, directory, 0, 30, join(directory, 'a.png'), never()),
      (error) => error instanceof Problem && error.statusCode === 503 && /ブラウザ/.test(error.message));
    await assert.rejects(renderVideo(missing, directory, join(directory, 'a.mp4'), { fps: 30, quality: 'draft' }, () => {}, never()),
      (error) => error instanceof Problem && error.statusCode === 503);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('renders a 1080p 30fps MP4 with matching length, without fetching web fonts', { skip, timeout: 300_000 }, async () => {
  const out = join(work, 'out.mp4');
  const progress: number[] = [];
  const { value: result, output } = await captured(() => renderVideo(config, project, out, { fps, quality: 'standard' },
    (percent) => progress.push(percent), never()));
  const probe = await probeOutput(config, out);
  assert.equal(probe.width, 1920);
  assert.equal(probe.height, 1080);
  assert.equal(probe.fps, '30/1');
  assert.ok(Math.abs(probe.durationUs - 3_500_000) <= 1e6 / fps, 'duration ' + probe.durationUs);
  assert.equal(probe.videoCodec, 'h264');
  assert.equal(probe.hasAudio, false);
  assert.equal(result.frames, 105);
  assert.ok(result.captureMode === 'screenshot' || result.captureMode === 'beginframe', String(result.captureMode));
  assert.ok(result.notes.some((note) => note.startsWith('captureMode:')));
  assert.equal(/google fonts|fonts\.googleapis|fonts\.gstatic/i.test(output + result.notes.join('\n')), false, 'no web font fetch');
  assert.ok(progress.length > 3);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b), 'progress never goes backwards');
  assert.ok(progress.every((value) => value >= 0 && value <= 100) && progress.at(-1) === 100);
  const seconds = result.elapsedMs / 1000;
  const rss = process.resourceUsage().maxRSS / 1024;
  console.log(`render metrics: frames=${result.frames} elapsedMs=${result.elapsedMs} effectiveFps=${(result.frames / seconds).toFixed(1)} ` +
    `msPerOutputSecond=${Math.round(result.elapsedMs / (probe.durationUs / 1e6))} maxRssMb=${Math.round(rss)} captureMode=${result.captureMode}`);
  assert.deepEqual(await settled(), [], 'no browser or ffmpeg process is left');
  assert.deepEqual(await leftovers(), [], 'no temp files are left');
});

test('without a font file the page still declares a local font and fetches nothing', { skip }, async () => {
  const bare = join(work, 'bare');
  await mkdir(join(bare, 'media'), { recursive: true });
  await copyFile(join(project, 'media/clip.mp4'), join(bare, 'media/clip.mp4'));
  await copyFile(join(project, 'media/still.png'), join(bare, 'media/still.png'));
  await composeProject(bare, { ...buildInput(null), watermark: 'レビュー用' });
  const html = await readFile(join(bare, 'index.html'), 'utf8');
  assert.equal(/https?:\/\//i.test(html), false);
  const out = join(work, 'bare.png');
  const { output } = await captured(() => renderStill(config, bare, 500_000, fps, out, never()));
  assert.equal(/google fonts|fonts\.googleapis|fonts\.gstatic/i.test(output), false, 'no web font fetch');
  assert.ok((await readFile(out)).length > 5000);
});

test('a range renders only those frames', { skip }, async () => {
  const out = join(work, 'range.mp4');
  const result = await renderVideo(config, project, out, { fps, quality: 'draft', range: { startUs: 1_000_000, endUs: 2_000_000 } }, () => {}, never());
  assert.equal(result.frames, 30);
  const probe = await probeOutput(config, out);
  assert.ok(Math.abs(probe.durationUs - 1_000_000) <= 1e6 / fps);
});

test('stills are identical in any order and match the same frame of a full render', { skip, timeout: 300_000 }, async () => {
  const frames = [15, 75, 96];
  const at = (frame: number) => Math.round(frame * 1e6 / fps);
  const stills = join(work, 'stills');
  await mkdir(stills);
  const take = async (order: number[], label: string) => {
    const hashes = new Map<number, string>();
    for (const frame of order) {
      const out = join(stills, `${label}-${frame}.png`);
      await renderStill(config, project, at(frame), fps, out, never());
      hashes.set(frame, sha(await readFile(out)));
    }
    return hashes;
  };
  const forward = await take(frames, 'forward');
  const backward = await take([...frames].reverse(), 'backward');
  const shuffled = await take([96, 15, 75], 'shuffled');
  const full = join(work, 'full');
  const result = await renderFrames(config, project, full, { fps, quality: 'standard' }, () => {}, never());
  assert.equal(result.frames, 105);
  for (const frame of frames) {
    const reference = sha(await readFile(frameFile(full, frame)));
    assert.equal(forward.get(frame), backward.get(frame), `frame ${frame}: forward vs backward`);
    assert.equal(forward.get(frame), shuffled.get(frame), `frame ${frame}: forward vs shuffled`);
    assert.equal(forward.get(frame), reference, `frame ${frame}: still vs full render`);
  }
  assert.equal(new Set(forward.values()).size, frames.length, 'different times give different pictures');
  assert.deepEqual(await leftovers(), [], 'no temp files are left');
  assert.deepEqual(await settled(), []);
});

test('an abort signal stops the render and releases the browser', { skip }, async () => {
  const controller = new AbortController();
  const started = Date.now();
  await assert.rejects(renderVideo(config, project, join(work, 'cancelled.mp4'), { fps, quality: 'standard' }, (percent) => {
    // 取り込みの途中（25% からフレームが進み始める）で止める。段階の名前は取り込みの方式
    // （Capturing frame / Streaming frame / Layered composite frame など）と環境（CPU数）で変わるので、文言には頼らない。
    if (percent >= 27 && percent < 100) controller.abort();
  }, controller.signal), (error) => error instanceof Error && error.name === 'AbortError');
  assert.ok(Date.now() - started < 60_000);
  assert.deepEqual(await settled(), [], 'no browser or ffmpeg process is left after cancel');
  assert.equal(existsSync(join(work, 'cancelled.mp4')), false);
  assert.deepEqual(await leftovers(), [], 'no temp files are left after cancel');
  // すでに中止済みなら始めない
  await assert.rejects(renderStill(config, project, 0, fps, join(work, 'x.png'), AbortSignal.abort()), (error) => error instanceof Error && error.name === 'AbortError');
});
