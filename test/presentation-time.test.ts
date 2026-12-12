import assert from 'node:assert/strict';
import test from 'node:test';
import { defaultSettings, type PresentationBody, type Scene } from '../src/presentation/contracts.js';
import { buildTimeline, frameToUs, interpolateRect, usToFrame } from '../src/presentation/time.js';

function scene(id: string, durationUs: number): Scene {
  return {
    id, role: '手順', durationUs, visual: { kind: 'title', title: id, subtitle: '' }, overlays: [], captions: [],
    narration: null, pip: null, glossary: [], transition: 'cut', source: { itemId: null, claimIndex: null },
  };
}
const body = (fps: 24 | 25 | 30 | 60, chapters: Scene[][]): PresentationBody => ({
  title: 't', description: '', settings: { ...defaultSettings, fps },
  chapters: chapters.map((scenes, index) => ({ id: 'c' + index, title: '章' + index, scenes })),
});

test('usToFrame は切り捨て、frameToUs は切り上げでフレーム境界を誤差なく扱う', () => {
  assert.equal(usToFrame(0, 30), 0);
  assert.equal(usToFrame(33_333, 30), 0);
  assert.equal(usToFrame(33_334, 30), 1);
  assert.equal(frameToUs(1, 30), 33_334);
  assert.equal(usToFrame(frameToUs(1, 30), 30), 1);
  assert.equal(frameToUs(30, 30), 1_000_000);
  assert.equal(usToFrame(1_000_000, 30), 30);
  assert.equal(usToFrame(999_999, 30), 29);
  assert.equal(frameToUs(7, 24), 291_667);
  assert.equal(usToFrame(291_667, 24), 7);
  assert.equal(usToFrame(291_666, 24), 6);
});

test('すべてのフレームで往復しても1つずれない（NTSC風の割り切れない値を含む）', () => {
  for (const fps of [24, 25, 30, 60]) {
    for (let frame = 0; frame < 5000; frame += 7) {
      const us = frameToUs(frame, fps);
      assert.equal(usToFrame(us, fps), frame, 'fps=' + fps + ' frame=' + frame);
      assert.ok(us * fps >= frame * 1_000_000);
      if (frame > 0) assert.equal(usToFrame(us - 1, fps), frame - 1);
    }
  }
});

test('大きな値でも浮動小数点の誤差が出ない', () => {
  const hour = 3_600_000_000;
  assert.equal(usToFrame(hour, 30), 108_000);
  assert.equal(frameToUs(108_000, 30), hour);
  const huge = 9_007_199_254_740_000;
  assert.equal(usToFrame(huge, 60), Number(BigInt(huge) * 60n / 1_000_000n));
});

test('負の値は負の無限大側へ丸め、不正な fps は拒否する', () => {
  assert.equal(usToFrame(-1, 30), -1);
  assert.equal(frameToUs(-1, 30), -33_333);
  assert.throws(() => usToFrame(1, 0), RangeError);
  assert.throws(() => frameToUs(1, 29.97), RangeError);
});

test('buildTimeline は場面をフレーム境界に切り上げて重なりなく並べる', () => {
  const timeline = buildTimeline(body(30, [[scene('a', 1_000_000), scene('b', 1_010_000)], [scene('c', 3_000_001)]]));
  assert.equal(timeline.fps, 30);
  // 1.01秒は 30.3 フレームなので 31 フレーム、3.000001秒は 90.00003 なので 91 フレーム。
  assert.deepEqual(timeline.scenes, [
    { sceneId: 'a', chapterId: 'c0', startUs: 0, endUs: 1_000_000 },
    { sceneId: 'b', chapterId: 'c0', startUs: 1_000_000, endUs: frameToUs(61, 30) },
    { sceneId: 'c', chapterId: 'c1', startUs: frameToUs(61, 30), endUs: frameToUs(152, 30) },
  ]);
  assert.equal(timeline.frames, 152);
  assert.equal(timeline.totalUs, frameToUs(152, 30));
  assert.deepEqual(timeline.chapters, [
    { id: 'c0', title: '章0', startUs: 0, endUs: frameToUs(61, 30) },
    { id: 'c1', title: '章1', startUs: frameToUs(61, 30), endUs: frameToUs(152, 30) },
  ]);
  for (let i = 1; i < timeline.scenes.length; i++) assert.equal(timeline.scenes[i]!.startUs, timeline.scenes[i - 1]!.endUs);
});

