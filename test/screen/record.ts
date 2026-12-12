import { existsSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect } from '@playwright/test';
import { chromium, type Locator, type Page } from 'playwright';
import { locatorExpression } from '../../src/codegen.js';
import type { Config } from '../../src/config.js';
import type { ScenarioBody, Step, Target, TextValue } from '../../src/contracts.js';
import { run } from '../../src/process.js';
import { serveDemo } from './demo.js';
import { demoValues } from './scenarios.js';

export type RecordVariant = {
  /** 会議ツールの枠と話者の縮小映像を重ねた1920x1080にする */
  frame?: boolean;
  /** 720p・約1 Mbpsに再圧縮する */
  lowBitrate?: boolean;
  /** 疑似カーソルを表示する（既定 true） */
  cursor?: boolean;
  /** ナレーションを操作の何秒前に始めるか。負なら後に続く（既定 0.8） */
  narrationLead?: number;
};
export type RecordInput = {
  config: Config;
  dir: string;
  body: ScenarioBody;
  /** ステップIDごとの台本。macOSの say で合成する */
  narration?: Record<string, string>;
  /** パラメータ・秘密情報の値（既定は demoValues） */
  values?: Record<string, string>;
  variant?: RecordVariant;
  name?: string;
  /** 各ステップの前後で画面写真と、OCRの正解に使う文字の位置を残す */
  snapshots?: boolean;
};
/** 画面の文字とその位置（0〜1）。完全なOCRの代わりに試験で使う。 */
export type SnapshotLine = { text: string; box: [number, number, number, number]; score: number };
export type Snapshot = { timeUs: number; file: string; lines: SnapshotLine[] };
export type RecordResult = {
  video: string;
  truth: { stepId: string; startUs: number; endUs: number }[];
  /** 出力映像の中での画面の矩形（共有範囲） */
  roi: { x: number; y: number; width: number; height: number };
  durationUs: number;
  snapshots: Snapshot[];
};

export const hasSay = () => process.platform === 'darwin' && existsSync('/usr/bin/say');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** 疑似カーソルとクリックの波紋。録画に写るようにページへ描く。 */
const cursorScript = () => {
  const draw = () => {
    if (document.getElementById('ki-cursor')) return;
    const cursor = document.createElement('div');
    cursor.id = 'ki-cursor';
    cursor.style.cssText = 'position:fixed;left:0;top:0;width:24px;height:24px;z-index:2147483647;pointer-events:none;display:none';
    cursor.innerHTML = '<svg width="24" height="24" viewBox="0 0 24 24"><path d="M2 2 L2 19 L7 14.5 L10.5 22 L13.5 20.6 L10 13.2 L17 13 Z" fill="#111" stroke="#fff" stroke-width="1.4"/></svg>';
    (document.body || document.documentElement).append(cursor);
    const place = (x: number, y: number) => { cursor.style.display = 'block'; cursor.style.transform = 'translate(' + x + 'px,' + y + 'px)'; };
    if (window.top === window) {
      const saved = sessionStorage.getItem('ki-cursor');
      if (saved) { const [x, y] = saved.split(',').map(Number); place(x!, y!); }
    }
    addEventListener('mousemove', (event) => {
      place(event.clientX, event.clientY);
      if (window.top === window) sessionStorage.setItem('ki-cursor', event.clientX + ',' + event.clientY);
    }, true);
    addEventListener('mousedown', (event) => {
      const ripple = document.createElement('div');
      ripple.style.cssText = 'position:fixed;z-index:2147483646;pointer-events:none;width:44px;height:44px;border-radius:50%;'
        + 'border:3px solid rgba(37,99,235,.9);background:rgba(37,99,235,.25);left:' + (event.clientX - 22) + 'px;top:' + (event.clientY - 22) + 'px';
      (document.body || document.documentElement).append(ripple);
      ripple.animate([{ transform: 'scale(.3)', opacity: 1 }, { transform: 'scale(1.6)', opacity: 0 }], { duration: 450 }).finished
        .then(() => ripple.remove(), () => ripple.remove());
    }, true);
    document.documentElement.addEventListener('mouseleave', () => { cursor.style.display = 'none'; });
  };
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', draw); else draw();
};

function valueOf(value: TextValue | Step['value'] | undefined, values: Record<string, string>): string {
  if (!value) throw new Error('値がありません');
  if (value.kind === 'literal') return value.text;
  if (value.kind === 'param' || value.kind === 'secret') {
    const found = values[value.name];
    if (found === undefined) throw new Error('値が未指定です: ' + value.name);
    return found;
  }
  throw new Error('人への依頼は録画できません');
}

