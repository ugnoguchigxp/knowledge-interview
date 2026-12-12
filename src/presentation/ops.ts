/** 構成の部分更新と整合性の検査（純粋関数）。担当: domain */
import { isDeepStrictEqual } from 'node:util';
import { Value } from 'typebox/value';
import { Problem } from '../config.js';
import {
  maxPresentationUs, presentationSchema,
  type Chapter, type PresentationBody, type PresentationOp, type RectKeyframe, type Scene,
} from './contracts.js';
import { narrationCaptions } from './draft.js';
import { buildTimeline } from './time.js';

const notFound = (what: string, id: string) => new Problem(404, what + '「' + id + '」が見つかりません。');
const clamp = (index: number, max: number) => Math.min(Math.max(0, Math.trunc(index)), max);

function chapterOf(body: PresentationBody, id: string): Chapter {
  const chapter = body.chapters.find((c) => c.id === id);
  if (!chapter) throw notFound('章', id);
  return chapter;
}

function locate(body: PresentationBody, sceneId: string): { chapter: Chapter; index: number; scene: Scene } {
  for (const chapter of body.chapters) {
    const index = chapter.scenes.findIndex((s) => s.id === sceneId);
    if (index >= 0) return { chapter, index, scene: chapter.scenes[index]! };
  }
  throw notFound('場面', sceneId);
}

function upsert<T extends { id: string }>(list: T[], value: T) {
  const index = list.findIndex((entry) => entry.id === value.id);
  if (index >= 0) list[index] = value; else list.push(value);
}

function remove<T extends { id: string }>(list: T[], id: string, what: string) {
  const index = list.findIndex((entry) => entry.id === id);
  if (index < 0) throw notFound(what, id);
  list.splice(index, 1);
}

/** 文・区切り・時刻・IDまで生成時のままかを、変更前の語りと尺で確かめる。 */
function hasGeneratedCaptions(scene: Scene): boolean {
  if (scene.narration?.kind !== 'tts' || !scene.narration.text.trim()) return false;
  return isDeepStrictEqual(scene.captions, narrationCaptions(scene));
}

function apply(body: PresentationBody, op: PresentationOp) {
  switch (op.op) {
    case 'setTitle':
      body.title = op.title;
      if (op.description !== undefined) body.description = op.description;
      return;
    case 'setSettings':
      body.settings = op.settings;
      return;
    case 'insertChapter':
      body.chapters.splice(clamp(op.index, body.chapters.length), 0, op.chapter);
      return;
    case 'setChapter':
      chapterOf(body, op.chapterId).title = op.title;
      return;
    case 'removeChapter': {
      const chapter = chapterOf(body, op.chapterId);
      if (body.chapters.length <= 1) throw new Problem(400, '最後の章は削除できません。');
      body.chapters.splice(body.chapters.indexOf(chapter), 1);
      return;
    }
    case 'moveChapter': {
      const chapter = chapterOf(body, op.chapterId);
      body.chapters.splice(body.chapters.indexOf(chapter), 1);
      body.chapters.splice(clamp(op.index, body.chapters.length), 0, chapter);
      return;
    }
    case 'insertScene': {
      const chapter = chapterOf(body, op.chapterId);
      chapter.scenes.splice(clamp(op.index, chapter.scenes.length), 0, op.scene);
      return;
    }
    case 'setScene': {
      const { chapter, index } = locate(body, op.scene.id);
      chapter.scenes[index] = op.scene;
      return;
    }
    case 'setNarration':
    case 'patchScene': {
      const { chapter, index, scene } = locate(body, op.sceneId);
      const patch = op.op === 'setNarration' ? { narration: op.narration }
        : Object.fromEntries(Object.entries(op.patch).filter(([key, value]) => key !== 'id' && value !== undefined));
      const next = { ...scene, ...patch } as Scene;
      const changed = 'narration' in patch || next.durationUs !== scene.durationUs;
      const create = 'narration' in patch && !scene.captions.length;
      if (changed && !('captions' in patch) && next.narration?.kind === 'tts' && (create || hasGeneratedCaptions(scene))) {
        next.captions = narrationCaptions(next);
      }
      chapter.scenes[index] = next;
      return;
    }
    case 'removeScene': {
      const { chapter, index } = locate(body, op.sceneId);
      if (chapter.scenes.length <= 1) throw new Problem(400, '章の最後の場面は削除できません。章ごと削除してください。');
      chapter.scenes.splice(index, 1);
      return;
    }
    case 'moveScene': {
      const { chapter, index, scene } = locate(body, op.sceneId);
      const target = chapterOf(body, op.chapterId);
      if (chapter.scenes.length <= 1 && chapter !== target) throw new Problem(400, '章の最後の場面は別の章へ移せません。');
      chapter.scenes.splice(index, 1);
      target.scenes.splice(clamp(op.index, target.scenes.length), 0, scene);
      return;
    }
    case 'setOverlay':
      upsert(locate(body, op.sceneId).scene.overlays, op.overlay);
      return;
    case 'removeOverlay':
      remove(locate(body, op.sceneId).scene.overlays, op.overlayId, '注釈');
      return;
    case 'setCaption':
      upsert(locate(body, op.sceneId).scene.captions, op.caption);
      return;
    case 'removeCaption':
      remove(locate(body, op.sceneId).scene.captions, op.captionId, '字幕');
      return;
    case 'syncCaptions': {
      const { scene } = locate(body, op.sceneId);
      scene.captions = narrationCaptions(scene);
      return;
    }
  }
}

