import assert from 'node:assert/strict';
import test from 'node:test';
import { directTileMax, hamming, keyframeLimit, selectKeyframes, type KeyframeCandidate } from '../src/keyframes.js';
import { sampleFrames, type FrameSample } from '../src/media.js';
import { buildKeyframeFixtures, type KeyframeFixture } from './keyframe-fixtures.js';
import { temporary, testConfig } from './fixtures.js';

const SECOND = 1_000_000;
/** 変化の時刻から場面画像までの許容（サンプル2つ分＝1秒）。変化の最初のサンプルが落ち着いていれば、そのフレームが採られる。 */
const TOLERANCE_US = 1 * SECOND;

function densityOk(keyframes: { timeUs: number }[], perMinute = 8) {
  const times = keyframes.map((k) => k.timeUs).sort((a, b) => a - b);
  for (let i = 0; i + perMinute < times.length; i++) assert.ok(times[i + perMinute] - times[i] >= 60 * SECOND, '1分あたりの密度');
}

const near = (keyframes: KeyframeCandidate[], from: number, to: number) =>
  keyframes.filter((k) => k.timeUs >= from * SECOND && k.timeUs <= to * SECOND);

test('合成素材: 変化の種類ごとに場面画像が採れ、上限と密度を守る', { timeout: 180_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const fixtures = await buildKeyframeFixtures(config, temp.path);
  const sampled = new Map<string, FrameSample[]>();
  for (const fixture of Object.values(fixtures)) sampled.set(fixture.name, await sampleFrames(config, fixture.path, fixture.info));
  const run = (fixture: KeyframeFixture, extra = {}) => selectKeyframes(sampled.get(fixture.name)!, {
    durationUs: fixture.info.durationUs, perMinute: 4, max: 240, ...extra,
  });

  await t.test('sampleFrames の追加値', () => {
    for (const frame of sampled.get('cut')!) {
      assert.match(frame.dhash!, /^[0-9a-f]{16}$/);
      assert.equal(frame.pixels!.length, 96 * 54);
      for (const value of [frame.global!, frame.tileMax!, frame.textness!]) assert.ok(value >= 0 && value <= 1);
      assert.ok(typeof frame.fingerprint === 'string' && frame.fingerprint.length === 16);
    }
    const cut = sampled.get('cut')!.find((frame) => frame.timeUs === 6 * SECOND)!;
    assert.ok(cut.global! > 0.1 && cut.tileMax! > 0.1);
    assert.equal(sampled.get('cut')![0].global, 0);
  });

  await t.test('カット', () => {
    const { keyframes } = run(fixtures.cut);
    assert.equal(near(keyframes, 6, 6 + TOLERANCE_US / SECOND).length, 1);
    assert.equal(keyframes.length, 2);
  });

  await t.test('同じ背景に重なる図は、2秒だけ映るものも採れる。消えた後は元の画像の再登場になる', () => {
    const { keyframes } = run(fixtures.overlay);
    const shown = near(keyframes, 5, 5 + TOLERANCE_US / SECOND);
    assert.equal(shown.length, 1);
    assert.ok(shown[0].timeUs < 11 * SECOND);
    const brief = near(keyframes, 15, 15 + TOLERANCE_US / SECOND);
    assert.equal(brief.length, 1);
    assert.ok(brief[0].timeUs < 17 * SECOND, '2秒だけ映る図が映っているうちに採る');
    assert.equal(keyframes.length, 3, '背景・図・2秒の図');
    const background = keyframes.find((k) => k.timeUs === 0)!;
    assert.ok(background.appearances.some((time) => time >= 11 * SECOND && time <= 12 * SECOND));
  });

  await t.test('同じ背景で文字だけ違う2ページは別の場面画像になる', () => {
    const { keyframes } = run(fixtures.pages);
    const one = near(keyframes, 3, 3 + TOLERANCE_US / SECOND);
    const two = near(keyframes, 9, 9 + TOLERANCE_US / SECOND);
    assert.equal(one.length, 1);
    assert.equal(two.length, 1);
    assert.notEqual(one[0].pts, two[0].pts);
    assert.ok(!one[0].appearances.some((time) => time >= 9 * SECOND), 'ページ2をページ1の再登場にしない');
    assert.ok(!two[0].appearances.some((time) => time < 9 * SECOND + 1));
    // 同じ背景なので、dHash だけで見ると同じに見える。直接差分が2ページを分けている。
    assert.ok(hamming(one[0].dhash, two[0].dhash) <= 10, '前提: dHash は似ている');
  });

  await t.test('フェードは落ち着いた後の画像を採る', () => {
    const frames = sampled.get('fade')!;
    const { keyframes } = run(fixtures.fade);
    const settled = near(keyframes, 5, 8.5);
    assert.ok(settled.length >= 1);
    const target = frames.find((frame) => frame.timeUs === 11 * SECOND)!;
    const picked = frames.find((frame) => frame.pts === settled[settled.length - 1].pts)!;
    assert.ok(directTileMax(picked.pixels!, target.pixels!) < 0.02, '溶け終わった場面Bの画像');
  });

  await t.test('揺れ続けるカメラでも、安定待ちの窓と補完で場面画像が採れ、密度を守る', () => {
    const { keyframes } = run(fixtures.shaking);
    assert.ok(keyframes.length >= 3, String(keyframes.length));
    assert.ok(keyframes.length <= 8);
    const times = [0, ...keyframes.map((k) => k.timeUs), fixtures.shaking.info.durationUs];
    for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] <= 20 * SECOND, '補完の間隔');
    densityOk(keyframes);
  });

  await t.test('再び映る同じ図表は1枚にまとまり、後の時刻が appearances に残る', () => {
    const { keyframes } = run(fixtures.reappear);
    assert.equal(keyframes.length, 2);
    const chart = keyframes[0];
    assert.ok(chart.timeUs <= TOLERANCE_US);
    assert.equal(chart.appearances.length, 1);
    assert.ok(chart.appearances[0] >= 12 * SECOND && chart.appearances[0] <= 12 * SECOND + TOLERANCE_US);
    assert.equal(near(keyframes, 6, 6 + TOLERANCE_US / SECOND).length, 1);
    assert.equal(keyframes.filter((k) => hamming(k.dhash, chart.dhash) <= 10).length, 1);
  });

  await t.test('上限と密度は、どの素材でも守る', () => {
    for (const fixture of Object.values(fixtures)) {
      for (const [perMinute, max] of [[4, 240], [1, 3], [4, 20]] as const) {
        const { keyframes } = run(fixture, { perMinute, max });
        assert.ok(keyframes.length <= keyframeLimit(fixture.info.durationUs, perMinute, max), fixture.name);
        densityOk(keyframes);
      }
    }
    assert.equal(run(fixtures.cut, { perMinute: 1, max: 1 }).keyframes.length, 1);
  });

  await t.test('人が外した画像の前後0.5秒は採らず、その変化も戻さない', () => {
    const { keyframes } = run(fixtures.cut, { exclusions: [{ timeUs: 6 * SECOND }] });
    assert.deepEqual(keyframes.map((k) => k.timeUs), [0]);
    const edge = run(fixtures.pages, { exclusions: [{ timeUs: 9.5 * SECOND }] }).keyframes;
    assert.equal(edge.filter((k) => Math.abs(k.timeUs - 9.5 * SECOND) <= 0.5 * SECOND).length, 0);
  });

  await t.test('区間の指定: 区間の内側だけで選び、外側の既存の画像とは dHash で重複を除く', () => {
    const full = run(fixtures.reappear).keyframes;
    const chart = full[0];
    const result = run(fixtures.reappear, {
      section: { startUs: 9 * SECOND, endUs: 18 * SECOND },
      existing: [{ timeUs: 0, dhash: chart.dhash }],
    });
    for (const k of result.keyframes) assert.ok(k.timeUs >= 9 * SECOND && k.timeUs <= 18 * SECOND);
    assert.equal(result.keyframes.some((k) => hamming(k.dhash, chart.dhash) <= 10), false);
    assert.equal(result.reappearances.length, 1);
    assert.equal(result.reappearances[0].existingIndex, 0);
    assert.ok(result.reappearances[0].timeUs >= 12 * SECOND && result.reappearances[0].timeUs <= 12 * SECOND + TOLERANCE_US);
    assert.ok(result.keyframes.length >= 1, '区間の先頭の場面Bは採る');
  });

  await t.test('同じ入力なら同じ結果で、入力の並びを変えない', () => {
    const frames = sampled.get('shaking')!;
    const before = frames.map((f) => f.pts).join();
    const options = { durationUs: fixtures.shaking.info.durationUs, perMinute: 4, max: 240 };
    assert.deepEqual(selectKeyframes(frames, options), selectKeyframes(frames, options));
    assert.equal(frames.map((f) => f.pts).join(), before);
  });
});

