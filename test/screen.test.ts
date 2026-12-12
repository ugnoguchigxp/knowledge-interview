import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectMedia } from '../src/media.js';
import { detectRoi, guessCapture, sampleScreen, segmentScreen, type Box, type ScreenFrame } from '../src/screen.js';
import { makeCameraVideo, makeScreenVideo, inner } from './screen-fixtures/synthetic.js';
import { temporary, testConfig } from './fixtures.js';

const frame = (timeUs: number, changed: Box[] = [], extra: Partial<ScreenFrame> = {}): ScreenFrame => ({
  pts: String(timeUs), timeBase: '1/1000000', timeUs, changed, changeRatio: changed.length ? 0.1 : 0, cursor: null, scroll: null, ...extra,
});
const at = (frames: ScreenFrame[], stepUs = 250_000) => frames.map((f, i) => ({ ...f, timeUs: i * stepUs, pts: String(i * stepUs) }));
const none: Box[] = [];

test('segmentScreen: stable states, click position, typing merge and cursor-only frames', () => {
  const dialog = { x: 100, y: 100, width: 300, height: 200 };
  const cursor = { x: 50, y: 60, width: 16, height: 16 };
  const frames = at([
    frame(0), frame(0, none, { cursor }), frame(0, none, { cursor }), frame(0), frame(0),
    frame(0, [dialog]), frame(0), frame(0),
    frame(0, [{ x: 40, y: 400, width: 16, height: 32 }]), frame(0), frame(0),
    frame(0, [{ x: 56, y: 400, width: 16, height: 32 }]), frame(0), frame(0),
    frame(0, [{ x: 72, y: 400, width: 16, height: 32 }]), frame(0), frame(0),
  ]);
  const { states, transitions } = segmentScreen(frames);
  assert.equal(states.length, 5);
  assert.equal(transitions.length, 2);
  assert.deepEqual(transitions[0].changed, [dialog]);
  assert.deepEqual(transitions[0].clickAt, { x: 52, y: 62 });
  assert.equal(transitions[0].startUs, 5 * 250_000);
  assert.equal(transitions[0].after.timeUs, 5 * 250_000);
  assert.equal(transitions[0].before.timeUs, 4 * 250_000);
  assert.equal(transitions[0].typing, false);
  assert.equal(transitions[1].typing, true);
  assert.equal(transitions[1].changed.length, 1);
  assert.equal(transitions[1].after.timeUs, 14 * 250_000);
});

test('segmentScreen: a change that does not settle is not a state, and sparse frames are stable', () => {
  const box = { x: 0, y: 0, width: 100, height: 100 };
  const flicker = at([frame(0), frame(0), frame(0, [box]), frame(0, [{ ...box, x: 300 }]), frame(0, [box]), frame(0), frame(0)]);
  const { states, transitions } = segmentScreen(flicker);
  assert.equal(states.length, 2);
  assert.equal(transitions.length, 1);
  assert.equal(transitions[0].startUs, 500_000);
  assert.equal(transitions[0].endUs, 1_000_000);
  const sparse = segmentScreen([frame(0), frame(5_000_000, [box]), frame(9_000_000)]);
  assert.equal(sparse.transitions.length, 1);
});

test('segmentScreen: periodic spinner changes are ignored, text that keeps growing is not', () => {
  const spinner = { x: 200, y: 200, width: 32, height: 32 };
  const frames = at([
    frame(0), frame(0), frame(0),
    ...Array.from({ length: 12 }, (_, i) => frame(0, [spinner], { signatures: [Array(16).fill(i % 2 ? 40 : 200)] })),
    frame(0), frame(0),
  ]);
  const result = segmentScreen(frames);
  assert.equal(result.transitions.length, 0);
  const typed = at([
    frame(0), frame(0), frame(0),
    ...Array.from({ length: 6 }, (_, i) => [frame(0, [spinner], { signatures: [Array(16).fill(250 - i * 30)] }), frame(0)]).flat(),
    frame(0),
  ]);
  assert.equal(segmentScreen(typed).transitions.length > 0, true);
});

test('segmentScreen: scroll transitions are flagged and not merged with typing', () => {
  const region = { x: 600, y: 20, width: 160, height: 480 };
  const frames = at([frame(0), frame(0), frame(0, [region], { scroll: 100 }), frame(0), frame(0)]);
  const { transitions } = segmentScreen(frames);
  assert.equal(transitions.length, 1);
  assert.equal(transitions[0].scroll, true);
  assert.equal(transitions[0].typing, false);
});

