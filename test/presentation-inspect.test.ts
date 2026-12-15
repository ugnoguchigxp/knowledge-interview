import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { Problem, configuration } from '../src/config.js';
import type { Timeline } from '../src/presentation/contracts.js';
import { ocrSecretScan, probeOutput, sampleTimes, visionReview } from '../src/presentation/inspect.js';
import { Redactor } from '../src/redact.js';

const config = configuration({});
const skip = spawnSync(config.ffmpeg, ['-version']).status === 0 && spawnSync(config.ffprobe, ['-version']).status === 0
  ? false : 'ffmpeg / ffprobe が必要です';

const ffmpeg = (args: string[]) => assert.equal(spawnSync(config.ffmpeg, ['-y', '-v', 'error', ...args], { encoding: 'utf8' }).status, 0);
const never = () => new AbortController().signal;

async function withDirectory<T>(action: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'ki-inspect-'));
  try { return await action(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

test('probeOutput reads size, frame rate, length and audio', { skip }, async () => {
  await withDirectory(async (dir) => {
    const withAudio = join(dir, 'a.mp4');
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2',
      '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-c:a', 'aac', withAudio]);
    const probe = await probeOutput(config, withAudio);
    assert.equal(probe.width, 320);
    assert.equal(probe.height, 240);
    assert.equal(probe.fps, '25/1');
    assert.ok(Math.abs(probe.durationUs - 2_000_000) < 100_000, String(probe.durationUs));
    assert.equal(probe.hasAudio, true);
    assert.equal(probe.audioCodec, 'aac');
    assert.equal(probe.videoCodec, 'h264');
    const silent = join(dir, 'v.mp4');
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=30', '-t', '1', '-pix_fmt', 'yuv420p', silent]);
    const quiet = await probeOutput(config, silent);
    assert.deepEqual([quiet.hasAudio, quiet.audioCodec, quiet.fps], [false, null, '30/1']);
  });
});

test('probeOutput rejects files without a video stream', { skip }, async () => {
  await withDirectory(async (dir) => {
    const audio = join(dir, 'a.wav');
    ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '1', audio]);
    await assert.rejects(probeOutput(config, audio), (error) => error instanceof Problem && error.statusCode === 422);
    const junk = join(dir, 'junk.mp4');
    await writeFile(junk, 'not a video');
    await assert.rejects(probeOutput(config, junk), (error) => error instanceof Problem);
    await assert.rejects(probeOutput(config, join(dir, 'missing.mp4')), (error) => error instanceof Problem);
  });
});

const timeline: Timeline = {
  fps: 30, totalUs: 2_000_000, frames: 60, chapters: [{ id: 'c', title: '章', startUs: 0, endUs: 2_000_000 }],
  scenes: [{ sceneId: 's1', chapterId: 'c', startUs: 0, endUs: 1_000_000 }, { sceneId: 's2', chapterId: 'c', startUs: 1_000_000, endUs: 2_000_000 }],
};
const redactor = new Redactor([{ name: 'API_KEY', value: 'ABCD-1234-secret' }, { name: 'OTHER', value: 'never-shown-value' }]);

test('ocrSecretScan returns null when no OCR model is configured', { skip }, async () => {
  await withDirectory(async (dir) => {
    const video = join(dir, 'v.mp4');
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=30', '-t', '2', '-pix_fmt', 'yuv420p', video]);
    assert.equal(await ocrSecretScan({ ...config, python: undefined, ocrModel: undefined }, video, timeline, redactor, join(dir, 'work'), never()), null);
    assert.equal(await ocrSecretScan({ ...config, python: '/usr/bin/python3', ocrModel: undefined }, video, timeline, redactor, join(dir, 'work'), never()), null);
    assert.equal(await ocrSecretScan({ ...config, python: undefined, ocrModel: 'm' }, video, timeline, redactor, join(dir, 'work'), never()), null);
  });
});

