import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { Problem, type Config } from './config.js';
import type { Job, SceneKind, ScreenSettings, Step } from './contracts.js';
import { maskScreenImage, secretRegionsFor } from './image-egress.js';
import { selectKeyframes } from './keyframes.js';
import { KEYFRAME_LIMITS } from './keyframe-tuning.js';
import { containedPath, extractFrames, type FrameSample } from './media.js';
import { localModel } from './providers.js';
import type { Redactor } from './redact.js';
import { sceneLabels } from './scene-timeline.js';
import type { ScreenFrame, ScreenSample } from './screen.js';
import { TEXT_COMPARE } from './screen-tuning.js';
import { cleanOcrLines, matchedSecretBoxes, secretValueBoxes, type OcrLine } from './steps.js';
import type { Asset, StoredEvidence } from './store.js';

type Moment = Pick<FrameSample, 'pts' | 'timeBase' | 'timeUs'> & { kind: SceneKind };
export type ScenePlan = { moments: Moment[]; roi: ScreenSettings['roi'] };

/** 安定した状態に入った実フレームを使う。操作手順の件数上限・代表画像の密度制限を適用しない。 */
export function screenScenes(sample: ScreenSample): ScenePlan {
  const moments: Moment[] = [];
  const add = (frame: ScreenFrame, kind: SceneKind) => {
    const { pts, timeBase, timeUs } = frame;
    if (moments.at(-1)?.pts !== pts) moments.push({ pts, timeBase, timeUs, kind });
  };
  if (sample.frames[0]) add(sample.frames[0], 'start');
  const first = sample.states[0]?.first;
  if (first && first.pts !== sample.frames[0]?.pts) add(first, 'state');
  for (const t of sample.transitions) {
    const area = t.changed.reduce((sum, box) => sum + box.width * box.height, 0);
    add(t.after, t.scroll ? 'scroll' : t.typing ? 'typing' :
      area >= sample.width * sample.height * TEXT_COMPARE.switchedArea ? 'cut' : 'state');
  }
  return { moments, roi: sample.roi };
}

export function cameraScenes(frames: FrameSample[], durationUs: number, config: Config): ScenePlan {
  const moments: Moment[] = [];
  const first = frames[0];
  if (first) moments.push({ pts: first.pts, timeBase: first.timeBase, timeUs: first.timeUs, kind: 'start' });
  selectKeyframes(frames, { durationUs, max: config.keyframeMax, perMinute: config.keyframePerMinute,
    onChange({ pts, timeBase, timeUs }, cause) {
      if (cause !== 'fallback' && pts !== moments.at(-1)?.pts) moments.push({ pts, timeBase, timeUs, kind: cause });
    },
  });
  return { moments, roi: null };
}

type Options = {
  config: Config; asset: Asset; original: string; directory: string; prefix: string; plan: ScenePlan;
  steps: Step[]; existing: StoredEvidence[]; section: Job['section']; signal: AbortSignal; redactor: Redactor;
  progress?: (done: number, total: number) => void;
  ocr?: (paths: string[]) => Promise<OcrLine[][]>;
};