test('synthetic screen recording: ROI, capture kind, transitions, cursor, typing and scroll', { timeout: 180_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const video = await makeScreenVideo(config, temp.path);
  const info = await inspectMedia(config, video);

  const roi = await detectRoi(config, video, info);
  assert.ok(roi, 'ROI');
  for (const key of ['x', 'y', 'width', 'height'] as const) assert.ok(Math.abs(roi[key] - inner[key]) <= 4, key + ' ' + JSON.stringify(roi));
  assert.equal(await guessCapture(config, video, info), 'screen');
  const camera = await makeCameraVideo(config, temp.path);
  assert.equal(await guessCapture(config, camera, await inspectMedia(config, camera)), 'camera');

  const sample = await sampleScreen(config, video, info, { roi });
  assert.equal(sample.width, 960);
  assert.equal(sample.height, 548);
  const scale = sample.width / inner.width;
  const seconds = (us: number) => us / 1e6;
  assert.ok(sample.frames.some((f) => f.cursor && seconds(f.timeUs) > 1 && seconds(f.timeUs) < 3.5), 'cursor tracked');
  assert.ok(sample.frames.every((f) => !f.cursor || seconds(f.timeUs) < 3.6));
  // カーソルの移動だけでは遷移にならない（1〜3.5秒）
  assert.deepEqual(sample.transitions.filter((x) => seconds(x.startUs) > 0.5 && seconds(x.startUs) < 3.5), []);

  const click = sample.transitions.find((x) => Math.abs(seconds(x.startUs) - 4) <= 0.5);
  assert.ok(click, 'click transition');
  assert.equal(click.typing, false);
  assert.equal(click.scroll, false);
  assert.ok(click.clickAt && Math.abs(click.clickAt.x - (267 - inner.x) * scale) < 24 && Math.abs(click.clickAt.y - (147 - inner.y) * scale) < 24,
    JSON.stringify(click.clickAt));
  const dialog = { x: (500 - inner.x) * scale, y: (150 - inner.y) * scale };
  assert.ok(click.changed.some((b) => b.x <= dialog.x + 16 && b.y <= dialog.y + 16 && b.width > 300), JSON.stringify(click.changed));

  const typing = sample.transitions.filter((x) => seconds(x.startUs) > 5.5 && seconds(x.startUs) < 8.5);
  assert.equal(typing.length, 1, JSON.stringify(sample.transitions.map((x) => [seconds(x.startUs), x.typing])));
  assert.equal(typing[0].typing, true);
  assert.ok(seconds(typing[0].startUs) < 6.5 && seconds(typing[0].endUs) > 7.3);

  const scroll = sample.transitions.find((x) => Math.abs(seconds(x.startUs) - 9) <= 0.5);
  assert.ok(scroll?.scroll, 'scroll flagged');
  const shifted = sample.frames.find((f) => f.scroll !== null);
  assert.ok(Math.abs(Math.abs(shifted!.scroll!) - 120 * scale) <= 6, String(shifted?.scroll));
  assert.equal(sample.transitions.length, 3);
});

test('segmentScreen: focus change merges with typing inside it, and a settle change at the same cursor merges with the click', () => {
  const field = { x: 100, y: 100, width: 300, height: 48 };
  const cursor = { x: 200, y: 110, width: 9, height: 13 };
  const typed = (x: number) => ({ x, y: 112, width: 32, height: 16 });
  const frames = at([
    frame(0), frame(0, none, { cursor }), frame(0), frame(0),
    frame(0, [field]), frame(0), frame(0),
    frame(0, [typed(120)]), frame(0, [typed(136)]), frame(0), frame(0),
    // ボタンを押すと大きく変わり、少し後に押したボタンの見た目だけが戻る
    frame(0, none, { cursor: { x: 500, y: 300, width: 9, height: 13 } }), frame(0, [{ x: 0, y: 0, width: 400, height: 400 }]), frame(0), frame(0),
    frame(0, [{ x: 500, y: 300, width: 32, height: 24 }], { cursor: { x: 508, y: 306, width: 9, height: 13 } }), frame(0), frame(0),
  ]);
  const { transitions } = segmentScreen(frames);
  assert.equal(transitions.length, 2);
  assert.equal(transitions[0].typing, true);
  assert.deepEqual(transitions[0].clickAt, { x: 202, y: 112 });
  assert.deepEqual(transitions[1].clickAt, { x: 502, y: 302 });
});
