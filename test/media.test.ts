import assert from 'node:assert/strict';
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { assetDir, containedPath, extractFrames, frameAt, ingest, inspectMedia, prepareMedia, sampleFrames, waveform } from '../src/media.js';
import { run } from '../src/process.js';
import { syntheticInput, temporary, testConfig } from './fixtures.js';

test('four video containers, vertical VFR and audio-only decode using FFmpeg', { timeout: 60_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const mkv = await syntheticInput(config, temp.path, { vertical: true, noAudio: true });
  const targets = [
    { extension: 'mkv', format: mkv },
    { extension: 'mp4', codec: 'libx264' }, { extension: 'mov', codec: 'libx264' },
    { extension: 'webm', codec: 'libvpx-vp9' },
  ];
  for (const { extension, format, codec } of targets) {
    const path = format || join(temp.path, 'vertical.' + extension);
    if (!format) await run(config.ffmpeg, ['-v', 'error', '-i', mkv, '-fps_mode', 'vfr', '-c:v', codec!, '-pix_fmt', 'yuv420p',
      '-threads', '2', path]);
    const id = randomUUID();
    const input = await ingest(config, id, 'vertical.' + extension, createReadStream(path));
    assert.equal(input.sha256, createHash('sha256').update(await readFile(path)).digest('hex'));
    assert.equal(input.info.video?.width, 240);
    assert.equal(input.info.video?.height, 320);
    assert.equal(input.info.audio, null);
    const directory = assetDir(config, id);
    const original = containedPath(directory, input.path);
    const proxy = await prepareMedia(config, original, input.info, directory, 'proxy');
    assert.equal((await inspectMedia(config, containedPath(directory, proxy.playback))).video?.height, 320);
    const frames = await sampleFrames(config, original, input.info);
    assert.ok(frames.some((frame) => frame.timeUs >= 4_200_000 && frame.change > .015), extension);
    for (const at of [0, 4_250_000, 7_900_000]) {
      const dest = join(directory, 'capture-' + at + '.png');
      const frame = await frameAt(config, original, input.info, at, dest);
      assert.ok(frame.startUs <= at + 2 && at - frame.startUs < 160_000, extension + ' ' + JSON.stringify(frame));
      assert.ok((await stat(dest)).size > 300);
    }
  }
  const shifted = join(temp.path, 'shifted.mkv');
  await run(config.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x48:r=5:d=1', '-c:v', 'ffv1',
    '-output_ts_offset', '3', shifted]);
  const shiftedInfo = await inspectMedia(config, shifted);
  assert.equal(shiftedInfo.originUs, 3_000_000);
  assert.equal(shiftedInfo.durationUs, 1_000_000);
  assert.equal((await frameAt(config, shifted, shiftedInfo, 620_000, join(temp.path, 'shifted.png'))).startUs, 600_000);
  const audio = join(temp.path, 'only.wav');
  await run(config.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=1:f=220:r=48000', '-c:a', 'pcm_s16le', audio]);
  const id = randomUUID();
  const input = await ingest(config, id, 'only.wav', createReadStream(audio));
  assert.equal(input.info.video, null);
  const directory = assetDir(config, id);
  const proxy = await prepareMedia(config, containedPath(directory, input.path), input.info, directory, 'proxy');
  assert.equal(proxy.audio, proxy.playback);
  assert.ok((await waveform(containedPath(directory, proxy.playback))).some((sample) => sample > .1));
});

test('hundreds of requested PTS values fit in a single FFmpeg selection', async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const path = join(temp.path, 'sequence.mkv');
  await run(config.ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x48:r=25:d=15', '-c:v', 'ffv1', path]);
  const info = await inspectMedia(config, path);
  const requested = Array.from({ length: 340 }, (_, i) => ({
    pts: String(i * 40), timeUs: i * 40_000, timeBase: '1/1000', quality: .4, change: 0,
  }));
  await extractFrames(config, path, info, requested, join(temp.path, 'frame-%04d.png'));
  assert.ok((await stat(join(temp.path, 'frame-0339.png'))).size > 300);
  await assert.rejects(stat(join(temp.path, 'frame-0340.png')), { code: 'ENOENT' });
});
