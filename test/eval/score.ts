/** 評価の採点。入出力はJSONだけで、実行環境に依存しない。 */
import { createHash } from 'node:crypto';
import type { CandidateGroup, Evidence, KnowledgeBody, KnowledgeItem, Segment, StageRun } from '../../src/contracts.js';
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

function evidenceScore(annotation: Annotation, output: RunOutput) {
  const images = output.evidence.filter((entry) => entry.kind === 'image');
  const byId = new Map(output.evidence.map((entry) => [entry.id, entry]));
  const moments = annotation.moments.map((moment) => {
    const tolerance = Math.round((moment.toleranceSeconds ?? 1) * 1e6);
    const span = { startUs: us(moment.start) - tolerance, endUs: us(moment.end) + tolerance };
    const within = (entry: Evidence | undefined) => !!entry && entry.kind === 'image' && entry.startUs >= span.startUs && entry.startUs <= span.endUs;
    const groups = output.groups.filter((group) => overlaps(group, span));
    return {
      id: moment.id, description: moment.description,
      found: images.some(within),
      top3: groups.some((group) => group.evidenceIds.slice(0, 3).some((evidenceId) => within(byId.get(evidenceId)))),
    };
  });
  const minutes = output.durationUs / 60e6;
  const share = (key: 'found' | 'top3') => moments.length ? moments.filter((entry) => entry[key]).length / moments.length : null;
  return {
    images: images.length, video: output.evidence.filter((entry) => entry.kind === 'video').length,
    audio: output.evidence.filter((entry) => entry.kind === 'audio').length,
    imagesPerMinute: minutes ? images.length / minutes : null, groups: output.groups.length,
    momentRecall: share('found'), momentRecallAt3: share('top3'),
    missingMoments: moments.filter((entry) => !entry.found).map((entry) => entry.id),
  };
}

type Match = { expected: string; itemId: string; score: number };

/** 正解の知識と生成された知識を1対1で対応付ける（得点の高い組から貪欲に）。 */
export function matchKnowledge(annotation: Annotation, output: RunOutput): Match[] {
  const margin = 10_000_000;
  const evidence = new Map(output.evidence.map((entry) => [entry.id, entry]));
  const pairs: Match[] = [];
  for (const expected of annotation.knowledge) {
    const span = { startUs: us(expected.start) - margin, endUs: us(expected.end) + margin };
    for (const item of output.items) {
      const share = keywordShare(expected.keywords, bodyText(item.draft.body));
      if (share < 0.5) continue;
      // 時刻は引用した発話と根拠の映像・音声から取る。時刻のない知識（未解決質問など）は対応付けない。
      const claims = item.draft.body.claims;
      const times = [...citedOf(output, item, claims.flatMap((claim) => claim.segmentIds)),
        ...claims.flatMap((claim) => claim.evidenceIds).map((evidenceId) => evidence.get(evidenceId))
          .filter((entry): entry is Evidence => !!entry).map((entry) => ({ startUs: entry.startUs, endUs: entry.endUs ?? entry.startUs }))];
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
  const violations = annotation.mustNotClaim.filter((rule) =>
    output.items.some((item) => keywordShare(rule.keywords, bodyText(item.draft.body)) === 1)).map((rule) => rule.statement);
  return {
    generated: output.items.length, byKind, claims, uncitedSpeechClaims: uncited, weakSupportClaims: weak,
    expected: annotation.knowledge.length,
    recall: annotation.knowledge.length ? matches.length / annotation.knowledge.length : null,
    matches, missing: annotation.knowledge.filter((entry) => !matches.some((match) => match.expected === entry.id)).map((entry) => entry.id),
    labels: counts, precision: labeled ? (counts.correct + 0.5 * counts.partial) / labeled : null,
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
    knowledgeRecall: score.knowledge.recall, knowledgePrecision: score.knowledge.precision,
    pendingLabels: score.knowledge.labels.pending, violations: score.knowledge.violations.length,
    uncitedSpeechClaims: score.knowledge.uncitedSpeechClaims, weakSupportClaims: score.knowledge.weakSupportClaims,
    searchFound: score.search.found, speakerError: score.speakers.error,
    failedExports: score.health.failedExports.length, failedApprovals: score.health.failedApprovals,
    workerSeconds: score.health.workerSeconds,
  };
}
export const lowerIsBetter = new Set(['cer', 'recognitionCer', 'pendingLabels', 'violations', 'uncitedSpeechClaims', 'weakSupportClaims', 'speakerError',
  'failedExports', 'failedApprovals', 'workerSeconds']);

export function compare(previous: Record<string, number | null>, current: Record<string, number | null>) {
  return Object.keys(current).flatMap((metric) => {
    const before = previous[metric];
    const after = current[metric];
    if (before == null || after == null || before === after) return [];
    // 処理時間は実行ごとに揺れるため、10%未満の差は数えない。
    if (metric === 'workerSeconds' && Math.abs(after - before) < 0.1 * before) return [];
    const better = lowerIsBetter.has(metric) ? after < before : after > before;
    return [{ metric, before, after, verdict: better ? 'improved' as const : 'regressed' as const }];
  });
}
