import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat, mkdir, rm, rename } from 'node:fs/promises';
import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { basename, extname, join, resolve, sep } from 'node:path';
import { Problem, type Config } from './config.js';
import type { MediaInfo } from './contracts.js';
import { KEYFRAME_METRICS } from './keyframe-tuning.js';
import { run } from './process.js';

const demuxers: Readonly<Record<string, string>> = {
  '.mp4': 'mov', '.mov': 'mov', '.mkv': 'matroska', '.webm': 'matroska',
  '.wav': 'wav', '.mp3': 'mp3', '.m4a': 'mov', '.flac': 'flac', '.ogg': 'ogg', '.opus': 'ogg',
};

export function assetDir(config: Config, id: string) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw new Problem(400, '素材IDが不正です。');
  return join(config.dataDir, 'media', id);
}

export function containedPath(directory: string, path: string) {
  const target = resolve(directory, path);
  if (!target.startsWith(resolve(directory) + sep)) throw new Problem(400, 'ファイル参照が不正です。');
  return target;
}

export function inputArgs(path: string): string[] {
  const format = demuxers[extname(path).toLowerCase()];
  if (!format) throw new Problem(415, '対応していないメディア形式です。');
  return ['-protocol_whitelist', 'file,pipe', '-f', format, '-i', path];
}

export const ffmpegBase = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-max_alloc', '268435456', '-y'];

export function ticksToUs(tick: string | number | bigint, timeBase: string): number {
  const [num, den] = timeBase.split('/');
  if (!/^-?\d+$/.test(String(tick)) || !/^\d+$/.test(num) || !/^[1-9]\d*$/.test(den || '')) {
    throw new Problem(422, '原本のタイムベースを読み取れません。');
  }
  const numerator = BigInt(tick) * BigInt(num) * 1_000_000n;
  const denominator = BigInt(den);
  const half = denominator / 2n;
  const value = Number((numerator < 0n ? numerator - half : numerator + half) / denominator);
  if (!Number.isSafeInteger(value)) throw new Problem(422, '原本の時刻を安全に表現できません。');
  return value;
}
const us = (seconds: unknown): number | null => {
  const value = Number(seconds);
  return seconds != null && Number.isFinite(value) && Number.isSafeInteger(Math.round(value * 1e6))
    ? Math.round(value * 1e6) : null;
};
export const seconds = (micros: number) => (micros / 1e6).toFixed(6);

type ProbeStream = {
  index: number;
  codec_type: string;
  codec_name?: string;
  width?: number;
  height?: number;
  start_pts?: string;
  start_time?: string;
  duration?: string;
  time_base?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  sample_rate?: string;
  channels?: number;
  disposition?: { attached_pic?: number; default?: number };
  side_data_list?: { rotation?: number }[];
};
type ProbeResult = {
  streams: ProbeStream[];
  format: { format_name: string; duration?: string; start_time?: string };
};
const streamStart = (s: ProbeStream, fallback: number) => s.start_pts && s.start_pts !== 'N/A' && s.time_base
  ? ticksToUs(s.start_pts, s.time_base) : us(s.start_time) ?? fallback;

