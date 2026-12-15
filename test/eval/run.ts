/**
 * 実素材の評価。
 *   bun run eval prepare                     素材のハッシュ・長さを確かめ、正解の雛形を作り、正解の形式を検査する
 *   bun run eval run [--mode Fast] [--profile local] [--only a,b] [--split tune|holdout|all] [--note 説明]
 *                                         --profile は profiles/<名前>.env のモデル設定（KEY=VALUE）を読み込む
 *                                         解析・出力・承認・検索を実行して採点し、前回の同じモードと比べる
 *   bun run eval score [RUN_ID]              正解や人の判定を直したあと、実行し直さずに採点し直す（既定は最新の実行）
 *   bun run eval summarize RUN_ID...         同じ条件の複数回の実行から、シナリオと指標ごとの最悪の値（最小。小さいほど良い指標は最大）を出す
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { availableParallelism, totalmem } from 'node:os';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { configuration, type Config } from '../../src/config.js';
import { modes, type Keyframe, type Mode } from '../../src/contracts.js';
import { formats, writeReport } from '../../src/export.js';
import { ingest, inspectMedia } from '../../src/media.js';
import { processClaim } from '../../src/pipeline.js';
import { run } from '../../src/process.js';
import { Store } from '../../src/store.js';
import { openVault } from '../../src/vault.js';
import {
  annotationProblems, annotationSchema, emptyAnnotation, evalRoot, labelsSchema, manifestSchema, mediaFile, paths, readJson, readOptional,
  repoRoot, seconds, writeJson, type Annotation, type Labels, type Manifest, type Scenario,
} from './corpus.js';
import {
  bodyText, compare, contentHash, ratioMetrics, scoreScenario, segmentKey, summary, worstOf, type RunOutput, type ScenarioScore, type SpanText,
} from './score.js';

const root = evalRoot();
const where = paths(root);
const [command = 'help', ...rest] = process.argv.slice(2);
const { values, positionals } = parseArgs({
  args: rest, allowPositionals: true,
  options: { mode: { type: 'string', default: 'Fast' }, only: { type: 'string' }, profile: { type: 'string' }, split: { type: 'string', default: 'tune' },
    note: { type: 'string' } },
});

const sha256 = (file: string) => new Promise<string>((resolve, reject) => {
  const hash = createHash('sha256');
  createReadStream(file).on('data', (chunk) => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
});
const loadManifest = () => readJson<Manifest>(manifestSchema, where.manifest);
const loadAnnotation = async (scenario: Scenario) =>
  (await readOptional<Annotation>(annotationSchema, where.annotation(scenario.id))) ?? emptyAnnotation(scenario.id);
const loadLabels = (scenario: string) => readOptional<Labels>(labelsSchema, where.labels(scenario));

/** profiles/<名前>.env の KEY=VALUE を読む。値は記録しない（run.json には名前とモデルの要約だけを書く）。 */
async function readProfile(name: string): Promise<NodeJS.ProcessEnv> {
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error('--profile は英小文字・数字・- で指定してください。');
  const file = join(root, 'profiles', name + '.env');
  if (!existsSync(file)) throw new Error('モデル設定がありません: ' + file);
  const env: NodeJS.ProcessEnv = {};
  for (const [index, raw] of (await readFile(file, 'utf8')).split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!match) throw new Error(file + ' の ' + (index + 1) + ' 行目を読めません。');
    const value = match[2].trim();
    // 引用符で囲まない値は、空白の後の # 以降をコメントとして捨てる。
    env[match[1]] = /^(['"]).*\1$/.test(value) ? value.slice(1, -1) : value.replace(/\s+#.*$/, '');
  }
  return env;
}

/** 評価専用の設定。データは実行ごとの場所に置き、秘密情報はメモリーに置く。 */
function evalConfig(dataDir: string, profile: NodeJS.ProcessEnv = {}): Config {
  // 評価データを分離しても、インストール済みの音声認識と語句時刻のモデルは引き継ぐ。
  const usual = configuration({ ...process.env, ...profile });
  const env: NodeJS.ProcessEnv = { ...process.env, ...profile, KI_DATA_DIR: dataDir, KI_VAULT: 'memory',
    KI_JA_ASR_DIR: usual.japaneseAsr?.root, KI_JA_ALIGNER: usual.japaneseAsr?.aligner,
    KI_WHISPER_BIN: usual.whisperBin, KI_WHISPER_MODEL: usual.whisperModel };
  delete env.KI_ACCESS_TOKENS;
  delete env.KI_HOST;
  return configuration(env);
}

async function prepare() {
  const manifest = await loadManifest();
  const config = configuration();
  let changed = false;
  const rows: string[] = [];
  for (const scenario of manifest.scenarios) {
    if (!scenario.file) { rows.push(scenario.id + '\t素材なし（' + scenario.title + '）'); continue; }
    const file = mediaFile(where.media, scenario.file);
    if (!existsSync(file)) { rows.push(scenario.id + '\t素材が見つかりません: ' + file); continue; }
    const hash = await sha256(file);
    if (scenario.sha256 && scenario.sha256 !== hash) throw new Error(scenario.id + ' の素材のハッシュが一覧と違います。差し替えたなら一覧の sha256 を消してください。');
    if (!scenario.sha256 || scenario.durationSeconds == null) {
      const info = await inspectMedia(config, file);
      Object.assign(scenario, { sha256: hash, bytes: (await stat(file)).size, durationSeconds: Math.round(info.durationUs / 1e4) / 100 });
      changed = true;
    }
    if (!existsSync(where.annotation(scenario.id))) await writeJson(where.annotation(scenario.id), emptyAnnotation(scenario.id));
    const annotation = await loadAnnotation(scenario);
    const problems = annotationProblems(annotation, scenario.durationSeconds);
    if (scenario.durationSeconds != null && scenario.durationSeconds * 1e6 > config.maxDurationUs) problems.push('素材が KI_MAX_DURATION_SECONDS を超えています。');
    rows.push([scenario.id, scenario.split, annotation.status, 'terms ' + annotation.terms.length, 'refs ' + annotation.references.length,
      'moments ' + annotation.moments.length, 'knowledge ' + annotation.knowledge.length + '（画面だけ ' + annotation.knowledge.filter((entry) => entry.visualOnly).length + '）', 'searches ' + annotation.searches.length,
      problems.length ? '問題: ' + problems.join(' ') : 'ok'].join('\t'));
  }
  if (changed) {
    // ハッシュの計算中に一覧が手で直されていてもよいよう、読み直して計算した項目だけを書き戻す。
    const current = await loadManifest();
    for (const entry of current.scenarios) {
      const computed = manifest.scenarios.find((scenario) => scenario.id === entry.id && scenario.file === entry.file);
      if (computed?.sha256 && !entry.sha256) Object.assign(entry, { sha256: computed.sha256, bytes: computed.bytes, durationSeconds: computed.durationSeconds });
    }
    await writeJson(where.manifest, current);
  }
  process.stdout.write(rows.join('\n') + '\n');
}

async function gitState() {
  const head = await run('git', ['-C', repoRoot, 'rev-parse', '--short', 'HEAD']).then((r) => r.stdout.toString().trim(), () => 'unknown');
  const dirty = await run('git', ['-C', repoRoot, 'status', '--porcelain']).then((r) => r.stdout.toString().trim().length > 0, () => true);
  return { commit: head, dirty };
}

/** 実行環境の要約。鍵やURLの資格情報は含めない。 */
function environment(config: Config) {
  const name = (value: string | undefined) => value ? basename(value) : null;
  return {
    whisperModel: config.asrUrl || config.japaneseAsr ? null : name(config.whisperModel),
    asr: config.asrUrl ? config.asrModel : config.japaneseAsr ? 'Qwen3-ASR-1.7B / ja-t3-160' : 'whisper.cpp',
    python: !!config.python, temporalModel: config.python ? config.temporalModel : null,
    visionModel: config.visionModel ?? null, alignmentModel: config.alignmentModel ?? null, ocrModel: config.ocrModel ?? null,
    diarizationModel: config.diarizationModel ?? null, embeddingModel: config.embeddingModel ?? null,
    llmModel: config.llmModel ?? null, knowledgeModel: config.knowledgeModel ?? null,
    platform: process.platform + '/' + process.arch, bun: process.versions.bun, cpus: availableParallelism(), memoryBytes: totalmem(),
  };
}

async function runScenario(config: Config, store: Store, scenario: Scenario, annotation: Annotation, mode: Mode): Promise<RunOutput> {
  const vault = openVault(config);
  const errors: string[] = [];
  const project = store.createProject('local', { name: scenario.title, equipment: scenario.project?.equipment, process: scenario.project?.process });
  // 評価では、設定したLLMの接続先へ文字起こしを送ることを許可する。
  // 画像入力を使う設定（KI_LLM_VISION=1）では、場面画像と画面録画の画像の送信も許可する。
  if (config.llmUrl) {
    const origin = new URL(config.llmUrl).origin;
    for (const kind of config.llmVision ? ['transcript', 'frame', 'screen-image'] as const : ['transcript'] as const) {
      store.setProviderPermission(project.id, 'local', origin, kind, true);
    }
  }
  if (annotation.dictionary.length) {
    store.setTerms(project.id, 'local', annotation.dictionary.map((term) => ({ spelling: term.spelling, alias: term.alias ?? '', reading: term.reading, approved: true })));
  }
  const id = randomUUID();
  const file = mediaFile(where.media, scenario.file!);
  const intake = performance.now();
  const input = await ingest(config, id, basename(file), createReadStream(file));
  store.registerAsset(project.id, 'local', id, input, mode, scenario.capture);
  const ingestMs = Math.round(performance.now() - intake);
  const stageMs: Record<string, number> = {};
  const started = performance.now();
  let last: ReturnType<Store['job']> | null = null;
  for (let job = store.claim(); job; job = store.claim()) {
    await processClaim(config, store, job, {
      onStage: (stage, milliseconds) => { stageMs[stage] = (stageMs[stage] ?? 0) + milliseconds; },
      onError: (error) => { errors.push(error instanceof Error ? error.message : String(error)); },
    });
    last = store.job(job.id);
  }
  const workerMs = Math.round(performance.now() - started);
  const asset = store.asset(id);
  const transcript = store.transcript(id, asset.transcriptId);
  const recognized = transcript?.provider === 'LLM補正' ? store.transcript(id, transcript.parent) : null;
  const items = store.items(id);
  const citedSegments: Record<string, SpanText> = {};
  for (const transcriptId of new Set([asset.transcriptId, ...items.map((item) => item.draft.transcriptId)])) {
    for (const segment of store.transcript(id, transcriptId)?.segments ?? []) {
      citedSegments[segmentKey(transcriptId, segment.id)] = { startUs: segment.startUs, endUs: segment.endUs, text: segment.text };
    }
  }
  const exports: RunOutput['exports'] = {};
  for (const format of formats) {
    try {
      const report = await writeReport(config, store, id, 'local', format, { audience: 'review', template: 'interview' }, vault);
      exports[format] = { ok: true, bytes: report.size };
      await report.cleanup();
    } catch (error) {
      exports[format] = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  const approvals = items.map((item) => {
    try {
      store.approve(item.id, 'local', item.draftId!);
      return { itemId: item.id, ok: true };
    } catch (error) {
      return { itemId: item.id, ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  const searches = annotation.searches.map((search) => ({
    query: search.query,
    hits: store.search('local', search.query, project.id, 10).map((hit) => ({ id: hit.id, title: hit.title })),
  }));
  const screenScenarios = scenario.capture === 'screen'
    ? store.scenarios(id).map((item) => ({ id: item.id, title: item.draft.body.title, steps: item.draft.body.steps.length })) : [];
  return {
    scenario: scenario.id, mode, durationUs: input.info.durationUs, ingestMs, workerMs,
    job: last ? { state: last.state, error: last.error, notices: last.notices, attempts: last.attempts } : { state: 'missing', error: null, notices: [], attempts: 0 },
    stageMs, stageRuns: store.stageRuns(id), errors, transcript: transcript ? { id: transcript.id, provider: transcript.provider, segments: transcript.segments } : null,
    recognized: recognized ? { id: recognized.id, provider: recognized.provider, segments: recognized.segments } : null,
    citedSegments, evidence: store.evidence(id).map(({ path: _path, ...entry }) => entry), groups: asset.groups,
    items, screenScenarios, exports, approvals, searches,
    // asset.keyframes は統合後の API が返す。ない場合は場面画像なしとして扱う。
    keyframes: (asset as { keyframes?: Keyframe[] }).keyframes ?? [],
  };
}

/** 未判定の生成知識を判定ファイルに足す。既存の判定は残す。 */
async function updateLabels(scenario: string, output: RunOutput, runId: string) {
  const labels: Labels = (await loadLabels(scenario)) ?? { version: 1, scenario, items: {} };
  for (const item of output.items) {
    const key = contentHash(item.draft.body);
    if (labels.items[key]) continue;
    const body = item.draft.body;
    labels.items[key] = {
      label: null, kind: body.kind, title: body.title, claims: body.claims.map((claim) => '[' + claim.source + '] ' + claim.text),
      cited: Array.from(new Set(body.claims.flatMap((claim) => claim.segmentIds)))
        .map((segmentId) => output.citedSegments[segmentKey(item.draft.transcriptId, segmentId)]).filter((entry): entry is SpanText => !!entry)
        .map((entry) => clockText(entry.startUs) + ' ' + entry.text),
      firstSeenRun: runId,
    };
  }
  await writeJson(where.labels(scenario), labels);
  return labels;
}

const clockText = (us: number) => {
  const total = Math.floor(us / 1e6);
  return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0');
};
const ratio = (value: number | null) => value == null ? '—' : (value * 100).toFixed(1) + '%';

/** 同じモード・同じモデル設定の直前の実行。比較は、その出力を今の正解と判定で採点し直して行う。 */
async function previousRun(mode: string, profile: string | undefined, before: string): Promise<string | null> {
  const runs = (await readdir(where.runs).catch(() => [] as string[])).filter((name) => name < before).sort().reverse();
  for (const id of runs) {
    const metaFile = join(where.runs, id, 'run.json');
    if (!existsSync(join(where.runs, id, 'scores.json')) || !existsSync(metaFile)) continue;
    const meta = JSON.parse(await readFile(metaFile, 'utf8')) as { mode: string; profile?: string };
    if (meta.mode === mode && meta.profile === profile) return id;
  }
  return null;
}
async function rescore(runId: string, scenario: Scenario): Promise<ScenarioScore | null> {
  const outputFile = join(where.runs, runId, scenario.id, 'output.json');
  if (!existsSync(outputFile)) return null;
  return scoreScenario(await loadAnnotation(scenario), JSON.parse(await readFile(outputFile, 'utf8')) as RunOutput, await loadLabels(scenario.id));
}

async function scoreRun(runId: string) {
  const directory = join(where.runs, runId);
  const meta = JSON.parse(await readFile(join(directory, 'run.json'), 'utf8')) as { mode: string; profile?: string; scenarios: string[]; git: { commit: string; dirty: boolean }; note?: string };
  const manifest = await loadManifest();
  const scores: ScenarioScore[] = [];
  const failures: string[] = [];
  for (const scenarioId of meta.scenarios) {
    const outputFile = join(directory, scenarioId, 'output.json');
    const failureFile = join(directory, scenarioId, 'failure.txt');
    const scenario = manifest.scenarios.find((entry) => entry.id === scenarioId);
    if (!scenario) { failures.push(scenarioId + ': 一覧（corpus.json）にないため採点しません。'); continue; }
    if (!existsSync(outputFile)) {
      failures.push(scenarioId + ': ' + (existsSync(failureFile) ? (await readFile(failureFile, 'utf8')).trim() : '出力がありません（未実行か中断）。'));
      continue;
    }
    const output = JSON.parse(await readFile(outputFile, 'utf8')) as RunOutput;
    const labels = await updateLabels(scenarioId, output, runId);
    scores.push(scoreScenario(await loadAnnotation(scenario), output, labels));
  }
  await writeJson(join(directory, 'scores.json'), scores);
  const previous = await previousRun(meta.mode, meta.profile, runId);
  const lines = [
    '# 評価 ' + runId, '',
    '- モード: ' + meta.mode + ' / モデル設定: ' + (meta.profile ?? 'なし') + ' / コミット: ' + meta.git.commit + (meta.git.dirty ? '（未コミットの変更あり）' : '') + (meta.note ? ' / ' + meta.note : ''),
    '- 比較対象: ' + (previous ?? 'なし') + (previous ? '（今の正解と判定で採点し直して比較）' : ''), '',
    ...(failures.length ? ['実行に失敗したシナリオ:', '', ...failures.map((failure) => '- ' + failure), ''] : []),
    '| シナリオ | 正解 | ジョブ | 処理(秒) | CER | 用語 | 場面 | 場面@3 | 場面+KF | 知識の再現 | 画面だけの再現 | 知識の精度 | 未判定 | 違反 | 引用なし | 弱い根拠 | 検索 | 出力失敗 | 承認失敗 |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
    ...scores.map((score) => '| ' + [score.scenario, score.annotated ? '済' : '未', score.health.job, score.health.workerSeconds.toFixed(0),
      ratio(score.asr.cer), ratio(score.asr.termRecall), ratio(score.evidence.momentRecall), ratio(score.evidence.momentRecallAt3),
      ratio(score.evidence.momentRecallWithKeyframes), ratio(score.knowledge.recall), ratio(score.knowledge.visualOnlyRecall), ratio(score.knowledge.precision), score.knowledge.labels.pending, score.knowledge.violations.length,
      score.knowledge.uncitedSpeechClaims, score.knowledge.weakSupportClaims + '/' + score.knowledge.claims, ratio(score.search.found),
      score.health.failedExports.join(',') || '0', score.health.failedApprovals + '/' + score.knowledge.generated].join(' | ') + ' |'),
    '',
  ];
  for (const score of scores) {
    lines.push('## ' + score.scenario, '');
    lines.push('- 発話 ' + score.health.segments + '件、画像 ' + score.evidence.images + '枚（' + (score.evidence.imagesPerMinute ?? 0).toFixed(1) + '枚/分）、知識 ' +
      score.knowledge.generated + '件 ' + JSON.stringify(score.knowledge.byKind) + '、処理は実時間の ' + (score.health.realtimeFactor ?? 0).toFixed(2) + ' 倍');
    lines.push('- 画像を引用した記述 ' + score.knowledge.visualClaims + '件のうち「推定」「未確認」 ' + score.knowledge.visualClaimsDowngraded + '件、映像の記述が引用した画像の場面適合率 ' +
      ratio(score.evidence.keyframeMomentPrecision) + '（' + score.evidence.citedVisualImages + '枚）' +
      (score.evidence.keyframes != null ? '、場面画像 ' + score.evidence.keyframes + '枚（' + (score.evidence.keyframesPerMinute ?? 0).toFixed(1) + '枚/分）' : '、場面画像の記録なし'));
    if (score.knowledge.visualOnly) {
      lines.push('- 画面だけの知識 ' + score.knowledge.visualOnly + '件の再現 ' + ratio(score.knowledge.visualOnlyRecall) +
        (score.knowledge.visualOnlyMissing.length ? '（再現できない: ' + score.knowledge.visualOnlyMissing.join('、') + '）' : ''));
    }
    const stageSeconds = (value: number | null) => value == null ? '—' : value.toFixed(0) + '秒';
    lines.push('- 工程 visual ' + stageSeconds(score.health.visualSeconds) + '、knowledge ' + stageSeconds(score.health.knowledgeSeconds) +
      '、送った画像 ' + (score.health.imagesSent ?? '—') + '枚、入力トークン ' + (score.health.inputTokens ?? '—'));
    if (score.recognition) {
      lines.push('- LLM補正: ' + score.corrected + '発話を変更。補正前 CER ' + ratio(score.recognition.cer) + ' → 補正後 ' + ratio(score.asr.cer) +
        '、用語 ' + ratio(score.recognition.termRecall) + ' → ' + ratio(score.asr.termRecall) + '（差分は corrections.txt）');
    }
    if (score.speakers.expected != null) lines.push('- 話者: 正解 ' + score.speakers.expected + '人、検出 ' + score.speakers.detected + '人');
    if (score.health.providers.length) lines.push('- Provider: ' + score.health.providers.join(', '));
    if (score.health.notices.length) lines.push('- 通知: ' + score.health.notices.join(' / '));
    if (score.health.error || score.health.errors.length) lines.push('- エラー: ' + [score.health.error, ...score.health.errors].filter(Boolean).join(' / '));
    if (score.health.failedExports.length) lines.push('- 出力に失敗: ' + score.health.failedExports.join(', '));
    if (score.health.approvalErrors.length) lines.push('- 承認できない理由: ' + score.health.approvalErrors.join(' / '));
    if (score.asr.missingTerms.length) lines.push('- 出なかった用語: ' + score.asr.missingTerms.join('、'));
    if (score.evidence.missingMoments.length) lines.push('- 画像がない場面: ' + score.evidence.missingMoments.join('、'));
    if (score.knowledge.missing.length) lines.push('- 取り出せなかった知識: ' + score.knowledge.missing.join('、'));
    if (score.knowledge.violations.length) lines.push('- 素材にない主張: ' + score.knowledge.violations.join(' / '));
    for (const miss of score.search.results.filter((entry) => !entry.found)) {
      lines.push('- 検索で見つからない: 「' + miss.query + '」' + (miss.knowledgeMissing ? '（対応する知識がない）' : ''));
    }
    const before = previous ? await rescore(previous, manifest.scenarios.find((entry) => entry.id === score.scenario)!) : null;
    if (before) {
      const changes = compare(summary(before), summary(score));
      if (changes.length) lines.push('- 前回との差: ' + changes.map((change) => (change.verdict === 'improved' ? '↑' : '↓') + change.metric + ' ' + change.before + '→' + change.after).join('、'));
    }
    lines.push('');
  }
  await writeFile(join(directory, 'report.md'), lines.join('\n'));
  process.stdout.write(lines.join('\n') + '\n' + join(directory, 'report.md') + '\n');
}

/** 同じ条件の複数回の実行から、シナリオと指標ごとの最悪の値を出す（受け入れは3回の最小値で判定する）。 */
async function summarize(runIds: string[]) {
  if (!runIds.length) throw new Error('使い方: bun run eval summarize RUN_ID...');
  const manifest = await loadManifest();
  const metas = new Map<string, { mode?: string; profile?: string; scenarios?: string[] }>();
  for (const runId of runIds) {
    const metaFile = join(where.runs, runId, 'run.json');
    if (!existsSync(metaFile)) throw new Error('実行がありません: ' + runId);
    metas.set(runId, JSON.parse(await readFile(metaFile, 'utf8')) as { mode?: string; profile?: string; scenarios?: string[] });
  }
  const conditions = new Set(Array.from(metas.values()).map((meta) => (meta.mode ?? '?') + '/' + (meta.profile ?? 'なし')));
  const lines = ['# まとめ ' + runIds.length + '回', '', ...runIds.map((runId) => '- ' + runId + '（' + (metas.get(runId)?.mode ?? '?') + ' / ' + (metas.get(runId)?.profile ?? 'なし') + '）')];
  if (conditions.size > 1) lines.push('', '注意: モードまたはモデル設定が揃っていません（' + Array.from(conditions).join('、') + '）。');
  lines.push('', '各値は、大きいほど良い指標は最小値、小さいほど良い指標は最大値（最悪の値）。（）内は実行ごとの値。', '');
  const scenarioIds = Array.from(new Set(Array.from(metas.values()).flatMap((meta) => meta.scenarios ?? [])));
  for (const scenarioId of scenarioIds) {
    const scenario = manifest.scenarios.find((entry) => entry.id === scenarioId);
    if (!scenario) continue;
    const perRun = await Promise.all(runIds.map(async (runId) => { const score = await rescore(runId, scenario); return score ? summary(score) : null; }));
    const present = perRun.filter((entry): entry is Record<string, number | null> => !!entry);
    if (!present.length) continue;
    lines.push('## ' + scenarioId + '（' + present.length + '/' + runIds.length + '回分）', '', '| 指標 | 最悪の値 | 実行ごと |', '| --- | ---: | --- |');
    for (const metric of Object.keys(present[0])) {
      const show = (value: number | null | undefined) => value == null ? '—' : ratioMetrics.has(metric) ? ratio(value) : String(Math.round(value * 100) / 100);
      const values = perRun.map((entry) => entry?.[metric] ?? null);
      lines.push('| ' + [metric, show(worstOf(metric, values)), values.map(show).join(' / ')].join(' | ') + ' |');
    }
    lines.push('');
  }
  process.stdout.write(lines.join('\n') + '\n');
}

async function runAll() {
  const mode = values.mode as Mode;
  if (!modes.includes(mode)) throw new Error('--mode は ' + modes.join('、') + ' のいずれかです。');
  if (!['tune', 'holdout', 'all'].includes(values.split)) throw new Error('--split は tune、holdout、all のいずれかです。');
  const manifest = await loadManifest();
  const only = values.only?.split(',').map((value) => value.trim()).filter(Boolean);
  const selected = manifest.scenarios.filter((scenario) => scenario.file &&
    (only ? only.includes(scenario.id) : values.split === 'all' || scenario.split === values.split));
  if (only) for (const name of only) if (!manifest.scenarios.some((scenario) => scenario.id === name)) throw new Error('シナリオがありません: ' + name);
  if (!selected.length) throw new Error('実行するシナリオがありません。');
  // 長い実行の途中で止まらないよう、素材と正解を先にまとめて確かめる。
  const limits = configuration();
  const problems: string[] = [];
  for (const scenario of selected) {
    try {
      const file = mediaFile(where.media, scenario.file!);
      if (!existsSync(file)) { problems.push(scenario.id + ': 素材が見つかりません。'); continue; }
      if (scenario.sha256 && await sha256(file) !== scenario.sha256) problems.push(scenario.id + ': 素材が一覧のハッシュと違います。');
      if ((await stat(file)).size > limits.maxUploadBytes) problems.push(scenario.id + ': 素材が KI_MAX_UPLOAD_BYTES を超えています。');
      if (scenario.durationSeconds != null && scenario.durationSeconds * 1e6 > limits.maxDurationUs) problems.push(scenario.id + ': 素材が KI_MAX_DURATION_SECONDS を超えています。');
      const annotation = await loadAnnotation(scenario);
      if (annotation.status !== 'todo') for (const problem of annotationProblems(annotation, scenario.durationSeconds)) problems.push(scenario.id + ': ' + problem);
    } catch (error) {
      problems.push(scenario.id + ': ' + (error instanceof Error ? error.message : String(error)));
    }
  }
  if (problems.length) throw new Error('実行前の確認で問題が見つかりました。\n' + problems.join('\n'));
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const runId = stamp + '-' + mode.toLowerCase().replace(/\s+/g, '') + (values.profile ? '-' + values.profile : '');
  const directory = join(where.runs, runId);
  const profile = values.profile ? await readProfile(values.profile) : {};
  // モデルを動かすPythonの子プロセスは process.env を引き継ぐため、こちらにも入れる。
  Object.assign(process.env, profile);
  const config = evalConfig(join(directory, 'data'), profile);
  const git = await gitState();
  await writeJson(join(directory, 'run.json'), { id: runId, mode, profile: values.profile, git, note: values.note, scenarios: selected.map((scenario) => scenario.id),
    startedAt: new Date().toISOString(), environment: environment(config) });
  const store = new Store(config);
  try {
    for (const scenario of selected) {
      process.stderr.write('[' + new Date().toLocaleTimeString() + '] ' + scenario.id + '（' + Math.round(seconds(scenario.durationSeconds ?? 0) / 60) + '分）を実行します\n');
      let output: RunOutput;
      try {
        output = await runScenario(config, store, scenario, await loadAnnotation(scenario), mode);
      } catch (error) {
        // 1本の失敗で残りを止めない。失敗はレポートに載せる。
        const message = error instanceof Error ? error.message : String(error);
        process.stderr.write(scenario.id + ' は失敗しました: ' + message + '\n');
        await mkdir(join(directory, scenario.id), { recursive: true });
        await writeFile(join(directory, scenario.id, 'failure.txt'), message + '\n');
        continue;
      }
      await writeJson(join(directory, scenario.id, 'output.json'), output);
      await writeFile(join(directory, scenario.id, 'transcript.txt'), (output.transcript?.segments ?? [])
        .map((segment) => clockText(segment.startUs) + (segment.speaker ? ' [' + segment.speaker + ']' : '') + ' ' + segment.text).join('\n') + '\n');
      if (output.recognized) {
        const before = new Map(output.recognized.segments.map((segment) => [segment.id, segment.text]));
        await writeFile(join(directory, scenario.id, 'corrections.txt'), (output.transcript?.segments ?? [])
          .filter((segment) => before.has(segment.id) && before.get(segment.id) !== segment.text)
          .map((segment) => clockText(segment.startUs) + '\n- ' + before.get(segment.id) + '\n+ ' + segment.text).join('\n\n') + '\n');
      }
      await writeFile(join(directory, scenario.id, 'knowledge.txt'), output.items
        .map((item) => '## ' + item.draft.body.kind + ': ' + contentHash(item.draft.body) + '\n' + bodyText(item.draft.body)).join('\n\n') + '\n');
    }
  } finally {
    store.close();
  }
  await scoreRun(runId);
  process.stderr.write('アプリで結果を確かめるときは KI_DATA_DIR=' + join(directory, 'data') + ' を指定して起動します。\n');
}

async function latestRun() {
  const runs = (await readdir(where.runs).catch(() => [] as string[])).sort();
  if (!runs.length) throw new Error('評価の実行がありません。');
  return runs.at(-1)!;
}

try {
  if (command === 'prepare') await prepare();
  else if (command === 'run') await runAll();
  else if (command === 'score') await scoreRun(positionals[0] ?? await latestRun());
  else if (command === 'summarize') await summarize(positionals);
  else process.stdout.write('使い方: bun run eval prepare | run [--mode Fast] [--profile 名前] [--only a,b] [--split tune|holdout|all] [--note 説明] | score [RUN_ID] | summarize RUN_ID...\n評価の場所: ' + root + '\n');
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 1;
}