/** 画面に見えている文字を、OCRが読むのと同じ単位（テキストノード・入力欄の値）で集める。パスワード欄は伏字の点で返す。 */
const visibleLines = () => {
  const width = innerWidth;
  const height = innerHeight;
  const lines: { text: string; box: [number, number, number, number]; score: number }[] = [];
  const push = (text: string, rect: DOMRect) => {
    const value = text.replace(/\s+/g, ' ').trim();
    if (!value || rect.width < 1 || rect.height < 1 || rect.bottom < 0 || rect.right < 0 || rect.top > height || rect.left > width) return;
    lines.push({ text: value, box: [rect.left / width, rect.top / height, rect.width / width, rect.height / height], score: 0.99 });
  };
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || parent.closest('#ki-cursor, script, style, option')) continue;
    const style = getComputedStyle(parent);
    if (style.visibility === 'hidden' || style.display === 'none') continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    push(node.textContent ?? '', range.getBoundingClientRect());
  }
  for (const field of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select')) {
    const rect = field.getBoundingClientRect();
    if (field instanceof HTMLSelectElement) push(field.selectedOptions[0]?.text ?? '', rect);
    else if (field.type === 'password') push('●'.repeat(field.value.length), rect);
    else if (!['checkbox', 'radio', 'hidden', 'file'].includes(field.type)) push(field.value || field.placeholder, rect);
  }
  return lines;
};

/** 正解シナリオをデモアプリで実行し、録画と各ステップの時刻を作る。 */
async function perform(input: RecordInput, rawDir: string, cursor: boolean) {
  const { body } = input;
  const values = { ...demoValues, ...input.values };
  const browser = await chromium.launch({ executablePath: input.config.chromium });
  try {
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, recordVideo: { dir: rawDir, size: { width: 1280, height: 720 } } });
    await serveDemo(context);
    if (cursor) await context.addInitScript(cursorScript);
    const page = await context.newPage();
    // 録画は newPage の中で始まる。基準を後に取り、正解の時刻が映像より遅れないようにする。
    const origin = Date.now();
    const video = page.video();
    const locate = (target: Target): Locator => {
      const expression = locatorExpression(target);
      if (!expression) throw new Error('要素を特定できません');
      return new Function('page', 'return ' + expression)(page) as Locator;
    };
    let pointer = { x: 120, y: 120 };
    const glide = async (locator: Locator) => {
      await locator.scrollIntoViewIfNeeded();
      const box = await locator.boundingBox();
      if (!box) throw new Error('位置を取得できません');
      const to = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      const count = 28;
      for (let i = 1; i <= count; i++) {
        const t = i / count;
        const eased = t * t * (3 - 2 * t);
        await page.mouse.move(pointer.x + (to.x - pointer.x) * eased, pointer.y + (to.y - pointer.y) * eased);
        await sleep(18);
      }
      pointer = to;
      await sleep(220);
    };
    const check = async (expectations: Step['expect']) => {
      for (const e of expectations) {
        const located = e.target ? locate(e.target) : null;
        const text = e.text?.kind === 'literal' ? e.text.text : '';
        const pattern = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
        if (e.kind === 'visible') await expect(located!).toBeVisible();
        else if (e.kind === 'hidden') await expect(located!).toBeHidden();
        else if (e.kind === 'text') await expect(located ?? page.locator('body')).toContainText(text);
        else if (e.kind === 'url') await expect(page).toHaveURL(pattern);
        else await expect(page).toHaveTitle(pattern);
      }
    };

    const truth: RecordResult['truth'] = [];
    const snapshots: Snapshot[] = [];
    const snap = async () => {
      if (!input.snapshots) return;
      const timeUs = (Date.now() - origin) * 1000;
      const file = join(rawDir, 'snapshot-' + String(snapshots.length).padStart(3, '0') + '.png');
      await page.screenshot({ path: file });
      snapshots.push({ timeUs, file, lines: await page.evaluate(visibleLines) });
    };
    await sleep(800);
    await snap();
    for (const step of body.steps) {
      await sleep(700);
      const startUs = (Date.now() - origin) * 1000;
      if (step.when?.target) {
        const visible = await locate(step.when.target).isVisible();
        if (step.when.kind === 'visible' ? !visible : step.when.kind === 'hidden' ? visible : false) continue;
      }
      const target = step.resolved ?? step.target;
      switch (step.action) {
        case 'navigate': {
          const url = step.url?.kind === 'literal' ? step.url.text : '';
          const base = body.baseUrl.kind === 'literal' ? body.baseUrl.text : '';
          await page.goto(/^https?:/.test(url) ? url : base.replace(/\/+$/, '') + '/' + url.replace(/^\/+/, ''));
          break;
        }
        case 'click': case 'dblclick': case 'hover': case 'check': case 'uncheck': {
          const locator = locate(target!);
          await glide(locator);
          await locator[step.action]();
          break;
        }
        case 'fill': {
          const locator = locate(target!);
          await glide(locator);
          await locator.click();
          await locator.fill('');
          await locator.pressSequentially(valueOf(step.value, values), { delay: 90 });
          break;
        }
        case 'press':
          if (target) await locate(target).press(step.key!); else await page.keyboard.press(step.key!);
          break;
        case 'dialog': {
          const dismiss = step.value?.kind === 'literal' && step.value.text === 'dismiss';
          page.once('dialog', (dialog) => { void (dismiss ? dialog.dismiss() : dialog.accept()); });
          break;
        }
        case 'wait': case 'assert': break;
        default: throw new Error('録画できない操作です: ' + step.action);
      }
      await check(step.expect);
      truth.push({ stepId: step.id, startUs, endUs: (Date.now() - origin) * 1000 });
      await sleep(900);
      await snap();
    }
    await sleep(1200);
    const durationUs = (Date.now() - origin) * 1000;
    await context.close();
    return { raw: await video!.path(), truth, durationUs, snapshots };
  } finally {
    await browser.close();
  }
}