export async function inspectMedia(config: Config, path: string, signal?: AbortSignal): Promise<MediaInfo> {
  const { stdout } = await run(config.ffprobe, [
    '-v', 'error', '-max_alloc', '268435456', ...inputArgs(path), '-show_streams', '-show_format', '-of', 'json',
  ], { signal, timeoutMs: 30_000, outputLimit: 2_000_000 });
  const data = JSON.parse(stdout.toString().replace(/("start_pts"\s*:\s*)(-?\d+)/g, '$1"$2"')) as ProbeResult;
  const select = (kind: string) => data.streams.filter((s) => s.codec_type === kind && !s.disposition?.attached_pic)
    .sort((a, b) => (b.disposition?.default || 0) - (a.disposition?.default || 0))[0];
  const v = select('video');
  const a = select('audio');
  if (!v && !a) throw new Problem(415, '再生できる映像・音声がありません。');
  const formatStart = us(data.format.start_time) ?? 0;
  const originUs = Math.min(...[v, a].filter((s) => s != null).map((s) => streamStart(s, formatStart)));
  const streamEnd = Math.max(0, ...[v, a].filter((s) => s?.duration && us(s.duration) != null)
    .map((s) => streamStart(s!, formatStart) - originUs + us(s!.duration)!));
  const formatDuration = us(data.format.duration) ?? 0;
  // Matroska reports the end timestamp for a file whose timestamps start above zero.
  const containerDuration = data.format.format_name.split(',').includes('matroska')
    ? formatDuration - Math.max(0, originUs) : formatDuration;
  const durationUs = Math.max(streamEnd, containerDuration);
  if (durationUs <= 0) throw new Problem(422, 'メディアの長さを確認できません。');
  if (durationUs > config.maxDurationUs) throw new Problem(413, '再生時間が上限を超えています。');
  if (v && (!v.width || !v.height || v.width * v.height > 20_000_000)) {
    throw new Problem(413, '映像の解像度が上限を超えているか、取得できません。');
  }
  return {
    originUs, durationUs, format: data.format.format_name,
    video: v ? {
      index: v.index, startUs: streamStart(v, formatStart), timeBase: v.time_base || '1/1000000',
      width: v.width!, height: v.height!, codec: v.codec_name || 'unknown',
      frameRate: v.avg_frame_rate || v.r_frame_rate || '0/0',
      vfr: v.avg_frame_rate && v.r_frame_rate && !['0/0', '0/1'].includes(v.avg_frame_rate)
        ? (v.avg_frame_rate !== v.r_frame_rate ? true : null) : null,
      rotation: v.side_data_list?.find((s) => s.rotation != null)?.rotation || 0,
    } : null,
    audio: a ? {
      index: a.index, startUs: streamStart(a, formatStart), timeBase: a.time_base || '1/1000000',
      rate: Number(a.sample_rate) || 0, channels: a.channels || 0, codec: a.codec_name || 'unknown',
    } : null,
  };
}