/** 操作を順に適用した新しい本文を返す（入力は変更しない）。対象がなければ Problem(404)、不正なら Problem(400)。 */
export function applyOps(body: PresentationBody, ops: readonly PresentationOp[]): PresentationBody {
  const next = structuredClone(body);
  for (const op of ops) apply(next, structuredClone(op));
  return next;
}

function checkKeyframes(frames: readonly RectKeyframe[] | undefined, durationUs: number, label: string) {
  for (const frame of frames ?? []) {
    if (frame.atUs > durationUs) throw new Problem(400, label + 'のキーフレームの時刻が場面の尺を超えています。');
  }
}

/** スキーマと整合性（識別子の重複、時間範囲、尺の上限）を検査する。不正なら Problem(400)。 */
export function validatePresentation(body: PresentationBody, maxUs: number = maxPresentationUs): void {
  if (!Value.Check(presentationSchema, body)) {
    const first = [...Value.Errors(presentationSchema, body)][0] as { instancePath?: string; message?: string } | undefined;
    throw new Problem(400, '構成データの形式が正しくありません。' + (first ? '（' + (first.instancePath || '/') + ' ' + (first.message ?? '') + '）' : ''));
  }
  const ids = new Set<string>();
  const unique = (id: string, what: string) => {
    if (ids.has(id)) throw new Problem(400, what + 'の識別子「' + id + '」が重複しています。');
    ids.add(id);
  };
  for (const chapter of body.chapters) {
    unique(chapter.id, '章');
    for (const scene of chapter.scenes) {
      unique(scene.id, '場面');
      const place = '場面「' + scene.id + '」';
      for (const caption of scene.captions) {
        unique(caption.id, '字幕');
        if (caption.startUs >= caption.endUs) throw new Problem(400, place + 'の字幕「' + caption.id + '」は開始が終了より前でなければなりません。');
        if (caption.endUs > scene.durationUs) throw new Problem(400, place + 'の字幕「' + caption.id + '」が場面の尺を超えています。');
      }
      for (const overlay of scene.overlays) {
        unique(overlay.id, '注釈');
        if (overlay.startUs >= overlay.endUs) throw new Problem(400, place + 'の注釈「' + overlay.id + '」は開始が終了より前でなければなりません。');
        if (overlay.endUs > scene.durationUs) throw new Problem(400, place + 'の注釈「' + overlay.id + '」が場面の尺を超えています。');
        checkKeyframes(overlay.area, scene.durationUs, place + 'の注釈「' + overlay.id + '」');
      }
      const visual = scene.visual;
      if (visual.kind === 'clip' && visual.inUs >= visual.outUs) {
        throw new Problem(400, place + 'のクリップは開始（inUs）が終了（outUs）より前でなければなりません。');
      }
      if (visual.kind === 'clip' || visual.kind === 'still') checkKeyframes(visual.view, scene.durationUs, place + 'の表示範囲');
    }
  }
  const total = buildTimeline(body).totalUs;
  if (total > maxUs) {
    throw new Problem(400, '動画の総尺（' + Math.ceil(total / 1_000_000) + '秒）が上限（' + Math.floor(maxUs / 1_000_000) + '秒）を超えています。');
  }
}
