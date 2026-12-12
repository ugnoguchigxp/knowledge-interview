import { join } from 'node:path';
import type { Config } from '../../src/config.js';
import { run } from '../../src/process.js';

/** 合成画面録画の共有範囲（周囲は黒帯）。 */
export const inner = { x: 80, y: 40, width: 1120, height: 640 };

/**
 * 画面録画に似た合成映像（1280x720、20fps）。FFmpegのdrawboxだけで作る。
 * 0〜1秒: 静止 / 1〜3秒: 矢印のカーソルが(700,500)から(260,140)へ移動（変化なし） /
 * 4秒: ボタンが押され、ダイアログが現れる / 6.0〜7.6秒: 入力欄に0.4秒おきに1文字ずつ増える /
 * 9秒: 右の一覧が120px上へスクロール / 12秒で終了。
 */
export async function makeScreenVideo(config: Config, directory: string, options: { border?: boolean; name?: string } = {}) {
  const path = join(directory, options.name ?? 'screen.mp4');
  const box = (x: number, y: number, w: number, h: number, color: string, extra = 't=fill') =>
    `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${color}:${extra}`;
  const base = [
    'color=c=black:s=1280x720:r=20:d=12', 'format=yuv420p',
    ...(options.border === false ? [box(0, 0, 1280, 720, 'white')] : [box(inner.x, inner.y, inner.width, inner.height, 'white')]),
    box(200, 120, 160, 48, '0xdddddd'), box(200, 120, 160, 48, '0x888888', 't=2'), box(210, 140, 60, 8, '0x444444'),
    box(200, 470, 80, 10, '0x444444'), box(200, 500, 400, 40, '0x666666', 't=2'),
    box(200, 120, 160, 48, '0x3366cc', "t=fill:enable='gte(t,4)'"),
    box(500, 150, 500, 250, '0xf4f4f4', "t=fill:enable='gte(t,4)'"), box(500, 150, 500, 250, '0x222222', "t=3:enable='gte(t,4)'"),
    box(530, 180, 220, 14, '0x333333', "t=fill:enable='gte(t,4)'"), box(530, 220, 380, 10, '0x777777', "t=fill:enable='gte(t,4)'"),
    box(530, 350, 90, 30, '0x3366cc', "t=fill:enable='gte(t,4)'"),
    // 1文字ごとに「T」の形が増える（入力）
    ...[0, 1, 2, 3, 4].flatMap((k) => [
      box(210 + k * 18 + 4, 512, 4, 16, '0x222222', `t=fill:enable='gte(t,${(6 + 0.4 * k).toFixed(1)})'`),
      box(210 + k * 18, 512, 12, 3, '0x222222', `t=fill:enable='gte(t,${(6 + 0.4 * k).toFixed(1)})'`),
    ]),
  ].join(',');
  const list = ['color=c=white:s=160x800:r=20:d=12', ...Array.from({ length: 13 }, (_, k) =>
    box(10, k * 60 + 8, 40 + (k * 47) % 100, 24, '0x' + (0x30 + k * 9).toString(16).repeat(3)))].join(',')
    + ",crop=160:620:0:'if(lt(t,9),0,120)'";
  const graph = `${base}[bg];${list}[list];color=c=0x111111:s=12x18:r=20:d=12,format=yuva420p,geq=lum=20:cb=128:cr=128:a='if(lte(X,Y*0.6),255,0)'[cur];[bg][list]overlay=1020:60[a];`
    + "[a][cur]overlay=x='if(lt(t,1),700,if(lt(t,3),700-(t-1)*220,260))':y='if(lt(t,1),500,if(lt(t,3),500-(t-1)*180,140))',format=yuv420p[v]";
  await run(config.ffmpeg, ['-v', 'error', '-y', '-filter_complex', graph, '-map', '[v]', '-c:v', 'libx264', '-preset', 'veryfast',
    '-crf', '18', '-pix_fmt', 'yuv420p', path], { timeoutMs: 120_000 });
  return path;
}

/** 実写に近い、動きとノイズのある映像。 */
export async function makeCameraVideo(config: Config, directory: string) {
  const path = join(directory, 'camera.mp4');
  await run(config.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'mandelbrot=s=640x360:r=10,noise=alls=12:allf=t',
    '-t', '8', '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', path], { timeoutMs: 120_000 });
  return path;
}
