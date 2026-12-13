import { join } from 'node:path';
import type { Config } from '../src/config.js';
import type { MediaInfo } from '../src/contracts.js';
import { inspectMedia } from '../src/media.js';
import { run } from '../src/process.js';

/**
 * 場面画像の選定（src/keyframes.ts）の回帰試験用の合成素材。FFmpeg の lavfi だけで作る。
 * このFFmpegには drawtext がないので、文字は drawbox のブロックの並びで真似る。
 * 期待値は、素材を作ったときの時刻（秒）で持つ。素材はすべて 320×180、10fps、先頭の時刻が0。
 */

export type FixtureEvent = {
  name: string;
  /** 変化が起きる時刻（秒）。 */
  at: number;
  /** この時刻まで表示される変化なら、その終わり（秒）。場面画像はこの前に採られなければならない。 */
  until?: number;
};

export type KeyframeFixture = {
  name: string;
  path: string;
  info: MediaInfo;
  events: FixtureEvent[];
};

const SIZE = '320x180';
const RATE = 10;

/** 位置で決まる静止した模様の背景（lum の式）。場面ごとに式を変える。 */
const backgrounds = {
  a: '110+55*sin(X/11+Y/17)',
  b: '150+60*cos(X/7)*sin(Y/9)',
  c: '90+70*sin(X/23)*cos(Y/5)',
} as const;

function background(name: keyof typeof backgrounds, seconds: number): string {
  return 'color=c=gray:s=' + SIZE + ':r=' + RATE + ':d=' + seconds
    + ",geq=lum='" + backgrounds[name] + "':cb=128:cr=128,format=yuv420p";
}

/** 文字の並びに見立てた黒いブロックの行。pattern で幅の並びを変えると「文字だけが違うページ」になる。 */
function textBlocks(pattern: number[], enable: string, left = 50, top = 38): string[] {
  const filters: string[] = [];
  for (let line = 0; line < 8; line++) {
    let x = left;
    for (let word = 0; word < 5; word++) {
      const width = 8 + (pattern[(line * 5 + word) % pattern.length] % 5) * 6;
      filters.push('drawbox=x=' + x + ':y=' + (top + line * 12) + ':w=' + width + ':h=6:color=black:t=fill:enable=\'' + enable + '\'');
      x += width + 7;
    }
  }
  return filters;
}

/** 棒グラフ（再び映る図表）。 */
function chart(enable: string): string[] {
  return [
    'drawbox=x=40:y=30:w=240:h=120:color=white:t=fill:enable=\'' + enable + '\'',
    ...[0, 1, 2, 3, 4].map((bar) => 'drawbox=x=' + (60 + bar * 44) + ':y=' + (140 - (30 + bar * 17))
      + ':w=28:h=' + (30 + bar * 17) + ':color=0x2060d0:t=fill:enable=\'' + enable + '\''),
  ];
}

async function encode(
  config: Config, path: string, inputs: string[], graph: string,
): Promise<MediaInfo> {
  await run(config.ffmpeg, [
    '-v', 'error', '-y', ...inputs.flatMap((input) => ['-f', 'lavfi', '-i', input]),
    '-filter_complex', graph, '-map', '[v]', '-r', String(RATE), '-fps_mode:v', 'cfr', '-c:v', 'ffv1', path,
  ], { timeoutMs: 120_000 });
  return inspectMedia(config, path);
}

export async function buildKeyframeFixtures(config: Config, directory: string): Promise<Record<string, KeyframeFixture>> {
  const fixtures: Record<string, KeyframeFixture> = {};
  const add = async (name: string, inputs: string[], graph: string, events: FixtureEvent[]) => {
    const path = join(directory, name + '.mkv');
    fixtures[name] = { name, path, info: await encode(config, path, inputs, graph), events };
  };

  // 場面全体が入れ替わるカット（6秒）。
  await add('cut', [background('a', 6), background('b', 6)], '[0:v][1:v]concat=n=2:v=1:a=0[v]', [
    { name: 'カット', at: 6 },
  ]);

  // 同じ背景の上に重なる図（5〜11秒）と、2秒だけ映る図（15〜17秒）。
  const insets = [
    "drawbox=x=190:y=100:w=110:h=64:color=white:t=fill:enable='between(t,5,11)'",
    "drawbox=x=200:y=110:w=30:h=44:color=red:t=fill:enable='between(t,5,11)'",
    "drawbox=x=240:y=120:w=50:h=24:color=0x2060d0:t=fill:enable='between(t,5,11)'",
    "drawbox=x=20:y=20:w=90:h=40:color=black:t=fill:enable='between(t,15,17)'",
    "drawbox=x=30:y=30:w=40:h=8:color=white:t=fill:enable='between(t,15,17)'",
    "drawbox=x=30:y=44:w=60:h=8:color=white:t=fill:enable='between(t,15,17)'",
  ];
  await add('overlay', [background('a', 22)], '[0:v]' + insets.join(',') + '[v]', [
    { name: '重なる図', at: 5, until: 11 },
    { name: '2秒だけ映る図', at: 15, until: 17 },
  ]);

  // 同じ背景と枠のまま、文字（ブロックの並び）だけが入れ替わる2ページ。枠は3秒、ページ2は9秒に入れ替わる。
  const frame = "drawbox=x=40:y=24:w=240:h=112:color=0xf4f4f4:t=fill:enable='gte(t,3)'";
  await add('pages', [background('c', 16)], '[0:v]' + [
    frame,
    ...textBlocks([1, 3, 0, 4, 2, 3, 1, 4, 0, 2, 4, 1, 3, 2, 0], "between(t,3,8.99)"),
    ...textBlocks([4, 0, 2, 1, 3, 0, 4, 2, 3, 1, 2, 4, 0, 3, 1], 'gte(t,9)'),
  ].join(',') + '[v]', [
    { name: '枠とページ1', at: 3, until: 9 },
    { name: 'ページ2（文字だけ変わる）', at: 9, until: 16 },
  ]);

  // 2秒かけて場面Aから場面Bへ溶ける（5〜7秒）。
  await add('fade', [background('a', 7), background('b', 7)],
    '[0:v][1:v]xfade=transition=fade:duration=2:offset=5[v]', [
      { name: 'フェード', at: 5, until: 12 },
    ]);

  // 平行移動と雑音で、40秒間一度も落ち着かないカメラ。
  const shaking = 'color=c=gray:s=400x240:r=' + RATE + ':d=40'
    + ",geq=lum='" + backgrounds.a + "':cb=128:cr=128,"
    + "crop=320:180:x='40+36*sin(2*PI*t*0.9)':y='30+24*cos(2*PI*t*1.3)',noise=alls=24:allf=t+u,format=yuv420p";
  await add('shaking', [shaking], '[0:v]null[v]', []);

  // 図表（0〜6秒）→ 別の場面（6〜12秒）→ 同じ図表（12〜18秒）。
  const chartScene = (seconds: number) => background('a', seconds) + ',' + chart('gte(t,0)');
  await add('reappear', [chartScene(6), background('b', 6), chartScene(6)],
    '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]', [
      { name: '図表', at: 0 },
      { name: '別の場面', at: 6 },
      { name: '同じ図表が再び映る', at: 12 },
    ]);
  return fixtures;
}
