/** 公開の条件（純粋関数）。担当: domain */
import type { GateInput, GateProblem, GateReport, PresentationBody, Scene } from './contracts.js';

/** 人物が映りうる主映像（動画・画像の証拠）か。種類が分からない証拠は、映りうるものとして扱う。 */
function showsPeople(scene: Scene, input: GateInput): boolean {
  const evidenceIds = [
    ...(scene.visual.kind === 'clip' || scene.visual.kind === 'still' ? [scene.visual.evidenceId] : []),
    ...(scene.pip ? [scene.pip.evidenceId] : []),
  ];
  return evidenceIds.some((id) => input.evidenceKinds.get(id) !== 'audio');
}

/** 話者が未対応の区間や、配布同意のない声を公開しない。動画編集でも同じ判定を使う。 */
export function checkVoices(speakers: Iterable<string | null | undefined>, allowed: (id: string) => boolean) {
  let unlinked = false;
  let refused = false;
  for (const participant of speakers) {
    if (!participant) unlinked = true;
    else if (!allowed(participant)) refused = true;
  }
  return { unlinked, refused };
}

export function evaluateGate(input: GateInput): GateReport {
  const { revision } = input;
  const problems: GateProblem[] = [];
  const add = (code: string, message: string, sceneId?: string) =>
    problems.push(sceneId === undefined ? { code, message } : { code, message, sceneId });

  // 1. 承認
  if (!input.approved) add('not-approved', '構成の版が承認されていません。');

  // 2. 出典の版
  for (const source of revision.sources.items) {
    if (input.publishedItems.get(source.itemId) !== source.revisionId) {
      add('source-outdated', '出典の知識「' + source.itemId + '」の公開版が、この構成の参照している版と一致しません（要再確認か、版が更新されています）。');
    }
  }

  for (const chapter of revision.body.chapters) {
    for (const scene of chapter.scenes) {
      const label = '場面「' + scene.id + '」';
      // 3. 声の同意
      if (scene.narration?.kind === 'original') {
        const original = scene.narration;
        const { unlinked, refused } = checkVoices(
          original.segmentIds.map(id => input.segmentSpeakers.get(original.assetId + ':' + id)),
          id => input.consent.get(id)?.voice === true,
        );
        if (unlinked) add('voice-speaker-unknown', label + 'の原音の話者が参加者に対応付けられていません（同意なしとして扱います）。', scene.id);
        if (refused) add('voice-no-consent', label + 'の原音の話者が、声の配布に同意していません。', scene.id);
      }
      // 4. 顔の同意と人物の確認
      if (scene.pip && input.consent.get(scene.pip.participantId)?.face !== true) {
        add('face-no-consent', label + 'のワイプの参加者が、顔の配布に同意していません。', scene.id);
      }
      if (showsPeople(scene, input)
        && !revision.checks.some((check) => check.sceneId === scene.id && check.kind === 'people')) {
        add('people-unchecked', label + 'は人物が映りうる映像のため、人の確認（people）が必要です。', scene.id);
      }
      // 5. マスクの確認
      if (scene.overlays.some((overlay) => overlay.kind === 'mask' || overlay.kind === 'blur')
        && !revision.checks.some((check) => check.sceneId === scene.id && check.kind === 'mask')) {
        add('mask-unchecked', label + 'の隠す注釈（mask / blur）に、人の確認（mask）がありません。', scene.id);
      }
      // 言い換え候補は人が採用するまで公開しない
      if (scene.narration?.kind === 'tts' && scene.narration.origin === 'model') {
        add('narration-unreviewed', label + 'の語りはモデルの言い換え候補です。人が採用（編集）するまで公開できません。', scene.id);
      }
    }
  }

  // 6. 秘密情報
  if (input.secretHits.length) {
    add('secret-in-text', '字幕・スライド・語り・用語の文字に秘密情報が含まれています: ' + input.secretHits.join('、'));
  }
  if (input.usesScreenCapture && input.ocrSecretHits === null) {
    add('ocr-required', '画面録画の素材を含むため、OCRによる秘密情報の検査が必要です（OCRモデルが未実行です）。');
  }
  if (input.ocrSecretHits?.length) {
    add('secret-in-image', '画面の映像に秘密情報が含まれています: ' + input.ocrSecretHits.join('、'));
  }

  // 7. 読みやすさ
  for (const issue of input.lint) {
    if (issue.level === 'error') add('lint-error', '[' + issue.code + '] ' + issue.message, issue.sceneId);
  }

  return { ok: problems.length === 0, problems, warnings: input.lint.filter((issue) => issue.level === 'warning') };
}

/** 本文に現れるすべての文字（秘密情報の照合用）。 */
export function textsOf(body: PresentationBody): string[] {
  const texts = [body.title, body.description, ...body.chapters.map((chapter) => chapter.title)];
  for (const chapter of body.chapters) {
    for (const scene of chapter.scenes) {
      texts.push(...scene.captions.map((caption) => caption.text));
      for (const overlay of scene.overlays) if (overlay.text) texts.push(overlay.text);
      const visual = scene.visual;
      if (visual.kind === 'slide') texts.push(visual.heading, ...visual.bullets);
      if (visual.kind === 'title') texts.push(visual.title, visual.subtitle);
      if (scene.narration?.kind === 'tts') texts.push(scene.narration.text);
      for (const entry of scene.glossary) texts.push(entry.term, entry.note);
    }
  }
  return texts;
}
