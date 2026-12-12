/** 公開の条件の検査に要る事実（GateInput）の組み立て。担当: integration */
import { Problem, type Config } from '../config.js';
import type { Store, StoredEvidence } from '../store.js';
import { projectRedactor, type Vault } from '../vault.js';
import {
  maxPresentationUs,
  type GateInput, type GateProblem, type GateReport, type LintIssue, type PresentationBody, type PresentationItem,
  type PresentationRevision, type PresentationSettings,
} from './contracts.js';
import { draftPresentation } from './draft.js';
import { evaluateGate, textsOf } from './gate.js';
import { lintPresentation } from './lint.js';
import { validatePresentation } from './ops.js';

/** 本文の文字に現れた登録済みの秘密情報の名前（値ではなく名前だけ）を集める。 */
export async function secretNamesIn(store: Store, vault: Vault, project: string, texts: readonly string[]): Promise<string[]> {
  const redactor = await projectRedactor(vault, project, store.secretInfos(project).map((secret) => secret.name));
  const hits = new Set<string>();
  for (const text of texts) for (const name of redactor.contains(text)) hits.add(name);
  return [...hits];
}

/**
 * GateInput を作る。Storeの事実、本文の文字の秘密情報の照合、読みやすさの検査を合わせる。
 * ocrSecretHits は描画後の代表フレームのOCRの結果（実行していなければ null）。
 */
export async function buildGateInput(config: Config, store: Store, vault: Vault, revision: PresentationRevision,
  options: { ocrSecretHits: string[] | null; assumeApproved?: boolean }): Promise<GateInput> {
  void config;
  const item = store.presentation(revision.presentationId);
  const facts = store.presentationFacts(revision);
  return {
    revision,
    approved: options.assumeApproved || facts.approved,
    publishedItems: facts.publishedItems,
    segmentSpeakers: facts.segmentSpeakers,
    consent: facts.consent,
    evidenceKinds: facts.evidenceKinds,
    secretHits: await secretNamesIn(store, vault, item.projectId, textsOf(revision.body)),
    usesScreenCapture: facts.usesScreenCapture,
    ocrSecretHits: options.ocrSecretHits,
    lint: lintPresentation(revision.body),
  };
}

/** OCRに関する問題か。OCRは公開用の描画で行うため、承認の時点では除く。 */
export const isOcrProblem = (problem: GateProblem) => ['ocr-required', 'secret-in-image'].includes(problem.code) || /ocr/i.test(problem.code);

/** OCR以外の問題だけを残した報告にする。 */
export function withoutOcr(report: GateReport): GateReport {
  const problems = report.problems.filter((problem) => !isOcrProblem(problem));
  return { ...report, ok: problems.length === 0, problems };
}

/** 版が参照する証拠・素材・採用中の文字起こし。素材が削除されていれば Problem(404)。 */
export function collectSources(store: Store, revision: PresentationRevision) {
  const scenes = revision.body.chapters.flatMap((chapter) => chapter.scenes);
  const evidence = new Map<string, StoredEvidence>();
  for (const scene of scenes) {
    for (const id of [scene.visual.kind === 'clip' || scene.visual.kind === 'still' ? scene.visual.evidenceId : null, scene.pip?.evidenceId]) {
      if (id && !evidence.has(id)) evidence.set(id, store.evidenceById(id));
    }
  }
  const assets = new Map(revision.sources.assets.map((id) => [id, store.asset(id)]));
  for (const entry of evidence.values()) if (!assets.has(entry.assetId)) assets.set(entry.assetId, store.asset(entry.assetId));
  const transcripts = new Map([...assets.values()].map((asset) => [asset.id, store.transcript(asset.id, asset.transcriptId)]));
  return { evidence, assets, transcripts };
}

/** 配布同意の事実から、声・顔の可否の判定関数を作る。話者の対応がない発話は同意なし。 */
export function consentChecks(facts: Pick<GateInput, 'segmentSpeakers' | 'consent'>) {
  return {
    voiceAllowed(assetId: string, segmentId: string) {
      const participant = facts.segmentSpeakers.get(assetId + ':' + segmentId);
      return !!participant && !!facts.consent.get(participant)?.voice;
    },
    faceAllowed: (participantId: string) => !!facts.consent.get(participantId)?.face,
  };
}

