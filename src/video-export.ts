import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { Problem, type Config } from './config.js';
import type { VideoEdit } from './contracts.js';
import { assetDir, containedPath, ffmpegBase, inputArgs, seconds } from './media.js';
import { probeOutput } from './presentation/inspect.js';
import { captionLineChars } from './presentation/lint.js';
import { run } from './process.js';
import type { Asset } from './store.js';
import { arrange } from './video-edit.js';

/** 字幕をフィルター式やコマンドに渡さず、透明な画像に描く。 */
async function overlay(path: string, caption: string, review: boolean) {
  const chars = [...caption];
  const lines = [];
  while (chars.length) lines.push(chars.splice(0, captionLineChars).join('')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
  const top = 684 - 54 * lines.length;
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" font-family="sans-serif" fill="white" font-weight="bold">'
    + (review ? '<rect x="24" y="24" width="280" height="58" rx="8" fill="#972e13"/><text x="44" y="64" font-size="30">確認用・配布不可</text>' : '')
    + (lines.length ? '<rect x="68" y="' + (top - 8) + '" width="1144" height="' + (54 * lines.length + 16)
      + '" rx="10" fill="#0c1620" fill-opacity=".87"/>' : '')
    + lines.map((line, i) => '<text x="640" y="' + (top + 42 + 54 * i) + '" text-anchor="middle" font-size="42">' + line + '</text>').join('')
    + '</svg>';
  await sharp(Buffer.from(svg)).png().toFile(path);
}

/** 原本を上書きせず、再生用映像と保存した範囲から都度作る。中間ファイル名はサーバーだけが決める。 */
export async function renderVideo(config: Config, asset: Asset, edit: VideoEdit, review: boolean, dir: string, signal: AbortSignal) {
  if (!asset.prepared) throw new Problem(409, '動画の再生準備が終わってから書き出してください。');
  const input = containedPath(assetDir(config, asset.id), asset.prepared.playback);
  const timeline = arrange(edit.clips);
  if (timeline.totalUs > config.renderMaxSeconds * 1e6) {
    throw new Problem(422, '書き出す動画を合計' + config.renderMaxSeconds + '秒以内にしてください。');
  }
  const files: string[] = [];
  const frame = (us: number) => Math.round(us * 30 / 1e6);
  for (const [index, scene] of timeline.scenes.entries()) {
    signal.throwIfAborted();
    const { clip } = scene;
    const start = Math.max(0, clip.startUs - asset.prepared.playbackOffsetUs);
    // 境界ごとに累積時刻を丸める。場面ごとの丸め誤差が後続の字幕・音声に蓄積しないようにする。
    const frames = frame(scene.endUs) - frame(scene.startUs);
    if (frames < 1) throw new Problem(422, '場面' + (index + 1) + 'が1フレームより短いため、範囲を広げてください。');
    const duration = (frames / 30).toFixed(6);
    const layer = join(dir, 'overlay.png');
    await overlay(layer, clip.caption, review);
    const file = index + '.mkv';
    const video = '[0:v]scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,'
      + 'pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1,tpad=stop_mode=clone:stop_duration=' + duration
      + ',fps=30[base];[base][1:v]overlay=0:0[out]';
    await run(config.ffmpeg, [
      ...ffmpegBase, '-ss', seconds(start), '-t', seconds(clip.endUs - clip.startUs), ...inputArgs(input),
      '-protocol_whitelist', 'file,pipe', '-i', layer, '-filter_complex', video, '-map', '[out]',
      '-c:v', 'libx264', '-threads', '3', '-preset', 'veryfast', '-pix_fmt', 'yuv420p',
      ...(asset.info.audio ? ['-map', '0:a:0', '-af', (clip.muted ? 'volume=0,' : '') + 'aresample=48000:first_pts=0,apad',
        '-ac', '2', '-c:a', 'pcm_s16le'] : ['-an']),
      '-t', duration, join(dir, file),
    ], { signal });
    files.push('file ' + file, 'duration ' + duration);
  }
  const list = join(dir, 'parts.txt');
  const path = join(dir, 'export.mp4');
  await writeFile(list, files.join('\n') + '\n');
  await run(config.ffmpeg, [
    ...ffmpegBase, '-protocol_whitelist', 'file,pipe', '-f', 'concat', '-safe', '1', '-i', list,
    '-c:v', 'copy', '-c:a', 'aac', '-movflags', '+faststart', path,
  ], { signal });
  const probe = await probeOutput(config, path);
  if (probe.width !== 1280 || probe.height !== 720 || probe.hasAudio !== !!asset.info.audio
    || Math.abs(probe.durationUs - timeline.totalUs) > 100_000) throw new Problem(422, '出力した動画の長さや形式を確認できません。');
  return { path, timeline };
}
