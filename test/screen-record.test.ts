import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectMedia } from '../src/media.js';
import { run } from '../src/process.js';
import { temporary, testConfig } from './fixtures.js';
import { hasSay, recordDemo } from './screen/record.js';
import { login, narrations } from './screen/scenarios.js';

function assertTruth(truth: { stepId: string; startUs: number; endUs: number }[], expected: string[], durationSeconds: number) {
  assert.deepEqual(truth.map((t) => t.stepId), expected);
  let previous = -1;
  for (const item of truth) {
    assert.ok(item.startUs > previous, 'steps start in order');
    assert.ok(item.endUs > item.startUs, 'a step takes time');
    assert.ok(item.endUs / 1e6 <= durationSeconds + 0.5, 'steps end within the video');
    previous = item.endUs;
  }
}

test('recordDemo records the login scenario with a cursor and one truth entry per step', { timeout: 120_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const body = login();
  const result = await recordDemo({ config, dir: temp.path, body, name: 'plain' });
  const info = await inspectMedia(config, result.video);
  assert.equal(info.video?.width, 1280);
  assert.equal(info.video?.height, 720);
  assert.equal(info.audio, null);
  assert.ok(info.durationUs > 6_000_000 && info.durationUs < 40_000_000, String(info.durationUs));
  assertTruth(result.truth, body.steps.map((s) => s.id), info.durationUs / 1e6);
  assert.deepEqual(result.roi, { x: 0, y: 0, width: 1280, height: 720 });
});

test('recordDemo variants: meeting frame with low bitrate and no cursor', { timeout: 120_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const body = login();
  const result = await recordDemo({ config, dir: temp.path, body, name: 'framed', variant: { frame: true, lowBitrate: true, cursor: false } });
  const info = await inspectMedia(config, result.video);
  assert.equal(info.video?.width, 1280);
  assert.equal(info.video?.height, 720);
  assert.deepEqual(result.roi, { x: 40, y: 80, width: 853, height: 480 });
  assertTruth(result.truth, body.steps.map((s) => s.id), info.durationUs / 1e6);
  const probe = await run(config.ffprobe, ['-v', 'error', '-show_entries', 'format=bit_rate', '-of', 'csv=p=0', result.video]);
  assert.ok(Number(probe.stdout.toString().trim()) < 1_500_000);
});

test('recordDemo mixes Kyoko narration ahead of the operations', { skip: hasSay() ? false : 'macOS say is required', timeout: 180_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const body = login();
  const result = await recordDemo({ config, dir: temp.path, body, narration: narrations.login, variant: { narrationLead: 1.5 }, name: 'narrated' });
  const info = await inspectMedia(config, result.video);
  assert.ok(info.audio, 'an audio track exists');
  const loudness = await run(config.ffmpeg, ['-v', 'info', '-i', result.video, '-map', '0:a', '-af', 'volumedetect', '-f', 'null', '-'], {});
  assert.ok(!/mean_volume: -91/.test(loudness.stderr), 'the audio is not silent');
  assertTruth(result.truth, body.steps.map((s) => s.id), info.durationUs / 1e6);
});
