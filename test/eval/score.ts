/** 評価の採点。入出力はJSONだけで、実行環境に依存しない。 */
import { createHash } from 'node:crypto';
import type { CandidateGroup, Evidence, Keyframe, KnowledgeBody, KnowledgeItem, Segment, StageRun } from '../../src/contracts.js';
import { type Annotation, type Labels, type LabelValue, normalize, us } from './corpus.js';

export { normalize };

export type SpanText = { startUs: number; endUs: number; text: string };
export type ExportResult = { ok: true; bytes: number } | { ok: false; error: string };
/** 1シナリオの実行結果。runs/<run>/<scenario>/output.json に保存する。 */
export type RunOutput = {
  scenario: string;
  mode: string;
  durationUs: number;
  ingestMs: number;
  workerMs: number;
  job: { state: string; error: string | null; notices: string[]; attempts: number };
  stageMs: Record<string, number>;
  stageRuns: StageRun[];
  errors: string[];
  transcript: { id: string; provider: string; segments: Segment[] } | null;
  /** 採用版がLLM補正のとき、その元になった音声認識の版。補正の効果を比べるのに使う。 */
  recognized?: { id: string; provider: string; segments: Segment[] } | null;
  /** 知識が引用した発話。キーは「文字起こしID:発話ID」（候補の文字起こしは元の発話IDを使い回すため）。 */
  citedSegments: Record<string, SpanText>;
  evidence: Evidence[];
  groups: CandidateGroup[];
  items: KnowledgeItem[];
  screenScenarios: { id: string; title: string; steps: number }[];
  exports: Record<string, ExportResult>;
  approvals: { itemId: string; ok: boolean; error?: string }[];
  /** 素材の場面画像（GET /api/assets/:id の asset.keyframes）。古い実行にはない。 */
  keyframes?: Keyframe[];
  searches: { query: string; hits: { id: string; title: string }[] }[];
};

export const segmentKey = (transcriptId: string | null, segmentId: string) => (transcriptId ?? '') + ':' + segmentId;
/** 知識の記述が引用した発話（見つからないものは除く）。 */
function citedOf(output: RunOutput, item: KnowledgeItem, segmentIds: readonly string[]): SpanText[] {
  return segmentIds.map((segmentId) => output.citedSegments[segmentKey(item.draft.transcriptId, segmentId)])
    .filter((entry): entry is SpanText => !!entry);
}

export function editDistance(reference: string, hypothesis: string): number {
  const source = Array.from(reference);
  const found = Array.from(hypothesis);
  let previous = Array.from({ length: found.length + 1 }, (_, i) => i);
  for (const [row, char] of source.entries()) {
    const current = [row + 1];
    for (const [column, other] of found.entries()) {
      current.push(Math.min(previous[column] + (char === other ? 0 : 1), previous[column + 1] + 1, current[column] + 1));
    }
    previous = current;
  }
  return previous[found.length];
}

/** 句読点と空白を除いた文字誤り率。参照が空なら null。 */
export function cer(reference: string, hypothesis: string): number | null {
  const source = normalize(reference);
  return source.length ? editDistance(source, normalize(hypothesis)) / Array.from(source).length : null;
}

/** 区間に中点がある語（語の時刻がなければ発話）をつないだ文字列。 */
export function textInSpan(segments: readonly Segment[], startUs: number, endUs: number): string {
  const inside = (a: number, b: number) => { const middle = (a + b) / 2; return middle >= startUs && middle <= endUs; };
  return segments.map((segment) => segment.words?.length
    ? segment.words.filter((word) => inside(word.startUs, word.endUs)).map((word) => word.text).join('')
    : inside(segment.startUs, segment.endUs) ? segment.text : '').join('');
}

const overlaps = (a: { startUs: number; endUs: number }, b: { startUs: number; endUs: number }) => a.startUs <= b.endUs && b.startUs <= a.endUs;

export function bodyText(body: KnowledgeBody) {
  return [body.title, ...body.claims.map((claim) => claim.text), body.conditions].join('\n');
}

