import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { captionsVtt, chapterEntries, measureLoudness, mixAudio, muxVideo, vttTime } from '../src/presentation/audio.js';
import type { PresentationBody, ResolvedMedia, Scene, Timeline } from '../src/presentation/contracts.js';
import { inspectMedia } from '../src/media.js';
import { run } from '../src/process.js';
import { temporary, testConfig } from './fixtures.js';

const never = new AbortController().signal;
const us = (seconds: number) => Math.round(seconds * 1e6);

function scene(id: string, seconds: number, extra: Partial<Scene> = {}): Scene {
  return {
    id, role: '手順', durationUs: us(seconds), visual: { kind: 'title', title: id, subtitle: '' }, overlays: [], captions: [],
    narration: null, pip: null, glossary: [], transition: 'cut', source: { itemId: null, claimIndex: null }, ...extra,
  };
}
const settings = { width: 1280 as const, height: 720 as const, fps: 30 as const, loudness: -16, bgm: null };
function bodyOf(chapters: PresentationBody['chapters'], loudness = -16): PresentationBody {
  return { title: 'テスト', description: '', settings: { ...settings, loudness }, chapters };
}
/** 4秒の場面を2つ、章1に並べた8秒の動画。 */
const body = () => bodyOf([{ id: 'c1', title: '点検', scenes: [scene('s1', 4), scene('s2', 4)] }]);
const timeline: Timeline = {
  fps: 30, totalUs: us(8), frames: 240,
  chapters: [{ id: 'c1', title: '点検', startUs: 0, endUs: us(8) }],
  scenes: [
    { sceneId: 's1', chapterId: 'c1', startUs: 0, endUs: us(4) },
    { sceneId: 's2', chapterId: 'c1', startUs: us(4), endUs: us(8) },
  ],
};

async function tone(ffmpeg: string, path: string, frequency: number, seconds: number, channels = 1) {
  await run(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=' + frequency + ':r=48000:d=' + seconds,
    '-ac', String(channels), '-c:a', 'pcm_s16le', path]);
  return path;
}
async function silenceEnds(ffmpeg: string, path: string) {
  const { stderr } = await run(ffmpeg, ['-nostdin', '-hide_banner', '-nostats', '-i', path, '-af', 'silencedetect=noise=-45dB:d=0.1', '-f', 'null', '-']);
  return [...stderr.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1]));
}
async function silenceStarts(ffmpeg: string, path: string) {
  const { stderr } = await run(ffmpeg, ['-nostdin', '-hide_banner', '-nostats', '-i', path, '-af', 'silencedetect=noise=-45dB:d=0.1', '-f', 'null', '-']);
  return [...stderr.matchAll(/silence_start: ([\d.]+)/g)].map((m) => Number(m[1]));
}
/** 帯域（中心周波数）を通した区間の平均音量（dB）。 */
async function bandLevel(ffmpeg: string, path: string, frequency: number, from: number, length: number) {
  const { stderr } = await run(ffmpeg, ['-nostdin', '-hide_banner', '-nostats', '-ss', String(from), '-t', String(length), '-i', path,
    '-af', 'bandpass=f=' + frequency + ':width_type=h:w=30,volumedetect', '-f', 'null', '-']);
  return Number(/mean_volume: (-?[\d.]+) dB/.exec(stderr)![1]);
}

const frame = 1 / 30;