export async function ingest(
  config: Config, id: string, proposedName: string, stream: Readable,
  truncated: () => boolean = () => false, signal?: AbortSignal,
) {
  const name = basename(proposedName.replaceAll('\\', '/')).slice(0, 250);
  const extension = extname(name).toLowerCase();
  if (!demuxers[extension]) throw new Problem(415, 'MP4、MOV、WebM、MKVまたは対応する音声ファイルを選んでください。');
  const directory = assetDir(config, id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const relative = 'original' + extension;
  const temp = join(directory, 'uploading' + extension);
  const hash = createHash('sha256');
  let size = 0;
  try {
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > config.maxUploadBytes) return callback(new Problem(413, 'ファイル容量が上限を超えています。'));
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(stream, meter, createWriteStream(temp, { flags: 'wx', mode: 0o600 }), { signal });
    if (truncated()) throw new Problem(413, 'ファイル容量が上限を超えています。');
    if (size === 0) throw new Problem(422, '空のファイルは取り込めません。');
    const info = await inspectMedia(config, temp, signal);
    await run(config.ffmpeg, [
      ...ffmpegBase, '-xerror', ...inputArgs(temp),
      ...[info.video, info.audio].filter((track) => track !== null).flatMap((track) => ['-map', '0:' + track.index]),
      '-t', '1', '-f', 'null', '-',
    ], { signal, timeoutMs: 30_000 });
    await rename(temp, join(directory, relative));
    return { name, path: relative, size, sha256: hash.digest('hex'), info };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

export type PreparedMedia = {
  playback: string;
  audio: string | null;
  playbackOffsetUs: number;
};

export async function prepareMedia(
  config: Config, original: string, info: MediaInfo, directory: string, prefix: string, signal?: AbortSignal,
): Promise<PreparedMedia> {
  const audio = info.audio ? prefix + '-source.wav' : null;
  const shifted = 'PTS-(' + seconds(info.originUs) + ')/TB';
  if (audio && info.audio) {
    await run(config.ffmpeg, [
      ...ffmpegBase, '-copyts', ...inputArgs(original), '-map', '0:' + info.audio.index,
      '-af', 'asetpts=' + shifted + ',aresample=16000:async=1:first_pts=0,apad=whole_dur=' + seconds(info.durationUs),
      '-t', seconds(info.durationUs), '-vn', '-ac', '1',
      '-ar', '16000', '-c:a', 'pcm_s16le', join(directory, audio),
    ], { signal });
  }
  if (!info.video) return { playback: audio!, audio, playbackOffsetUs: 0 };
  const playback = prefix + '-review.mp4';
  await run(config.ffmpeg, [
    ...ffmpegBase, '-copyts', ...inputArgs(original), '-map', '0:' + info.video.index,
    ...(info.audio ? ['-map', '0:' + info.audio.index, '-af',
      'asetpts=' + shifted + ',aresample=async=1:first_pts=0', '-c:a', 'aac'] : ['-an']),
    '-vf', 'setpts=' + shifted + ',scale=min(1280\\,iw):min(720\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2',
    '-fps_mode:v', 'passthrough', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-threads', '3',
    '-pix_fmt', 'yuv420p', '-avoid_negative_ts', 'disabled', '-movflags', '+faststart',
    join(directory, playback),
  ], { signal });
  const proxy = await inspectMedia(config, join(directory, playback), signal);
  const playbackOffsetUs = info.video.startUs - info.originUs - (proxy.video?.startUs ?? proxy.originUs);
  return { playback, audio, playbackOffsetUs };
}

export type FrameSample = {
  pts: string;
  timeBase: string;
  timeUs: number;
  quality: number;
  change: number;
  fingerprint?: string;
  /** 全画素の平均差分（0〜1）。直前のサンプルがなければ 0。sampleFrames は必ず埋める（手組みの値では省ける）。 */
  global?: number;
  /** 4×6の24区画のうち最大の平均差分（0〜1）。直前のサンプルがなければ 0。 */
  tileMax?: number;
  /** 9×8のブロック平均から作る64ビットの知覚ハッシュ（16進16文字）。 */
  dhash?: string;
  /** 文字の多さ（0〜1）。区画ごとの水平エッジ密度の上位値。 */
  textness?: number;
  /** 96×54のグレースケール画素（重複除去の直接差分用）。1時間・2fpsで約37MBをジョブ中だけ保持する。 */
  pixels?: Uint8Array;
};

type FrameMetrics = Required<Omit<FrameSample, 'pts' | 'timeBase' | 'timeUs'>>;

/** 9×8ブロックの平均輝度から、隣り合うブロックの大小で64ビットのハッシュを作る。 */
function differenceHash(frame: Uint8Array, width: number, height: number): string {
  const means: number[][] = [];
  for (let row = 0; row < KEYFRAME_METRICS.dhashRows; row++) {
    const y0 = Math.floor(row * height / KEYFRAME_METRICS.dhashRows);
    const y1 = Math.floor((row + 1) * height / KEYFRAME_METRICS.dhashRows);
    const line: number[] = [];
    for (let col = 0; col < KEYFRAME_METRICS.dhashColumns; col++) {
      const x0 = Math.floor(col * width / KEYFRAME_METRICS.dhashColumns);
      const x1 = Math.floor((col + 1) * width / KEYFRAME_METRICS.dhashColumns);
      let sum = 0;
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) sum += frame[y * width + x];
      line.push(sum / ((x1 - x0) * (y1 - y0)));
    }
    means.push(line);
  }
  let bits = 0n;
  for (let row = 0; row < KEYFRAME_METRICS.dhashRows; row++) {
    for (let col = 0; col < KEYFRAME_METRICS.dhashColumns - 1; col++) {
      bits = bits << 1n | (means[row][col] > means[row][col + 1] ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, '0');
}

export async function sampleFrames(
  config: Config, original: string, info: MediaInfo, signal?: AbortSignal, stepSeconds = 0.5,
): Promise<FrameSample[]> {
  const video = info.video;
  if (!video) return [];
  const width = 96;
  const height = 54;
  const frameSize = width * height;
  const metrics: FrameMetrics[] = [];
  const stamps: { pts: string; timeBase: string }[] = [];
  let pending = Buffer.alloc(0);
  let previous: Buffer | undefined;
  let lineBuffer = '';
  let timeBase = video.timeBase;
  const mode = "select='isnan(prev_selected_t)+gte(t-prev_selected_t," + stepSeconds + ")'";
  await run(config.ffmpeg, [
    '-nostdin', '-hide_banner', '-loglevel', 'info', '-max_alloc', '268435456', '-copyts', ...inputArgs(original),
    '-map', '0:' + video.index, '-an', '-vf', mode + ',scale=96:54,format=gray,showinfo',
    '-fps_mode:v', 'passthrough', '-c:v', 'rawvideo', '-threads', '1', '-f', 'rawvideo', 'pipe:1',
  ], {
    signal,
    onStderr(chunk) {
      const lines = (lineBuffer + chunk).split(/[\r\n]/);
      lineBuffer = lines.pop() || '';
      for (const line of lines) {
        if (!line.includes('showinfo')) continue;
        const base = line.match(/config in time_base: (\d+\/\d+)/);
        if (base) timeBase = base[1];
        const pts = line.match(/\bn:\s*\d+\s+pts:\s*(-?\d+)/);
        if (pts) stamps.push({ pts: pts[1], timeBase });
      }
    },
    onStdout(chunk) {
      pending = Buffer.concat([pending, chunk]);
      let offset = 0;
      while (offset + frameSize <= pending.length) {
        const frame = pending.subarray(offset, offset + frameSize);
        let edges = 0;
        let visible = 0;
        let global = 0;
        const tiles = Array<number>(24).fill(0);
        const strong = Array<number>(24).fill(0);
        for (let y = 0; y < height; y++) {
          for (let x = 0; x < width; x++) {
            const i = y * width + x;
            const luma = frame[i];
            if (luma > 14 && luma < 242) visible++;
            if (x > 0) {
              const edge = Math.abs(luma - frame[i - 1]);
              edges += edge;
              if (edge >= KEYFRAME_METRICS.textEdgeLuma) strong[Math.floor(y / 9) * 4 + Math.floor(x / 24)]++;
            }
            if (previous) {
              const delta = Math.abs(luma - previous[i]);
              tiles[Math.floor(y / 9) * 4 + Math.floor(x / 24)] += delta;
              global += delta;
            }
          }
        }
        const quality = Math.min(1, edges / frameSize / 26) * 0.7 + visible / frameSize * 0.3;
        const change = Math.max(0, Math.max(...tiles) / (24 * 9) / 255 - global / frameSize / 255 * 0.65);
        const copy = Buffer.from(frame);
        const densities = strong.map((count) => count / (24 * 9)).sort((a, b) => b - a);
        const textness = Math.min(1, densities.slice(0, KEYFRAME_METRICS.textTopTiles).reduce((a, b) => a + b, 0)
          / KEYFRAME_METRICS.textTopTiles / KEYFRAME_METRICS.textDensitySaturation);
        metrics.push({
          quality, change, fingerprint: createHash('sha256').update(frame).digest('hex').slice(0, 16),
          global: global / frameSize / 255, tileMax: Math.max(...tiles) / (24 * 9) / 255,
          dhash: differenceHash(frame, width, height), textness, pixels: copy,
        });
        previous = copy;
        offset += frameSize;
      }
      pending = pending.subarray(offset);
    },
  });
  if (metrics.length !== stamps.length) throw new Problem(422, '抽出フレームと原本PTSの件数が一致しません。');
  return stamps.map((stamp, i) => ({
    ...stamp, timeUs: ticksToUs(stamp.pts, stamp.timeBase) - info.originUs, ...metrics[i],
  })).filter((frame) => frame.timeUs >= 0 && frame.timeUs <= info.durationUs);
}

export async function extractFrames(
  config: Config, original: string, info: MediaInfo, frames: FrameSample[],
  destPattern: string, signal?: AbortSignal, seekUs = 0,
) {
  if (!info.video || !frames.length) return;
  const stamps = frames.map((frame) => BigInt(frame.pts));
  if (stamps.some((stamp) => !Number.isSafeInteger(Number(stamp)))) {
    // FFmpeg expressions use doubles. Use trim's integer options for higher raw PTS values.
    for (const [i, stamp] of stamps.entries()) {
      const path = destPattern.replace('%04d', String(i).padStart(4, '0'));
      await extractIntegerFrame(config, original, info.video.index, String(stamp), path, signal);
    }
    return;
  }
  // A flat sum of hundreds of eq() nodes reaches FFmpeg's parser depth limit.
  const sorted = stamps.slice().sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const select = (from: number, to: number): string => {
    if (from === to) return 'eq(pts\\,' + sorted[from] + ')';
    const middle = Math.floor((from + to) / 2);
    return 'if(lte(pts\\,' + sorted[middle] + ')\\,' + select(from, middle) + '\\,' + select(middle + 1, to) + ')';
  };
  await run(config.ffmpeg, [
    ...ffmpegBase, '-copyts', ...(seekUs > 0 ? ['-ss', seconds(seekUs)] : []), ...inputArgs(original), '-map', '0:' + info.video.index,
    '-vf', 'select=' + select(0, sorted.length - 1), '-an', '-frames:v', String(frames.length), '-fps_mode:v', 'passthrough',
    '-c:v', 'png', '-threads', '2', '-start_number', '0', destPattern,
  ], { signal });
}

export async function frameAt(
  config: Config, original: string, info: MediaInfo, atUs: number, destination: string, signal?: AbortSignal,
) {
  const frame = await framePosition(config, original, info, atUs, 'current', signal);
  await extractIntegerFrame(config, original, info.video!.index, frame.pts, destination, signal);
  await stat(destination);
  return frame;
}

function extractIntegerFrame(config: Config, original: string, stream: number, pts: string, destination: string, signal?: AbortSignal) {
  const endPts = String(BigInt(pts) + 1n);
  return run(config.ffmpeg, [
    ...ffmpegBase, '-copyts', ...inputArgs(original),
    '-map', '0:' + stream, '-vf', 'trim=start_pts=' + pts + ':end_pts=' + endPts,
    '-frames:v', '1', '-an', '-c:v', 'png', '-threads', '2', '-update', '1', destination,
  ], { signal });
}

export async function framePosition(config: Config, original: string, info: MediaInfo, atUs: number,
  direction: 'previous' | 'current' | 'next', signal?: AbortSignal) {
  const video = info.video;
  if (!video) throw new Problem(422, '映像トラックがありません。');
  const anchor = Math.max(video.startUs, Math.min(atUs, info.durationUs) + info.originUs);
  const { timeBase } = video;
  for (const radius of [1_500_000, 12_000_000]) {
    const from = Math.max(video.startUs, anchor - radius);
    const end = anchor + radius;
    const { stdout } = await run(config.ffprobe, [
      '-v', 'error', '-max_alloc', '268435456', '-select_streams', String(video.index),
      '-read_intervals', seconds(from) + '%' + seconds(end),
      ...inputArgs(original), '-show_frames', '-show_entries', 'frame=pts', '-of', 'json',
    ], { signal, timeoutMs: 30_000, outputLimit: 12_000_000 });
    const data = JSON.parse(stdout.toString().replace(/("pts"\s*:\s*)(-?\d+)/g, '$1"$2"')) as { frames: { pts?: string }[] };
    const frames = data.frames.flatMap(({ pts }) => pts === undefined ? [] : [{ pts, timeBase,
      startUs: ticksToUs(pts, timeBase) - info.originUs }]).sort((a, b) => a.startUs - b.startUs);
    const target = anchor - info.originUs;
    const recent = frames.findLast((frame) => frame.startUs <= target + 2);
    const next = frames.find((frame) => frame.startUs > target + 2);
    const previous = frames.findLast((frame) => frame.startUs < target - 2);
    if (direction === 'current' && (recent || next)) return (recent || next)!;
    if (direction === 'next' && next) return next;
    if (direction === 'previous' && previous) return previous;
    if (frames.length && (radius > 1_500_000 || target === video.startUs - info.originUs && direction === 'previous')) {
      return (recent || next)!;
    }
  }
  throw new Problem(422, '指定付近に提示時刻を確認できるフレームがありません。');
}

export async function cutClip(
  config: Config, source: string, startUs: number, endUs: number, destination: string, audioOnly: boolean,
  signal?: AbortSignal,
) {
  if (endUs <= startUs) throw new Problem(400, '終了時刻は開始時刻より後にしてください。');
  await run(config.ffmpeg, [
    ...ffmpegBase, ...inputArgs(source), '-ss', seconds(startUs), '-t', seconds(endUs - startUs),
    ...(audioOnly ? ['-vn', '-c:a', 'pcm_s16le'] : [
      '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart',
    ]),
    destination,
  ], { signal });
  if ((await stat(destination)).size === 0) throw new Problem(422, '切り出した区間にメディアがありません。');
}

export async function waveform(path: string, bars = 640): Promise<number[]> {
  const length = (await stat(path)).size;
  const levels = Array<number>(bars).fill(0);
  let samples = 0;
  let rest = Buffer.alloc(0);
  let dataStarted = false;
  for await (const chunk of createReadStream(path)) {
    rest = Buffer.concat([rest, chunk]);
    if (!dataStarted) {
      const header = rest.indexOf(Buffer.from('data'), 12);
      if (header < 0 || rest.length < header + 8) {
        if (rest.length > 8192) throw new Problem(422, '音声の波形を読み取れません。');
        continue;
      }
      rest = rest.subarray(header + 8);
      dataStarted = true;
    }
    let i = 0;
    for (; i + 1 < rest.length; i += 2) {
      const bin = Math.min(bars - 1, Math.floor(samples++ * 2 * bars / Math.max(1, length - 44)));
      levels[bin] = Math.max(levels[bin], Math.abs(rest.readInt16LE(i)) / 32768);
    }
    rest = rest.subarray(i);
  }
  return levels.map((p) => Math.round(p * 1000) / 1000);
}

export async function cutOriginalAudio(config: Config, original: string, info: MediaInfo,
  startUs: number, endUs: number, destination: string, signal?: AbortSignal) {
  if (!info.audio || endUs <= startUs || endUs <= info.audio.startUs - info.originUs) {
    throw new Problem(422, '指定した区間に原音がありません。');
  }
  const first = seconds(startUs + info.originUs);
  const last = seconds(endUs + info.originUs);
  await run(config.ffmpeg, [
    ...ffmpegBase, '-copyts', ...inputArgs(original), '-map', '0:' + info.audio.index,
    '-af', 'atrim=start=' + first + ':end=' + last + ',asetpts=PTS-STARTPTS', '-vn', '-c:a', 'pcm_s16le', destination,
  ], { signal });
  if ((await stat(destination)).size <= 80) throw new Problem(422, '指定した区間に原音がありません。');
}
