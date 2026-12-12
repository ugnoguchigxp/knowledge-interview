/** 描画ジョブの実行（resolve → media → compose → video → audio → mux → inspect）。担当: integration */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { copyFile, link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Problem, messageOf, type Config } from '../config.js';
import type { Transcript } from '../contracts.js';
import type { Store } from '../store.js';
import { projectRedactor, type Vault } from '../vault.js';
import { findFont, prepareAssets } from './assets.js';
import { captionsVtt, chapterEntries, mixAudio, muxVideo } from './audio.js';
import { composeProject, themeVersion } from './compose.js';
import { checkLayout } from './layout.js';
import type {
  ClaimedRender, GateInput, GateReport, PresentationBody, PresentationRevision, RenderOutput, RenderProgress, RenderStats, Timeline,
} from './contracts.js';
import { buildGateInput, collectSources, consentChecks, isOcrProblem } from './facts.js';
import { evaluateGate } from './gate.js';
import { ocrSecretScan, probeOutput, visionReview } from './inspect.js';
import { renderStill, renderVideo } from './render.js';
import { buildTimeline } from './time.js';

/** レビュー用の透かし。 */
export const reviewWatermark = 'レビュー用 — 未承認';
/** 見せ方（テーマ）の版は theme.ts で一元管理する（キャッシュキーに入る）。 */
export { themeVersion };
const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const outputNames = { video: 'presentation.mp4', captions: 'captions.vtt', chapters: 'chapters.json' } as const;

/** .ki/renders/<renderId> */
export function renderDir(config: Config, renderId: string): string {
  if (!idPattern.test(renderId)) throw new Problem(400, '描画の識別子が不正です。');
  return join(config.dataDir, 'renders', renderId);
}

/** 削除のために退避した描画ディレクトリの接頭辞（`.ki/renders/` の直下）。 */
export const removingPrefix = '.removing-';

/**
 * 失敗・キャンセルで確定したままの描画だけ、成果物と作業ファイルを消す。retry や別のWorkerのclaimと競合しないよう、
 * 状態の確認とディレクトリの退避（同期のrename）を1つの書き込みトランザクションで行い、実際の削除はロックの外で行う。
 * 再実行・取得が先に入っていれば何も消さない。
 */
export async function removeSettledRenderDir(store: Store, config: Config, renderId: string): Promise<boolean> {
  const directory = renderDir(config, renderId);
  if (!existsSync(directory)) return false;
  const removing = join(config.dataDir, 'renders', removingPrefix + randomUUID());
  if (!store.removeSettledRender(renderId, () => renameSync(directory, removing))) return false;
  await rm(removing, { recursive: true, force: true });
  return true;
}

/** 描画の成果物のファイル。相対パスがディレクトリの外へ出る場合は404。 */
export function renderFile(config: Config, renderId: string, relative: string): string {
  const base = renderDir(config, renderId);
  const path = resolve(base, relative);
  if (!path.startsWith(base + sep)) throw new Problem(404, '成果物を参照できません。');
  return path;
}

/** HyperFrames の版（node_modules/@hyperframes/producer/package.json）。読めなければ 'unknown'。 */
export function hyperframesVersion(): string {
  let directory = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(directory, 'node_modules', '@hyperframes', 'producer', 'package.json');
    if (existsSync(candidate)) {
      try { return String((JSON.parse(readFileSync(candidate, 'utf8')) as { version?: string }).version || 'unknown'); } catch { return 'unknown'; }
    }
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return 'unknown';
}

/** フォントの指紋（ファイルの大きさと更新時刻）。なければ 'none'。 */
async function fontFingerprint(path: string | null): Promise<string> {
  if (!path) return 'none';
  try {
    const info = await stat(path);
    return createHash('sha256').update(info.size + ':' + Math.round(info.mtimeMs)).digest('hex');
  } catch { return 'none'; }
}

const segmentsOf = (transcripts: ReadonlyMap<string, Transcript | null>, assetId: string) => transcripts.get(assetId)?.segments ?? [];