test('mixAudio: 語りは場面の開始+0.3秒に置かれ、尺を超える部分は切られ、統合ラウドネスが目標に合う', { timeout: 120_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  // 語り1は場面1に収まり、語り2（5秒）は場面2（4秒）を超える。
  const narration1 = await tone(config.ffmpeg, join(temp.path, 'n1.wav'), 440, 1.5);
  const narration2 = await tone(config.ffmpeg, join(temp.path, 'n2.wav'), 880, 5);
  const media: ResolvedMedia = {
    scenes: {}, bgm: null, font: null,
    narration: {
      s1: { file: narration1, durationUs: us(1.5), kind: 'tts', replaced: false },
      s2: { file: narration2, durationUs: us(5), kind: 'original', replaced: false },
    },
  };
  const out = join(temp.path, 'out', 'mix.wav');
  await mixAudio(config, body(), timeline, media, out, never);
  const info = await inspectMedia(config, out);
  assert.equal(info.audio?.rate, 48000);
  assert.equal(info.audio?.channels, 2);
  assert.equal(info.audio?.codec, 'pcm_s16le');
  assert.ok(Math.abs(info.durationUs - us(8)) < 30_000, String(info.durationUs));
  const ends = await silenceEnds(config.ffmpeg, out);
  const starts = await silenceStarts(config.ffmpeg, out);
  // 先頭は0から無音で、語りの開始（silence_end）が 0.3秒・4.3秒。
  assert.equal(ends.length, 2, JSON.stringify({ ends, starts }));
  assert.ok(Math.abs(ends[0] - 0.3) <= frame, 'first ' + ends[0]);
  assert.ok(Math.abs(ends[1] - 4.3) <= frame, 'second ' + ends[1]);
  // 語り1は1.8秒に終わる。語り2は場面の終わり（8.0秒）で切られる。
  assert.ok(Math.abs(starts[1] - 1.8) <= 2 * frame, 'gap ' + starts[1]);
  assert.equal(starts.length, 2, JSON.stringify({ ends, starts }));
  const loudness = await measureLoudness(config, out);
  assert.ok(Math.abs(loudness - -16) <= 1, 'LUFS ' + loudness);
  console.log('loudness(narration only, target -16):', loudness.toFixed(2));
});

test('mixAudio: ラウドネスの目標を変えると追従し、BGMは語りの間だけ下がる（ダッキング）', { timeout: 120_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const narration = await tone(config.ffmpeg, join(temp.path, 'n.wav'), 880, 1.5);
  const bgm = await tone(config.ffmpeg, join(temp.path, 'bgm.wav'), 200, 8, 2);
  const media: ResolvedMedia = {
    scenes: {}, font: null, bgm: { file: bgm, durationUs: us(8) },
    narration: { s1: { file: narration, durationUs: us(1.5), kind: 'tts', replaced: false } },
  };
  const out = join(temp.path, 'duck.wav');
  await mixAudio(config, body(), timeline, media, out, never);
  const loudness = await measureLoudness(config, out);
  assert.ok(Math.abs(loudness - -16) <= 1, 'LUFS ' + loudness);
  // 語りの間（0.6〜1.6秒）と、語りが終わって十分たった後（3.0〜3.8秒）のBGM成分（200Hz）の差。
  const during = await bandLevel(config.ffmpeg, out, 200, 0.6, 1);
  const after = await bandLevel(config.ffmpeg, out, 200, 3, 0.8);
  console.log('bgm duck: during', during.toFixed(1), 'dB, after', after.toFixed(1), 'dB, loudness', loudness.toFixed(2));
  assert.ok(after - during >= 6, 'ducking ' + (after - during));
  const voice = await bandLevel(config.ffmpeg, out, 880, 0.6, 1);
  assert.ok(voice > during + 6, 'voice should dominate');

  const quiet = join(temp.path, 'quiet.wav');
  await mixAudio(config, bodyOf(body().chapters, -20), timeline, media, quiet, never);
  const quietLoudness = await measureLoudness(config, quiet);
  assert.ok(Math.abs(quietLoudness - -20) <= 1, 'LUFS ' + quietLoudness);
  console.log('loudness(target -20):', quietLoudness.toFixed(2));
});

test('mixAudio: 語りも BGM もなければ無音のWAV、BGMだけでも目標に合う、中止できる', { timeout: 120_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const empty: ResolvedMedia = { scenes: {}, narration: {}, bgm: null, font: null };
  const out = join(temp.path, 'silent.wav');
  await mixAudio(config, body(), timeline, empty, out, never);
  const info = await inspectMedia(config, out);
  assert.equal(info.audio?.rate, 48000);
  assert.equal(info.audio?.channels, 2);
  assert.ok(Math.abs(info.durationUs - us(8)) < 30_000);
  assert.deepEqual(await silenceStarts(config.ffmpeg, out), [0]); // 全体が無音（終端でのみ silence_end）
  assert.equal(await measureLoudness(config, out), -70);

  const bgm = await tone(config.ffmpeg, join(temp.path, 'bgm.wav'), 300, 8, 2);
  const only = join(temp.path, 'bgm-only.wav');
  await mixAudio(config, body(), timeline, { ...empty, bgm: { file: bgm, durationUs: us(8) } }, only, never);
  const loudness = await measureLoudness(config, only);
  assert.ok(Math.abs(loudness - -16) <= 1, 'LUFS ' + loudness);

  await assert.rejects(mixAudio(config, body(), timeline, empty, join(temp.path, 'x.wav'), AbortSignal.abort()));
});