test('ocrSecretScan names the registered secrets found in representative frames (stub OCR model)', { skip }, async () => {
  await withDirectory(async (dir) => {
    const video = join(dir, 'v.mp4');
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=30', '-t', '2', '-pix_fmt', 'yuv420p', video]);
    // OCR モデルの代わりに、渡された画像が存在することを確かめて固定の結果を返す。
    const python = join(dir, 'python');
    await writeFile(python, `#!/bin/sh
input=$(cat)
out='[[{"text":"鍵は ABCD-1234"},{"text":"-secret です"}]'
first=1
for path in $(printf '%s' "$input" | grep -o '/[^"]*\\.png'); do
  [ -f "$path" ] || exit 3
  if [ $first = 1 ]; then first=0; else out="$out"',[{"text":"問題のない文字"}]'; fi
done
echo "KI_JSON $out]"
`);
    await chmod(python, 0o755);
    const work = join(dir, 'work');
    const hits = await ocrSecretScan({ ...config, python, ocrModel: 'stub' }, video, timeline, redactor, work, never());
    assert.deepEqual(hits, ['API_KEY'], 'a value split across OCR lines is found once; unrelated secrets are not reported');
    assert.deepEqual(await readdir(work), [], 'representative frames are removed');
    await writeFile(python, `#!/bin/sh
input=$(cat)
out='[[{"text":"何もない"}]'
first=1
for path in $(printf '%s' "$input" | grep -o '/[^"]*\\.png'); do
  if [ $first = 1 ]; then first=0; else out="$out"',[]'; fi
done
echo "KI_JSON $out]"
`);
    assert.deepEqual(await ocrSecretScan({ ...config, python, ocrModel: 'stub' }, video, timeline, redactor, work, never()), []);
    await writeFile(python, `#!/bin/sh
cat >/dev/null
echo 'KI_JSON [[]]'
`);
    await assert.rejects(ocrSecretScan({ ...config, python, ocrModel: 'stub' }, video, timeline, redactor, work, never()),
      (error) => error instanceof Problem);
    assert.deepEqual(await readdir(work), [], 'frames are removed on failure too');
  });
});

test('ocrSecretScan with a real OCR model', { timeout: 120_000, skip: skip || !process.env.KI_MODEL_PYTHON || !process.env.KI_OCR_MODEL ? 'KI_MODEL_PYTHON と KI_OCR_MODEL が必要です' : false }, async () => {
  await withDirectory(async (dir) => {
    const video = join(dir, 'v.mp4');
    // 動画編集と同じく、drawtext のない FFmpeg でも読める画像を使う。
    const title = join(dir, 'title.png');
    await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360">'
      + '<rect width="640" height="360" fill="white"/><text x="40" y="200" font-family="sans-serif" font-size="64">ABCD1234secret</text></svg>'))
      .png().toFile(title);
    ffmpeg(['-loop', '1', '-i', title, '-r', '30', '-t', '2', '-pix_fmt', 'yuv420p', video]);
    const real = configuration(process.env);
    const hits = await ocrSecretScan(real, video, timeline, new Redactor([{ name: 'API_KEY', value: 'ABCD1234secret' }]), join(dir, 'work'), never());
    assert.deepEqual(hits, ['API_KEY']);
  });
});

test('frames for the secret scan cover each scene middle and every two seconds', () => {
  const long: Timeline = { fps: 30, totalUs: 7_000_000, frames: 210, chapters: [],
    scenes: [{ sceneId: 'a', chapterId: 'c', startUs: 0, endUs: 2_000_000 }, { sceneId: 'b', chapterId: 'c', startUs: 2_000_000, endUs: 7_000_000 }] };
  assert.deepEqual(sampleTimes(long), [1_000_000, 3_000_000, 4_500_000, 5_000_000]);
});

test('visionReview returns null without a vision model and warnings other than 問題なし', { skip }, async () => {
  assert.equal(await visionReview({ ...config, python: undefined, visionModel: undefined }, 'x.mp4', timeline, 'w', never()), null);
  await withDirectory(async (dir) => {
    const video = join(dir, 'v.mp4');
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=30', '-t', '2', '-pix_fmt', 'yuv420p', video]);
    const python = join(dir, 'python');
    await writeFile(python, `#!/bin/sh
cat >/dev/null
echo 'KI_JSON ["問題なし", "字幕の文字が小さく読みにくい"]'
`);
    await chmod(python, 0o755);
    const work = join(dir, 'work');
    const warnings = await visionReview({ ...config, python, visionModel: 'stub' }, video, timeline, work, never());
    assert.deepEqual(warnings, [{ sceneId: timeline.scenes[1].sceneId, message: '字幕の文字が小さく読みにくい' }]);
    assert.deepEqual(await readdir(work), []);
  });
});
