/** 音声のミックス（ダッキング・ラウドネス）、映像との結合、字幕とチャプター。担当: media */
import { randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Problem, type Config } from '../config.js';
import { ffmpegBase, inputArgs, seconds } from '../media.js';
import { run } from '../process.js';
import type { PresentationBody, ResolvedMedia, Scene, Timeline } from './contracts.js';

/** 場面の先頭から語りが始まるまでの間。 */
export const narrationLeadUs = 300_000;
const sampleRate = 48_000;
const infoBase = ['-nostdin', '-hide_banner', '-nostats', '-loglevel', 'info', '-max_alloc', '268435456', '-y'];
const stereo = 'aformat=sample_fmts=fltp:channel_layouts=stereo';

const sceneIndex = (body: PresentationBody) => new Map(body.chapters.flatMap((c) => c.scenes).map((s) => [s.id, s] as const));

async function silentWav(config: Config, totalUs: number, outWav: string, signal: AbortSignal) {
  await run(config.ffmpeg, [
    ...ffmpegBase, '-f', 'lavfi', '-i', 'anullsrc=r=' + sampleRate + ':cl=stereo', '-t', seconds(totalUs),
    '-c:a', 'pcm_s16le', outWav,
  ], { signal });
}

type Measurement = { input_i: string; input_tp: string; input_lra: string; input_thresh: string; target_offset: string };

/** loudnorm の測定値（JSON）を取る。信号がなければ null。 */
async function measureWith(config: Config, inputArguments: string[], signal?: AbortSignal): Promise<Measurement | null> {
  const { stderr } = await run(config.ffmpeg, [
    ...infoBase, ...inputArguments, '-vn', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-',
  ], { signal });
  const start = stderr.lastIndexOf('{');
  const end = stderr.lastIndexOf('}');
  if (start < 0 || end < start) throw new Problem(422, 'ラウドネスの測定結果を読み取れません。');
  let data: Measurement;
  try { data = JSON.parse(stderr.slice(start, end + 1)) as Measurement; } catch {
    throw new Problem(422, 'ラウドネスの測定結果を読み取れません。');
  }
  return Number.isFinite(Number(data.input_i)) ? data : null;
}

/** 語り・BGMを並べて混ぜ、統合ラウドネスを settings.loudness に合わせた WAV（48kHz stereo）を書く。 */
export async function mixAudio(config: Config, body: PresentationBody, timeline: Timeline, media: ResolvedMedia, outWav: string,
  signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  await mkdir(dirname(outWav), { recursive: true });
  const total = Math.max(1, timeline.totalUs);
  const placed = timeline.scenes.flatMap((scene) => {
    const narration = media.narration[scene.sceneId];
    if (!narration) return [];
    const startUs = scene.startUs + narrationLeadUs;
    const lengthUs = Math.min(narration.durationUs, scene.endUs - startUs, total - startUs);
    return lengthUs > 0 ? [{ file: narration.file, startUs, lengthUs, cut: lengthUs < narration.durationUs - 1000 }] : [];
  });
  const bgm = media.bgm;
  if (!placed.length && !bgm) return await silentWav(config, total, outWav, signal);

  const loudness = body.settings.loudness;
  const inputs: string[] = ['-f', 'lavfi', '-t', seconds(total), '-i', 'anullsrc=r=' + sampleRate + ':cl=stereo'];
  const chains: string[] = [];
  const labels = ['[0:a]'];
  for (const [i, item] of placed.entries()) {
    inputs.push(...inputArgs(item.file));
    const delay = Math.round(item.startUs * sampleRate / 1e6) + 'S';
    // 場面の尺を超える部分は切り、切り口は短いフェードで落とす。
    chains.push('[' + (i + 1) + ':a]aresample=' + sampleRate + ',' + stereo + ',atrim=end=' + seconds(item.lengthUs) + ',asetpts=PTS-STARTPTS'
      + (item.cut ? ',afade=t=out:st=' + seconds(Math.max(0, item.lengthUs - 40_000)) + ':d=0.04' : '')
      + ',adelay=' + delay + ':all=1[n' + i + ']');
    labels.push('[n' + i + ']');
  }
  chains.push(labels.join('') + 'amix=inputs=' + labels.length + ':normalize=0:duration=first:dropout_transition=0,'
    + 'aresample=' + sampleRate + ',' + stereo + (bgm ? ',asplit=2[voice][side]' : '[mix]'));
  if (bgm) {
    inputs.push(...inputArgs(bgm.file));
    const b = placed.length + 1;
    // 基準は控えめ（約-17dB）。語りがある間は約-12dB下げる。
    chains.push('[' + b + ':a]aresample=' + sampleRate + ',' + stereo + ',atrim=end=' + seconds(total)
      + ',asetpts=PTS-STARTPTS,volume=0.14,apad=whole_dur=' + seconds(total) + '[bgm]');
    chains.push('[bgm][side]sidechaincompress=threshold=0.02:ratio=6:attack=40:release=500:makeup=1[duck]');
    chains.push('[voice][duck]amix=inputs=2:normalize=0:duration=first:dropout_transition=0[mix]');
  }

  const temp = outWav + '.' + randomUUID() + '.mix.wav';
  try {
    await run(config.ffmpeg, [
      ...ffmpegBase, ...inputs, '-filter_complex', chains.join(';'), '-map', '[mix]', '-t', seconds(total),
      '-c:a', 'pcm_f32le', temp,
    ], { signal });
    const m = await measureWith(config, inputArgs(temp), signal);
    if (!m) return await silentWav(config, total, outWav, signal);
    const norm = 'loudnorm=I=' + loudness + ':TP=-1.5:LRA=11:measured_I=' + m.input_i + ':measured_LRA=' + m.input_lra
      + ':measured_TP=' + m.input_tp + ':measured_thresh=' + m.input_thresh + ':offset=' + m.target_offset + ':linear=true';
    await run(config.ffmpeg, [
      ...ffmpegBase, ...inputArgs(temp), '-af', norm + ',aresample=' + sampleRate + ',' + stereo
        + ',apad=whole_dur=' + seconds(total), '-t', seconds(total), '-ar', String(sampleRate), '-ac', '2', '-c:a', 'pcm_s16le', outWav,
    ], { signal });
  } finally { await rm(temp, { force: true }); }
}