// ---------------------------------------------------------------------------
// 合成した FrameSample の配列による単体試験
// ---------------------------------------------------------------------------

const ZERO = '0'.repeat(16);

/** 疑似乱数（再現できるように固定の種から作る）。 */
function random(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state = Math.imul(state, 1664525) + 1013904223 >>> 0;
    return state / 2 ** 32;
  };
}

function hashFor(seed: number): string {
  const next = random(seed * 7919 + 13);
  return Array.from({ length: 16 }, () => Math.floor(next() * 16).toString(16)).join('');
}

function pixelsFor(seed: number): Uint8Array {
  const next = random(seed * 104729 + 7);
  return Uint8Array.from({ length: 96 * 54 }, () => Math.floor(next() * 256));
}

function sample(seconds: number, overrides: Partial<FrameSample> = {}): FrameSample {
  const timeUs = Math.round(seconds * SECOND);
  return {
    pts: String(timeUs), timeBase: '1/1000000', timeUs, quality: 0.5, change: 0,
    global: 0, tileMax: 0, dhash: ZERO, textness: 0.5, ...overrides,
  };
}

/** 0.5秒ごとのサンプルを作る。scene が場面の番号を返し、変わる位置で cut にする。 */
function series(seconds: number, scene: (t: number) => number, extra: (t: number, s: number) => Partial<FrameSample> = () => ({})) {
  const frames: FrameSample[] = [];
  let previous = scene(0);
  for (let t = 0; t <= seconds; t += 0.5) {
    const s = scene(t);
    const changed = t > 0 && s !== previous;
    frames.push(sample(t, { dhash: hashFor(s), global: changed ? 0.3 : 0, tileMax: changed ? 0.5 : 0, ...extra(t, s) }));
    previous = s;
  }
  return frames;
}