/** 人の判定を引き継ぐための、知識の内容のハッシュ。 */
export function contentHash(body: KnowledgeBody): string {
  const key = JSON.stringify([body.kind, body.title, body.claims.map((claim) => claim.text), body.conditions]);
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/** 記述の文字bigramのうち、引用した発話に現れる割合。 */
export function support(claim: string, cited: string): number {
  const pairs = (text: string) => { const chars = Array.from(normalize(text)); return chars.slice(1).map((char, i) => chars[i] + char); };
  const own = pairs(claim);
  if (!own.length) return 0;
  const source = new Set(pairs(cited));
  return own.filter((pair) => source.has(pair)).length / own.length;
}

const keywordShare = (keywords: readonly string[], text: string) => {
  const target = normalize(text);
  return keywords.filter((keyword) => target.includes(normalize(keyword))).length / keywords.length;
};

function asrScore(annotation: Annotation, output: RunOutput, segments = output.transcript?.segments ?? []) {
  const perReference = annotation.references.map((reference) => {
    const startUs = us(reference.start);
    const endUs = us(reference.end);
    const hypothesis = textInSpan(segments, startUs, endUs);
    const length = Array.from(normalize(reference.text)).length;
    return { start: reference.start, end: reference.end, length, errors: editDistance(normalize(reference.text), normalize(hypothesis)), hypothesis };
  });
  const chars = perReference.reduce((total, entry) => total + entry.length, 0);
  const errors = perReference.reduce((total, entry) => total + entry.errors, 0);
  const window = 15_000_000;
  const terms = annotation.terms.map((term) => {
    const near = term.at == null ? segments : segments.filter((segment) =>
      overlaps(segment, { startUs: us(term.at!) - window, endUs: us(term.at!) + window }));
    return { text: term.text, at: term.at, matched: near.some((segment) => normalize(segment.text).includes(normalize(term.text))) };
  });
  return {
    cer: chars ? errors / chars : null, referenceChars: chars, perReference,
    termRecall: terms.length ? terms.filter((term) => term.matched).length / terms.length : null,
    missingTerms: terms.filter((term) => !term.matched).map((term) => term.text),
  };
}

/** 画像の時刻。場面画像は再登場の時刻も含める。 */
function imageTimes(entry: Evidence | undefined, keyframe: Keyframe | undefined): number[] {
  return [...(entry ? [entry.startUs] : []), ...(keyframe ? [keyframe.timeUs, ...keyframe.appearances] : [])];
}

function evidenceScore(annotation: Annotation, output: RunOutput) {
  const keyframes = output.keyframes ?? [];
  const keyframeById = new Map(keyframes.map((keyframe) => [keyframe.evidenceId, keyframe]));
  // 候補群が引用する画像と、場面画像だけの画像を分ける（過去の実行と比べられるよう、群の指標は場面画像を除く）。
  const grouped = new Set(output.groups.flatMap((group) => group.evidenceIds));
  const images = output.evidence.filter((entry) => entry.kind === 'image' && (!keyframeById.has(entry.id) || grouped.has(entry.id)));
  const byId = new Map(output.evidence.map((entry) => [entry.id, entry]));
  const spanOf = (moment: Annotation['moments'][number]) => {
    const tolerance = Math.round((moment.toleranceSeconds ?? 1) * 1e6);
    return { startUs: us(moment.start) - tolerance, endUs: us(moment.end) + tolerance };
  };
  const spans = annotation.moments.map(spanOf);
  const inSpan = (span: { startUs: number; endUs: number }, times: number[]) => times.some((time) => time >= span.startUs && time <= span.endUs);
  const moments = annotation.moments.map((moment, index) => {
    const span = spans[index];
    const within = (entry: Evidence | undefined) => !!entry && entry.kind === 'image' && entry.startUs >= span.startUs && entry.startUs <= span.endUs;
    const groups = output.groups.filter((group) => overlaps(group, span));
    const found = images.some(within);
    return {
      id: moment.id, description: moment.description, found,
      foundWithKeyframes: found || keyframes.some((keyframe) => inSpan(span, imageTimes(byId.get(keyframe.evidenceId), keyframe))),
      top3: groups.some((group) => group.evidenceIds.slice(0, 3).some((evidenceId) => within(byId.get(evidenceId)))),
    };
  });
  const minutes = output.durationUs / 60e6;
  const share = (key: 'found' | 'top3' | 'foundWithKeyframes') => moments.length ? moments.filter((entry) => entry[key]).length / moments.length : null;
  // 映像を出典とする記述が引用した画像のうち、正解の場面の区間に入るものの割合。
  const cited = new Set(output.items.flatMap((item) => item.draft.body.claims.filter((claim) => claim.source === '映像').flatMap((claim) => claim.evidenceIds))
    .filter((evidenceId) => keyframeById.has(evidenceId) || byId.get(evidenceId)?.kind === 'image'));
  const citedInSpan = Array.from(cited).filter((evidenceId) => {
    const times = imageTimes(byId.get(evidenceId), keyframeById.get(evidenceId));
    return spans.some((span) => inSpan(span, times));
  }).length;
  return {
    images: images.length, video: output.evidence.filter((entry) => entry.kind === 'video').length,
    audio: output.evidence.filter((entry) => entry.kind === 'audio').length,
    imagesPerMinute: minutes ? images.length / minutes : null, groups: output.groups.length,
    /** 場面画像の枚数。場面画像を記録していない古い実行は null。 */
    keyframes: output.keyframes ? keyframes.length : null,
    keyframesPerMinute: output.keyframes && minutes ? keyframes.length / minutes : null,
    momentRecall: share('found'), momentRecallAt3: share('top3'),
    momentRecallWithKeyframes: output.keyframes ? share('foundWithKeyframes') : null,
    keyframeMomentPrecision: cited.size && spans.length ? citedInSpan / cited.size : null,
    citedVisualImages: cited.size,
    missingMoments: moments.filter((entry) => !entry.found).map((entry) => entry.id),
  };
}

type Match = { expected: string; itemId: string; score: number };

/** 正解の知識と生成された知識を1対1で対応付ける（得点の高い組から貪欲に）。 */
export function matchKnowledge(annotation: Annotation, output: RunOutput,
  filter: { expected?: (entry: Annotation['knowledge'][number]) => boolean; item?: (item: KnowledgeItem) => boolean } = {}): Match[] {
  const margin = 10_000_000;
  const evidence = new Map(output.evidence.map((entry) => [entry.id, entry]));
  const keyframes = new Map((output.keyframes ?? []).map((keyframe) => [keyframe.evidenceId, keyframe]));
  const pairs: Match[] = [];
  for (const expected of annotation.knowledge) {
    if (filter.expected && !filter.expected(expected)) continue;
    const span = { startUs: us(expected.start) - margin, endUs: us(expected.end) + margin };
    for (const item of output.items) {
      if (filter.item && !filter.item(item)) continue;
      const share = keywordShare(expected.keywords, bodyText(item.draft.body));
      if (share < 0.5) continue;
      // 時刻は引用した発話と根拠の映像・音声から取る。時刻のない知識（未解決質問など）は対応付けない。
      // 引用した証拠が場面画像なら、再登場の時刻も使う。
      const claims = item.draft.body.claims;
      const evidenceIds = claims.flatMap((claim) => claim.evidenceIds);
      const times = [...citedOf(output, item, claims.flatMap((claim) => claim.segmentIds)),
        ...evidenceIds.map((evidenceId) => evidence.get(evidenceId))
          .filter((entry): entry is Evidence => !!entry).map((entry) => ({ startUs: entry.startUs, endUs: entry.endUs ?? entry.startUs })),
        ...evidenceIds.flatMap((evidenceId) => keyframes.get(evidenceId)?.appearances ?? []).map((time) => ({ startUs: time, endUs: time }))];
      if (!times.some((time) => overlaps(time, span))) continue;
      pairs.push({ expected: expected.id, itemId: item.id, score: share + (item.draft.body.kind === expected.kind ? 0.25 : 0) });
    }
  }
  pairs.sort((a, b) => b.score - a.score);
  const usedExpected = new Set<string>();
  const usedItems = new Set<string>();
  return pairs.filter((pair) => {
    if (usedExpected.has(pair.expected) || usedItems.has(pair.itemId)) return false;
    usedExpected.add(pair.expected);
    usedItems.add(pair.itemId);
    return true;
  });
}

function knowledgeScore(annotation: Annotation, output: RunOutput, labels: Labels | null) {
  const matches = matchKnowledge(annotation, output);
  const byKind: Record<string, number> = {};
  let claims = 0;
  let uncited = 0;
  let weak = 0;
  for (const item of output.items) {
    byKind[item.draft.body.kind] = (byKind[item.draft.body.kind] ?? 0) + 1;
    for (const claim of item.draft.body.claims) {
      claims += 1;
      if (claim.source !== '発話') continue;
      const cited = citedOf(output, item, claim.segmentIds).map((entry) => entry.text).join('');
      if (!cited) uncited += 1;
      else if (support(claim.text, cited) < 0.2) weak += 1;
    }
  }
  const counts: Record<LabelValue | 'pending', number> = { correct: 0, partial: 0, wrong: 0, duplicate: 0, pending: 0 };
  for (const item of output.items) counts[labels?.items[contentHash(item.draft.body)]?.label ?? 'pending'] += 1;
  const labeled = counts.correct + counts.partial + counts.wrong + counts.duplicate;
  // 画面だけの知識は、承認に成功し、映像を出典とする記述を持つ知識と対応したものだけを数える。
  // 「推定」「未確認」の記述は、キーワードと時刻が合っても数えない。
  const approved = new Set(output.approvals.filter((entry) => entry.ok).map((entry) => entry.itemId));
  const visualExpected = annotation.knowledge.filter((entry) => entry.visualOnly);
  const visualMatches = visualExpected.length ? matchKnowledge(annotation, output, {
    expected: (entry) => !!entry.visualOnly,
    item: (item) => approved.has(item.id) && item.draft.body.claims.some((claim) => claim.source === '映像'),
  }) : [];
  // 画像を引用した記述のうち、映像・推定・未確認を出典とするもの（推定・未確認は検査で格下げされたものを含む）。
  const imageIds = new Set(output.evidence.filter((entry) => entry.kind === 'image').map((entry) => entry.id));
  const imageClaims = output.items.flatMap((item) => item.draft.body.claims)
    .filter((claim) => ['映像', '推定', '未確認'].includes(claim.source) && claim.evidenceIds.some((evidenceId) => imageIds.has(evidenceId)));
  const violations = annotation.mustNotClaim.filter((rule) =>
    output.items.some((item) => keywordShare(rule.keywords, bodyText(item.draft.body)) === 1)).map((rule) => rule.statement);
  return {
    generated: output.items.length, byKind, claims, uncitedSpeechClaims: uncited, weakSupportClaims: weak,
    expected: annotation.knowledge.length,
    recall: annotation.knowledge.length ? matches.length / annotation.knowledge.length : null,
    matches, missing: annotation.knowledge.filter((entry) => !matches.some((match) => match.expected === entry.id)).map((entry) => entry.id),
    labels: counts, precision: labeled ? (counts.correct + 0.5 * counts.partial) / labeled : null,
    visualOnly: visualExpected.length,
    visualOnlyRecall: visualExpected.length ? visualMatches.length / visualExpected.length : null,
    visualOnlyMissing: visualExpected.filter((entry) => !visualMatches.some((match) => match.expected === entry.id)).map((entry) => entry.id),
    visualClaims: imageClaims.length,
    visualClaimsDowngraded: imageClaims.filter((claim) => claim.source !== '映像').length,
    violations,
  };
}

/**
 * 横断検索で、対応する知識が結果に含まれる割合。Store.search は関連度ではなく新しい順に並べるため、順位は見ない。
 * 承認できなかった知識は検索に出ないので、承認失敗と併せて読む。
 */
function searchScore(annotation: Annotation, output: RunOutput, matches: Match[]) {
  const results = annotation.searches.map((search) => {
    const wanted = new Set(matches.filter((match) => search.expect.includes(match.expected)).map((match) => match.itemId));
    const hits = output.searches.find((entry) => entry.query === search.query)?.hits ?? [];
    return { query: search.query, found: hits.some((hit) => wanted.has(hit.id)), hits: hits.length, knowledgeMissing: wanted.size === 0 };
  });
  return { found: results.length ? results.filter((entry) => entry.found).length / results.length : null, results };
}

function correctedCount(before: Segment[], after: Segment[]) {
  const text = new Map(before.map((segment) => [segment.id, segment.text]));
  return after.filter((segment) => text.has(segment.id) && text.get(segment.id) !== segment.text).length;
}

/** 工程の処理時間（秒）。記録がなければ null。 */
export function stageSeconds(output: RunOutput, stage: string): number | null {
  if (output.stageMs && stage in output.stageMs) return output.stageMs[stage] / 1000;
  const runs = (output.stageRuns ?? []).filter((entry) => entry.stage === stage);
  return runs.length ? runs.reduce((total, entry) => total + entry.elapsedMs, 0) / 1000 : null;
}

/** ジョブの通知「場面画像を外部に送信しました（frame×N）」から送った画像の枚数を読む。なければ null。 */
export function parseImagesSent(notices: readonly string[] | undefined): number | null {
  let total = 0;
  let found = false;
  for (const notice of notices ?? []) {
    if (!notice.includes('画像') || !notice.includes('送信')) continue;
    for (const match of notice.matchAll(/[A-Za-z][A-Za-z-]*[×x](\d+)/g)) { total += Number(match[1]); found = true; }
  }
  return found ? total : null;
}

/** ジョブの通知「入力トークン N」の合計。なければ null。 */
export function parseInputTokens(notices: readonly string[] | undefined): number | null {
  let total = 0;
  let found = false;
  for (const notice of notices ?? []) {
    for (const match of notice.matchAll(/入力トークン[^\d]{0,4}(\d[\d,]*)/g)) { total += Number(match[1].replaceAll(',', '')); found = true; }
  }
  return found ? total : null;
}

export function scoreScenario(annotation: Annotation, output: RunOutput, labels: Labels | null) {
  const knowledge = knowledgeScore(annotation, output, labels);
  const failedExports = Object.entries(output.exports).filter(([, result]) => !result.ok).map(([format]) => format);
  const speakers = new Set((output.transcript?.segments ?? []).map((segment) => segment.speaker).filter(Boolean)).size;
  return {
    scenario: output.scenario,
    annotated: annotation.status === 'done',
    health: {
      job: output.job.state, error: output.job.error, notices: output.job.notices, errors: output.errors,
      workerSeconds: output.workerMs / 1000, realtimeFactor: output.durationUs ? output.workerMs * 1000 / output.durationUs : null,
      stageMs: output.stageMs, providers: Array.from(new Set(output.stageRuns.flatMap((stage) => stage.providers))),
      failedExports, failedApprovals: output.approvals.filter((entry) => !entry.ok).length,
      approvalErrors: Array.from(new Set(output.approvals.flatMap((entry) => entry.error ? [entry.error] : []))),
      segments: output.transcript?.segments.length ?? 0, screenScenarios: output.screenScenarios.length,
      visualSeconds: stageSeconds(output, 'visual'), knowledgeSeconds: stageSeconds(output, 'knowledge'),
      imagesSent: parseImagesSent(output.job.notices), inputTokens: parseInputTokens(output.job.notices),
    },
    asr: asrScore(annotation, output),
    /** 補正前（音声認識のまま）の値。補正版を採用していないときは null。 */
    recognition: output.recognized ? (({ cer, termRecall, missingTerms }) => ({ cer, termRecall, missingTerms }))(
      asrScore(annotation, output, output.recognized.segments)) : null,
    corrected: output.recognized ? correctedCount(output.recognized.segments, output.transcript?.segments ?? []) : null,
    speakers: { expected: annotation.speakers ?? null, detected: speakers,
      error: annotation.speakers == null || !speakers ? null : Math.abs(speakers - annotation.speakers) },
    evidence: evidenceScore(annotation, output),
    knowledge,
    search: searchScore(annotation, output, knowledge.matches),
  };
}
export type ScenarioScore = ReturnType<typeof scoreScenario>;

/** 実行間で比べる指標。大きいほど良いものと、小さいほど良いものを分ける。 */
export function summary(score: ScenarioScore): Record<string, number | null> {
  return {
    cer: score.asr.cer, termRecall: score.asr.termRecall,
    recognitionCer: score.recognition?.cer ?? null,
    momentRecall: score.evidence.momentRecall, momentRecallAt3: score.evidence.momentRecallAt3,
    momentRecallWithKeyframes: score.evidence.momentRecallWithKeyframes, keyframeMomentPrecision: score.evidence.keyframeMomentPrecision,
    keyframesPerMinute: score.evidence.keyframesPerMinute,
    knowledgeRecall: score.knowledge.recall, knowledgePrecision: score.knowledge.precision,
    visualOnlyRecall: score.knowledge.visualOnlyRecall,
    visualClaims: score.knowledge.visualClaims, visualClaimsDowngraded: score.knowledge.visualClaimsDowngraded,
    pendingLabels: score.knowledge.labels.pending, violations: score.knowledge.violations.length,
    uncitedSpeechClaims: score.knowledge.uncitedSpeechClaims, weakSupportClaims: score.knowledge.weakSupportClaims,
    searchFound: score.search.found, speakerError: score.speakers.error,
    failedExports: score.health.failedExports.length, failedApprovals: score.health.failedApprovals,
    workerSeconds: score.health.workerSeconds,
    visualSeconds: score.health.visualSeconds, knowledgeSeconds: score.health.knowledgeSeconds,
    imagesSent: score.health.imagesSent, inputTokens: score.health.inputTokens,
  };
}
/** 割合として表示する指標。 */
export const ratioMetrics = new Set(['cer', 'termRecall', 'recognitionCer', 'momentRecall', 'momentRecallAt3', 'momentRecallWithKeyframes',
  'keyframeMomentPrecision', 'knowledgeRecall', 'knowledgePrecision', 'visualOnlyRecall', 'searchFound']);
/** 良し悪しを決められない指標（量や費用の参考値）。前回との差の判定に使わない。 */
export const informational = new Set(['keyframesPerMinute', 'visualClaims']);
/** 処理時間の指標。10%未満の揺れは差に数えない。 */
const timeMetrics = new Set(['workerSeconds', 'visualSeconds', 'knowledgeSeconds']);
export const lowerIsBetter = new Set(['cer', 'recognitionCer', 'pendingLabels', 'violations', 'uncitedSpeechClaims', 'weakSupportClaims', 'speakerError',
  'failedExports', 'failedApprovals', 'workerSeconds', 'visualClaimsDowngraded', 'visualSeconds', 'knowledgeSeconds', 'imagesSent', 'inputTokens']);

export function compare(previous: Record<string, number | null>, current: Record<string, number | null>) {
  return Object.keys(current).flatMap((metric) => {
    const before = previous[metric];
    const after = current[metric];
    if (before == null || after == null || before === after || informational.has(metric)) return [];
    // 処理時間は実行ごとに揺れるため、10%未満の差は数えない。
    if (timeMetrics.has(metric) && Math.abs(after - before) < 0.1 * before) return [];
    const better = lowerIsBetter.has(metric) ? after < before : after > before;
    return [{ metric, before, after, verdict: better ? 'improved' as const : 'regressed' as const }];
  });
}

/**
 * 同じシナリオの複数回の実行から、指標ごとの合否判定用の値を取る。
 * 大きいほど良い指標は最小値、小さいほど良い指標は最大値（最悪の値）。null の実行は除く。
 */
export function worstOf(metric: string, values: readonly (number | null | undefined)[]): number | null {
  const present = values.filter((value): value is number => value != null);
  if (!present.length) return null;
  return lowerIsBetter.has(metric) ? Math.max(...present) : Math.min(...present);
}
