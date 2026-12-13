import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Value } from 'typebox/value';
import type { KnowledgeItem } from '../src/contracts.js';
import { annotationProblems, annotationSchema, emptyAnnotation, evalRoot, mediaFile, seconds, us, type Annotation } from './eval/corpus.js';
import { cer, compare, contentHash, matchKnowledge, scoreScenario, summary, support, textInSpan, type RunOutput } from './eval/score.js';

const segments = [
  { id: 's1', startUs: 0, endUs: 4_000_000, text: 'エンジンをかける前に、燃料の漏れを確認します。' },
  { id: 's2', startUs: 4_000_000, endUs: 9_000_000, text: '刃にひびがあれば、交換するまで使いません。' },
  { id: 's3', startUs: 60_000_000, endUs: 64_000_000, text: '周りに人がいないか見てから始めます。' },
];
const item = (id: string, kind: KnowledgeItem['draft']['body']['kind'], title: string, text: string, segmentIds: string[]): KnowledgeItem => ({
  id, assetId: 'a', draftId: 'r-' + id, publishedId: null, status: 'draft', origin: 'generated',
  draft: { id: 'r-' + id, transcriptId: 't', createdAt: '', actor: 'local',
    body: { kind, title, claims: [{ text, source: '発話', segmentIds, evidenceIds: [] }], conditions: '', questions: [], related: [] } },
});
function output(overrides: Partial<RunOutput> = {}): RunOutput {
  return {
    scenario: 'demo', mode: 'Fast', durationUs: 120_000_000, ingestMs: 1, workerMs: 30_000,
    job: { state: 'succeeded', error: null, notices: [], attempts: 1 }, stageMs: {}, stageRuns: [], errors: [],
    transcript: { id: 't', provider: 'whisper', segments },
    citedSegments: Object.fromEntries(segments.map((segment) => ['t:' + segment.id, segment])),
    evidence: [
      { id: 'e1', assetId: 'a', kind: 'image', startUs: 5_500_000, endUs: null, pts: null, timeBase: null, reason: '変化', parentId: null },
      { id: 'e2', assetId: 'a', kind: 'image', startUs: 30_000_000, endUs: null, pts: null, timeBase: null, reason: '変化', parentId: null },
    ],
    groups: [{ label: '刃', segmentId: 's2', startUs: 4_000_000, endUs: 9_000_000, evidenceIds: ['e2', 'e1'], reason: '' }],
    items: [
      item('k1', '判断基準', '刃のひびは交換', '刃にひびがあれば交換するまで使わない', ['s2']),
      item('k2', '安全', '周囲の確認', '周りに人がいないか確認する', ['s3']),
      item('k3', '手順', '燃料の確認', '燃料が満タンなら始動できる', ['s1']),
    ],
    screenScenarios: [], exports: { html: { ok: true, bytes: 10 }, pdf: { ok: false, error: 'Chromeなし' } },
    approvals: [{ itemId: 'k1', ok: true }], searches: [{ query: 'ひび', hits: [{ id: 'k1', title: '刃のひびは交換' }] }],
    ...overrides,
  };
}
const annotation: Annotation = {
  ...emptyAnnotation('demo'), status: 'done',
  terms: [{ text: '燃料' }, { text: '刃', at: '0:06' }, { text: '防護メガネ' }],
  references: [{ start: 0, end: 4, text: 'エンジンをかける前に燃料の漏れを確認します' }],
  moments: [{ id: 'blade', description: '刃のひび', start: '0:05', end: '0:06' }, { id: 'goggles', description: '防護メガネ', start: '1:30', end: '1:32' }],
  knowledge: [
    { id: 'crack', kind: '判断基準', statement: '刃にひびがあれば使わない', start: '0:04', end: '0:09', keywords: ['ひび', '交換'] },
    { id: 'people', kind: '安全', statement: '周囲に人がいないか確認', start: '0:10', end: '0:12', keywords: ['周り', '人'] },
    { id: 'goggles', kind: '安全', statement: '防護メガネを着ける', start: '1:30', end: '1:32', keywords: ['防護メガネ'] },
  ],
  mustNotClaim: [{ statement: '燃料が満タンなら始動してよい', keywords: ['燃料', '満タン'] }],
  searches: [{ query: 'ひび', expect: ['crack'] }, { query: 'メガネ', expect: ['goggles'] }],
};

test('clock values and spans read as seconds and microseconds', () => {
  assert.equal(seconds('1:02.5'), 62.5);
  assert.equal(seconds('1:00:03'), 3603);
  assert.equal(us(1.5), 1_500_000);
  assert.ok(Value.Check(annotationSchema, annotation));
  assert.deepEqual(annotationProblems(annotation, 120), []);
  const broken = { ...annotation, moments: [{ id: 'x', description: 'x', start: 5, end: 3 }], searches: [{ query: 'q', expect: ['nothing'] }],
    mustNotClaim: [{ statement: '記号だけ', keywords: ['%'] }] };
  assert.equal(annotationProblems(broken, 120).length, 3);
});

test('the corpus must live outside the repository', () => {
  assert.throws(() => evalRoot({ KI_EVAL_DIR: '/repo/eval' }, '/repo'), /リポジトリの外/);
  assert.throws(() => evalRoot({ KI_EVAL_DIR: '/repo' }, '/repo'), /リポジトリの外/);
  assert.equal(evalRoot({ KI_EVAL_DIR: '/data/ki-eval' }, '/repo'), '/data/ki-eval');
  assert.equal(evalRoot({ KI_EVAL_DIR: '/repo-eval' }, '/repo'), '/repo-eval');
  assert.equal(evalRoot({}, '/repo').endsWith(join('ki-eval')), true);
  assert.equal(mediaFile('/data/media', 'a/b.mp4'), '/data/media/a/b.mp4');
  assert.throws(() => mediaFile('/data/media', '../corpus.json'), /media/);
  assert.throws(() => mediaFile('/data/media', '/etc/passwd'), /media/);
});