const options = (durationSeconds: number, extra = {}) => ({ durationUs: durationSeconds * SECOND, perMinute: 4, max: 240, ...extra });

test('keyframeLimit は ceil(分×枚数) を20枚以上、max 以下にする', () => {
  assert.equal(keyframeLimit(60 * SECOND, 4, 240), 20);
  assert.equal(keyframeLimit(386 * SECOND, 4, 240), 26);
  assert.equal(keyframeLimit(600 * SECOND, 4, 240), 40);
  assert.equal(keyframeLimit(100 * 60 * SECOND, 4, 240), 240);
  assert.equal(keyframeLimit(100 * 60 * SECOND, 4, 100), 100);
  assert.equal(keyframeLimit(30 * 60 * SECOND, 4, 10), 10);
  assert.equal(keyframeLimit(5 * 60 * SECOND, 4, 240), 20);
  assert.equal(keyframeLimit(0, 4, 240), 20);
});

test('hamming と directTileMax', () => {
  assert.equal(hamming('0'.repeat(16), 'f'.repeat(16)), 64);
  assert.equal(hamming('0123456789abcdef', '0123456789abcdef'), 0);
  assert.equal(hamming('0000000000000001', '0000000000000000'), 1);
  const a = new Uint8Array(96 * 54).fill(100);
  const b = a.slice();
  for (let y = 0; y < 9; y++) for (let x = 0; x < 24; x++) b[y * 96 + x] = 100 + 51;
  assert.ok(Math.abs(directTileMax(a, b) - 0.2) < 1e-9);
  assert.equal(directTileMax(a, a), 0);
});