type Voice = { file: string; seconds: number };

async function synthesize(input: RecordInput, dir: string, truth: RecordResult['truth']) {
  const voices: (Voice & { at: number })[] = [];
  if (!input.narration || !hasSay()) return voices;
  const lead = input.variant?.narrationLead ?? 0.8;
  let free = 0;
  for (const item of truth) {
    const text = input.narration[item.stepId];
    if (!text) continue;
    const file = join(dir, 'voice-' + item.stepId + '.aiff');
    await run('/usr/bin/say', ['-v', 'Kyoko', '-o', file, text]);
    const probe = await run(input.config.ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
    const seconds = Number(probe.stdout.toString().trim());
    const at = Math.max(item.startUs / 1e6 - lead, free);
    voices.push({ file, seconds, at });
    free = at + seconds + 0.25;
  }
  return voices;
}

/**
 * 正解のシナリオをデモアプリで実行して画面を録画し、MP4（H.264、必要ならナレーション付き）にする。
 * 返す時刻は録画の先頭からのマイクロ秒。
 */
export async function recordDemo(input: RecordInput): Promise<RecordResult> {
  const variant = input.variant ?? {};
  const rawDir = join(input.dir, 'raw');
  await rm(rawDir, { recursive: true, force: true });
  await mkdir(rawDir, { recursive: true });
  const performed = await perform(input, rawDir, variant.cursor !== false);
  const { raw, snapshots } = performed;
  let { truth, durationUs } = performed;
  // 映像は最初のフレームから始まる。白紙のページでは描画が起きず、録画の開始が newPage より遅れることがある。
  // 実時間と映像の長さの差を遅れとみなし、正解の時刻を映像の時刻に合わせる。
  const probe = await run(input.config.ffprobe, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', raw]);
  const videoUs = Number(probe.stdout.toString().trim()) * 1_000_000;
  const lateUs = Number.isFinite(videoUs) ? durationUs - videoUs : 0;
  if (lateUs > 300_000) {
    const shift = (us: number) => Math.max(0, Math.round(us - lateUs));
    truth = truth.map((item) => ({ ...item, startUs: shift(item.startUs), endUs: shift(item.endUs) }));
    for (const snapshot of snapshots) snapshot.timeUs = shift(snapshot.timeUs);
    durationUs = shift(durationUs);
  }
  const voices = await synthesize(input, input.dir, truth);

  const framed = variant.frame === true;
  const filters = [framed
    ? 'pad=1920:1080:60:120:color=0x16181d,drawbox=x=0:y=0:w=1920:h=60:color=0x0d0f12:t=fill,'
      + 'drawbox=x=0:y=1020:w=1920:h=60:color=0x0d0f12:t=fill,drawbox=x=1400:y=120:w=440:h=248:color=0x34495e:t=fill,'
      + 'drawbox=x=1580:y=170:w=80:h=80:color=0xd9a77d:t=fill,drawbox=x=1540:y=262:w=160:h=90:color=0x5b7083:t=fill'
    : 'null'];
  const lowScale = variant.lowBitrate ? 2 / 3 : 1;
  if (variant.lowBitrate) filters.push('scale=1280:720');
  filters.push('format=yuv420p');
  const args = ['-v', 'error', '-y', '-i', raw, ...voices.flatMap((voice) => ['-i', voice.file])];
  const graph = ['[0:v]' + filters.join(',') + '[v]'];
  voices.forEach((voice, i) => graph.push('[' + (i + 1) + ':a]aresample=44100,adelay=' + Math.round(voice.at * 1000) + ':all=1[a' + i + ']'));
  if (voices.length > 0) {
    graph.push(voices.map((_, i) => '[a' + i + ']').join('') + 'amix=inputs=' + voices.length + ':normalize=0:duration=longest[a]');
  }
  const video = join(input.dir, (input.name ?? 'recording') + '.mp4');
  await run(input.config.ffmpeg, [
    ...args, '-filter_complex', graph.join(';'), '-map', '[v]', ...(voices.length > 0 ? ['-map', '[a]', '-c:a', 'aac', '-b:a', '128k'] : []),
    '-r', '25', '-c:v', 'libx264', '-preset', 'veryfast', ...(variant.lowBitrate ? ['-b:v', '1M', '-maxrate', '1M', '-bufsize', '2M'] : ['-crf', '20']),
    '-movflags', '+faststart', video,
  ], { timeoutMs: 300_000 });
  const roi = framed
    ? { x: Math.round(60 * lowScale), y: Math.round(120 * lowScale), width: Math.round(1280 * lowScale), height: Math.round(720 * lowScale) }
    : { x: 0, y: 0, width: 1280, height: 720 };
  return { video, truth, roi, durationUs, snapshots };
}