/** 各段階の実装。試験で差し替える。 */
export type RenderDeps = {
  buildTimeline: typeof buildTimeline;
  gateInput: typeof buildGateInput;
  evaluateGate: (input: GateInput) => GateReport;
  findFont: typeof findFont;
  prepareAssets: typeof prepareAssets;
  composeProject: typeof composeProject;
  renderVideo: typeof renderVideo;
  renderStill: typeof renderStill;
  mixAudio: typeof mixAudio;
  muxVideo: typeof muxVideo;
  captionsVtt: typeof captionsVtt;
  chapterEntries: typeof chapterEntries;
  probeOutput: typeof probeOutput;
  ocrSecretScan: typeof ocrSecretScan;
  checkLayout: typeof checkLayout;
  visionReview: typeof visionReview;
  hyperframesVersion: () => string;
  /** ハートビートの間隔（ミリ秒）。 */
  heartbeatMs: number;
  /** 段階ごとのタイムアウト（ミリ秒）。 */
  stageTimeoutMs: Record<string, number>;
};
export const defaultDeps: RenderDeps = {
  buildTimeline, gateInput: buildGateInput, evaluateGate, findFont, prepareAssets, composeProject, renderVideo, renderStill, mixAudio, muxVideo,
  captionsVtt, chapterEntries, probeOutput, ocrSecretScan, checkLayout, visionReview, hyperframesVersion,
  heartbeatMs: 5_000,
  stageTimeoutMs: {
    resolve: 5 * 60_000, media: 30 * 60_000, compose: 5 * 60_000, layout: 10 * 60_000, video: 90 * 60_000, audio: 15 * 60_000, mux: 10 * 60_000,
    inspect: 15 * 60_000,
  },
};

const isAbort = (error: unknown) => error instanceof Error && error.name === 'AbortError';
const frameRate = (value: string) => {
  const [numerator, denominator] = value.split('/').map(Number);
  return denominator ? numerator / denominator : numerator;
};

/** 同じキャッシュキーの成果物を、ハードリンク（できなければコピー）で今回の描画に置く。 */
async function reuseOutput(config: Config, source: string, output: RenderOutput, destination: string): Promise<boolean> {
  const created: string[] = [];
  try {
    await mkdir(destination, { recursive: true, mode: 0o700 });
    for (const relative of [output.video, output.captions, output.chapters]) {
      const from = renderFile(config, source, relative);
      const to = join(destination, relative);
      await stat(from);
      await rm(to, { force: true });
      try { await link(from, to); } catch { await copyFile(from, to); }
      created.push(to);
    }
    return true;
  } catch {
    await Promise.all(created.map((path) => rm(path, { force: true })));
    return false;
  }
}

/**
 * 描画ジョブを1件実行する。例外は外へ投げず、結果は finishRender に記録する。
 * 作業ファイルは成功・失敗にかかわらず消し、成功時は成果物（動画・字幕・チャプター）だけを残す。
 */
