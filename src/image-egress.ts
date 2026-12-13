/**
 * 外部のマルチモーダルLLMへ送る場面画像の判定と準備（docs/keyframe-vision-plan.md「外部送信と秘密情報」）。
 *
 * - 判定と塗りつぶしは送信の直前に、その時点の秘密情報で毎回やり直す。保存済みのOCR判定や塗りつぶし済みの画像は使い回さない。
 * - 実写は、秘密情報が1件でもあれば、OCRで確かめた画像だけを送る（値が見つかった画像、OCRできない場合は送らない）。
 * - 画面録画は、一致した行・値の推定位置・秘密入力の引き継ぎ領域を塗りつぶしてから送る。OCRできない画像は送らない。
 * - 派生画像は workDir の中だけに作り、使い終えたら消す。
 * - 残るリスク: 照合は値の完全一致なので、OCRが1文字でも読み違えると見逃す。
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from './config.js';
import type { Keyframe, KnowledgeImage, Step } from './contracts.js';
import { ffmpegBase } from './media.js';
import { run } from './process.js';
import { localModel } from './providers.js';
import type { Redactor } from './redact.js';
import { SECRET_LAYOUT } from './screen-tuning.js';
import { boxFilter, cleanOcrLines, ffmpegImage, matchedSecretBoxes, secretValueBoxes, type NBox, type OcrLine } from './steps.js';

export type OutgoingImage = {
  evidenceId: string;
  /** 保存済みの証拠画像の絶対パス（画面録画の画像は共有範囲で切り出し済み） */
  path: string;
  timeUs: number;
  appearances: number[];
  capture: 'camera' | 'screen';
  /** 画面録画のみ。引き継ぐ秘密入力の領域（0〜1） */
  secretRegions?: NBox[];
};

type Kind = 'frame' | 'screen-image';

/** 送る画像の長辺の上限（px）。 */
export const maxEdgePx = 1280;
/** OCRを1回で依頼する画像の枚数。失敗の影響をこの単位に留める。 */
const ocrBatch = 16;
const imageTimeoutMs = 60_000;

const kindOf = (image: OutgoingImage): Kind => image.capture === 'camera' ? 'frame' : 'screen-image';

const overlaps = (a: NBox, b: NBox) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/** 画像のpx単位の大きさ。 */
async function imageSize(config: Config, path: string, signal: AbortSignal): Promise<{ width: number; height: number }> {
  const { stdout } = await run(config.ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
    '-of', 'csv=p=0:s=x', '-protocol_whitelist', 'file', path], { signal, timeoutMs: imageTimeoutMs });
  const match = stdout.toString('utf8').trim().match(/^(\d+)x(\d+)/);
  if (!match) throw new Error('画像の大きさを読み取れません。');
  return { width: Number(match[1]), height: Number(match[2]) };
}

/**
 * 画面録画の画像に、秘密情報の塗りつぶしを加えて outputPath へ書く（形式は拡張子で決まる。PNGを推奨）。
 * 塗る場所は、登録済みの値に一致したOCRの行（隣り合う2行で一致する場合を含む）、ラベルの配置から推定した値の位置、
 * 追加の矩形（秘密入力の領域）の和集合。
 */
export async function maskScreenImage(config: Config, inputPath: string, outputPath: string,
  opts: { redactor: Redactor; lines: OcrLine[]; extraBoxes?: NBox[]; signal: AbortSignal }): Promise<void> {
  const boxes = [...matchedSecretBoxes(opts.lines, opts.redactor), ...secretValueBoxes(opts.lines), ...(opts.extraBoxes ?? [])];
  if (!boxes.length) {
    await ffmpegImage(config, inputPath, 'null', outputPath, opts.signal);
    return;
  }
  const size = await imageSize(config, inputPath, opts.signal);
  await ffmpegImage(config, inputPath, boxFilter(boxes, size.width, size.height, SECRET_LAYOUT.paintPadPx), outputPath, opts.signal);
}

/** 長辺 maxEdgePx のJPEGにする。 */
const toJpeg = (config: Config, input: string, output: string, signal: AbortSignal) =>
  run(config.ffmpeg, [...ffmpegBase, '-protocol_whitelist', 'file', '-i', input, '-vf',
    `scale=w='min(${maxEdgePx},iw)':h='min(${maxEdgePx},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,format=yuvj420p`,
    '-frames:v', '1', '-update', '1', '-q:v', '3', output], { signal, timeoutMs: imageTimeoutMs });