test('イベントの種類: カット・部分変化・緩やかな変化を区別する', () => {
  const frames = series(24, (t) => t < 5 ? 0 : t < 12 ? 1 : t < 16 ? 2 : 3, (t) => {
    if (t === 12) return { global: 0.01, tileMax: 0.1 };
    if (t === 16) return { global: 0, tileMax: 0 };
    return {};
  });
  const { keyframes } = selectKeyframes(frames, options(24));
  assert.deepEqual(keyframes.map((k) => [k.timeUs / SECOND, k.cause]), [[0, 'cut'], [5, 'cut'], [12, 'overlay'], [16, 'gradual']]);
  for (const k of keyframes) assert.match(k.dhash, /^[0-9a-f]{16}$/);
});

test('安定待ち: 落ち着いた最初のフレームを採る。落ち着かなければ3秒の窓で最良のフレームを採る', () => {
  const settling = series(20, (t) => t < 5 ? 0 : 1, (t) => {
    const tile = { 5: 0.5, 5.5: 0.3, 6: 0.1 }[t as 5 | 5.5 | 6] ?? 0;
    return { global: t === 5 ? 0.3 : 0, tileMax: tile };
  });
  assert.deepEqual(selectKeyframes(settling, options(20)).keyframes.map((k) => k.timeUs / SECOND), [0, 6]);

  const restless = series(20, (t) => t < 5 ? 0 : 1, (t) => ({
    global: t === 5 ? 0.3 : 0, tileMax: t >= 5 ? 0.05 : 0, quality: t === 6.5 ? 0.9 : 0.4, textness: 0.5,
  }));
  const result = selectKeyframes(restless, options(20));
  assert.deepEqual(result.keyframes.map((k) => k.timeUs / SECOND), [0, 6.5]);
  assert.equal(result.keyframes[1].cause, 'cut');
});

test('重複除去: 同じ画像は appearances に足し、文字だけ変わる画像は別にする', () => {
  const x = pixelsFor(1);
  const y = pixelsFor(2);
  const frames = (back: Uint8Array) => series(16, (t) => t < 5 ? 0 : t < 10 ? 1 : 2, (_t, s) => ({
    dhash: s === 1 ? hashFor(2) : hashFor(1), pixels: s === 1 ? y : s === 0 ? x : back,
  }));
  const same = selectKeyframes(frames(x), options(16)).keyframes;
  assert.deepEqual(same.map((k) => k.timeUs / SECOND), [0, 5]);
  assert.deepEqual(same[0].appearances, [10 * SECOND]);

  // dHash は同じで、1区画だけ画素が違う（同じ背景で文字だけ変わった画面）。
  const edited = x.slice();
  for (let row = 0; row < 9; row++) for (let col = 0; col < 24; col++) edited[row * 96 + col] = 255 - edited[row * 96 + col];
  const changed = selectKeyframes(frames(edited), options(16)).keyframes;
  assert.deepEqual(changed.map((k) => k.timeUs / SECOND), [0, 5, 10]);
  assert.deepEqual(changed.map((k) => k.appearances), [[], [], []]);
});

test('既存の画像とは dHash だけで照合し、再登場として返す', () => {
  const frames = series(12, (t) => t < 5 ? 0 : 1, (_t, s) => ({ dhash: hashFor(s === 0 ? 1 : 2), pixels: pixelsFor(s + 10) }));
  const result = selectKeyframes(frames, options(12, { existing: [{ timeUs: 30 * SECOND, dhash: hashFor(1) }, { timeUs: 40 * SECOND }] }));
  assert.deepEqual(result.keyframes.map((k) => k.timeUs / SECOND), [5]);
  assert.deepEqual(result.reappearances, [{ existingIndex: 0, timeUs: 0 }]);
});

test('区間の指定: 区間の外のフレームは採らず、区間の先頭を最初の場面にする', () => {
  const frames = series(40, (t) => Math.floor(t / 8));
  const result = selectKeyframes(frames, options(40, { section: { startUs: 10 * SECOND, endUs: 26 * SECOND } }));
  assert.deepEqual(result.keyframes.map((k) => k.timeUs / SECOND), [10, 16, 24]);
});