test('muxVideo: 映像は copy、音声は AAC。音声が短くても長くても映像の長さに揃う', { timeout: 120_000 }, async (t) => {
  const temp = await temporary();
  t.after(temp.cleanup);
  const config = testConfig(temp.path);
  const video = join(temp.path, 'video.mp4');
  await run(config.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=30:d=6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video]);
  for (const seconds of [4, 10]) {
    const audio = await tone(config.ffmpeg, join(temp.path, 'a' + seconds + '.wav'), 440, seconds, 2);
    const out = join(temp.path, 'mux', 'out' + seconds + '.mp4');
    await muxVideo(config, video, audio, out, never);
    const info = await inspectMedia(config, out);
    assert.equal(info.video?.codec, 'h264');
    assert.equal(info.audio?.codec, 'aac');
    assert.equal(info.audio?.rate, 48000);
    assert.ok(Math.abs(info.durationUs - us(6)) < 100_000, seconds + ': ' + info.durationUs);
  }
});

test('captionsVtt: 場面の開始に字幕の時刻を足し、記号を安全にする', () => {
  const b = bodyOf([
    { id: 'c1', title: '点検', scenes: [scene('s1', 4, {
      captions: [
        { id: 'k2', startUs: us(2), endUs: us(3.5), text: '二つ目 --> 改行\n\n次の行' },
        { id: 'k1', startUs: us(0.5), endUs: us(1.25), text: 'ランプを<確認>&する' },
      ],
    })] },
    { id: 'c2', title: '停止', scenes: [scene('s2', 4, {
      captions: [
        { id: 'k3', startUs: us(1), endUs: us(9), text: '場面の終わりで切る' },
        { id: 'k4', startUs: us(5), endUs: us(6), text: '場面の外は出さない' },
        { id: 'k5', startUs: us(1), endUs: us(2), text: ' \n ' },
      ],
    })] },
  ]);
  const t: Timeline = {
    fps: 30, totalUs: us(3725), frames: 111750,
    chapters: [{ id: 'c1', title: '点検', startUs: 0, endUs: us(4) }, { id: 'c2', title: '停止', startUs: us(4), endUs: us(3725) }],
    scenes: [
      { sceneId: 's1', chapterId: 'c1', startUs: 0, endUs: us(4) },
      { sceneId: 's2', chapterId: 'c2', startUs: us(3661), endUs: us(3665) },
    ],
  };
  assert.equal(captionsVtt(b, t), [
    'WEBVTT', '',
    '1', '00:00:00.500 --> 00:00:01.250', 'ランプを&lt;確認&gt;&amp;する', '',
    '2', '00:00:02.000 --> 00:00:03.500', '二つ目 → 改行', '次の行', '',
    '3', '01:01:02.000 --> 01:01:05.000', '場面の終わりで切る', '',
  ].join('\n'));
  assert.equal(vttTime(0), '00:00:00.000');
  assert.equal(vttTime(us(3661.0005)), '01:01:01.001');
  assert.equal(captionsVtt(bodyOf([{ id: 'c1', title: 'a', scenes: [scene('s1', 4)] }]), timeline), 'WEBVTT\n\n');
});

test('chapterEntries: 章の開始・終了と、出典の知識を重複なく並べる', () => {
  const source = (itemId: string | null) => ({ source: { itemId, claimIndex: itemId ? 0 : null } });
  const b = bodyOf([
    { id: 'c1', title: '点検', scenes: [scene('s1', 4, source('i1')), scene('s2', 4, source('i2')), scene('s3', 4, source('i1')), scene('s4', 4, source(null))] },
    { id: 'c2', title: '手書き', scenes: [scene('s5', 4, source(null))] },
  ]);
  const t: Timeline = { ...timeline, totalUs: us(20), chapters: [
    { id: 'c1', title: '点検', startUs: 0, endUs: us(16) }, { id: 'c2', title: '手書き', startUs: us(16), endUs: us(20) },
  ] };
  assert.deepEqual(chapterEntries(b, t), [
    { chapterId: 'c1', title: '点検', startUs: 0, endUs: us(16), itemIds: ['i1', 'i2'] },
    { chapterId: 'c2', title: '手書き', startUs: us(16), endUs: us(20), itemIds: [] },
  ]);
});