/**
 * 秘密入力を含むと判定した手順の変化領域を、後続の場面画像へ引き継ぐ。
 * 手順の開始から、次の画面全体の切り替わり（cut の場面画像、または画面を開く・切り替わりを待つ手順）の直前までの場面画像が対象。
 * 領域は手順の target.box（変化領域）に、保存時と同じ余白を加えたもの。
 */
export function secretRegionsFor(input: {
  steps: readonly Step[];
  keyframes: readonly Pick<Keyframe, 'evidenceId' | 'timeUs' | 'cause'>[];
}): Map<string, NBox[]> {
  const result = new Map<string, NBox[]>();
  const margin = SECRET_LAYOUT.paintMargin;
  const switches = [
    ...input.keyframes.filter((frame) => frame.cause === 'cut').map((frame) => frame.timeUs),
    ...input.steps.filter((step) => step.span && (step.action === 'navigate' || step.note?.includes('画面全体が切り替わりました')))
      .map((step) => step.span!.startUs),
  ];
  for (const step of input.steps) {
    const box = step.target?.box;
    if (step.value?.kind !== 'secret' || !step.span || !box) continue;
    const [x, y, w, h] = box;
    const region: NBox = { x: Math.max(0, x - margin), y: Math.max(0, y - margin), w: w + 2 * margin, h: h + 2 * margin };
    const { startUs, endUs } = step.span;
    const until = Math.min(Infinity, ...switches.filter((time) => time > endUs));
    for (const frame of input.keyframes) {
      if (frame.timeUs < startUs || frame.timeUs >= until) continue;
      result.set(frame.evidenceId, [...(result.get(frame.evidenceId) ?? []), region]);
    }
  }
  return result;
}

/** OCRの実行。応答の形式が違う、または失敗した画像は null（中止は例外のまま通す）。 */
async function readLines(run: (paths: string[]) => Promise<OcrLine[][]>, paths: string[], signal: AbortSignal): Promise<(OcrLine[] | null)[]> {
  const lines: (OcrLine[] | null)[] = [];
  for (let i = 0; i < paths.length; i += ocrBatch) {
    const batch = paths.slice(i, i + ocrBatch);
    try {
      const results = await run(batch);
      if (!Array.isArray(results) || results.length !== batch.length) throw new Error('文字読み取りの応答形式が一致しません。');
      lines.push(...results.map((entry) => Array.isArray(entry) ? cleanOcrLines(entry) : null));
    } catch (error) {
      if (signal.aborted) throw error;
      lines.push(...batch.map(() => null));
    }
  }
  return lines;
}

/** 実写の画像の文字に登録済みの値が含まれるか。行の切れ目・空白の混入・隣り合う行にまたがる場合も見る。 */
function cameraLeaks(redactor: Redactor, lines: OcrLine[]): boolean {
  const texts = lines.map((line) => line.text);
  const variants = [...texts, texts.join(''), texts.join(' '), texts.join('\n'), texts.join('').replace(/\s+/g, '')];
  return variants.some((text) => redactor.contains(text).length > 0);
}

