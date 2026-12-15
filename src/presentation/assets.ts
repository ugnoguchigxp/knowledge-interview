/** 描画用の素材の用意（クリップの切り出し、静止画、語り、BGM、フォント）。担当: media */
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, rename, rm, stat, utimes } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Problem, type Config } from '../config.js';
import type { Transcript } from '../contracts.js';
import { assetDir, containedPath, cutOriginalAudio, ffmpegBase, inputArgs, inspectMedia, seconds } from '../media.js';
import { run } from '../process.js';
import type { Asset, StoredEvidence } from '../store.js';
import type { PresentationBody, RenderAudience, ResolvedMedia, Scene, Timeline } from './contracts.js';
import { hasTts, normalizeNarrationText, synthesize, type NarrationAuthorization } from './tts.js';

export type PrepareInput = {
  body: PresentationBody;
  timeline: Timeline;
  audience: RenderAudience;
  /** Composition のディレクトリ。映像・フォントは projectDir/media に置き、相対パスで返す。 */
  projectDir: string;
  /** 音声などの作業ファイルを置くディレクトリ。 */
  workDir: string;
  /** 素材の段階のキャッシュ（.ki/render-cache）。 */
  cacheDir: string;
  evidence: ReadonlyMap<string, StoredEvidence>;
  assets: ReadonlyMap<string, Asset>;
  transcripts: ReadonlyMap<string, Transcript | null>;
  voiceAllowed: (assetId: string, segmentId: string) => boolean;
  faceAllowed: (participantId: string) => boolean;
  authorize: NarrationAuthorization;
  onProgress: (percent: number, message: string) => void;
  /** 静止画用。語りとBGMを用意しない（外部の合成音声にも送らない）。 */
  skipAudio?: boolean;
};

const fontFamily = 'KI Sans';
const fontExtensions = new Set(['.ttf', '.otf', '.ttc', '.woff', '.woff2']);
const imageExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const pipBox = { width: 640, height: 360 };
const sha = (...parts: (string | number)[]) => createHash('sha256').update(parts.join('\u0000')).digest('hex');

/**
 * 原本由来の派生データ（クリップ・語り・BGM）のキャッシュ置き場。cacheDir/assets/<assetId>。
 * 素材を削除するときは、このディレクトリを丸ごと消す。assetId は英数字・ハイフン・アンダースコアだけ許可する。
 */
export function assetCacheDir(cacheDir: string, assetId: string): string {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(assetId)) throw new Problem(400, '素材IDが不正です。');
  return containedPath(join(cacheDir, 'assets'), assetId);
}
/** 合成音声のキャッシュ置き場（素材に紐づかない文）。古いものは Worker が消す（ttsCacheMaxAgeMs）。 */
export const ttsCacheDir = (cacheDir: string) => join(cacheDir, 'tts');
/** 合成音声のキャッシュを残す期間。 */
export const ttsCacheMaxAgeMs = 30 * 24 * 60 * 60 * 1000;

/** キャッシュにあればそれを返す。なければ一時名に作ってから rename する（途中で止まっても壊れたファイルを残さない）。 */
async function cached(cacheDir: string, key: string, extension: string, produce: (temp: string) => Promise<void>): Promise<string> {
  const target = join(cacheDir, key + extension);
  const info = await stat(target).catch(() => null);
  if (info?.isFile() && info.size > 0) {
    // 使ったキャッシュは期限切れの掃除の対象から外す（1日に1回まで更新時刻を進める）。
    if (Date.now() - info.mtimeMs > 24 * 60 * 60 * 1000) {
      const touched = new Date();
      await utimes(target, touched, touched).catch(() => undefined);
    }
    return target;
  }
  await mkdir(cacheDir, { recursive: true });
  const temp = join(cacheDir, key + '.' + randomUUID() + '.tmp' + extension);
  try {
    await produce(temp);
    if ((await stat(temp)).size === 0) throw new Problem(422, '素材を作れませんでした。');
    await rename(temp, target);
  } finally { await rm(temp, { force: true }); }
  return target;
}

/** ハードリンク（できなければコピー）で置く。原本由来のファイルは copyOnly でコピーする。 */
async function place(source: string, destination: string, copyOnly = false) {
  await mkdir(join(destination, '..'), { recursive: true });
  await rm(destination, { force: true });
  if (copyOnly) return await copyFile(source, destination);
  try { await link(source, destination); } catch { await copyFile(source, destination); }
}

