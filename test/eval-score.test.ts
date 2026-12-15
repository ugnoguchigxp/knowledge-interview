import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Value } from 'typebox/value';
import type { Evidence, Keyframe, KnowledgeItem } from '../src/contracts.js';
import { annotationProblems, annotationSchema, emptyAnnotation, evalRoot, mediaFile, repoRoot, seconds, us, type Annotation } from './eval/corpus.js';
import {
  cer, compare, contentHash, matchKnowledge, parseImagesSent, parseInputTokens, scoreScenario, stageSeconds, summary, support, textInSpan, worstOf,
  type RunOutput,
} from './eval/score.js';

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
  assert.equal(repoRoot, process.cwd());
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

// 画面だけの知識（防護メガネ）と、場面画像・映像の記述を持つ出力。
const goggles = annotation.knowledge.find((entry) => entry.id === 'goggles')!;
const visualAnnotation: Annotation = { ...annotation, knowledge: annotation.knowledge.map((entry) => entry === goggles ? { ...goggles, visualOnly: true } : entry) };
const image = (id: string, startUs: number): Evidence => ({ id, assetId: 'a', kind: 'image', startUs, endUs: null, pts: null, timeBase: null, reason: '場面', parentId: null });
const keyframe = (evidenceId: string, timeUs: number, appearances: number[] = []): Keyframe => ({ evidenceId, pts: '0', timeUs, appearances, cause: 'cut', textness: 0.5 });
function visualItem(id: string, source: '映像' | '推定' | '未確認', evidenceIds: string[]) {
  const made = item(id, '安全', '防護メガネの着用', '防護メガネを着ける', []);
  made.draft.body.claims[0] = { ...made.draft.body.claims[0], source, evidenceIds };
  return made;
}
function visualOutput(source: '映像' | '推定' | '未確認' = '映像', approved = true): RunOutput {
  const made = visualItem('v1', source, ['k1']);
  return output({
    evidence: [...output().evidence, image('k1', 90_000_000), image('k2', 300_000_000)],
    keyframes: [keyframe('k1', 90_000_000, [200_000_000]), keyframe('k2', 300_000_000)],
    items: [...output().items, made], approvals: [{ itemId: 'k1', ok: true }, { itemId: 'v1', ok: approved }],
  });
}

test('knowledge items accept an optional visualOnly flag', () => {
  assert.ok(Value.Check(annotationSchema, visualAnnotation));
  assert.equal(Value.Check(annotationSchema, { ...annotation, knowledge: [{ ...goggles, visualOnly: 'yes' }] }), false);
});

test('visual-only recall counts only approved items with a 映像 claim', () => {
  const recall = (run: RunOutput) => scoreScenario(visualAnnotation, run, null).knowledge.visualOnlyRecall;
  assert.equal(recall(visualOutput('映像', true)), 1);
  // 推定に格下げされた記述や、承認できなかった知識は、キーワードと時刻が合っても数えない。
  assert.equal(recall(visualOutput('推定', true)), 0);
  assert.equal(recall(visualOutput('映像', false)), 0);
  // 通常の知識の再現には、承認できなかった知識も数える（今までの定義）。
  assert.equal(scoreScenario(visualAnnotation, visualOutput('推定', false), null).knowledge.recall, 2 / 3);
  // visualOnly が1件もなければ null。
  assert.equal(scoreScenario(annotation, visualOutput(), null).knowledge.visualOnlyRecall, null);
});

test('keyframes count toward moments only in the with-keyframes metric', () => {
  const score = scoreScenario(visualAnnotation, visualOutput(), null);
  // 群だけの値は過去の実行と同じ（goggles の区間にある画像は場面画像だけ）。
  assert.equal(score.evidence.momentRecall, 0.5);
  assert.equal(score.evidence.momentRecallWithKeyframes, 1);
  assert.equal(score.evidence.keyframes, 2);
  assert.equal(score.evidence.keyframesPerMinute, 1);
  assert.equal(score.evidence.images, 2);
  // 映像の記述が引用した画像 k1 は goggles の区間にある。
  assert.equal(score.evidence.keyframeMomentPrecision, 1);
  // 区間の外の画像を引用すると適合率が下がる。
  const outside = visualOutput();
  outside.items[3].draft.body.claims[0].evidenceIds = ['k1', 'k2'];
  assert.equal(scoreScenario(visualAnnotation, outside, null).evidence.keyframeMomentPrecision, 0.5);
  // 再登場の時刻でも区間に入る。
  const reappeared = visualOutput();
  reappeared.keyframes = [keyframe('k1', 300_000_000, [91_000_000]), keyframe('k2', 400_000_000)];
  reappeared.evidence = reappeared.evidence.map((entry) => entry.id === 'k1' ? image('k1', 300_000_000) : entry);
  assert.equal(scoreScenario(visualAnnotation, reappeared, null).evidence.keyframeMomentPrecision, 1);
});

