/** 読みやすさと整合性の検査（ブラウザを使わない段）。担当: domain */
import type { Caption, LintIssue, PresentationBody, RectKeyframe, Scene } from './contracts.js';

/** 字幕1行あたりの最大文字数（全角）。 */
export const captionLineChars = 24;
export const captionMaxLines = 2;
/** 字幕の表示速度の基準（1秒あたりの文字数）。 */
export const captionRateError = 5;
export const captionRateWarning = 4;
/** 字幕1枚の最短の表示時間。 */
export const captionMinUs = 1_500_000;
/** 語りの読み上げ速度（1秒あたりの文字数）。 */
export const speechCharsPerSecond = 6;
export const glossaryLimit = 5;

/** 空白や制御文字だけの字幕は、映像やVTTに表示する本文として数えない。 */
const visibleText = (text: string) => text.replace(/[\s\p{Cc}\p{Cf}]/gu, '');
export const charCount = (text: string) => [...visibleText(text)].length;
/** 字幕の行数。改行で区切り、各行は24字で折り返す。 */
export function captionLines(text: string): number {
  return text.split(/\r?\n/u).reduce((sum, line) => sum + Math.max(1, Math.ceil([...line].length / captionLineChars)), 0);
}
/** TTSの語りの推定時間（マイクロ秒）。 */
export const speechUs = (text: string) => Math.ceil(charCount(text) * 1_000_000 / speechCharsPerSecond);
/** 字幕を1秒あたり4文字で読むのに要する時間（最短1.5秒）。 */
export const captionNeedUs = (text: string) => Math.max(captionMinUs, Math.ceil(charCount(text) * 1_000_000 / captionRateWarning));

export function lintPresentation(body: PresentationBody): LintIssue[] {
  const issues: LintIssue[] = [];
  for (const chapter of body.chapters) {
    for (const scene of chapter.scenes) {
      const add = (level: LintIssue['level'], code: string, message: string, extra: Partial<LintIssue> = {}) =>
        issues.push({ level, code, message: '場面「' + scene.id + '」: ' + message, chapterId: chapter.id, sceneId: scene.id, ...extra });
      lintScene(scene, add);
    }
  }
  return issues;
}

type Add = (level: LintIssue['level'], code: string, message: string, extra?: Partial<LintIssue>) => void;

function keyframesOutside(frames: readonly RectKeyframe[] | undefined, durationUs: number) {
  return (frames ?? []).some((frame) => frame.atUs > durationUs);
}

function lintScene(scene: Scene, add: Add) {
  const duration = scene.durationUs;
  const captions = scene.captions.toSorted((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);
  lintCaptions(captions, duration, add);

  for (const overlay of scene.overlays) {
    const extra = { overlayId: overlay.id };
    if (overlay.startUs >= overlay.endUs) {
      add('error', 'overlay-invalid-range', '注釈「' + overlay.id + '」の開始が終了より前になっていません。', extra);
    } else if (overlay.endUs > duration) {
      add('error', 'overlay-out-of-range', '注釈「' + overlay.id + '」が場面の尺を超えています。', extra);
    }
    if (keyframesOutside(overlay.area, duration)) {
      add('error', 'overlay-keyframe-out-of-range', '注釈「' + overlay.id + '」のキーフレームが場面の尺を超えています。', extra);
    }
  }
  if (scene.overlays.some((overlay) => overlay.kind === 'mask' || overlay.kind === 'blur')) {
    add('warning', 'mask-needs-check', '隠す注釈（mask / blur）があります。公開には人の確認が必要です。');
  }

  const visual = scene.visual;
  if ((visual.kind === 'clip' || visual.kind === 'still') && keyframesOutside(visual.view, duration)) {
    add('error', 'view-keyframe-out-of-range', '表示範囲のキーフレームが場面の尺を超えています。');
  }
  if (visual.kind === 'clip' && visual.inUs >= visual.outUs) {
    add('error', 'clip-invalid-range', 'クリップの開始（inUs）が終了（outUs）より前になっていません。');
  }
  if (visual.kind === 'slide') {
    if (visual.bullets.length >= 7) add('warning', 'slide-too-many-bullets', '箇条書きが' + visual.bullets.length + '件あり、詰め込みすぎです。');
    if ([...visual.heading].length > 60) add('warning', 'slide-heading-too-long', '見出しが60字を超えています。');
    if (visual.bullets.some((bullet) => [...bullet].length > 100)) add('warning', 'slide-bullet-too-long', '100字を超える箇条書きがあります。');
  }
  if (visual.kind === 'title' && [...visual.title].length > 60) {
    add('warning', 'title-too-long', 'タイトルが60字を超えています。');
  }

  if (scene.glossary.length > glossaryLimit) {
    add('error', 'glossary-too-many', '用語の注記が' + scene.glossary.length + '件あります（上限' + glossaryLimit + '件）。');
  }
  if (scene.narration?.kind === 'tts' && speechUs(scene.narration.text) > duration) {
    add('error', 'narration-too-long', '語りの推定時間（' + (speechUs(scene.narration.text) / 1e6).toFixed(1)
      + '秒）が場面の尺（' + (duration / 1e6).toFixed(1) + '秒）を超えています。');
  }
  if (scene.narration && !captions.length) {
    add('error', 'captions-missing', '語りがある場面には字幕が必要です。字幕を追加してください。');
  } else if (scene.narration?.kind === 'tts' && captions.every((caption) => charCount(caption.text))
    && visibleText(captions.map((caption) => caption.text).join('')) !== visibleText(scene.narration.text)) {
    add('warning', 'captions-narration-mismatch', '字幕と合成音声の文が異なります。内容が合っているか確認してください。');
  }
}

export function lintCaptions(captions: readonly Caption[], duration: number, add: Add) {
  let previous: Caption | undefined;
  for (const caption of captions) {
    const extra = { captionId: caption.id };
    const length = caption.endUs - caption.startUs;
    const characters = charCount(caption.text);
    if (!characters) add('error', 'caption-empty', '字幕「' + caption.id + '」に表示する文を入力してください。', extra);
    if (caption.startUs >= caption.endUs) {
      add('error', 'caption-invalid-range', '字幕「' + caption.id + '」の開始が終了より前になっていません。', extra);
    } else {
      if (previous && caption.startUs < previous.endUs) {
        add('error', 'caption-overlap', '字幕「' + caption.id + '」が字幕「' + previous.id + '」と時間が重なっています。', extra);
      }
      if (!previous || caption.endUs > previous.endUs) previous = caption;
      if (caption.endUs > duration) add('error', 'caption-out-of-range', '字幕「' + caption.id + '」が場面の尺を超えています。', extra);
      const rate = characters / (length / 1_000_000);
      if (rate > captionRateError) {
        add('error', 'caption-too-fast', '字幕「' + caption.id + '」が速すぎます（毎秒' + rate.toFixed(1) + '文字、上限' + captionRateError + '文字）。', extra);
      } else if (rate > captionRateWarning) {
        add('warning', 'caption-fast', '字幕「' + caption.id + '」がやや速めです（毎秒' + rate.toFixed(1) + '文字）。', extra);
      }
      if (length < captionMinUs) {
        add('warning', 'caption-too-short', '字幕「' + caption.id + '」の表示時間が1.5秒未満です。', extra);
      }
    }
    if (captionLines(caption.text) > captionMaxLines) {
      add('error', 'caption-too-long', '字幕「' + caption.id + '」が' + captionMaxLines + '行×' + captionLineChars + '字に収まりません。', extra);
    }
  }
}