/** 無音のMP4と WAV を結合した MP4（H.264 + AAC、faststart）を書く。 */
export async function muxVideo(config: Config, videoPath: string, audioPath: string, outPath: string,
  signal: AbortSignal): Promise<void> {
  await mkdir(dirname(outPath), { recursive: true });
  // apad で音声を映像より長くし、-shortest で映像の長さに揃える。
  await run(config.ffmpeg, [
    ...ffmpegBase, ...inputArgs(videoPath), ...inputArgs(audioPath),
    '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'copy', '-af', 'apad', '-c:a', 'aac', '-b:a', '192k', '-ar', String(sampleRate),
    '-shortest', '-movflags', '+faststart', outPath,
  ], { signal });
}

/** 統合ラウドネス（LUFS）を測る。 */
export async function measureLoudness(config: Config, path: string, signal?: AbortSignal): Promise<number> {
  const { stderr } = await run(config.ffmpeg, [
    ...infoBase, ...inputArgs(path), '-vn', '-af', 'ebur128=framelog=quiet', '-f', 'null', '-',
  ], { signal });
  const found = /Integrated loudness:\s*I:\s*(-?[\d.]+|-inf)\s*LUFS/.exec(stderr);
  if (!found) throw new Problem(422, 'ラウドネスの測定結果を読み取れません。');
  const value = Number(found[1]);
  return Number.isFinite(value) ? value : -70;
}

const pad = (value: number, width: number) => String(value).padStart(width, '0');
/** HH:MM:SS.mmm */
export function vttTime(us: number): string {
  const ms = Math.max(0, Math.round(us / 1000));
  return pad(Math.floor(ms / 3_600_000), 2) + ':' + pad(Math.floor(ms / 60_000) % 60, 2) + ':'
    + pad(Math.floor(ms / 1000) % 60, 2) + '.' + pad(ms % 1000, 3);
}

/** 字幕の文を、cue の構文を壊さない形にする（'-->'、空行、タグの開始）。 */
export function vttText(text: string): string {
  return text.replace(/\r\n?/g, '\n').split('\n').map((line) => line
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/-->/g, '→')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').trim()).filter(Boolean).join('\n');
}

/** 字幕（WebVTT）。時刻は動画の先頭から。 */
export function captionsVtt(body: PresentationBody, timeline: Timeline): string {
  const scenes = sceneIndex(body);
  const cues: string[] = [];
  for (const placement of timeline.scenes) {
    const scene = scenes.get(placement.sceneId);
    if (!scene) continue;
    for (const caption of scene.captions.toSorted((a, b) => a.startUs - b.startUs)) {
      const startUs = placement.startUs + caption.startUs;
      const endUs = Math.min(placement.endUs, placement.startUs + caption.endUs);
      const text = vttText(caption.text);
      if (endUs <= startUs || !text) continue;
      cues.push((cues.length + 1) + '\n' + vttTime(startUs) + ' --> ' + vttTime(endUs) + '\n' + text);
    }
  }
  return 'WEBVTT\n\n' + cues.join('\n\n') + (cues.length ? '\n' : '');
}

export type ChapterEntry = { chapterId: string; title: string; startUs: number; endUs: number; itemIds: string[] };
export function chapterEntries(body: PresentationBody, timeline: Timeline): ChapterEntry[] {
  const chapters = new Map(body.chapters.map((c) => [c.id, c] as const));
  return timeline.chapters.map((entry) => {
    const scenes: Scene[] = chapters.get(entry.id)?.scenes ?? [];
    const itemIds = [...new Set(scenes.flatMap((s) => s.source.itemId ? [s.source.itemId] : []))];
    return { chapterId: entry.id, title: entry.title, startUs: entry.startUs, endUs: entry.endUs, itemIds };
  });
}