test('knowledge matching also uses the appearances of cited keyframes', () => {
  // k1 の撮影時刻は区間から遠いが、再登場の時刻が goggles の区間に入る。
  const run = visualOutput();
  run.keyframes = [keyframe('k1', 300_000_000, [91_000_000]), keyframe('k2', 400_000_000)];
  run.evidence = run.evidence.map((entry) => entry.id === 'k1' ? image('k1', 300_000_000) : entry);
  assert.ok(matchKnowledge(visualAnnotation, run).some((match) => match.expected === 'goggles'));
  run.keyframes = [keyframe('k1', 300_000_000), keyframe('k2', 400_000_000)];
  assert.equal(matchKnowledge(visualAnnotation, run).some((match) => match.expected === 'goggles'), false);
});

test('image-citing claims and downgrades are counted', () => {
  const score = scoreScenario(visualAnnotation, visualOutput('未確認'), null);
  assert.equal(score.knowledge.visualClaims, 1);
  assert.equal(score.knowledge.visualClaimsDowngraded, 1);
  const kept = scoreScenario(visualAnnotation, visualOutput('映像'), null);
  assert.deepEqual([kept.knowledge.visualClaims, kept.knowledge.visualClaimsDowngraded], [1, 0]);
});

test('stage times and notices are read loosely and fall back to null', () => {
  assert.equal(stageSeconds(output({ stageMs: { visual: 1500 } }), 'visual'), 1.5);
  const runs = [{ jobId: 'j', stage: 'knowledge', elapsedMs: 2000, providers: [], sourceSha256: '', version: '' }];
  assert.equal(stageSeconds(output({ stageRuns: runs }), 'knowledge'), 2);
  assert.equal(stageSeconds(output(), 'visual'), null);
  assert.equal(parseImagesSent(['場面画像を外部に送信しました（frame×12）', '場面画像を外部に送信しました（frame×3）']), 15);
  assert.equal(parseImagesSent(['文字起こしを文脈で補正しました（変更 20 件）']), null);
  assert.equal(parseInputTokens(['入力トークン 12,345', '入力トークン: 5']), 12_350);
  assert.equal(parseInputTokens([]), null);
  const score = scoreScenario(annotation, output({ stageMs: { visual: 4000, knowledge: 6000 },
    job: { state: 'succeeded', error: null, attempts: 1, notices: ['場面画像を外部に送信しました（frame×7）', '入力トークン 900'] } }), null);
  assert.deepEqual([score.health.visualSeconds, score.health.knowledgeSeconds, score.health.imagesSent, score.health.inputTokens], [4, 6, 7, 900]);
});

test('runs recorded before keyframes existed still score with null new metrics', () => {
  const old = output();
  assert.equal(old.keyframes, undefined);
  const score = scoreScenario(annotation, old, null);
  assert.equal(score.evidence.keyframes, null);
  assert.equal(score.evidence.momentRecallWithKeyframes, null);
  assert.equal(score.evidence.keyframeMomentPrecision, null);
  assert.equal(score.knowledge.visualClaims, 0);
  assert.equal(score.health.imagesSent, null);
  const before = summary(score);
  // 古い実行（新しい指標なし）と新しい実行の比較は、片方が null の指標を飛ばす。
  const legacy = Object.fromEntries(Object.entries(before).filter(([metric]) => !['visualOnlyRecall', 'visualClaims', 'visualSeconds'].includes(metric)));
  const changes = compare(legacy, summary(scoreScenario(visualAnnotation, visualOutput(), null)));
  assert.equal(changes.some((change) => ['visualOnlyRecall', 'visualClaims', 'visualSeconds'].includes(change.metric)), false);
  // 場面画像の枚数・主張の数は良し悪しを決めない。
  assert.equal(compare({ keyframesPerMinute: 1, visualClaims: 1 }, { keyframesPerMinute: 4, visualClaims: 9 }).length, 0);
});

test('summarize takes the minimum, or the maximum for lower-is-better metrics', () => {
  assert.equal(worstOf('knowledgeRecall', [0.8, 0.6, 0.7]), 0.6);
  assert.equal(worstOf('failedApprovals', [4, 6, 5]), 6);
  assert.equal(worstOf('visualOnlyRecall', [null, 0.5, undefined]), 0.5);
  assert.equal(worstOf('visualOnlyRecall', [null, null]), null);
});