async function hashFile(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

const scaleDown = (width: number, height: number) =>
  'scale=w=min(' + width + '\\,iw):h=min(' + height + '\\,ih):force_original_aspect_ratio=decrease:force_divisible_by=2';

export async function prepareAssets(config: Config, input: PrepareInput, signal: AbortSignal): Promise<ResolvedMedia> {
  const { body, timeline, audience, projectDir, workDir, cacheDir } = input;
  const { settings } = body;
  const mediaDir = join(projectDir, 'media');
  await mkdir(mediaDir, { recursive: true });
  await mkdir(workDir, { recursive: true });

  const scenes = body.chapters.flatMap((chapter) => chapter.scenes);
  const placement = new Map(timeline.scenes.map((s) => [s.sceneId, s] as const));
  const total = scenes.length + 2;
  let finished = 0;
  const step = (message: string) => input.onProgress(Math.min(100, Math.round(finished++ * 100 / total)), message);

  const resolved: ResolvedMedia = { scenes: {}, narration: {}, bgm: null, font: null };

  const assetOf = (id: string) => {
    const asset = input.assets.get(id);
    if (!asset || asset.deleted) throw new Problem(409, '参照している素材が見つかりません。');
    return asset;
  };
  const originalOf = (asset: Asset) => containedPath(assetDir(config, asset.id), asset.path);
  const evidenceOf = (id: string, kind: 'image' | 'video') => {
    const evidence = input.evidence.get(id);
    if (!evidence) throw new Problem(409, '参照している証拠が見つかりません。');
    if (evidence.kind !== kind) throw new Problem(422, kind === 'video' ? '動画の証拠を指定してください。' : '画像の証拠を指定してください。');
    return evidence;
  };

  /** 原本から [inUs, outUs] を無音で切り出す（キャッシュ）。 */
  const cutVideo = async (evidence: StoredEvidence, inUs: number, outUs: number, rate: number, box: { width: number; height: number },
    lengthUs: number) => {
    const asset = assetOf(evidence.assetId);
    const video = asset.info.video;
    if (!video) throw new Problem(422, '映像のある素材を指定してください。');
    if (!Number.isFinite(rate) || rate < 0.25 || rate > 4) throw new Problem(422, '再生速度は0.25〜4の範囲で指定してください。');
    if (!(outUs > inUs) || inUs >= asset.info.durationUs) throw new Problem(422, '切り出す区間が素材の範囲外です。');
    const original = originalOf(asset);
    const key = sha('clip-v1', asset.sha256, inUs, outUs, rate, box.width, box.height, timeline.fps, lengthUs);
    const file = await cached(assetCacheDir(cacheDir, asset.id), key, '.mp4', (temp) => run(config.ffmpeg, [
      ...ffmpegBase, '-ss', seconds(inUs), '-t', seconds(outUs - inUs), ...inputArgs(original), '-map', '0:' + video.index, '-an',
      '-vf', 'setpts=(PTS-STARTPTS)/' + rate + ',' + scaleDown(box.width, box.height) + ',fps=' + timeline.fps
        + ',tpad=stop_mode=clone:stop_duration=' + seconds(lengthUs),
      '-t', seconds(lengthUs), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-g', '30', '-keyint_min', '30', '-pix_fmt', 'yuv420p',
      '-movflags', '+faststart', temp,
    ], { signal }).then(() => undefined));
    const probe = await inspectMedia(config, file, signal);
    if (!probe.video) throw new Problem(422, '切り出した映像を読み取れません。');
    const name = 'media/' + key + '.mp4';
    await place(file, join(projectDir, name));
    return { file: name, width: probe.video.width, height: probe.video.height, durationUs: probe.durationUs };
  };

  const stillImage = async (evidence: StoredEvidence) => {
    const asset = assetOf(evidence.assetId);
    const path = containedPath(assetDir(config, asset.id), evidence.path);
    const extension = extname(path).toLowerCase();
    if (!imageExtensions.has(extension)) throw new Problem(415, '静止画は PNG、JPEG、WebP のいずれかを指定してください。');
    const name = 'media/' + (await hashFile(path)).slice(0, 32) + extension;
    await place(path, join(projectDir, name), true);
    const { stdout } = await run(config.ffprobe, [
      '-v', 'error', '-protocol_whitelist', 'file', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json',
      join(projectDir, name),
    ], { signal, timeoutMs: 30_000 });
    const stream = (JSON.parse(stdout.toString()) as { streams?: { width?: number; height?: number }[] }).streams?.[0];
    if (!stream?.width || !stream.height) throw new Problem(422, '画像の大きさを読み取れません。');
    return { file: name, width: stream.width, height: stream.height };
  };

  const prepareVisual = async (scene: Scene, lengthUs: number) => {
    const visual = scene.visual;
    if (visual.kind === 'clip') {
      const evidence = evidenceOf(visual.evidenceId, 'video');
      const cut = await cutVideo(evidence, visual.inUs, visual.outUs, visual.rate,
        { width: settings.width, height: settings.height }, lengthUs);
      return { file: cut.file, kind: 'video' as const, width: cut.width, height: cut.height, durationUs: cut.durationUs };
    }
    if (visual.kind === 'still') return { ...await stillImage(evidenceOf(visual.evidenceId, 'image')), kind: 'image' as const };
    return undefined;
  };

  const preparePip = async (scene: Scene, lengthUs: number) => {
    const pip = scene.pip;
    if (!pip) return undefined;
    const allowed = input.faceAllowed(pip.participantId);
    if (!allowed && audience === 'approved') throw new Problem(422, '顔の配布への同意がない人物は、公開用の動画に映せません。');
    const evidence = evidenceOf(pip.evidenceId, 'video');
    const asset = assetOf(evidence.assetId);
    const cut = await cutVideo(evidence, pip.inUs, Math.min(asset.info.durationUs, pip.inUs + lengthUs), 1, pipBox, lengthUs);
    return { file: cut.file, blur: !allowed };
  };

  /** fromAssetId: 原本の発話を読み上げ直すとき、その素材のキャッシュに置く（素材の削除で消えるように）。 */
  const tts = async (text: string, fromAssetId?: string) => {
    const normalized = normalizeNarrationText(text);
    if (!normalized) throw new Problem(422, '読み上げる文がありません。');
    const key = sha('tts-v1', config.tts ?? '', config.ttsUrl ?? '', config.ttsModel ?? '', config.ttsVoice ?? '', normalized);
    const directory = fromAssetId ? assetCacheDir(cacheDir, fromAssetId) : ttsCacheDir(cacheDir);
    const file = await cached(directory, key, '.wav', async (temp) => {
      await synthesize(config, normalized, temp, input.authorize, signal);
    });
    const probe = await inspectMedia(config, file, signal);
    const destination = join(workDir, key + '.wav');
    await place(file, destination);
    return { file: destination, durationUs: probe.durationUs };
  };

  const originalNarration = async (assetId: string, segmentIds: readonly string[]) => {
    const asset = assetOf(assetId);
    const transcript = input.transcripts.get(asset.id);
    const segments = segmentIds.map((id) => transcript?.segments.find((s) => s.id === id));
    if (!transcript || segments.some((s) => !s)) throw new Problem(409, '採用中の文字起こしが変わっています。語りの発話を選び直してください。');
    const found = segments as NonNullable<(typeof segments)[number]>[];
    if (!asset.info.audio) throw new Problem(422, '原音のある素材ではありません。');
    const blocked = segmentIds.some((id) => !input.voiceAllowed(asset.id, id));
    if (blocked) {
      if (audience === 'approved') throw new Problem(422, '声の配布への同意がない話者の原音は、公開用の動画に使えません。');
      return { replaced: true as const, text: found.map((s) => s.text.trim()).filter(Boolean).join(' ') };
    }
    const original = originalOf(asset);
    const key = sha('original-v1', asset.sha256, ...found.flatMap((s) => [s.startUs, s.endUs]));
    const file = await cached(assetCacheDir(cacheDir, asset.id), key, '.wav', async (temp) => {
      const scratch = await mkdtemp(join(workDir, 'seg-'));
      try {
        const parts: string[] = [];
        for (const [i, segment] of found.entries()) {
          const part = join(scratch, i + '.wav');
          await cutOriginalAudio(config, original, asset.info, segment.startUs, segment.endUs, part, signal);
          parts.push(part);
        }
        const normalize = parts.map((_, i) => '[' + i + ':a]aresample=48000,aformat=sample_fmts=s16:channel_layouts=mono[p' + i + ']');
        await run(config.ffmpeg, [
          ...ffmpegBase, ...parts.flatMap((part) => inputArgs(part)),
          '-filter_complex', normalize.join(';') + ';' + parts.map((_, i) => '[p' + i + ']').join('') + 'concat=n=' + parts.length + ':v=0:a=1[out]',
          '-map', '[out]', '-ar', '48000', '-ac', '1', '-c:a', 'pcm_s16le', temp,
        ], { signal });
      } finally { await rm(scratch, { recursive: true, force: true }); }
    });
    const probe = await inspectMedia(config, file, signal);
    const destination = join(workDir, key + '.wav');
    await place(file, destination);
    return { replaced: false as const, file: destination, durationUs: probe.durationUs };
  };

  const prepareNarration = async (scene: Scene) => {
    const narration = scene.narration;
    if (!narration) return;
    if (narration.kind === 'tts') {
      if (!hasTts(config)) return input.onProgress(Math.min(100, Math.round(finished * 100 / total)), '音声合成が設定されていないため、場面「' + scene.id + '」の語りは字幕だけにします。');
      const made = await tts(narration.text);
      resolved.narration[scene.id] = { ...made, kind: 'tts', replaced: false };
      return;
    }
    const original = await originalNarration(narration.assetId, narration.segmentIds);
    if (!original.replaced) {
      resolved.narration[scene.id] = { file: original.file, durationUs: original.durationUs, kind: 'original', replaced: false };
      return;
    }
    if (!hasTts(config) || !normalizeNarrationText(original.text)) {
      return input.onProgress(Math.min(100, Math.round(finished * 100 / total)), '声の同意がなく音声合成も使えないため、場面「' + scene.id + '」の語りは字幕だけにします。');
    }
    resolved.narration[scene.id] = { ...await tts(original.text, narration.assetId), kind: 'tts', replaced: true };
  };

  for (const scene of scenes) {
    signal.throwIfAborted();
    step('場面「' + scene.id + '」の素材を用意しています。');
    const at = placement.get(scene.id);
    const lengthUs = at ? at.endUs - at.startUs : scene.durationUs;
    const visual = await prepareVisual(scene, lengthUs);
    const pip = await preparePip(scene, lengthUs);
    if (visual || pip) resolved.scenes[scene.id] = { ...(visual ? { visual } : {}), ...(pip ? { pip } : {}) };
    if (!input.skipAudio) await prepareNarration(scene);
  }

  signal.throwIfAborted();
  step('BGMを用意しています。');
  if (settings.bgm && !input.skipAudio) {
    const asset = assetOf(settings.bgm.assetId);
    const audio = asset.info.audio;
    if (!audio) throw new Problem(422, 'BGMの素材に音声がありません。');
    const totalUs = Math.max(1, timeline.totalUs);
    const original = originalOf(asset);
    const key = sha('bgm-v1', asset.sha256, totalUs);
    const file = await cached(assetCacheDir(cacheDir, asset.id), key, '.wav', (temp) => run(config.ffmpeg, [
      ...ffmpegBase, '-stream_loop', '-1', ...inputArgs(original), '-map', '0:' + audio.index, '-vn',
      '-af', 'aresample=48000,aformat=channel_layouts=stereo,afade=t=out:st=' + seconds(Math.max(0, totalUs - 1_000_000)) + ':d=1',
      '-t', seconds(totalUs), '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', temp,
    ], { signal }).then(() => undefined));
    const destination = join(workDir, key + '.wav');
    await place(file, destination);
    resolved.bgm = { file: destination, durationUs: (await inspectMedia(config, file, signal)).durationUs };
  }

  signal.throwIfAborted();
  step('フォントを用意しています。');
  const font = findFont(config);
  if (font) {
    const name = 'media/font' + extname(font).toLowerCase();
    await place(font, join(projectDir, name), true);
    resolved.font = { file: name, family: fontFamily };
  }
  input.onProgress(100, '素材の用意が終わりました。');
  return resolved;
}

const macFonts = [
  '/System/Library/Fonts/ヒラギノ角ゴシック W6.ttc', '/System/Library/Fonts/ヒラギノ角ゴシック W4.ttc',
  '/System/Library/Fonts/ヒラギノ角ゴシック W3.ttc', '/Library/Fonts/Arial Unicode.ttf',
];
const linuxFonts = [
  '/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc',
  '/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc', '/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc',
];
const usable = (path: string | undefined | null): path is string => {
  if (!path || !fontExtensions.has(extname(path).toLowerCase())) return false;
  try { return existsSync(path) && statSync(path).isFile(); } catch { return false; }
};

/** 日本語フォントのファイル（KI_RENDER_FONT、なければOSの既定）。見つからなければ null。 */
export function findFont(config: Config): string | null {
  const known = [config.renderFont, ...(process.platform === 'darwin' ? macFonts : []), ...(process.platform === 'linux' ? linuxFonts : [])]
    .find(usable);
  if (known) return known;
  if (process.platform === 'win32') return null;
  try {
    const found = execFileSync('fc-match', ['-f', '%{file}', 'sans-serif:lang=ja'],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return usable(found) ? found : null;
  } catch { return null; }
}