export async function processRender(config: Config, store: Store, vault: Vault, job: ClaimedRender,
  deps: RenderDeps = defaultDeps): Promise<void> {
  const controller = new AbortController();
  const signal = controller.signal;
  const beat = setInterval(() => {
    try { if (!store.heartbeatRender(job)) controller.abort(); } catch { controller.abort(); }
  }, deps.heartbeatMs);
  beat.unref();
  const directory = renderDir(config, job.id);
  const attempt = join(directory, 'attempt-' + job.token.slice(0, 8));
  const stagesMs: Record<string, number> = {};
  const notes: string[] = [];
  let redact = (text: string) => text;
  let lastReport = { at: 0, percent: -1 };

  /** 進捗をジョブに反映する。失効していれば処理を中断する。 */
  function report(label: string, percent: number, force = false) {
    const rounded = Math.round(percent);
    const time = Date.now();
    if (!force && (rounded === lastReport.percent || time - lastReport.at < 500)) return;
    lastReport = { at: time, percent: rounded };
    try { store.progressRender(job, label, rounded); } catch { controller.abort(); }
  }
  async function stage<T>(key: string, label: string, from: number, to: number, action: (onProgress: RenderProgress, stageSignal: AbortSignal) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    store.progressRender(job, label, from);
    lastReport = { at: Date.now(), percent: from };
    const timeout = AbortSignal.timeout(deps.stageTimeoutMs[key] ?? 10 * 60_000);
    const started = performance.now();
    try {
      return await action((percent, message) => report(message ? label + '：' + message : label, from + (to - from) * Math.max(0, Math.min(100, percent)) / 100),
      AbortSignal.any([signal, timeout]));
    } catch (error) {
      if (timeout.aborted && !signal.aborted) throw new Problem(504, label + 'の段階が制限時間内に終わりませんでした。');
      throw error;
    } finally {
      stagesMs[key] = (stagesMs[key] ?? 0) + Math.round(performance.now() - started);
    }
  }

  try {
    const item = store.presentation(job.presentationId);
    const redactor = await projectRedactor(vault, item.projectId, store.secretInfos(item.projectId).map((secret) => secret.name));
    redact = (text) => redactor.text(text);
    // 以前の試行（プロセスの停止などで後始末されなかったもの）の作業ファイルを消す。
    for (const name of await readdir(directory).catch(() => [] as string[])) {
      if (name.startsWith('attempt-') && join(directory, name) !== attempt) await rm(join(directory, name), { recursive: true, force: true });
    }
    await mkdir(attempt, { recursive: true, mode: 0o700 });
    const projectDir = join(attempt, 'project');
    const workDir = join(attempt, 'work');

    // --- resolve ---------------------------------------------------------
    const resolved = await stage('resolve', '解決', 0, 5, async () => {
      const revision: PresentationRevision = store.presentationRevisionOf(item.id, job.revisionId);
      if (job.audience === 'approved' && item.publishedId !== revision.id) throw new Problem(409, '承認済みの版が変わりました。');
      const body = revision.body;
      const timeline: Timeline = deps.buildTimeline(body);
      if (timeline.totalUs > config.renderMaxSeconds * 1_000_000) {
        throw new Problem(422, '動画が長すぎます（上限 ' + config.renderMaxSeconds + ' 秒）。');
      }
      const scenes = body.chapters.flatMap((chapter) => chapter.scenes);
      const { evidence, assets, transcripts } = collectSources(store, revision);
      const gateBefore = await deps.gateInput(config, store, vault, revision, { ocrSecretHits: null });
      if (job.audience === 'approved') {
        // OCRは描画後に行う。ここではOCR以外の問題があれば失敗にする。
        const problems = deps.evaluateGate(gateBefore).problems.filter((problem) => !isOcrProblem(problem));
        if (problems.length) throw new Problem(409, '公開の条件を満たしていません。' + problems.map((problem) => problem.message).join(' '));
      }
      const { voiceAllowed, faceAllowed } = consentChecks(gateBefore);
      const font = deps.findFont(config);
      const watermark = job.audience === 'review' ? reviewWatermark : null;
      const narrations = scenes.flatMap((scene) => {
        const narration = scene.narration;
        if (narration?.kind !== 'original') return [];
        const segments = new Map(segmentsOf(transcripts, narration.assetId).map((segment) => [segment.id, segment]));
        return [{
          scene: scene.id, asset: assets.get(narration.assetId)?.sha256 ?? null,
          segments: narration.segmentIds.map((id) => ({
            id, startUs: segments.get(id)?.startUs, endUs: segments.get(id)?.endUs, text: segments.get(id)?.text,
            voice: voiceAllowed(narration.assetId, id),
          })),
        }];
      });
      const faces = scenes.flatMap((scene) => scene.pip ? [[scene.id, faceAllowed(scene.pip.participantId)]] : []);
      const cacheKey = createHash('sha256').update(JSON.stringify({
        version: 1, audience: job.audience, quality: job.quality, body, theme: themeVersion, hyperframes: deps.hyperframesVersion(),
        font: await fontFingerprint(font), watermark,
        evidence: [...evidence.values()].sort((a, b) => a.id.localeCompare(b.id)).map(({ path: _path, ...entry }) => ({
          ...entry, sha256: assets.get(entry.assetId)?.sha256 ?? null,
        })),
        assets: [...assets.values()].map((asset) => [asset.id, asset.sha256]).sort(),
        narrations, faces,
        tts: { provider: config.tts, url: config.ttsUrl ?? null, model: config.ttsModel ?? null, voice: config.ttsVoice ?? null },
        // 秘密情報が追加・更新されたら、公開用の検査をやり直すためにキーを変える（値は含めない）。
        secrets: job.audience === 'approved' ? store.secretInfos(item.projectId).map((secret) => [secret.name, secret.setAt]) : [],
      })).digest('hex');
      return { revision, body, timeline, evidence, assets, transcripts, voiceAllowed, faceAllowed, watermark, cacheKey, gateBefore };
    });
    const { body, timeline, cacheKey } = resolved;
    const finishStats = (extra: Partial<RenderStats> & { cached: boolean }): RenderStats => ({
      stagesMs: { ...stagesMs }, frames: timeline.frames, effectiveFps: 0, maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
      bytes: 0, notes: [...notes], ...extra,
    });

    // --- キャッシュ ---------------------------------------------------------
    const cached = store.cachedRender(cacheKey, job.audience);
    if (cached?.output && cached.id !== job.id && await reuseOutput(config, cached.id, cached.output, directory)) {
      signal.throwIfAborted();
      const stats = finishStats({ ...(cached.stats ?? {}), stagesMs: { ...stagesMs }, cached: true,
        maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024), notes: [...(cached.stats?.notes ?? []), 'キャッシュを再利用しました。'] });
      if (!store.finishRender(job, 'succeeded', { output: cached.output, stats, cacheKey })) await removeSettledRenderDir(store, config, job.id).catch(() => undefined);
      return;
    }

    // --- media -----------------------------------------------------------
    await mkdir(projectDir, { recursive: true, mode: 0o700 });
    await mkdir(workDir, { recursive: true, mode: 0o700 });
    const media = await stage('media', '素材', 5, 20, (onProgress, stageSignal) => deps.prepareAssets(config, {
      body, timeline, audience: job.audience, projectDir, workDir, cacheDir: join(config.dataDir, 'render-cache'),
      evidence: resolved.evidence, assets: resolved.assets, transcripts: resolved.transcripts,
      voiceAllowed: resolved.voiceAllowed, faceAllowed: resolved.faceAllowed,
      authorize: (origin, kind) => store.allowProvider(item.projectId, origin, kind),
      onProgress,
    }, stageSignal));

    // --- compose ---------------------------------------------------------
    const composed = await stage('compose', '構成', 20, 24, () => deps.composeProject(projectDir, {
      body, timeline, media, watermark: resolved.watermark,
    }));

    // --- layout（描画したページでの読みやすさ。公開用はエラーがあれば止める） -------------
    const layout = await stage('layout', '読みやすさの検査', 24, 25, (_onProgress, stageSignal) =>
      deps.checkLayout(config, projectDir, body, timeline, stageSignal));
    const layoutErrors = layout.filter((issue) => issue.level === 'error');
    if (job.audience === 'approved' && layoutErrors.length) {
      throw new Problem(422, '文字が枠からはみ出しています（' + layoutErrors.slice(0, 5).map((issue) => issue.message).join(' ') + '）。');
    }
    for (const issue of layout) notes.push(redact('layout:' + issue.level + ':' + issue.code + (issue.sceneId ? ':' + issue.sceneId : '') + ' ' + issue.message));

    // --- video -----------------------------------------------------------
    const silentVideo = join(workDir, 'video.mp4');
    const video = await stage('video', '映像', 25, 80, (onProgress, stageSignal) => deps.renderVideo(config, projectDir, silentVideo,
      { fps: body.settings.fps, quality: job.quality }, onProgress, stageSignal));

    notes.push(...video.notes);

    // --- audio -----------------------------------------------------------
    const wav = join(workDir, 'audio.wav');
    await stage('audio', '音声', 80, 90, (_onProgress, stageSignal) => deps.mixAudio(config, body, timeline, media, wav, stageSignal));

    // --- mux -------------------------------------------------------------
    const finalVideo = join(attempt, outputNames.video);
    await stage('mux', '結合', 90, 95, async (_onProgress, stageSignal) => {
      await deps.muxVideo(config, silentVideo, wav, finalVideo, stageSignal);
      await writeFile(join(attempt, outputNames.captions), deps.captionsVtt(body, timeline), { mode: 0o600 });
      await writeFile(join(attempt, outputNames.chapters), JSON.stringify(deps.chapterEntries(body, timeline), null, 2) + '\n', { mode: 0o600 });
    });

    // --- inspect ---------------------------------------------------------
    await stage('inspect', '検査', 95, 99, async (_onProgress, stageSignal) => {
      const probe = await deps.probeOutput(config, finalVideo);
      const settings = body.settings;
      if (probe.width !== settings.width || probe.height !== settings.height) {
        throw new Problem(422, '描画した動画の解像度が設定と一致しません（' + probe.width + '×' + probe.height + '）。');
      }
      if (Math.abs(frameRate(probe.fps) - settings.fps) > 0.01) throw new Problem(422, '描画した動画のFPSが設定と一致しません（' + probe.fps + '）。');
      const tolerance = Math.max(300_000, Math.round(2_000_000 / settings.fps));
      if (Math.abs(probe.durationUs - timeline.totalUs) > tolerance) throw new Problem(422, '描画した動画の長さが構成と一致しません。');
      if (!probe.hasAudio) throw new Problem(422, '描画した動画に音声がありません。');
      // 画像モデルによる確認は警告だけ（公開の可否には使わない）。失敗しても描画は止めない。
      try {
        const reviewed = await deps.visionReview(config, finalVideo, timeline, workDir, stageSignal);
        for (const warning of reviewed || []) notes.push(redact('vision:' + warning.sceneId + ' ' + warning.message));
      } catch (error) {
        if (isAbort(error)) throw error;
        notes.push('vision:failed');
      }
      if (job.audience !== 'approved') return;
      const found = await deps.ocrSecretScan(config, finalVideo, timeline, redactor, workDir, stageSignal);
      if (found === null && resolved.gateBefore.usesScreenCapture) {
        throw new Problem(422, '画面録画を含む動画を公開用に描画するには、OCRモデル（KI_OCR_MODEL）の設定が必要です。');
      }
      if (found?.length) throw new Problem(422, '動画の画面に登録済みの秘密情報（' + found.join('、') + '）が写っています。該当箇所を隠してから描画し直してください。');
      notes.push(found === null ? 'ocr:skipped' : 'ocr:clean');
      const final = deps.evaluateGate(await deps.gateInput(config, store, vault, resolved.revision, { ocrSecretHits: found }));
      if (!final.ok) throw new Problem(409, '公開の条件を満たしていません。' + final.problems.map((problem) => problem.message).join(' '));
    });

    // --- 成果物を置く ----------------------------------------------------
    signal.throwIfAborted();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    let bytes = 0;
    for (const name of Object.values(outputNames)) {
      bytes += (await stat(join(attempt, name))).size;
      await rename(join(attempt, name), join(directory, name));
    }
    const output: RenderOutput = { video: outputNames.video, captions: outputNames.captions, chapters: outputNames.chapters, bytes };
    const videoMs = stagesMs.video || 0;
    const frames = video.frames || composed.frames || timeline.frames;
    const stats = finishStats({ cached: false, frames, effectiveFps: videoMs > 0 ? Math.round(frames / (videoMs / 1000) * 100) / 100 : 0, bytes });
    if (!store.finishRender(job, 'succeeded', { output, stats, cacheKey })) await removeSettledRenderDir(store, config, job.id).catch(() => undefined);
  } catch (error) {
    let owned = false;
    try {
      owned = isAbort(error) || signal.aborted
        ? store.finishRender(job, 'cancelled')
        : store.finishRender(job, 'failed', { error: redact(messageOf(error)) });
    } catch { /* データベースを閉じた後など。 */ }
    // 自分の試行のまま確定できたら、成果物ごと消す（再実行が先に入っていれば消さない）。失効していれば自分の作業だけを消す。
    if (owned) await removeSettledRenderDir(store, config, job.id).catch(() => undefined);
  } finally {
    clearInterval(beat);
    await rm(attempt, { recursive: true, force: true });
  }
}

