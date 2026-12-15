/** 出力の検査（ffprobe、代表フレームのOCRによる秘密情報の検出）。担当: render */
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Problem, type Config } from '../config.js';
import { ffmpegBase, inputArgs, seconds } from '../media.js';
import { run } from '../process.js';
import { localModel } from '../providers.js';
import type { Redactor } from '../redact.js';
import type { ProbeResult, Timeline } from './contracts.js';

type Stream = {
  codec_type?: string; codec_name?: string; width?: number; height?: number; r_frame_rate?: string; avg_frame_rate?: string; duration?: string;
};

const microseconds = (value: unknown): number | null => {
  const number = Number(value);
  return value != null && value !== 'N/A' && Number.isFinite(number) && number >= 0 ? Math.round(number * 1e6) : null;
};

/** 出力した動画を ffprobe で調べる。映像がなければ Problem(422)。 */
export async function probeOutput(config: Config, path: string): Promise<ProbeResult> {
  const { stdout } = await run(config.ffprobe, [
    '-v', 'error', '-max_alloc', '268435456', '-protocol_whitelist', 'file', '-show_streams', '-show_format', '-of', 'json', path,
  ], { timeoutMs: 60_000 });
  let parsed: { streams?: Stream[]; format?: { duration?: string } };
  try { parsed = JSON.parse(stdout.toString('utf8')); } catch { throw new Problem(422, '出力した動画を読み取れません。'); }
  const streams = parsed.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === 'video');
  if (!video?.width || !video.height) throw new Problem(422, '出力した動画に映像がありません。');
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  const rate = video.r_frame_rate && video.r_frame_rate !== '0/0' ? video.r_frame_rate : video.avg_frame_rate || '0/1';
  const durationUs = microseconds(parsed.format?.duration) ?? microseconds(video.duration);
  if (durationUs == null) throw new Problem(422, '出力した動画の長さを読み取れません。');
  return {
    width: video.width, height: video.height, fps: rate, durationUs,
    hasAudio: Boolean(audio), audioCodec: audio?.codec_name ?? null, videoCodec: video.codec_name ?? null,
  };
}

type OcrLine = { text?: unknown };
type SamplingTimeline = { totalUs: number; scenes: readonly { startUs: number; endUs: number }[] };
/** 秘密情報の検査でフレームを見る間隔。場面の中央に加え、クリップの途中に映る値も拾うため一定間隔でも見る。 */
export const ocrIntervalUs = 2_000_000;

/** 検査するフレームの時刻（場面の中央と、一定間隔）。昇順・重複なし。 */
export function sampleTimes(timeline: SamplingTimeline, intervalUs = ocrIntervalUs): number[] {
  const times = new Set<number>(timeline.scenes.map((scene) => Math.floor((scene.startUs + scene.endUs) / 2)));
  for (let at = Math.floor(intervalUs / 2); at < timeline.totalUs; at += intervalUs) times.add(at);
  return [...times].filter((at) => at < timeline.totalUs).sort((a, b) => a - b);
}
const batchSize = 16;

/**
 * 場面ごとの代表フレーム（場面の中央の時刻）をOCRし、登録済みの秘密情報の名前（重複なし）を返す。
 * OCRモデルの設定がなければ null。代表フレームの画像は workDir に書き、終わったら消す。
 */
export async function ocrSecretScan(config: Config, videoPath: string, timeline: SamplingTimeline, redactor: Redactor, workDir: string,
  signal: AbortSignal): Promise<string[] | null> {
  if (!config.python || !config.ocrModel) return null;
  await mkdir(workDir, { recursive: true });
  const frames = sampleTimes(timeline).map((at, index) => ({ at, path: join(workDir, `ocr-frame-${index}.png`) }));
  const found = new Set<string>();
  try {
    for (const frame of frames) {
      signal.throwIfAborted();
      await run(config.ffmpeg, [
        ...ffmpegBase, '-ss', seconds(frame.at), ...inputArgs(videoPath), '-frames:v', '1', '-an', frame.path,
      ], { signal, timeoutMs: 60_000 });
    }
    for (let from = 0; from < frames.length; from += batchSize) {
      const paths = frames.slice(from, from + batchSize).map((frame) => frame.path);
      const result = await localModel(config, 'ocr-lines', config.ocrModel, { paths }, signal);
      if (!Array.isArray(result) || result.length !== paths.length) throw new Problem(502, '代表フレームのOCRの結果が不正です。');
      for (const lines of result as unknown[]) {
        const texts = (Array.isArray(lines) ? lines as OcrLine[] : []).flatMap((line) => typeof line?.text === 'string' ? [line.text] : []);
        // 行をまたいで折り返された値も拾えるよう、改行で区切った形と連結した形の両方で照合する。
        for (const name of [...redactor.contains(texts.join('\n')), ...redactor.contains(texts.join(''))]) found.add(name);
      }
    }
  } finally {
    await Promise.all(frames.map((frame) => rm(frame.path, { force: true })));
  }
  return [...found];
}

/**
 * 代表フレーム（場面の中央）を画像モデルで見て、非熟練者にとっての読みにくさ（文字のはみ出し・小さすぎる文字・重なり・画面外）を
 * 警告として返す。公開の可否には使わない。画像モデル（KI_VISION_MODEL）がなければ null。
 */
export async function visionReview(config: Config, videoPath: string, timeline: Timeline, workDir: string,
  signal: AbortSignal): Promise<{ sceneId: string; message: string }[] | null> {
  if (!config.python || !config.visionModel) return null;
  await mkdir(workDir, { recursive: true });
  const frames = timeline.scenes.map((scene, index) => ({
    sceneId: scene.sceneId, at: Math.floor((scene.startUs + scene.endUs) / 2), path: join(workDir, `vision-frame-${index}.png`),
  }));
  const query = 'この画像は、専門知識のない人に向けた解説動画の1コマです。文字のはみ出し、小さすぎて読みにくい文字、'
    + '文字や図形の重なり、画面の外にはみ出した要素があれば、日本語で1文ずつ短く指摘してください。問題がなければ「問題なし」とだけ答えてください。';
  const warnings: { sceneId: string; message: string }[] = [];
  try {
    for (const frame of frames) {
      signal.throwIfAborted();
      await run(config.ffmpeg, [
        ...ffmpegBase, '-ss', seconds(frame.at), ...inputArgs(videoPath), '-frames:v', '1', '-an', frame.path,
      ], { signal, timeoutMs: 60_000 });
    }
    for (let from = 0; from < frames.length; from += batchSize) {
      const batch = frames.slice(from, from + batchSize);
      const result = await localModel(config, 'vision', config.visionModel, {
        requests: batch.map((frame) => ({ path: frame.path, query })),
      }, signal);
      if (!Array.isArray(result) || result.length !== batch.length) throw new Problem(502, '代表フレームの画像確認の結果が不正です。');
      result.forEach((value, index) => {
        const text = typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ').slice(0, 300) : '';
        if (text && !/^問題(は)?ない|^問題なし/u.test(text)) warnings.push({ sceneId: batch[index].sceneId, message: text });
      });
    }
  } finally {
    await Promise.all(frames.map((frame) => rm(frame.path, { force: true })));
  }
  return warnings;
}