test('除外: 前後0.5秒に入るフレームは採らない', () => {
  const frames = series(30, (t) => Math.floor(t / 10));
  const result = selectKeyframes(frames, options(30, { exclusions: [{ timeUs: 10.4 * SECOND }, { timeUs: 20 * SECOND }] }));
  // 外した変化（10秒と20秒のカット）は戻らない。30秒のカットは除外の外なので残る。補完でも除外の前後は採らない。
  assert.deepEqual(result.keyframes.filter((k) => k.cause !== 'fallback').map((k) => k.timeUs / SECOND), [0, 30]);
  for (const k of result.keyframes) {
    assert.ok(Math.abs(k.timeUs - 10.4 * SECOND) > 0.5 * SECOND && Math.abs(k.timeUs - 20 * SECOND) > 0.5 * SECOND);
  }
});

test('補完: 20秒間に場面画像がなければ、その区間で最も鮮明なフレームを採る', () => {
  // 画素は5秒ごとに少しずつ変わる（区画差分はイベントにならず、直接差分では別の画像になる）。
  const frames = series(70, () => 0, (t) => ({
    pixels: new Uint8Array(96 * 54).fill(20 + 3 * Math.floor(t / 5)), dhash: ZERO, quality: t === 18 ? 0.9 : 0.5,
  }));
  const { keyframes } = selectKeyframes(frames, options(70));
  assert.equal(keyframes[0].cause, 'cut');
  assert.ok(keyframes.filter((k) => k.cause === 'fallback').length >= 3);
  assert.ok(keyframes.some((k) => k.timeUs === 18 * SECOND && k.cause === 'fallback'), '範囲内で最も鮮明なフレーム');
  const times = [...keyframes.map((k) => k.timeUs), 70 * SECOND];
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] <= 20 * SECOND);
});

test('密度: どの1分間も8枚まで。外すのは優先度の低いもの', () => {
  // 4秒ごとのカット。強さ（global）を変えて、外す順を確かめる。
  const frames = series(52, (t) => Math.floor(t / 4), (t, s) => (
    t > 0 && t % 4 === 0 ? { global: s % 2 ? 0.1 : 0.4, pixels: pixelsFor(s) } : { pixels: pixelsFor(s) }));
  const { keyframes, notices } = selectKeyframes(frames, options(52));
  assert.equal(keyframes.length, 8);
  densityOk(keyframes);
  assert.ok(notices.length > 0);
  // 弱いカット（global 0.1）から先に外れる。
  const weak = keyframes.filter((k) => k.timeUs > 0 && (k.timeUs / SECOND / 4) % 2 === 1).length;
  const strong = keyframes.filter((k) => k.timeUs > 0 && (k.timeUs / SECOND / 4) % 2 === 0).length;
  assert.ok(strong > weak, strong + ' ' + weak);
});

test('上限: 補完 → 緩やかな変化 → 弱い変化の順に外し、補完を外したら通知する', () => {
  // 300秒の静止に近い映像。100秒と200秒にカットがある。
  const frames = series(300, (t) => t < 100 ? 0 : t < 200 ? 1 : 2, (t) => ({
    pixels: new Uint8Array(96 * 54).fill(20 + 3 * Math.floor(t / 5)), quality: 0.5,
  }));
  const free = selectKeyframes(frames, options(300, { max: 240 }));
  const fallbacks = free.keyframes.filter((k) => k.cause === 'fallback').length;
  assert.ok(free.keyframes.length <= keyframeLimit(300 * SECOND, 4, 240));
  assert.ok(fallbacks > 0);

  const tight = selectKeyframes(frames, options(300, { perMinute: 0.1, max: 6 }));
  assert.ok(tight.keyframes.length <= 6);
  assert.ok(tight.keyframes.filter((k) => k.cause !== 'fallback').length >= 3, 'カットは補完より先に残る');
  assert.ok(tight.notices.some((notice) => notice.includes('補完')));
});

test('上限は既存の画像の数も数える', () => {
  const frames = series(200, (t) => Math.floor(t / 10), (_t, s) => ({ pixels: pixelsFor(s) }));
  const existing = Array.from({ length: 18 }, (_, i) => ({ timeUs: (300 + i * 10) * SECOND }));
  const { keyframes } = selectKeyframes(frames, options(600, { perMinute: 0.1, max: 20, existing }));
  assert.equal(keyframes.length, 2);
});

test('フレームが空でも落ちない', () => {
  assert.deepEqual(selectKeyframes([], options(10)), { keyframes: [], reappearances: [], notices: [] });
});