/** 時系列 WebP は端末内で作成する。秘匿処理前の一時画像を公開せず、処理中の枚数だけを制限する。 */
export async function captureScenes(input: Options): Promise<StoredEvidence[]> {
  const { config, asset, original, directory, prefix, plan, signal, redactor, section } = input;
  const video = asset.info.video;
  if (!video) throw new Problem(422, '映像がありません。');
  const screen = asset.capture === 'screen';
  const reader = input.ocr ?? (config.python && config.ocrModel && (screen || !redactor.empty) ?
    async (paths: string[]) => localModel(config, 'ocr-lines', config.ocrModel!, { paths }, signal) : null);
  if (!reader && !redactor.empty) throw new Problem(422, '登録済みの秘密情報を保護するため、画像の保存には OCR が必要です。');
  const moments = plan.moments.filter(frame => (!section || frame.timeUs >= section.startUs && frame.timeUs <= section.endUs)
    && !asset.keyframeExclusions.some(e => Math.abs(e.timeUs - frame.timeUs) <= KEYFRAME_LIMITS.exclusionRadiusSeconds * 1e6));
  const boxes = secretRegionsFor({ steps: input.steps,
    keyframes: moments.map(m => ({ timeUs: m.timeUs, evidenceId: m.pts, cause: 'state' })) });
  const previous = new Map(input.existing.filter(e => e.scene).map(e => [e.pts, e]));
  const work = containedPath(directory, prefix + '-scene-work');
  const saved: StoredEvidence[] = [];
  const created: string[] = [];
  await mkdir(work, { mode: 0o700 });
  try {
    // 連番の途中が欠けたときは別の時刻に誤って対応付けない。シークなしで選び直す。
    const batchSize = 128;
    for (let start = 0; start < moments.length; start += batchSize) {
      signal.throwIfAborted();
      const batch = moments.slice(start, start + batchSize);
      const frames = batch.map(m => ({ ...m, change: 0, quality: 0 }));
      const files = batch.map((_, i) => join(work, 'frame-' + String(i).padStart(4, '0') + '.png'));
      const extract = async (seek: number) => {
        await extractFrames(config, original, asset.info, frames, join(work, 'frame-%04d.png'), signal, seek);
        return !!(await stat(files.at(-1)!).catch(() => null))?.size;
      };
      const seek = Math.max(0, batch[0].timeUs - 3e6);
      if (!await extract(seek) && (!seek || !await extract(0))) throw new Problem(422, '原本と場面画像の時刻を照合できませんでした。');
      for (let i = 0; i < batch.length; i += 16) {
        const paths = files.slice(i, i + 16);
        const roi = plan.roi;
        if (roi) for (const [index, source] of paths.entries()) {
          const dest = join(work, 'crop-' + index + '.png');
          await sharp(source).extract({ left: roi.x, top: roi.y, width: roi.width, height: roi.height }).png().toFile(dest);
          paths[index] = dest;
        }
        const raw = reader ? await reader(paths) : paths.map(() => []);
        if (!Array.isArray(raw) || raw.length !== paths.length || !raw.every(Array.isArray)) {
          throw new Problem(502, '場面画像の文字を確認できませんでした。');
        }
        for (const [j, path] of paths.entries()) {
          signal.throwIfAborted();
          const frame = batch[i + j];
          const lines = cleanOcrLines(raw[j]);
          const extraBoxes = boxes.get(frame.pts);
          let source = path;
          if (matchedSecretBoxes(lines, redactor).length || screen && (secretValueBoxes(lines).length || extraBoxes?.length)) {
            source = join(work, 'masked.png');
            await maskScreenImage(config, path, source, { redactor, lines, extraBoxes, signal });
          }
          const data = await sharp(source).webp({ quality: 90, effort: 2, smartSubsample: true }).toBuffer();
          const old = previous.get(frame.pts);
          if (old?.scene?.kind === frame.kind && old.scene.capture === asset.capture
            && JSON.stringify(old.scene.roi) === JSON.stringify(roi)
            && data.equals(await readFile(containedPath(directory, old.path)).catch(() => Buffer.alloc(0)))) {
            saved.push(old);
            continue;
          }
          const file = prefix + '-timeline-' + String(saved.length).padStart(5, '0') + '.webp';
          const output = containedPath(directory, file);
          created.push(output);
          await writeFile(output, data, { mode: 0o600 });
          saved.push({ id: randomUUID(), assetId: asset.id, kind: 'image', path: file,
            scene: { kind: frame.kind, capture: asset.capture, roi }, startUs: frame.timeUs, endUs: null, pts: frame.pts,
            timeBase: frame.timeBase, streamIndex: video.index, parentId: null, reason: '時系列　' + sceneLabels[frame.kind] });
        }
        input.progress?.(saved.length, moments.length);
      }
      await Promise.all(files.map(path => rm(path, { force: true })));
    }
    signal.throwIfAborted();
    return saved;
  } catch (error) {
    await Promise.all(created.map(file => rm(file, { force: true })));
    throw error;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