test('buildTimeline の尺はフレームの整数倍で、元の尺以上になる', () => {
  for (const fps of [24, 25, 30, 60] as const) {
    const durations = [1_000_000, 1_234_567, 2_999_999, 3_333_333];
    const timeline = buildTimeline(body(fps, [durations.map((d, i) => scene('s' + i, d))]));
    timeline.scenes.forEach((placed, i) => {
      const length = placed.endUs - placed.startUs;
      assert.ok(length >= durations[i]!, 'fps=' + fps);
      assert.ok(length - durations[i]! < 1_000_000 / fps + 1);
      assert.equal(usToFrame(placed.startUs, fps) * 1_000_000 <= placed.startUs * fps, true);
    });
    assert.equal(timeline.totalUs, timeline.scenes.at(-1)!.endUs);
    assert.equal(timeline.frames, usToFrame(timeline.totalUs, fps));
  }
});

test('interpolateRect は線形補間し、範囲外は端の値になる', () => {
  const frames = [{ atUs: 0, value: [0, 0, 1, 1] as [number, number, number, number] },
    { atUs: 1_000_000, value: [0.5, 0.5, 0.5, 0.5] as [number, number, number, number] }];
  assert.deepEqual(interpolateRect(frames, 0), [0, 0, 1, 1]);
  assert.deepEqual(interpolateRect(frames, 500_000), [0.25, 0.25, 0.75, 0.75]);
  assert.deepEqual(interpolateRect(frames, 1_000_000), [0.5, 0.5, 0.5, 0.5]);
  assert.deepEqual(interpolateRect(frames, -5), [0, 0, 1, 1]);
  assert.deepEqual(interpolateRect(frames, 9_000_000), [0.5, 0.5, 0.5, 0.5]);
});

test('interpolateRect は昇順でないキーフレームを並べ替え、入力を変更しない', () => {
  const frames = [
    { atUs: 2_000_000, value: [1, 1, 0, 0] as [number, number, number, number] },
    { atUs: 0, value: [0, 0, 0, 0] as [number, number, number, number] },
    { atUs: 1_000_000, value: [0.5, 0, 0, 0] as [number, number, number, number] },
  ];
  const snapshot = structuredClone(frames);
  assert.deepEqual(interpolateRect(frames, 1_500_000), [0.75, 0.5, 0, 0]);
  assert.deepEqual(interpolateRect(frames, 500_000), [0.25, 0, 0, 0]);
  assert.deepEqual(frames, snapshot);
});

test('interpolateRect は1点だけ・同時刻の点・空でも落ちない', () => {
  assert.deepEqual(interpolateRect([{ atUs: 100, value: [0.1, 0.2, 0.3, 0.4] }], 5), [0.1, 0.2, 0.3, 0.4]);
  assert.deepEqual(interpolateRect([{ atUs: 100, value: [0.1, 0.2, 0.3, 0.4] }], 500), [0.1, 0.2, 0.3, 0.4]);
  const same = [{ atUs: 10, value: [0, 0, 0, 0] as [number, number, number, number] },
    { atUs: 10, value: [1, 1, 1, 1] as [number, number, number, number] }];
  assert.deepEqual(interpolateRect(same, 10), [0, 0, 0, 0]);
  assert.deepEqual(interpolateRect(same, 11), [1, 1, 1, 1]);
  assert.deepEqual(interpolateRect([], 0), [0, 0, 1, 1]);
});