export async function prepareKnowledgeImages(input: {
  config: Config;
  allowed: (kind: 'frame' | 'screen-image') => boolean;
  redactor: Redactor;
  /** 実写: 素材に結び付く参加者の全員が学習利用に同意している */
  consent: boolean;
  images: OutgoingImage[];
  workDir: string;
  signal: AbortSignal;
  /** テスト用に差し替えられる。既定は localModel の 'ocr-lines'（config.python と config.ocrModel がある場合） */
  ocrLines?: (paths: string[]) => Promise<OcrLine[][]>;
}): Promise<{ images: KnowledgeImage[]; notices: string[]; sent: { kind: 'frame' | 'screen-image'; count: number }[] }> {
  const { config, redactor, signal } = input;
  const notices: string[] = [];
  const images: KnowledgeImage[] = [];
  const counts = new Map<Kind, number>();

  // --- 許可と同意 ---
  let targets = input.images.filter((image) => input.allowed(kindOf(image)));
  for (const kind of ['frame', 'screen-image'] as const) {
    const total = input.images.filter((image) => kindOf(image) === kind).length;
    if (total && !input.allowed(kind)) {
      notices.push((kind === 'frame' ? '実写の静止画' : '画面録画の画像') + 'の外部送信が許可されていないため、画像 ' + total + ' 枚を送りませんでした。');
    }
  }
  if (!input.consent && targets.some((image) => image.capture === 'camera')) {
    notices.push('素材に結び付く参加者の全員の同意を確認できないため、実写の画像を送りませんでした。');
    targets = targets.filter((image) => image.capture !== 'camera');
  }
  if (!targets.length) return { images, notices, sent: [] };

  // --- 文字の読み取り（秘密情報があるときは必須。ないときは数値・否定の検査に使うため、できれば行う） ---
  const reader = input.ocrLines ?? (input.config.python && input.config.ocrModel ? async (paths: string[]) => {
    const result = await localModel(config, 'ocr-lines', config.ocrModel!, { paths }, signal);
    return result as OcrLine[][];
  } : undefined);
  // 送る大きさ（長辺1280以下のJPEG）に縮めてから読む。外へ出るのはこの画像なので、判定もこれで行う（原寸より約2倍速い）。
  await mkdir(input.workDir, { recursive: true });
  const prefix = join(input.workDir, 'egress-' + randomUUID());
  const temporary: string[] = [];
  let leaked = 0;
  let failed = 0;
  try {
    const scaled: (string | null)[] = [];
    for (const [index, image] of targets.entries()) {
      const jpeg = prefix + '-' + index + '.jpg';
      temporary.push(jpeg);
      try { await toJpeg(config, image.path, jpeg, signal); scaled.push(jpeg); }
      catch (error) { if (signal.aborted) throw error; scaled.push(null); }
    }
    const readable = scaled.flatMap((path, index) => path ? [index] : []);
    const read = reader && readable.length ? await readLines(reader, readable.map((index) => scaled[index]!), signal) : [];
    const lines: (OcrLine[] | null)[] = targets.map(() => null);
    readable.forEach((index, slot) => { lines[index] = read[slot] ?? null; });
    if (!reader && !redactor.empty) notices.push('文字の読み取りモデルが未設定のため、登録済みの秘密情報の判定ができず、一部の画像を送りませんでした。');
    else if (reader && lines.some((entry) => entry === null)) {
      notices.push(redactor.empty ? '一部の画像の文字を読み取れませんでした。' : '一部の画像の文字を読み取れず、登録済みの秘密情報の判定ができないため、その画像を送りませんでした。');
    }
    signal.throwIfAborted();

    // --- 画像ごとの判定・塗りつぶし・変換 ---
    for (const [index, image] of targets.entries()) {
      signal.throwIfAborted();
      const read = lines[index];
      const kind = kindOf(image);
      let boxes: NBox[] = [];
      if (image.capture === 'camera') {
        if (!redactor.empty && (!read || cameraLeaks(redactor, read))) {
          if (read) leaked++;
          continue;
        }
      } else {
        if (!redactor.empty && !read) continue;
        boxes = [...(read ? [...matchedSecretBoxes(read, redactor), ...secretValueBoxes(read)] : []), ...(image.secretRegions ?? [])];
      }
      const jpeg = prefix + '-' + index + '.out.jpg';
      temporary.push(jpeg);
      try {
        if (!scaled[index]) throw new Error('画像を変換できませんでした。');
        if (boxes.length) {
          const masked = prefix + '-' + index + '.masked.png';
          temporary.push(masked);
          await maskScreenImage(config, image.path, masked, { redactor, lines: read ?? [], extraBoxes: image.secretRegions, signal });
          await toJpeg(config, masked, jpeg, signal);
        } else await rename(scaled[index]!, jpeg);
        const bytes = await readFile(jpeg);
        // 塗りつぶした領域と重なった行の文字は、値を含み得るので読み取り結果から外す
        const visible = (read ?? []).filter((line) => !boxes.some((box) => overlaps({ x: line.box[0], y: line.box[1], w: line.box[2], h: line.box[3] }, box)));
        images.push({
          evidenceId: image.evidenceId, timeUs: image.timeUs, appearances: image.appearances,
          dataUrl: 'data:image/jpeg;base64,' + bytes.toString('base64'),
          ocr: read ? redactor.text(visible.map((line) => line.text).join('\n')) : null,
        });
        counts.set(kind, (counts.get(kind) ?? 0) + 1);
      } catch (error) {
        if (signal.aborted) throw error;
        failed++;
      }
    }
  } finally {
    await Promise.all(temporary.map((path) => rm(path, { force: true })));
  }
  if (leaked) notices.push('登録済みの秘密情報が写っている実写の画像 ' + leaked + ' 枚を送りませんでした。');
  if (failed) notices.push('画像 ' + failed + ' 枚を送信用に変換できなかったため、送りませんでした。');
  const sent = [...counts].map(([kind, count]) => ({ kind, count }));
  return { images, notices, sent };
}