/**
 * 指定時刻（動画の先頭からのマイクロ秒）の静止画（PNG）を、その場面だけを描画して返す。
 * レビュー用の透かしと、同意のない人物の置き換えを適用する。一時ファイルは必ず消す。
 */
export async function renderPreviewStill(config: Config, store: Store, revision: PresentationRevision, atUs: number,
  deps: RenderDeps = defaultDeps, signal: AbortSignal = AbortSignal.timeout(60_000)): Promise<Buffer> {
  const item = store.presentation(revision.presentationId);
  const timeline = deps.buildTimeline(revision.body);
  const placed = timeline.scenes.find((scene) => atUs >= scene.startUs && atUs < scene.endUs);
  if (!placed) throw new Problem(400, '動画の長さを超える時刻です。');
  const chapter = revision.body.chapters.find((entry) => entry.id === placed.chapterId)!;
  const scene = chapter.scenes.find((entry) => entry.id === placed.sceneId)!;
  const body: PresentationBody = { ...revision.body, chapters: [{ ...chapter, scenes: [scene] }] };
  const local = deps.buildTimeline(body);
  const directory = await mkdtemp(join(tmpdir(), 'ki-still-'));
  try {
    const projectDir = join(directory, 'project');
    const workDir = join(directory, 'work');
    const { evidence, assets, transcripts } = collectSources(store, revision);
    const { voiceAllowed, faceAllowed } = consentChecks(store.presentationFacts(revision));
    const media = await deps.prepareAssets(config, {
      body, timeline: local, audience: 'review', projectDir, workDir, cacheDir: join(config.dataDir, 'render-cache'),
      evidence, assets, transcripts, voiceAllowed, faceAllowed,
      authorize: (origin, kind) => store.allowProvider(item.projectId, origin, kind), onProgress: () => {}, skipAudio: true,
    }, signal);
    await deps.composeProject(projectDir, { body, timeline: local, media, watermark: reviewWatermark });
    const png = join(directory, 'still.png');
    await deps.renderStill(config, projectDir, atUs - placed.startUs, body.settings.fps, png, signal);
    return await readFile(png);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
