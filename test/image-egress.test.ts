import assert from 'node:assert/strict';
import { readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { Step } from '../src/contracts.js';
import { maskScreenImage, prepareKnowledgeImages, secretRegionsFor, type OutgoingImage } from '../src/image-egress.js';
import { run } from '../src/process.js';
import { Redactor } from '../src/redact.js';
import type { OcrLine } from '../src/steps.js';
import { temporary, testConfig } from './fixtures.js';

const secret = 'Kn0wl-CANARY-7f3e-秘密';
const redactor = new Redactor([{ name: 'MEMO', value: secret }]);
const empty = new Redactor([]);
const allow = () => true;
const line = (text: string, box: [number, number, number, number] = [0.1, 0.1, 0.4, 0.1]): OcrLine => ({ text, box, score: 0.99 });

async function setup() {
  const dir = await temporary();
  const config = testConfig(dir.path);
  const png = async (name: string, size = '640x360', color = 'white') => {
    const path = join(dir.path, name);
    await run(config.ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${color}:s=${size}`, '-frames:v', '1', path]);
    return path;
  };
  const image = (id: string, path: string, capture: OutgoingImage['capture'], extra: Partial<OutgoingImage> = {}): OutgoingImage =>
    ({ evidenceId: id, path, timeUs: 1_000_000, appearances: [], capture, ...extra });
  const work = join(dir.path, 'work');
  /** 画像の指定の位置の明るさ（0〜255）。JPEGの dataUrl から読む。 */
  const luma = async (dataUrl: string, x: number, y: number) => {
    const file = join(dir.path, 'probe-' + Math.random().toString(36).slice(2) + '.jpg');
    await writeFile(file, Buffer.from(dataUrl.split(',')[1], 'base64'));
    const { stdout } = await run(config.ffmpeg, ['-v', 'error', '-i', file, '-vf', `format=gray,crop=1:1:${x}:${y}`, '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    return stdout[0];
  };
  const size = async (dataUrl: string) => {
    const file = join(dir.path, 'size-' + Math.random().toString(36).slice(2) + '.jpg');
    await writeFile(file, Buffer.from(dataUrl.split(',')[1], 'base64'));
    const { stdout } = await run(config.ffprobe, ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', file]);
    const [width, height] = stdout.toString().trim().split('x').map(Number);
    return { width, height };
  };
  const leftovers = async () => (await readdir(work).catch(() => [])).length;
  return { dir, config, png, image, work, luma, size, leftovers };
}

test('1: a frame showing a registered secret is not sent, and the value is nowhere in the output', async () => {
  const s = await setup();
  try {
    const clean = await s.png('clean.png');
    const leaky = await s.png('leaky.png');
    // OCRは送る大きさに縮めた写しを読むので、渡した画像の順（2枚目が値の写った画像）で答える
    const ocr = async (paths: string[]) => paths.map((_path, index) => index === 1 ? [line('メモ: ' + secret)] : [line('点検記録')]);
    const result = await prepareKnowledgeImages({
      config: s.config, allowed: allow, redactor, consent: true, workDir: s.work, signal: new AbortController().signal, ocrLines: ocr,
      images: [s.image('e-clean', clean, 'camera'), s.image('e-leaky', leaky, 'camera')],
    });
    assert.deepEqual(result.images.map((image) => image.evidenceId), ['e-clean']);
    assert.deepEqual(result.sent, [{ kind: 'frame', count: 1 }]);
    const serialized = JSON.stringify(result);
    assert.ok(!serialized.includes(secret));
    assert.ok(!serialized.includes('e-leaky'));
    assert.equal(result.images[0].ocr, '点検記録');
    assert.ok(result.notices.length > 0);
    assert.equal(await s.leftovers(), 0);
  } finally { await s.dir.cleanup(); }
});

test('2: secrets registered but no OCR available means no camera image is sent', async () => {
  const s = await setup();
  try {
    const a = await s.png('a.png');
    const noModel = await prepareKnowledgeImages({
      config: s.config, allowed: allow, redactor, consent: true, workDir: s.work, signal: new AbortController().signal,
      images: [s.image('a', a, 'camera')],
    });
    assert.equal(noModel.images.length, 0);
    assert.deepEqual(noModel.sent, []);
    assert.ok(noModel.notices.length > 0);
    const failing = await prepareKnowledgeImages({
      config: s.config, allowed: allow, redactor, consent: true, workDir: s.work, signal: new AbortController().signal,
      ocrLines: async () => { throw new Error('OCR failed'); }, images: [s.image('a', a, 'camera')],
    });
    assert.equal(failing.images.length, 0);
    // 秘密情報が登録されていなければ、OCRがなくても送れる（ocr は null）
    const open = await prepareKnowledgeImages({
      config: s.config, allowed: allow, redactor: empty, consent: true, workDir: s.work, signal: new AbortController().signal,
      ocrLines: async () => { throw new Error('OCR failed'); }, images: [s.image('a', a, 'camera')],
    });
    assert.equal(open.images.length, 1);
    assert.equal(open.images[0].ocr, null);
    assert.equal(await s.leftovers(), 0);
  } finally { await s.dir.cleanup(); }
});

test('5: an OCR misread of one character lets the image through (documented residual risk)', async () => {
  const s = await setup();
  try {
    const a = await s.png('a.png');
    const misread = secret.replace('7f3e', '7f3c');
    const result = await prepareKnowledgeImages({
      config: s.config, allowed: allow, redactor, consent: true, workDir: s.work, signal: new AbortController().signal,
      ocrLines: async (paths) => paths.map(() => [line('メモ: ' + misread)]), images: [s.image('a', a, 'camera')],
    });
    assert.equal(result.images.length, 1);
  } finally { await s.dir.cleanup(); }
});

test('6: with secrets and OCR present, OCR runs for every image that is sent', async () => {
  const s = await setup();
  try {
    const paths = [await s.png('1.png'), await s.png('2.png'), await s.png('3.png')];
    const asked: string[] = [];
    const result = await prepareKnowledgeImages({
      config: s.config, allowed: allow, redactor, consent: true, workDir: s.work, signal: new AbortController().signal,
      ocrLines: async (batch) => { asked.push(...batch); return batch.map(() => [line('文字')]); },
      images: [s.image('1', paths[0], 'camera'), s.image('2', paths[1], 'screen'), s.image('3', paths[2], 'camera')],
    });
    assert.equal(result.images.length, 3);
    // 判定は外へ出る画像（作業ディレクトリ内の、長辺1280以下に縮めたJPEG）に対して行う
    assert.equal(asked.length, 3);
    assert.ok(asked.every((path) => path.startsWith(s.work) && path.endsWith('.jpg')));
    assert.deepEqual(result.sent.map((entry) => entry.kind).sort(), ['frame', 'screen-image']);
    assert.equal(result.sent.find((entry) => entry.kind === 'frame')?.count, 2);
  } finally { await s.dir.cleanup(); }
});

test('permission denied and missing consent drop images', async () => {
  const s = await setup();
  try {
    const a = await s.png('a.png');
    const b = await s.png('b.png');
    const images = [s.image('a', a, 'camera'), s.image('b', b, 'screen')];
    const base = { config: s.config, redactor: empty, workDir: s.work, signal: new AbortController().signal, images };
    const none = await prepareKnowledgeImages({ ...base, allowed: () => false, consent: true });
    assert.equal(none.images.length, 0);
    assert.deepEqual(none.sent, []);
    assert.ok(none.notices.length >= 2);
    const onlyScreen = await prepareKnowledgeImages({ ...base, allowed: (kind) => kind === 'screen-image', consent: true });
    assert.deepEqual(onlyScreen.images.map((image) => image.evidenceId), ['b']);
    const noConsent = await prepareKnowledgeImages({ ...base, allowed: allow, consent: false });
    assert.deepEqual(noConsent.images.map((image) => image.evidenceId), ['b']);
    assert.ok(noConsent.notices.some((notice) => notice.includes('同意')));
    assert.equal(await s.leftovers(), 0);
  } finally { await s.dir.cleanup(); }
});

test('screen images are masked at send time (matched lines, value boxes, carried regions); other pixels stay', async () => {
  const s = await setup();
  try {
    const path = await s.png('screen.png', '640x360', 'white');
    const lines = [
      line('メモ: ' + secret, [0.1, 0.1, 0.3, 0.1]),
      line('パスワード', [0.1, 0.4, 0.1, 0.05]), line('hunter2value', [0.25, 0.4, 0.2, 0.05]),
      line('一般の文字', [0.1, 0.7, 0.2, 0.05]),
    ];
    const result = await prepareKnowledgeImages({
      config: s.config, allowed: allow, redactor, consent: true, workDir: s.work, signal: new AbortController().signal,
      ocrLines: async (paths) => paths.map(() => lines),
      images: [s.image('screen', path, 'screen', { secretRegions: [{ x: 0.7, y: 0.1, w: 0.2, h: 0.1 }] })],
    });
    assert.equal(result.images.length, 1);
    const { dataUrl, ocr } = result.images[0];
    assert.ok(await s.luma(dataUrl, 128, 54) < 40, 'matched line is painted');
    assert.ok(await s.luma(dataUrl, 240, 150) < 40, 'value next to the secret label is painted');
    assert.ok(await s.luma(dataUrl, Math.round(0.8 * 640), 54) < 40, 'carried region is painted');
    assert.ok(await s.luma(dataUrl, 100, 270) > 200, 'unrelated area stays');
    assert.ok(!ocr!.includes(secret) && !ocr!.includes('hunter2value'));
    assert.ok(ocr!.includes('一般の文字'));
    assert.deepEqual(result.sent, [{ kind: 'screen-image', count: 1 }]);
    // OCRできない画面画像は、秘密情報が登録されていれば送らない
    const failed = await prepareKnowledgeImages({
      config: s.config, allowed: allow, redactor, consent: true, workDir: s.work, signal: new AbortController().signal,
      ocrLines: async () => { throw new Error('x'); }, images: [s.image('screen', path, 'screen')],
    });
    assert.equal(failed.images.length, 0);
    assert.equal(await s.leftovers(), 0);
  } finally { await s.dir.cleanup(); }
});

test('maskScreenImage paints the matched line into the output file', async () => {
  const s = await setup();
  try {
    const path = await s.png('in.png', '400x200');
    const out = join(s.dir.path, 'out.png');
    await maskScreenImage(s.config, path, out, { redactor, lines: [line(secret, [0.25, 0.25, 0.5, 0.2])], signal: new AbortController().signal });
    const { stdout } = await run(s.config.ffmpeg, ['-v', 'error', '-i', out, '-vf', 'format=gray,crop=1:1:200:70', '-f', 'rawvideo', '-pix_fmt', 'gray', '-']);
    assert.ok(stdout[0] < 30);
  } finally { await s.dir.cleanup(); }
});

test('output is a JPEG with its long edge at most 1280', async () => {
  const s = await setup();
  try {
    const wide = await s.png('wide.png', '2560x1440');
    const tall = await s.png('tall.png', '700x1900');
    const small = await s.png('small.png', '320x240');
    const result = await prepareKnowledgeImages({
      config: s.config, allowed: allow, redactor: empty, consent: true, workDir: s.work, signal: new AbortController().signal,
      images: [s.image('w', wide, 'camera'), s.image('t', tall, 'screen'), s.image('s', small, 'camera')],
    });
    assert.equal(result.images.length, 3);
    for (const image of result.images) {
      assert.ok(image.dataUrl.startsWith('data:image/jpeg;base64,'));
      const { width, height } = await s.size(image.dataUrl);
      assert.ok(Math.max(width, height) <= 1280);
    }
    assert.deepEqual(await s.size(result.images[2].dataUrl), { width: 320, height: 240 });
    assert.equal(await s.leftovers(), 0);
  } finally { await s.dir.cleanup(); }
});

test('secretRegionsFor carries a secret step region to later keyframes until the next full-page change', () => {
  const secretStep = { id: 's1', action: 'fill', value: { kind: 'secret', name: 'PASSWORD' }, target: { box: [0.2, 0.3, 0.4, 0.05] },
    span: { startUs: 2_000_000, endUs: 3_000_000 } } as unknown as Step;
  const plain = { id: 's2', action: 'click', span: { startUs: 4_000_000, endUs: 4_500_000 } } as unknown as Step;
  const keyframes = [
    { evidenceId: 'before', timeUs: 1_000_000, cause: 'cut' as const },
    { evidenceId: 'during', timeUs: 2_500_000, cause: 'overlay' as const },
    { evidenceId: 'later', timeUs: 5_000_000, cause: 'gradual' as const },
    { evidenceId: 'next-page', timeUs: 6_000_000, cause: 'cut' as const },
    { evidenceId: 'after', timeUs: 7_000_000, cause: 'state' as const },
  ];
  const regions = secretRegionsFor({ steps: [secretStep, plain], keyframes });
  assert.deepEqual([...regions.keys()].sort(), ['during', 'later']);
  const [box] = regions.get('later')!;
  assert.ok(box.x < 0.2 && box.x + box.w > 0.6 && box.y < 0.3);
});