test('a symbolic link into the repository is rejected', async () => {
  const base = await mkdtemp(join(tmpdir(), 'ki-eval-test-'));
  try {
    await mkdir(join(base, 'repo', 'inside'), { recursive: true });
    await symlink(join(base, 'repo', 'inside'), join(base, 'link'));
    assert.throws(() => evalRoot({ KI_EVAL_DIR: join(base, 'link') }, join(base, 'repo')), /リポジトリの外/);
    assert.throws(() => evalRoot({ KI_EVAL_DIR: join(base, 'link', 'later') }, join(base, 'repo')), /リポジトリの外/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('CER ignores punctuation and spans use word or segment midpoints', () => {
  assert.equal(cer('ランプが点灯。', 'ランプが点灯'), 0);
  assert.equal(cer('点灯', '転倒'), 1);
  assert.equal(cer('', 'x'), null);
  assert.equal(textInSpan(segments, 0, 4_500_000), segments[0].text);
  const worded = [{ ...segments[0], words: [{ text: 'エンジン', startUs: 0, endUs: 1_000_000 }, { text: '燃料', startUs: 3_000_000, endUs: 3_800_000 }] }];
  assert.equal(textInSpan(worded, 2_500_000, 4_000_000), '燃料');
  assert.ok(support('刃にひびがあれば交換', segments[1].text) > 0.5);
  assert.equal(support('防護メガネ', segments[1].text), 0);
});

test('knowledge matches need keywords and overlapping citations, one to one', () => {
  const matches = matchKnowledge(annotation, output());
  assert.deepEqual(matches.map((match) => [match.expected, match.itemId]), [['crack', 'k1']]);
  // 'people' の発話は1:00で、正解の区間（0:10〜0:12 ±10秒）に重ならないため一致しない。
  const shifted = { ...annotation, knowledge: [{ ...annotation.knowledge[1], start: '0:55', end: '1:05' }] };
  assert.deepEqual(matchKnowledge(shifted, output()).map((match) => match.itemId), ['k2']);
  // 引用も根拠の映像もない知識は、キーワードが合っても時刻を確かめられないので対応付けない。
  const question = item('q1', '未解決質問', '刃のひびと交換の時期', '要確認', []);
  question.draft.body.claims[0].source = '未確認';
  assert.deepEqual(matchKnowledge(annotation, output({ items: [question] })), []);
  // 映像だけを根拠にした知識は、根拠の時刻で対応付ける。
  const visual = item('v1', '判断基準', '刃のひびは交換', 'ひびがあれば交換', []);
  visual.draft.body.claims[0] = { ...visual.draft.body.claims[0], source: '映像', evidenceIds: ['e1'] };
  assert.deepEqual(matchKnowledge(annotation, output({ items: [visual] })).map((match) => match.expected), ['crack']);
});

test('a scenario score covers transcript, images, knowledge, search and health', () => {
  const labels = { version: 1 as const, scenario: 'demo', items: {
    [contentHash(output().items[0].draft.body)]: { label: 'correct' as const, kind: '', title: '', claims: [], cited: [], firstSeenRun: 'r' },
    [contentHash(output().items[2].draft.body)]: { label: 'wrong' as const, kind: '', title: '', claims: [], cited: [], firstSeenRun: 'r' },
  } };
  const score = scoreScenario(annotation, output(), labels);
  assert.equal(score.asr.cer, 0);
  assert.equal(score.asr.termRecall, 2 / 3);
  assert.deepEqual(score.asr.missingTerms, ['防護メガネ']);
  assert.equal(score.evidence.momentRecall, 0.5);
  assert.equal(score.evidence.momentRecallAt3, 0.5);
  assert.deepEqual(score.evidence.missingMoments, ['goggles']);
  assert.equal(score.knowledge.recall, 1 / 3);
  assert.deepEqual(score.knowledge.labels, { correct: 1, partial: 0, wrong: 1, duplicate: 0, pending: 1 });
  assert.equal(score.knowledge.precision, 0.5);
  assert.deepEqual(score.knowledge.violations, ['燃料が満タンなら始動してよい']);
  assert.equal(score.search.found, 0.5);
  assert.equal(score.search.results[1].knowledgeMissing, true);
  assert.deepEqual(score.health.failedExports, ['pdf']);
  assert.equal(score.health.realtimeFactor, 0.25);
});

test('run comparison reports direction per metric', () => {
  const before = summary(scoreScenario(annotation, output(), null));
  const after = summary(scoreScenario(annotation, output({ exports: { html: { ok: true, bytes: 1 } }, workerMs: 31_000 }), null));
  const changes = compare(before, after);
  assert.deepEqual(changes.find((change) => change.metric === 'failedExports')?.verdict, 'improved');
  // 処理時間の10%未満の揺れは差に数えない。
  assert.equal(changes.some((change) => change.metric === 'workerSeconds'), false);
  const slower = compare(before, summary(scoreScenario(annotation, output({ workerMs: 60_000 }), null)));
  assert.equal(slower.find((change) => change.metric === 'workerSeconds')?.verdict, 'regressed');
});