/** 下書きの生成に使う、素材の発話の話者の声の配布同意。 */
function voiceChecker(store: Store, project: string, assetIds: readonly string[]) {
  const consent = new Map(store.participants(project).map((person) => [person.id, person.publishVoice]));
  const speakers = new Map<string, string | null>();
  for (const assetId of assetIds) {
    const meeting = store.meeting(assetId);
    for (const segment of meeting.segments) {
      const label = segment.speaker?.trim();
      speakers.set(assetId + ':' + segment.id, label ? meeting.links[label] ?? null : null);
    }
  }
  return (assetId: string, segmentId: string) => {
    const participant = speakers.get(assetId + ':' + segmentId);
    return !!participant && !!consent.get(participant);
  };
}

/** 承認済みの知識（章の順）から、下書きの本文を作る。未承認・別プロジェクトの知識は Problem(422/404)。 */
export function draftBody(config: Config, store: Store, project: string, input: {
  title: string; description?: string; settings?: PresentationSettings; itemIds: readonly string[];
}): PresentationBody {
  const items = store.publishedKnowledge(project, input.itemIds);
  const evidence = new Map<string, StoredEvidence>();
  for (const { revision } of items) {
    for (const claim of revision.body.claims) for (const id of claim.evidenceIds) if (!evidence.has(id)) evidence.set(id, store.evidenceById(id));
  }
  const assetIds = [...new Set(items.map(({ item }) => item.assetId))];
  const transcripts = new Map(assetIds.map((id) => {
    const asset = store.asset(id);
    return [id, store.transcript(id, asset.transcriptId)] as const;
  }));
  return draftPresentation({
    title: input.title, description: input.description, settings: input.settings, items, evidence, transcripts,
    terms: store.approvedTerms(project), voiceAllowed: voiceChecker(store, project, assetIds),
    maxUs: Math.min(config.renderMaxSeconds * 1_000_000, maxPresentationUs),
  });
}

/** 構成を検査し、登録済みの秘密情報の値を含む本文は受け付けない（400 / 422）。 */
export async function acceptBody(config: Config, store: Store, vault: Vault, project: string, body: PresentationBody) {
  validatePresentation(body, Math.min(config.renderMaxSeconds * 1_000_000, maxPresentationUs));
  const hits = await secretNamesIn(store, vault, project, textsOf(body));
  if (hits.length) {
    throw new Problem(422, '本文に登録済みの秘密情報の値が含まれています（' + hits.join('、') + '）。値を取り除いてください。');
  }
  return body;
}

/**
 * 版の読みやすさと公開の条件。承認済みになった場合の条件を検査する（承認の状態そのものは問わない）。
 * OCRは描画時に行うため除く。
 */
export async function inspectRevision(config: Config, store: Store, vault: Vault, revision: PresentationRevision):
  Promise<{ lint: LintIssue[]; gate: GateReport }> {
  const gate = withoutOcr(evaluateGate(await buildGateInput(config, store, vault, revision, { ocrSecretHits: null, assumeApproved: true })));
  return { lint: lintPresentation(revision.body), gate };
}

/** 承認の問題点（空なら承認できる）。承認ではOCRを除き、OCRは公開用の描画で必須にする。 */
export async function approvalProblems(config: Config, store: Store, vault: Vault, item: PresentationItem): Promise<string[]> {
  const { gate } = await inspectRevision(config, store, vault, item.draft);
  return gate.problems.map((problem) => problem.message);
}

/**
 * 秘密情報の値を登録・更新した後に呼ぶ。公開中の解説動画の本文（字幕・注釈など）に値が含まれていれば、
 * 要再確認にして公開用の動画を消す。
 */
export async function invalidateSecretExposure(store: Store, vault: Vault, project: string): Promise<void> {
  const exposed: string[] = [];
  for (const revision of store.publishedPresentationRevisions(project)) {
    if ((await secretNamesIn(store, vault, project, textsOf(revision.body))).length) exposed.push(revision.id);
  }
  store.invalidatePresentationRevisions(project, exposed);
}
