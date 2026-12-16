import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { CandidateGroup, Job, Keyframe, KnowledgeBody, KnowledgeImage, Mode, Observation, Segment, StepRunResult, ScenarioBody } from './contracts.js';
import { paramNamePattern } from './contracts.js';
import { Problem, messageOf, providerEndpoint, type Config } from './config.js';
import {
  assetDir, containedPath, cutClip, cutOriginalAudio, extractFrames, ffmpegBase, inputArgs,
  prepareMedia, sampleFrames, seconds, waveform, type FrameSample, type PreparedMedia,
} from './media.js';
import { run } from './process.js';
import { correctTranscript, correctionContext, dictionaryCorrection, localCorrectionModel } from './correction.js';
import { type Authorization, generateKnowledge, hasTextModel, localModel, parseJsonReply, parseSpans, quotedKnowledge, transcribe } from './providers.js';
import { generateLectures } from './lectures.js';
import { recordingOcr, macOcr } from './playwright-draft/ocr.js';
import { recordingDraft } from './playwright-draft/recording.js';
import { parameterizeInputs } from './scenario-parameters.js';
import { ktBlocker, startAddress } from './kt.js';
import { cameraScenes, captureScenes, screenScenes, type ScenePlan } from './scene-media.js';
import { sampleScreen } from './screen.js';
import { ktChapters, ktScenario, uncitedChapters } from './kt-extract.js';
import { conditionQuestions, parameterQuestions, runQuestions } from './learning.js';
import { Redactor } from './redact.js';
import { analyzeScreen, type NBox, type OcrLine } from './steps.js';
import { prepareKnowledgeImages, secretRegionsFor, type OutgoingImage } from './image-egress.js';
import { keyframeObservations, readKeyframes } from './keyframe-reading.js';
import { keyframeLimit, selectKeyframes } from './keyframes.js';
import type { Asset, ClaimedJob, Store, StoredEvidence } from './store.js';
import { bravePlan, requireLocalBrave } from './brave/plan.js';
import { verifyBrave } from './brave/verify.js';
import { llmChooser, verifyScenario } from './verify.js';
import { openVault, projectRedactor, type Vault } from './vault.js';
import type { SecretPolicy } from '../runtime/ki-runtime.js';

type Span = { startUs: number; endUs: number };
type PlannedGroup = Omit<CandidateGroup, 'evidenceIds'> & { frames: FrameSample[] };
type JobOptions = {
  signal?: AbortSignal; onError?: (error: unknown) => void;
  /** 秘密情報の保管庫。省略時は設定（KI_VAULT）に従う */
  vault?: Vault;
  startBridge?: Parameters<typeof verifyBrave>[0]['start'];
  onStage?: (stage: string, milliseconds: number, reused: boolean) => void;
};
const bounds = (startUs: number, endUs: number, durationUs: number): Span =>
  ({ startUs: Math.max(0, startUs), endUs: Math.min(durationUs, endUs) });
const inWindow = (time: number, range: Span) => time >= range.startUs && time <= range.endUs;

export function planFrames(
  frames: FrameSample[], segments: Segment[], durationUs: number, estimates: ReadonlyMap<string, Span[]> = new Map(),
): PlannedGroup[] {
  const groups: PlannedGroup[] = [];
  for (const s of distributed(segments, 120)) {
    const window = bounds(s.startUs - 15_000_000, s.endUs + 12_000_000, durationUs);
    const detected = estimates.get(s.id);
    const closest = (frame: FrameSample) => Math.abs(frame.timeUs - (s.startUs + s.endUs) / 2);
    const estimated = (frame: FrameSample) => detected?.some((span) =>
      inWindow(frame.timeUs, bounds(span.startUs - 200_000, span.endUs + 900_000, durationUs))) === true;
    const candidates = frames.filter((frame) => inWindow(frame.timeUs, window));
    const corroborated = candidates.some((frame) => estimated(frame) && frame.change > .012);
    const ranked = (detected?.length === 0 ? [] : candidates.filter((frame) => frame.quality > .16 || frame.change > .012))
      .map((frame) => ({
        frame, score: frame.quality * 0.55 + Math.min(frame.change / 0.08, 1.3) * 0.8 +
          0.4 / (1 + closest(frame) / 4_000_000) + (corroborated && estimated(frame) ? .11 : 0),
      })).sort((a, b) => b.score - a.score);
    const chosen: FrameSample[] = [];
    for (const { frame } of ranked) {
      if (chosen.some((existing) => Math.abs(existing.timeUs - frame.timeUs) < 600_000 ||
          (frame.fingerprint !== undefined && existing.fingerprint === frame.fingerprint))) continue;
      chosen.push(frame);
      if (chosen.length === 3) break;
    }
    const selection = corroborated && detected?.length
      ? { startUs: Math.min(...detected.map((r) => r.startUs)), endUs: Math.max(...detected.map((r) => r.endUs)) } : window;
    groups.push({
      ...selection, segmentId: s.id, label: s.text.slice(0, 200), frames: chosen,
      reason: chosen.length === 0 ? '関連する画面を特定できませんでした。'
        : corroborated ? '発話の前後を探索し、映像変化と重なる動画モデルの推定を順位に反映しました。'
          : '発話の前後から映像の変化と見やすさを用いて抽出しました。内容は原本で確認してください。',
    });
  }
  if (segments.length === 0) {
    const events = frames.filter((f) => f.change > 0.011).sort((a, b) => b.change - a.change);
    const selected: FrameSample[] = [];
    for (const frame of events) {
      if (selected.some((f) => Math.abs(f.timeUs - frame.timeUs) < 2_000_000)) continue;
      selected.push(frame);
      if (selected.length === 12) break;
    }
    for (const frame of selected.sort((a, b) => a.timeUs - b.timeUs)) {
      groups.push({
        ...bounds(frame.timeUs - 1_000_000, frame.timeUs + 2_000_000, durationUs),
        segmentId: null, label: '映像内の状態変化',
        frames: [frame], reason: '発話の指定がないため、局所的な映像変化から提案しました。',
      });
    }
    if (!selected.length) groups.push({
      startUs: 0, endUs: durationUs, segmentId: null, label: '映像の確認',
      frames: [], reason: '画像を提案できる変化を特定できませんでした。',
    });
  }
  return groups;
}

async function optional<T>(notices: string[], label: string, signal: AbortSignal, work: () => Promise<T>) {
  try { return await work(); } catch {
    signal.throwIfAborted();
    notices.push(label + 'の結果を取得できませんでした。');
    return undefined;
  }
}

async function audioSlice(config: Config, input: string, span: Span, dest: string, denoise: boolean, signal: AbortSignal) {
  await run(config.ffmpeg, [
    ...ffmpegBase, ...inputArgs(input), '-ss', seconds(span.startUs), '-t', seconds(span.endUs - span.startUs),
    ...(denoise ? ['-af', 'highpass=f=70,afftdn=nf=-25'] : []), '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', dest,
  ], { signal });
}

async function analyzeAudio(config: Config, store: Store, job: ClaimedJob, asset: Asset, prepared: PreparedMedia,
  directory: string, prefix: string, signal: AbortSignal, notices: string[]) {
  if (!prepared.audio || !asset.info.audio) {
    notices.push('音声トラックがありません。');
    return { primary: [], candidate: [], provider: '音声トラックなし', timeSource: '原本時刻' };
  }
  const source = containedPath(directory, prepared.audio);
  const acting: Authorization = (origin, kind) => store.allowProvider(asset.projectId, origin, kind);
  const baseTranscript = store.transcript(asset.id, asset.transcriptId);
  const requested = job.section ?? { startUs: 0, endUs: asset.info.durationUs };
  const range = { ...requested, startUs: Math.max(requested.startUs, asset.info.audio.startUs - asset.info.originUs) };
  const ranges: Span[] = [];
  const levels = await waveform(source, 512);
  if (levels.every((p) => p < 0.002)) {
    notices.push('音量が低く、発話が見つかりませんでした。');
    return { primary: [], candidate: [], provider: '発話なし', timeSource: '原本時刻' };
  }
  let speechRanges: Span[] | undefined;
  if (!config.japaneseAsr && config.python && config.vadModel && job.mode !== 'Fast') {
    speechRanges = await optional(notices, 'Silero VAD', signal, async () => {
      const response = await localModel(config, 'vad', config.vadModel!, { path: source }, signal);
      if (!Array.isArray(response)) throw new Error('VAD result');
      const valid: Span[] = [];
      for (const v of response) {
        if (typeof v?.start !== 'number' || typeof v?.end !== 'number' || v.end <= v.start) continue;
        const from = Math.max(range.startUs, Math.round(v.start * 1e6) - 300_000);
        const to = Math.min(range.endUs, Math.round(v.end * 1e6) + 300_000);
        if (to <= from) continue;
        const last = valid.at(-1);
        if (last && from - last.endUs < 1_200_000 && to - last.startUs < 90_000_000) last.endUs = to;
        else valid.push({ startUs: from, endUs: to });
      }
      return valid;
    });
  }
  // 日本語ASRは一度だけモデルを読み込み、アダプター側で無音に近い位置を選んで分割する。
  if (config.japaneseAsr) ranges.push(range);
  else for (const area of speechRanges ?? [range]) {
    for (let cursor = area.startUs; cursor < area.endUs; cursor += 89_000_000) {
      const endUs = Math.min(area.endUs, cursor + 90_000_000);
      ranges.push({ startUs: cursor, endUs });
      if (endUs === area.endUs) break;
    }
  }
  const terms = [...new Set(store.approvedTerms(asset.projectId).map(term => term.spelling))].slice(0, 40).join('、');
  const found: Segment[] = [];
  let provider = '発話なし';
  let timeSource = '原本時刻';
  for (const [index, chunk] of ranges.entries()) {
    const partial = ranges.length > 1 || chunk.startUs > 0 || chunk.endUs < asset.info.durationUs;
    const wave = partial ? join(directory, prefix + '-audio-' + index + '.wav') : source;
    if (partial) await audioSlice(config, source, chunk, wave, false, signal);
    const result = await transcribe(config, wave, chunk.endUs - chunk.startUs, chunk.startUs,
      join(directory, 'asr-' + job.id.slice(0, 8) + '-' + job.token.slice(0, 8) + '-' + index), acting, signal, false, terms, job.scope === 'kt',
      fraction => store.progress(job, '日本語の音声認識　' + Math.floor(fraction * 100) + '%', 30 + Math.floor(fraction * 9)));
    provider = result.provider;
    timeSource = result.timeSource;
    for (const line of result.segments) {
      const previous = found.at(-1);
      if (previous && line.startUs < previous.endUs && line.text === previous.text) continue;
      found.push(line);
    }
  }
  if (job.scope === 'kt' && !found.length) notices.push('発話を認識できませんでした。話者タブで字幕を追加できます。');
  const outside = job.section ? baseTranscript?.segments.filter((s) => s.endUs <= range.startUs || s.startUs >= range.endUs) || [] : [];
  const merge = (lines: Segment[]) => [...outside, ...lines].sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);
  let primary = merge(found);
  let candidate: Segment[] = [];
  if (job.mode !== 'Fast' && found.length && (!config.japaneseAsr || config.secondWhisperModel)) {
    const doubtful = found.filter((line) => line.endUs - line.startUs <= 24_000_000 && (
      /\d|[A-Z]{2}|\bno\b|ない|禁止/u.test(line.text) || (line.score != null && line.score < 0.5) ||
      line.text.length / Math.max((line.endUs - line.startUs) / 1e6, 0.2) > 16 ||
      line.text.trim().length < 5
    ));
    const alternatives = await optional(notices, '部分再認識', signal, async () => {
      const byId = new Map<string, Segment>();
      const selected = doubtful.slice(0, job.mode === 'Balanced' ? 4 : 8);
      for (const [index, line] of selected.entries()) {
        const span = bounds(line.startUs - 300_000, line.endUs + 350_000, asset.info.durationUs);
        const wave = join(directory, prefix + '-retry-audio-' + index + '.wav');
        await audioSlice(config, source, span, wave, true, signal);
        const result = await transcribe(config, wave, span.endUs - span.startUs, span.startUs,
          join(directory, prefix + '-re-asr-' + index), acting, signal, true, terms);
        const text = result.segments.map((s) => s.text).join(' ').trim();
        if (text && text !== line.text) {
          const { words: _words, score: _score, ...rest } = line;
          byId.set(line.id, { ...rest, text: text.slice(0, 6000) });
        }
      }
      return byId;
    });
    if (alternatives?.size) candidate = primary.map((line) => alternatives.get(line.id) || line);
  }

  if (config.python && config.diarizationModel && job.mode !== 'Fast' && primary.length) {
    const speakers = await optional(notices, '話者分離', signal, async () => {
      const result = await localModel(config, 'diarize', config.diarizationModel!, { path: source }, signal);
      if (!Array.isArray(result)) throw new Error('diarization result');
      return result.filter((s) => typeof s?.speaker === 'string' && Number.isFinite(s.start) && Number.isFinite(s.end));
    });
    if (speakers?.length) primary = primary.map((line) => {
      const overlap = (s: { start: number; end: number }) =>
        Math.min(s.end * 1e6, line.endUs) - Math.max(s.start * 1e6, line.startUs);
      const choices = speakers.filter((s) => overlap(s) > 0).sort((a, b) => overlap(b) - overlap(a));
      return choices.length ? { ...line, speaker: choices[0].speaker.slice(0, 100) } : line;
    });
  }
  return { primary, candidate, provider, timeSource };
}

async function aligned(config: Config, source: string, segments: Segment[], directory: string,
  prefix: string, section: Span | null, signal: AbortSignal, notices: string[]) {
  if (!config.python || !config.alignmentModel) {
    notices.push('語句時刻の照合にはForced Alignerの設定が必要です。');
    return undefined;
  }
  return await optional(notices, '語句時刻の照合', signal, async () => {
    const entries = [];
    const lines = segments.filter((s) => (!section || (s.startUs < section.endUs && s.endUs > section.startUs))
      && s.text.trim() && s.endUs - s.startUs <= 90_000_000).slice(0, 120);
    if (lines.length === 0) return undefined;
    for (const [index, line] of lines.entries()) {
      const path = join(directory, prefix + '-align-' + index + '.wav');
      await audioSlice(config, source, line, path, false, signal);
      entries.push({ path, text: line.text });
    }
    const results = await localModel(config, 'align', config.alignmentModel!, { entries }, signal);
    if (!Array.isArray(results) || results.length !== lines.length) throw new Error('alignment result');
    const durations = new Map<string, Segment['words']>();
    for (const [index, line] of lines.entries()) {
      const rows = results[index];
      if (!Array.isArray(rows)) continue;
      durations.set(line.id, rows.flatMap((w) => {
        if (!w || typeof w.text !== 'string' || !Number.isFinite(w.start) || !Number.isFinite(w.end)) return [];
        const startUs = line.startUs + Math.round(w.start * 1e6);
        const endUs = line.startUs + Math.round(w.end * 1e6);
        return startUs >= line.startUs && endUs > startUs && endUs <= line.endUs
          ? [{ text: w.text.slice(0, 500), startUs, endUs }] : [];
      }).slice(0, 500));
    }
    if (!Array.from(durations.values()).some((words) => words?.length)) {
      notices.push('照合できた語句時刻がありません。');
      return undefined;
    }
    return segments.map((line) => durations.has(line.id) ? { ...line, words: durations.get(line.id) } : line);
  });
}

const causeLabels: Record<Keyframe['cause'], string> = {
  cut: 'カット', overlay: '部分変化', gradual: '緩やかな変化', fallback: '補完', state: '画面状態',
};

/**
 * 実写の場面画像を選び、原本から抽出して根拠に加える。区間指定の再解析では、区間の外の場面画像を残す。
 * 返す keyframes は保存後の全体（区間の外を含む）。Balanced 以上では場面画像の文字、High Accuracy では内容も読む。
 */
async function cameraKeyframes(config: Config, asset: Asset, original: string, frames: FrameSample[], mode: ClaimedJob['mode'],
  directory: string, prefix: string, signal: AbortSignal, notices: string[], section: Span | null, existing: StoredEvidence[],
  images: StoredEvidence[], byPts: Map<string, StoredEvidence>, redactor: Redactor): Promise<Keyframe[]> {
  const outside = section ? asset.keyframes.filter((keyframe) => keyframe.timeUs < section.startUs || keyframe.timeUs > section.endUs)
    .map((keyframe) => ({ ...keyframe, appearances: [...keyframe.appearances] })) : [];
  const selection = selectKeyframes(frames, {
    durationUs: asset.info.durationUs, perMinute: config.keyframePerMinute, max: config.keyframeMax,
    section, existing: outside, exclusions: asset.keyframeExclusions,
  });
  notices.push(...selection.notices);
  for (const { existingIndex, timeUs } of selection.reappearances) {
    const target = outside[existingIndex];
    // 同じ区間の再解析でサンプルの時刻が少しずれても、同じ再登場を重ねて記録しない（2秒以内は同じとみなす）
    if (target && !target.appearances.some((known) => Math.abs(known - timeUs) < 2_000_000)) {
      target.appearances = [...target.appearances, timeUs].sort((a, b) => a - b);
    }
  }
  const reusable = new Map(existing.filter((entry) => entry.kind === 'image' && entry.pts !== null && entry.parentId === null)
    .map((entry) => [entry.pts!, entry]));
  const found = new Map<string, StoredEvidence>();
  const missing: FrameSample[] = [];
  for (const candidate of selection.keyframes) {
    const known = byPts.get(candidate.pts) || reusable.get(candidate.pts);
    if (known && (await stat(containedPath(directory, known.path)).catch(() => null))?.size) found.set(candidate.pts, known);
    else missing.push({ pts: candidate.pts, timeBase: candidate.timeBase, timeUs: candidate.timeUs, quality: 0, change: 0 });
  }
  if (missing.length) await extractFrames(config, original, asset.info, missing, join(directory, prefix + '-key-%04d.png'), signal);
  const causes = new Map(selection.keyframes.map((candidate) => [candidate.pts, candidate.cause]));
  for (const [i, frame] of missing.entries()) {
    const path = prefix + '-key-' + String(i).padStart(4, '0') + '.png';
    if (!(await stat(containedPath(directory, path))).size) throw new Problem(422, '場面画像の抽出を確認できません。');
    const evidence: StoredEvidence = {
      id: randomUUID(), assetId: asset.id, kind: 'image', path, pts: frame.pts, timeBase: frame.timeBase,
      startUs: frame.timeUs, endUs: null, reason: '場面転換（' + causeLabels[causes.get(frame.pts)!] + '）', parentId: null,
      streamIndex: asset.info.video?.index,
    };
    images.push(evidence);
    byPts.set(frame.pts, evidence);
    found.set(frame.pts, evidence);
  }
  const previous = new Map(asset.keyframes.map((keyframe) => [keyframe.evidenceId, keyframe]));
  const chosen: Keyframe[] = selection.keyframes.map((candidate) => {
    const evidenceId = found.get(candidate.pts)!.id;
    const before = previous.get(evidenceId);
    return {
      evidenceId, pts: candidate.pts, timeUs: candidate.timeUs, appearances: candidate.appearances, cause: candidate.cause,
      textness: candidate.textness, dhash: candidate.dhash,
      ...(before?.ocr !== undefined ? { ocr: before.ocr } : {}), ...(before?.description !== undefined ? { description: before.description } : {}),
    };
  });
  // 以前の読み取りがない場面画像だけを読む。保存する文字は伏字を通す。
  const unread = chosen.filter((keyframe) => (mode !== 'Fast' && keyframe.ocr === undefined) || (mode === 'High Accuracy' && keyframe.description === undefined));
  if (unread.length && mode !== 'Fast') {
    const evidence = new Map([...found.values()].map((entry) => [entry.id, entry]));
    const readings = await readKeyframes(config, unread.map((keyframe) => ({
      evidenceId: keyframe.evidenceId, timeUs: keyframe.timeUs, path: containedPath(directory, evidence.get(keyframe.evidenceId)!.path),
    })), { ocr: true, vision: mode === 'High Accuracy', redactor, signal, notices });
    for (const keyframe of chosen) {
      const reading = readings.get(keyframe.evidenceId);
      if (reading?.ocr !== undefined && keyframe.ocr === undefined) keyframe.ocr = reading.ocr;
      if (reading?.description !== undefined && keyframe.description === undefined) keyframe.description = reading.description;
    }
  }
  return [...outside, ...chosen].sort((a, b) => a.timeUs - b.timeUs);
}

async function buildEvidence(config: Config, asset: Asset, prepared: PreparedMedia, original: string,
  segments: Segment[], mode: ClaimedJob['mode'], directory: string, prefix: string, signal: AbortSignal, notices: string[],
  section: Span | null, existing: StoredEvidence[], queryHints: ReadonlyMap<string, string>, redactor: Redactor,
  samples: FrameSample[]) {
  const frames = samples.filter((frame) =>
    !section || inWindow(frame.timeUs, bounds(section.startUs - 15_000_000, section.endUs + 12_000_000, asset.info.durationUs)));
  const estimates = new Map<string, Span[]>();
  const playback = containedPath(directory, prepared.playback);
  if (segments.length > 120) notices.push('長尺素材の根拠候補は、全体を通じて120件の発話を選んで作成しました。');
  if (config.python && asset.info.video && mode !== 'Fast' && segments.length) {
    await optional(notices, '動画モデルによる区間推定', signal, async () => {
      const selected = distributed(segments, 8);
      if (selected.length < segments.length) notices.push('動画モデルによる区間推定は、全体から選んだ8件の発話に実行しました。');
      const windows = await Promise.all(selected.map(async (s, index) => {
        const range = bounds(s.startUs - 12_000_000, s.endUs + 12_000_000, asset.info.durationUs);
        const path = join(directory, prefix + '-search-' + index + '.mp4');
        await cutClip(config, playback, Math.max(0, range.startUs - prepared.playbackOffsetUs),
          range.endUs - prepared.playbackOffsetUs, path, false, signal);
        return { s, range, path, query: queryHints.get(s.id) || s.text };
      }));
      const result = await localModel(config, 'temporal', config.temporalModel,
        { requests: windows.map((w) => ({ path: w.path, query: w.query, fps: 2 })) }, signal);
      if (!Array.isArray(result) || result.length !== windows.length) throw new Error('temporal result');
      for (const [index, window] of windows.entries()) {
        try {
          if (typeof result[index] !== 'string') throw new Error('temporal output');
          const data = parseJsonReply(result[index]);
          estimates.set(window.s.id, parseSpans(data, window.range.startUs, window.range.endUs - window.range.startUs));
        } catch {
          notices.push('区間推定を確認できない発話があります。');
        }
      }
    });
  } else if (asset.info.video && mode !== 'Fast') {
    notices.push('区間推定の動画モデルが未設定のため、映像変化と発話時刻を使いました。');
  }

  const planned = asset.info.video ? planFrames(frames, segments, asset.info.durationUs, estimates) : [];
  const images: StoredEvidence[] = [];
  const groups: CandidateGroup[] = [];
  const unique = [...new Map(planned.flatMap((g) => g.frames).map((f) => [f.pts, f])).values()]
    .sort((a, b) => a.timeUs - b.timeUs);
  const byPts = new Map<string, StoredEvidence>();
  const rawImages = new Map(existing.filter((e) => e.kind === 'image' && e.pts !== null && e.parentId === null).map((e) => [e.pts, e]));
  const missing: FrameSample[] = [];
  for (const frame of unique) {
    const found = rawImages.get(frame.pts);
    if (found && (await stat(containedPath(directory, found.path)).catch(() => null))?.size) byPts.set(frame.pts, found);
    else missing.push(frame);
  }
  await extractFrames(config, original, asset.info, missing, join(directory, prefix + '-frame-%04d.png'), signal);
  for (const [i, frame] of missing.entries()) {
    const path = prefix + '-frame-' + String(i).padStart(4, '0') + '.png';
    if (!(await stat(containedPath(directory, path))).size) throw new Problem(422, '原本フレームの抽出を確認できません。');
    const evidence: StoredEvidence = {
      id: randomUUID(), assetId: asset.id, kind: 'image', path, pts: frame.pts, timeBase: frame.timeBase,
      startUs: frame.timeUs, endUs: null, reason: '原本の提示時刻から抽出', parentId: null, streamIndex: asset.info.video?.index,
    };
    images.push(evidence);
    byPts.set(frame.pts, evidence);
  }

  const keyframes = asset.info.video ? await cameraKeyframes(config, asset, original, frames, mode, directory, prefix, signal,
    notices, section, existing, images, byPts, redactor) : null;

  const observations = new Map<string, string[]>();
  const candidates = planned.filter((g) => g.segmentId && g.frames.length).slice(0, 12);
  const paths = candidates.map((g) => ({
    query: queryHints.get(g.segmentId!) || g.label,
    images: g.frames.map((f) => containedPath(directory, byPts.get(f.pts)!.path)),
  }));
  if (mode !== 'Fast' && config.python && candidates.length && (config.visualEmbeddingModel || config.visualRerankerModel)) {
    for (const [task, model] of [['visual-embed', config.visualEmbeddingModel], ['visual-rerank', config.visualRerankerModel]]) {
      if (!model) continue;
      const results = await optional(notices, '画像と発話の照合', signal, () => localModel(config, task!, model, { entries: paths }, signal));
      if (!Array.isArray(results)) continue;
      for (const [index, candidate] of candidates.entries()) {
        const scores = results[index];
        if (!Array.isArray(scores) || scores.length !== candidate.frames.length ||
            scores.some((value) => typeof value !== 'number' || !Number.isFinite(value))) continue;
        const ordered = candidate.frames.map((frame, slot) => ({ frame, score: scores[slot] }))
          .sort((a, b) => b.score - a.score).map(({ frame }) => frame);
        candidate.frames = ordered;
        paths[index].images = ordered.map((frame) => containedPath(directory, byPts.get(frame.pts)!.path));
        candidate.reason += ' 画像と発話の関連度で順位を調整しました。';
      }
    }
  }
  const best = paths.map((entry) => entry.images[0]);
  if (mode !== 'Fast' && config.python && config.ocrModel && best.length) {
    const results = await optional(notices, '画面内文字の読み取り', signal, () => localModel(config, 'ocr', config.ocrModel!, { paths: best }, signal));
    if (Array.isArray(results)) results.forEach((values, index) => {
      if (Array.isArray(values) && candidates[index]?.segmentId) {
        const text = values.filter((s) => typeof s === 'string').join(' ').slice(0, 500);
        if (text) observations.set(candidates[index].segmentId!, ['画像の読み取り候補: ' + redactor.text(text).slice(0, 500)]);
      }
    });
  }
  if (mode === 'High Accuracy' && config.python && config.visionModel && best.length) {
    const results = await optional(notices, '画像の確認', signal, () => localModel(config, 'vision', config.visionModel!,
      { requests: best.map((path, index) => ({ path, query: candidates[index].label })) }, signal));
    if (Array.isArray(results)) results.forEach((value, index) => {
      const id = candidates[index]?.segmentId;
      if (id && typeof value === 'string') observations.set(id, [...(observations.get(id) || []), redactor.text(value).slice(0, 650)]);
    });
  }
  for (const { frames, ...group } of planned) {
    groups.push({ ...group, evidenceIds: frames.map((f) => byPts.get(f.pts)!.id),
      ...(group.segmentId && observations.has(group.segmentId) ? { observations: observations.get(group.segmentId) } : {}) });
  }

  // Use the strongest isolated changes to propose a clip with surrounding context.
  const events: FrameSample[] = [];
  for (const f of frames.filter((f) => f.change > 0.015).sort((a, b) => b.change - a.change)) {
    if (events.some((event) => Math.abs(event.timeUs - f.timeUs) < 2_500_000)) continue;
    events.push(f);
    if (events.length >= 3) break;
  }
  for (const [i, f] of events.entries()) {
    const range = bounds(f.timeUs - 1_100_000, f.timeUs + 2_500_000, asset.info.durationUs);
    if (range.endUs - range.startUs < 500_000) continue;
    if (existing.some((entry) => entry.kind === 'video' && entry.startUs === range.startUs && entry.endUs === range.endUs)) continue;
    const path = prefix + '-operation-' + i + '.mp4';
    await cutClip(config, playback, Math.max(0, range.startUs - prepared.playbackOffsetUs),
      range.endUs - prepared.playbackOffsetUs, containedPath(directory, path), false, signal);
    images.push({ id: randomUUID(), assetId: asset.id, kind: 'video', path, ...range, pts: f.pts, streamIndex: asset.info.video?.index,
      timeBase: f.timeBase, reason: '映像内の状態変化とその前後', parentId: null });
  }
  if (prepared.audio && asset.info.audio) {
    const levels = await waveform(containedPath(directory, prepared.audio), 256);
    const transients = levels.map((level, index) => ({
      timeUs: Math.round((index + 0.5) * asset.info.durationUs / levels.length),
      level: level - Math.max(levels[index - 1] || 0, levels[index + 1] || 0),
    })).filter((point) => point.level > 0.09 && !segments.some((s) => inWindow(point.timeUs, s)))
      .sort((a, b) => b.level - a.level).slice(0, 3);
    for (const [index, point] of transients.entries()) {
      const range = bounds(point.timeUs - 1_000_000, point.timeUs + 1_600_000, asset.info.durationUs);
      const path = prefix + '-sound-' + index + '.wav';
      if (range.endUs <= asset.info.audio.startUs - asset.info.originUs + 250_000) continue;
      if (existing.some((entry) => entry.kind === 'audio' && entry.startUs === range.startUs && entry.endUs === range.endUs)) continue;
      await cutOriginalAudio(config, original, asset.info, range.startUs, range.endUs, containedPath(directory, path), signal);
      images.push({ id: randomUUID(), assetId: asset.id, kind: 'audio', path, ...range, pts: null, timeBase: null, streamIndex: asset.info.audio.index,
        reason: '発話区間外で目立つ音の変化。原音から切り出した確認候補', parentId: null });
    }
  }
  return { groups, evidence: images, observations: [...observations.entries()], keyframes };
}

function humanQueries(store: Store, asset: string, transcriptId: string | null) {
  const hints = new Map<string, string>();
  for (const item of store.items(asset)) {
    if (item.origin !== 'human' || item.draft.transcriptId !== transcriptId) continue;
    for (const claim of item.draft.body.claims) for (const id of claim.segmentIds) {
      if (!hints.has(id) && claim.source !== '推定' && claim.source !== '未確認') {
        hints.set(id, (item.draft.body.title + '\n' + claim.text).slice(0, 900));
      }
    }
  }
  return hints;
}

function distributed<T>(items: T[], limit: number) {
  if (items.length <= limit) return items;
  return Array.from({ length: limit }, (_, index) => items[Math.round(index * (items.length - 1) / (limit - 1))]);
}

async function cleanAttempts(config: Config, store: Store, job: ClaimedJob, ownTrialOnly: boolean) {
  try {
    const asset = store.asset(job.assetId);
    const directory = assetDir(config, asset.id);
    const retained = new Set([asset.path, asset.prepared?.playback, asset.prepared?.audio,
      ...store.evidence(asset.id).map((entry) => entry.path)]);
    const prefix = job.id.slice(0, 8) + '-' + (ownTrialOnly ? job.token.slice(0, 8) + '-' : '');
    const transient = (await readdir(directory)).filter((path) =>
      !retained.has(path) && (path.startsWith('run-' + prefix) || path.startsWith('asr-' + prefix)));
    await Promise.all(transient.map((path) => rm(containedPath(directory, path), { force: true, recursive: true })));
  } catch { /* A deleted asset or directory may already have been collected. */ }
}

/** 明示したモデル設定を優先する。既にある MLX 環境だけを使い、自動ダウンロードはしない。 */
export async function ktModelConfig(config: Config): Promise<Config> {
  if (!config.ktLocal || config.knowledgeModel || config.llmUrl || process.platform !== 'darwin') return config;
  const mlxPython = config.mlxPython ?? join(config.dataDir, 'mlx-venv/bin/python');
  const root = join(config.dataDir, 'hf/hub/models--mlx-community--Qwen3-VL-4B-Instruct-4bit/snapshots');
  try {
    if (!(await stat(mlxPython)).isFile()) return config;
    const installed = (await readdir(root)).filter(name => /^[0-9a-f]{40}$/.test(name));
    if (installed.length !== 1) return config;
    const knowledgeModel = join(root, installed[0]);
    if ((await stat(join(knowledgeModel, 'model.safetensors'))).isFile()) {
      return { ...config, mlxPython, knowledgeModel, knowledgeMlx: true };
    }
  } catch { /* 未導入の場合は引用と質問を表示する */ }
  return config;
}

/**
 * 知識抽出に添える場面画像を、送る直前の秘密情報・許可・同意で判定して用意する。
 * 送れる画像がなければ undefined（文字だけの抽出）。送った枚数は監査に残す。
 */
async function knowledgeImages(config: Config, store: Store, asset: Asset, keyframes: Keyframe[], redactor: Redactor,
  directory: string, prefix: string, jobId: string, signal: AbortSignal, notices: string[], screen?: ScenarioBody,
): Promise<{ list: KnowledgeImage[]; kind: 'frame' | 'screen-image' } | undefined> {
  if (!config.llmVision || !config.llmUrl || !config.llmModel) return undefined;
  if (!keyframes.length) {
    if (asset.info.video) notices.push('場面画像がないため、画像を添えずに知識を抽出しました。根拠画像の抽出をやり直すと場面画像を作成します。');
    return undefined;
  }
  const origin = providerEndpoint(config, config.llmUrl, '/chat/completions').origin;
  const kind = asset.capture === 'screen' ? 'screen-image' : 'frame';
  // 発話の送信が許可されていなければ、知識抽出そのものが行われないので画像も用意しない。
  if (!store.providerAllowed(asset.projectId, origin, 'transcript')) return undefined;
  const known = new Map(store.evidence(asset.id).map((entry) => [entry.id, entry]));
  const regions = kind === 'screen-image' ? (() => {
    const scenario = store.scenarios(asset.id)[0];
    const steps = [...(screen?.steps ?? []), ...(scenario ? store.scenarioRevisionOf(scenario.id, scenario.draftId).body.steps : [])];
    return steps.length ? secretRegionsFor({ steps, keyframes }) : new Map<string, NBox[]>();
  })() : new Map();
  const outgoing: OutgoingImage[] = keyframes.flatMap((keyframe) => {
    const entry = known.get(keyframe.evidenceId);
    if (entry?.kind !== 'image') return [];
    return [{ evidenceId: entry.id, path: containedPath(directory, entry.path), timeUs: keyframe.timeUs, appearances: keyframe.appearances,
      capture: kind === 'screen-image' ? 'screen' : 'camera', ...(regions.has(entry.id) ? { secretRegions: regions.get(entry.id) } : {}) }];
  });
  const workDir = join(directory, prefix + '-send');
  await mkdir(workDir, { recursive: true });
  try {
    const prepared = await prepareKnowledgeImages({
      config, allowed: (wanted) => store.providerAllowed(asset.projectId, origin, wanted), redactor,
      consent: store.assetParticipantsConsented(asset.id), images: outgoing, workDir, signal,
    });
    notices.push(...prepared.notices);
    for (const { kind: sentKind, count } of prepared.sent) if (count) {
      store.recordProviderSend(asset.projectId, origin, sentKind, count, jobId);
      notices.push('場面画像を外部に送信しました（' + sentKind + '×' + count + '）。');
    }
    return prepared.images.length ? { list: prepared.images, kind } : undefined;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export async function processClaim(config: Config, store: Store, job: ClaimedJob, options: JobOptions = {}) {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const lease = setInterval(() => {
    try { if (!store.heartbeat(job)) controller.abort(); }
    catch { controller.abort(); }
  }, 650);
  lease.unref();
  const notices: string[] = [];
  let redactor = new Redactor([]);
  try {
    const asset = store.asset(job.assetId);
    const vault = options.vault ?? openVault(config);
    const secretNames = store.secretInfos(asset.projectId).map((secret) => secret.name);
    redactor = await projectRedactor(vault, asset.projectId, secretNames);
    const directory = assetDir(config, asset.id);
    const original = containedPath(directory, asset.path);
    const prefix = 'run-' + job.id.slice(0, 8) + '-' + job.token.slice(0, 8);
    if (job.attempts > 1) await cleanAttempts(config, store, job, false);
    await mkdir(directory, { recursive: true });
    async function stage<I, O>(key: string, label: string, progress: number, action: () => Promise<I>,
      save: (value: I) => O, providers: (value: I) => (string | undefined)[] = () => []): Promise<O> {
      signal.throwIfAborted();
      const existing = store.step<O>(job.id, key);
      if (existing !== undefined) { options.onStage?.(key, 0, true); return existing; }
      store.progress(job, label, progress);
      const started = performance.now();
      const input = await action();
      signal.throwIfAborted();
      const elapsedMs = Math.round(performance.now() - started);
      const result = store.commitStep(job, key, () => save(input), {
        jobId: job.id, stage: key, elapsedMs, providers: providers(input).flatMap((model) => model
          ? [model.startsWith('/') ? basename(model) : model] : []),
        sourceSha256: asset.sha256, version: '0.1.0',
      });
      options.onStage?.(key, elapsedMs, false);
      return result;
    }

    async function verifyStage() {
      const target = job.target;
      if (!target) throw new Problem(400, '検証の対象が指定されていません。');
      const scenario = store.scenario(target.scenarioId);
      if (scenario.assetId !== asset.id) throw new Problem(404, '操作手順が見つかりません。');
      const revision = store.scenarioRevisionOf(scenario.id, target.revisionId);
      const body = revision.body;
      const blocked = ktBlocker(body);
      if (blocked) throw new Problem(422, blocked);
      const allowedOrigins = store.allowedVerifyOrigins(asset.projectId, body);
      if (!allowedOrigins.length) {
        throw new Problem(422, '検証を許可された接続先がありません。プロジェクトの検証用接続先に、シナリオの接続先を登録してください。');
      }
      // ログイン済みタブでの再生は画像・OCR・LLM 修正・秘密情報の入力を一切経由しない。
      if (target.browser === 'brave') {
        const executable = requireLocalBrave(config, target.allowDestructive);
        const plan = bravePlan(body, target.parameters, allowedOrigins);
        await stage('verify', 'Brave で接続を許可してください', 20, () => verifyBrave({
          executable, plan, stepIds: body.steps.map(s => s.id), signal, start: options.startBridge,
          beforeStep: index => {
            if (!store.allowedVerifyOrigins(asset.projectId, body).includes(plan.origin)) {
              throw new Problem(422, '接続先の許可が取り消されたため、Brave の検証を停止しました。');
            }
            store.progress(job, 'Brave で手順 ' + (index + 1) + ' / ' + body.steps.length + ' を検証', 20 + Math.round(70 * index / body.steps.length));
          },
        }), results => store.addScenarioRun(job.id, scenario.id, revision.id, results, []).id, () => ['Playwright MCP Bridge']);
        return;
      }
      const infos = new Map(store.secretInfos(asset.projectId).map((secret) => [secret.name, secret]));
      const policies: Record<string, SecretPolicy> = {};
      for (const name of new Set([...body.secrets, ...body.parameters.filter((p) => p.kind === 'sensitive').map((p) => p.name)])) {
        const info = infos.get(name);
        if (!info) throw new Problem(422, '秘密情報 ' + name + ' がプロジェクトに登録されていません。');
        // 方針に接続先がなければ、編集者が変えられるシナリオのoriginsではなく、所有者が許可した検証用接続先に限る
        policies[name] = { origins: info.origins.length ? info.origins : allowedOrigins, passwordOnly: info.passwordOnly };
      }
      const recording: Record<string, { before?: string; after?: string }> = {};
      const known = new Map(store.evidence(asset.id).map((entry) => [entry.id, entry]));
      for (const step of body.steps) {
        const [before, after] = [step.evidence.before, step.evidence.after].map((id) => id ? known.get(id) : undefined);
        if (before || after) recording[step.id] = {
          ...(before ? { before: containedPath(directory, before.path) } : {}),
          ...(after ? { after: containedPath(directory, after.path) } : {}),
        };
      }
      const authorize = (origin: string, kind: Parameters<Store['allowProvider']>[2]) => store.allowProvider(asset.projectId, origin, kind);
      const ocr = config.python && config.ocrModel ? async (paths: string[]): Promise<OcrLine[][]> => {
        const result = await localModel(config, 'ocr-lines', config.ocrModel!, { paths }, signal);
        if (!Array.isArray(result) || result.length !== paths.length) throw new Error('ocr result');
        return result.map((lines) => (Array.isArray(lines) ? lines : []).flatMap((line): OcrLine[] =>
          typeof line?.text === 'string' && Array.isArray(line.box) && line.box.length === 4 && line.box.every(Number.isFinite)
            ? [{ text: redactor.text(line.text), box: line.box, score: Number(line.score) || 0 }] : []));
      } : undefined;
      const outputDir = join(directory, prefix + '-verify');
      await mkdir(outputDir, { recursive: true });
      let finished = 0;
      await stage('verify', '操作手順を検証', 20, async () => {
        const output = await verifyScenario({
          config, body, parameters: target.parameters, secretPolicies: policies,
          resolveSecret: async (name) => name in policies ? vault.get(asset.projectId, name) : null,
          allowedOrigins, headed: target.headed, allowDestructive: target.allowDestructive, redactor, recording, ocr,
          choose: body.recordingRange?.method === 'recording' ? undefined : llmChooser(config, authorize), outputDir, signal,
          onStep: () => { try { store.progress(job, '操作手順を検証', 20 + Math.round(70 * ++finished / body.steps.length)); } catch { /* 失効した試行は後で検出する */ } },
        });
        const images: StoredEvidence[] = [];
        const results: StepRunResult[] = [];
        for (const { screenshot, ...result } of output.results) {
          let evidenceId: string | null = null;
          if (screenshot) {
            const id = randomUUID();
            await rename(containedPath(outputDir, screenshot), containedPath(directory, id + '.png'));
            const step = body.steps.find((entry) => entry.id === result.stepId);
            images.push({ id, assetId: asset.id, kind: 'image', path: id + '.png', pts: null, timeBase: null,
              startUs: step?.span?.startUs ?? 0, endUs: null, reason: '検証時の画面', parentId: null });
            evidenceId = id;
          }
          results.push(redactor.json({ ...result, evidenceId }));
        }
        let questions = output.questions.map((question) => redactor.text(question));
        try { questions = [...new Set([...questions, ...runQuestions(body, results)])]; } catch { notices.push('追加質問の候補を作成できませんでした。'); }
        return { images, results, questions: questions.map((question) => question.slice(0, 500)).filter(Boolean).slice(0, 25) };
      }, (value) => {
        for (const entry of value.images) store.addEvidence(entry);
        return store.addScenarioRun(job.id, scenario.id, revision.id, value.results, value.questions).id;
      }, () => ['Playwright', config.python ? config.ocrModel : undefined]);
      await rm(outputDir, { recursive: true, force: true });
    }

    const dictionary = job.scope === 'dictionary';
    const manualCorrection = dictionary || job.scope === 'correction';
    if (manualCorrection && store.step(job.id, 'correction-base') !== asset.transcriptId) {
      throw new Problem(409, '補正開始前に採用版が変わりました。現在の版から補正をやり直してください。');
    }
    const textOnly = asset.info.format === 'transcript';
    if (textOnly && !manualCorrection && job.scope !== 'knowledge') notices.push('文字起こしのみの素材のため、音声・映像の工程は省略しました。');
    const prepared = textOnly || manualCorrection || job.scope === 'verify' ? null : asset.prepared || await stage('media', '閲覧用メディアを作成', 10,
      () => prepareMedia(config, original, asset.info, directory, prefix, signal),
      (value) => {
        store.prepare(asset.id, value);
        return value;
      }, () => ['FFmpeg']);

    if (job.scope === 'verify' || job.scope === 'media') {
      if (job.scope === 'verify') await verifyStage();
      signal.throwIfAborted();
      store.finish(job, 'succeeded', null, [...new Set(notices.map((notice) => redactor.text(notice)))]);
      return;
    }

    let transcript = store.transcript(asset.id, asset.transcriptId);
    let recognized: string | null = null;
    const kt = job.scope === 'kt';
    if (kt && (!asset.info.video || asset.capture !== 'screen')) throw new Problem(422, 'KT の抽出には画面録画を指定してください。');
    if (kt && !asset.info.audio && !transcript?.segments.length) notices.push('音声トラックがないため、画面から候補を作ります。');
    if (kt && transcript?.segments.length) notices.push('採用中の文字起こしを使いました。');
    if (prepared && (job.scope === 'all' || job.scope === 'audio' || (kt && !!asset.info.audio && !transcript?.segments.length))) {
      const id = await stage('speech', '文字起こし', 30,
        async () => {
          // DBに値を残さないため、保存の前に伏字にする。
          const recognize = () => analyzeAudio(config, store, job, asset, prepared, directory, prefix, signal, notices);
          const value = kt ? await optional(notices, '音声認識（モデルの設定や音声送信の許可を確認してください）', signal, recognize) : await recognize();
          if (!value) return null;
          const primary = redactor.segments(value.primary);
          const candidate = redactor.segments(value.candidate);
          if (primary.redacted.length || candidate.redacted.length) {
            notices.push('登録済みの秘密情報に一致する発話 ' + primary.redacted.length + ' 件を伏字にしました。');
          }
          return { ...value, primary: primary.segments, candidate: candidate.segments };
        },
        (value) => {
          if (!value) return null;
          const id = store.addTranscript(asset.id, value.primary, value.provider, value.timeSource, asset.transcriptId);
          if (kt && asset.transcriptId && !transcript?.segments.length && value.primary.length) store.adoptGenerated(asset.id, id, asset.transcriptId);
          if (value.candidate.length) store.addTranscript(asset.id, value.candidate, '部分再認識候補', value.timeSource, id, false);
          return id;
        }, (value) => [value?.provider, job.mode === 'Fast' ? undefined : config.secondWhisperModel]);
      if (!transcript || kt) transcript = store.transcript(asset.id, store.asset(asset.id).transcriptId ?? id);
      recognized = id;
    }
    const recognition = manualCorrection ? transcript : recognized ? store.transcript(asset.id, recognized) : null;
    const correction = !dictionary && recognition?.segments.length && (manualCorrection || config.japaneseAsr) && config.localCorrection && !config.llmUrl
      ? await ktModelConfig(config) : config;
    const localModelId = !dictionary && (manualCorrection || config.japaneseAsr) ? localCorrectionModel(correction) : undefined;
    const correctionModel = dictionary ? '承認済み用語辞書' : config.correctionModel || localModelId;
    // 再認識の候補も端末内なら補正する。外部への送信は今回の認識結果が採用中のときに限る。
    const correctable = !!recognition?.segments.length && !!correctionModel &&
      (localModelId || store.step(job.id, 'correct') !== undefined || store.asset(asset.id).transcriptId === recognition.id);
    if (manualCorrection && !correctable) throw new Problem(422, '補正には文字起こしと有効な補正モデルが必要です。');
    if (recognition?.segments.length && config.correctionModel && !correctable) {
      notices.push('採用中の文字起こしがあるため、LLMによる補正は省略しました。');
    }
    if (recognition && correctable) {
      const base = recognition;
      const id = await stage('correct', dictionary ? '承認済みの辞書で名寄せ' : '文字起こしを文脈で補正', 40, async () => {
        const context = redactor.json(correctionContext(store, asset, !!localModelId));
        const lines = redactor.segments(base.segments).segments;
        const apply = async () => dictionary ? dictionaryCorrection(lines, context) : correctTranscript(correction, lines, context,
          (origin, kind) => store.allowProvider(asset.projectId, origin, kind), signal);
        const result = manualCorrection ? await apply() : await optional(notices, '文字起こしの補正', signal, apply);
        if (result) {
          const report = '（変更 ' + result.changed + ' 件、安全確認で不採用 ' + result.rejected + ' 件）。';
          notices.push((dictionary ? '辞書で名寄せしました' : manualCorrection ? 'LLMで補正候補を確認しました' : '文字起こしを文脈で補正しました') +
            report + (result.changed ? '' : '原文を保持しました。'));
          if (result.failedChunks) notices.push('文字起こしの補正で ' + result.failedChunks + ' 区切りの結果を取得できませんでした。');
        }
        // モデルの出力も保存の前に伏字を通す。
        if (!result?.changed) return null;
        const latest = await projectRedactor(vault, asset.projectId, store.secretInfos(asset.projectId).map(s => s.name));
        return { ...result, aliases: latest.json(result.aliases), segments: latest.segments(result.segments).segments };
      }, (value) => {
        if (!value) return null;
        const corrected = store.addTranscript(asset.id, value.segments, dictionary ? '辞書補正' : 'LLM補正', base.timeSource, base.id, false);
        if (manualCorrection) return corrected;
        if (value.aliases.length) store.proposeTerms(asset.projectId, value.aliases);
        // 人が別の版を採用していれば、補正版は候補として残すだけにする。
        store.adoptGenerated(asset.id, corrected, base.id);
        return corrected;
      }, () => [correctionModel]);
      if (id && transcript?.id === base.id) transcript = store.transcript(asset.id, store.asset(asset.id).transcriptId) ?? transcript;
    }
    if (manualCorrection) {
      signal.throwIfAborted();
      store.finish(job, 'succeeded', null, notices.map(notice => redactor.text(notice)));
      return;
    }
    if ((job.scope === 'alignment' || (job.scope === 'all' && job.mode === 'High Accuracy')) && transcript?.segments.length && prepared?.audio) {
      const base = transcript;
      const id = await stage('align', '語句時刻を照合', 46,
        () => aligned(config, containedPath(directory, prepared.audio!), base.segments, directory, prefix, job.section, signal, notices),
        (value) => value ? store.addTranscript(asset.id, value, 'Forced Aligner候補', '原音と語句の照合', base.id, false) : null,
        (value) => value ? [config.alignmentModel] : []);
      if (id) notices.push('語句時刻を照合した版を文字起こし候補に保存しました。');
    }
    // 秘密情報の登録が文字起こしより後でも、モデルへ渡す発話は常に伏字を通す。
    const allSegments = redactor.segments(transcript?.segments || []).segments;
    const selected = job.section ? allSegments.filter((s) => s.endUs > job.section!.startUs && s.startUs < job.section!.endUs) : allSegments;
    let groups = asset.groups;
    let observations: [string, string[]][] = groups.flatMap((group) =>
      group.segmentId && group.observations?.length ? [[group.segmentId, group.observations]] : []);
    let ktScreen: ScenarioBody | undefined;
    let plan: ScenePlan | undefined;
    let detected: ScenarioBody | undefined;
    const sourceImages = () => store.evidence(asset.id).filter(e => !e.path.endsWith('.webp'));
    const recording = job.scope === 'playwright';
    const screenScope = recording || kt || job.scope === 'screen' || (job.scope === 'all' && asset.capture === 'screen');
    if (prepared && screenScope) {
      const screen = await stage('screen', '画面操作を解析', 58, async () => {
        const sample = await sampleScreen(config, original, asset.info, asset.screen, signal);
        if (!recording) plan = screenScenes(sample);
        const ocr = recording && recordingOcr(config) === 'macos' ? (paths: string[]) => macOcr(paths, signal) : undefined;
        const url = recording ? store.step<string>(job.id, 'playwright-url') ?? asset.screen.navigation?.find(n => n.atUs === 0)?.url : undefined;
        let startUrl: string | undefined;
        if (url && !redactor.contains(url).length) {
          try { startUrl = startAddress(url); }
          catch { notices.push('開始 URL を確認してください。'); }
        }
        const settings = recording ? { ...asset.screen, navigation: startUrl ? [{ atUs: 0, url: startUrl }] : [] } : asset.screen;
        const result = await analyzeScreen({
          sample, config, asset, settings, original, segments: recording ? [] : selected, mode: recording ? 'Fast' : job.mode, directory, prefix, signal, notices, ocr, skipKeyframes: recording,
          redactor, secretNames, existing: sourceImages(), section: job.section,
          authorize: (origin, kind) => {
            if (recording) throw new Problem(403, '録画だけで作成する場合は外部送信できません。');
            store.allowProvider(asset.projectId, origin, kind);
          },
        });
        detected = result.body;
        const raw = redactor.json(result.body);
        if (recording) {
          const range = job.section ?? { startUs: 0, endUs: asset.info.durationUs };
          const body = recordingDraft(raw, range, startUrl, secretNames);
          return { evidence: result.evidence, body, keyframes: undefined };
        }
        const body = kt ? raw : parameterizeInputs(raw, secretNames);
        let questions = body.questions;
        try {
          questions = [...new Set([...questions, ...conditionQuestions(body, selected), ...parameterQuestions(body)]
            .map((question) => question.slice(0, 500)).filter(Boolean))].slice(0, 25);
        } catch { notices.push('追加質問の候補を作成できませんでした。'); }
        // 区間指定の再解析では、区間の外の場面画像を残す
        const section = job.section;
        const outside = section ? store.asset(asset.id).keyframes.filter((keyframe) => keyframe.timeUs < section.startUs || keyframe.timeUs > section.endUs) : [];
        // 区間の外と合わせて上限を超えたら、今回選んだうち文字の少ない画像から外す
        const limit = keyframeLimit(asset.info.durationUs, config.keyframePerMinute, config.keyframeMax);
        const room = Math.max(0, limit - outside.length);
        const chosen = result.keyframes.length > room
          ? [...result.keyframes].sort((a, b) => b.textness - a.textness).slice(0, room) : result.keyframes;
        if (chosen.length < result.keyframes.length) notices.push('場面画像の上限を超えたため、文字の少ない ' + (result.keyframes.length - chosen.length) + ' 枚を外しました。');
        const keyframes = [...outside, ...chosen].sort((a, b) => a.timeUs - b.timeUs);
        return { evidence: [...result.evidence, ...result.keyframeEvidence], body: { ...body, questions }, keyframes };
      }, (value) => {
        for (const entry of value.evidence) store.addEvidence(entry);
        if (value.keyframes) store.setKeyframes(asset.id, value.keyframes);
        if (kt) return { body: value.body, transcriptId: transcript?.id ?? null };
        return store.addScenarioCandidate(asset.id, transcript?.id ?? null, value.body).id;
      }, () => recording ? ['FFmpeg', recordingOcr(config) === 'macos' ? 'macOS Vision' : config.ocrModel]
        : ['FFmpeg', ...(job.mode === 'Fast' ? [] : [config.python ? config.ocrModel : undefined, config.visionModel])]);
      // 外部モデルが設定されていても、レクチャー注釈や知識抽出を起動しない。
      if (recording) {
        store.finish(job, 'succeeded', null, [...new Set(notices.map(n => redactor.text(n)))]);
        return;
      }
      if (typeof screen !== 'string') {
        if (screen.transcriptId !== (transcript?.id ?? null)) throw new Problem(409, '文字起こしが更新されました。KT を再抽出してください。');
        ktScreen = screen.body;
      }
    }
    if (prepared && !screenScope && (job.scope === 'all' || job.scope === 'visual')) {
      const value = await stage('visual', '根拠画像とクリップを抽出', 58,
        async () => {
          const frames = await sampleFrames(config, original, asset.info, signal);
          if (asset.capture === 'camera') plan = cameraScenes(frames, asset.info.durationUs, config);
          return buildEvidence(config, asset, prepared, original, selected, job.mode, directory, prefix, signal, notices,
            job.section, sourceImages(), humanQueries(store, asset.id, transcript?.id ?? null), redactor, frames);
        },
        (value) => {
          for (const entry of value.evidence) store.addEvidence(entry);
          if (value.keyframes) store.setKeyframes(asset.id, value.keyframes);
          const outside = job.section ? groups.filter((group) => {
            if (group.segmentId) return !selected.some((segment) => segment.id === group.segmentId);
            return group.endUs <= job.section!.startUs || group.startUs >= job.section!.endUs;
          }) : [];
          const combined = [...outside, ...value.groups].sort((a, b) => a.startUs - b.startUs);
          store.setGroups(asset.id, combined);
          return { groups: combined, observations: value.observations };
        }, () => ['FFmpeg', ...(job.mode === 'Fast' || !asset.info.video ? [] : [
          config.python ? config.temporalModel : undefined, config.ocrModel, config.visualEmbeddingModel,
          config.visualRerankerModel, job.mode === 'High Accuracy' ? config.visionModel : undefined,
        ])]);
      groups = value.groups;
      observations = value.observations;
    }

    const lectureModel = prepared && asset.info.video && (screenScope ||
      ['all', 'visual', 'scenes', 'lectures', 'audio', 'alignment'].includes(job.scope)) ? await ktModelConfig(config) : null;
    const canAnnotate = lectureModel && hasTextModel(lectureModel);
    if (prepared && asset.info.video && (screenScope || ['all', 'visual', 'scenes'].includes(job.scope))) {
      const standalone = job.scope === 'scenes';
      const saveScenes = () => stage('scenes', '場面と画面遷移を抽出', standalone ? 15 : 63, async () => {
        // 前工程と同じ解析フレームを使う。再試行時や場面だけの更新時には原本から再取得する。
        const current = store.asset(asset.id);
        if (current.capture !== asset.capture || JSON.stringify(current.screen.roi) !== JSON.stringify(asset.screen.roi)) {
          throw new Problem(409, '共有範囲が変更されました。場面を再抽出してください。');
        }
        const source = plan ?? (asset.capture === 'screen'
          ? screenScenes(await sampleScreen(config, original, asset.info, asset.screen, signal))
          : cameraScenes(await sampleFrames(config, original, asset.info, signal), asset.info.durationUs, config));
        const stored = store.scenarios(asset.id).flatMap(s => s.draft.body.steps).filter(s => s.value?.kind === 'secret');
        const steps = [...(detected?.steps ?? ktScreen?.steps ?? []), ...stored];
        const masker = await projectRedactor(vault, asset.projectId, store.secretInfos(asset.projectId).map(s => s.name));
        return captureScenes({ config, asset: current, original, directory, prefix, plan: source, steps,
          existing: store.evidence(asset.id), section: job.section, signal, redactor: masker,
          progress: (done, total) => store.progress(job, '場面を WebP で保存　' + done + ' / ' + total,
            Math.floor((standalone ? 15 : 63) + done / total * (standalone ? canAnnotate ? 48 : 82 : 18))) });
      }, images => {
        const current = store.asset(asset.id);
        if (current.capture !== asset.capture || JSON.stringify(current.screen.roi) !== JSON.stringify(asset.screen.roi)) {
          throw new Problem(409, '共有範囲が変更されました。場面を再抽出してください。');
        }
        return store.saveScenes(asset.id, images, job.section);
      }, () => ['FFmpeg', 'WebP']);
      if (standalone) await saveScenes();
      else {
        try { await saveScenes(); } catch (error) {
          signal.throwIfAborted();
          notices.push('場面の WebP 保存に失敗しました。場面だけ再抽出できます。' + messageOf(error));
        }
      }
    }

    if (kt || job.scope === 'all' || job.scope === 'knowledge') {
      const groupImages = new Map(groups.filter((group) => group.segmentId).map((group) => [group.segmentId!, group.evidenceIds]));
      const model = kt ? await ktModelConfig(config) : config;
      const knowledgeIds = await stage('knowledge', kt ? '発話と画面から KT を抽出' : 'レビュー候補を保存', 84, async () => {
        // 解析の途中で登録された秘密情報も、送信の判定と出力の伏字に使う
        redactor = await projectRedactor(vault, asset.projectId, store.secretInfos(asset.projectId).map((secret) => secret.name));
        const speech = redactor.segments(selected).segments;
        const current = store.asset(asset.id);
        const inSection = (timeUs: number) => !job.section || (timeUs >= job.section.startUs && timeUs <= job.section.endUs);
        const keyframes = current.keyframes.filter((keyframe) => inSection(keyframe.timeUs));
        const starts = new Map(speech.map((segment) => [segment.id, segment.startUs]));
        // 実写の場面の説明（人物の描写を含み得る）は、その画像を送ってよいとき（許可と同意）だけ外部へ渡す
        const llmOrigin = config.llmUrl ? providerEndpoint(config, config.llmUrl, '/chat/completions').origin : null;
        const describable = current.capture === 'screen' || !llmOrigin || (store.providerAllowed(asset.projectId, llmOrigin, 'frame')
          && store.assetParticipantsConsented(asset.id));
        const hints: Observation[] = [
          ...observations.flatMap(([segmentId, texts]) => texts.map((text) => ({ segmentId, evidenceId: null, timeUs: starts.get(segmentId) ?? 0, text: redactor.text(text) }))),
          ...keyframeObservations(describable ? keyframes : keyframes.map(({ description: _description, ...keyframe }) => keyframe))
            .map((hint) => ({ ...hint, text: redactor.text(hint.text) })),
        ];
        const images = await knowledgeImages(config, store, current, keyframes, redactor, directory, prefix, job.id, signal, notices, ktScreen);
        const generated = await optional(notices, '構造化知識の生成', signal, async () => {
          const result = await generateKnowledge(model, speech, hints,
            (origin, kind) => store.allowProvider(asset.projectId, origin, kind), signal, 'grounded', images,
            redactor.json(store.projectContext(asset.projectId)), kt);
          notices.push(...result.notices);
          if (kt && result.bodies?.length) {
            const chapters = uncitedChapters(speech, redactor.json(keyframes), asset.info.durationUs, result.bodies);
            if (chapters.length) notices.push('引用のない時間帯 ' + chapters.length + ' 件を、時刻付きの発話と画面で補いました。');
            return [...result.bodies, ...chapters];
          }
          return result.bodies;
        });
        if (kt && !generated?.length) {
          notices.push('知識生成モデルの結果がないため、発話と画面を時間帯ごとにまとめました。判断の内容を質問で補ってください。');
          return { bodies: ktChapters(speech, redactor.json(keyframes), asset.info.durationUs), generated: false };
        }
        if (!generated?.length && selected.length) {
          notices.push('確認できる発話を引用したレビュー候補を作成しました。');
        }
        if (kt && generated?.length) {
          // 発話だけを引用した候補にも近接画像を添える。対応する場面が遠ければ補わない。
          const cited = new Set(generated.flatMap(body => body.claims.flatMap(c => c.segmentIds)));
          for (const line of speech) {
            if (!cited.has(line.id) || groupImages.get(line.id)?.length) continue;
            const distance = (f: Keyframe) => Math.max(0, line.startUs - f.timeUs, f.timeUs - line.endUs);
            const frame = keyframes.reduce<Keyframe | undefined>((prev, f) => !prev || distance(f) < distance(prev) ? f : prev, undefined);
            if (frame && distance(frame) <= 5e6) groupImages.set(line.id, [frame.evidenceId]);
          }
        }
        // 引用した場面画像を先に、発話の候補群の画像を後に並べる。モデルの出力は保存前に伏字を通す。
        let bodies: KnowledgeBody[] = generated?.length ? generated.map((body) => redactor.json({
          ...body, claims: body.claims.map((claim) => ({
            ...claim, evidenceIds: [...new Set([...claim.evidenceIds,
              ...[...new Set(claim.segmentIds.flatMap((id) => groupImages.get(id) || []))].slice(0, 2)])].slice(0, 4),
          })),
        })) : quotedKnowledge(distributed(speech, 50), groupImages);
        if (!bodies.length && !selected.length) {
          bodies = groups.filter((g) => g.evidenceIds.length).slice(0, 12).map((g) => ({
            kind: '未解決質問', title: g.label, conditions: '',
            claims: [{ text: 'この場面で注目することや、判断の手がかりを記録してください。', source: '未確認',
              segmentIds: [], evidenceIds: g.evidenceIds.slice(0, 2) }],
            questions: ['ここで学ぶ人に何を見てほしいですか？'], related: [],
          }));
        }
        return { bodies, generated: !!generated?.length };
      }, (value) => value.bodies.map((candidate) => store.addCandidate(asset.id, transcript?.id ?? null, candidate).id),
      (value) => [value.generated ? model.llmModel || model.knowledgeModel : '発話・観測の引用']);
      if (ktScreen) {
        const screen = ktScreen;
        await stage('kt', '質問と Playwright の下書きを作成', 95, async () => {
          const ids = new Set(knowledgeIds);
          const items = store.items(asset.id).filter(item => item.draft.transcriptId === (transcript?.id ?? null)
            && (ids.has(item.id) || item.origin === 'human'));
          const first = asset.screen.navigation?.find(entry => entry.atUs === 0)?.url;
          return redactor.json(ktScenario({
            project: store.projectContext(asset.projectId), durationUs: asset.info.durationUs,
            items, evidence: store.evidence(asset.id), segments: selected, screen, reserved: secretNames,
            startUrl: first && redactor.text(first) === first ? first : undefined,
          }));
        }, body => {
          if (store.asset(asset.id).transcriptId !== (transcript?.id ?? null)) {
            throw new Problem(409, '解析中に文字起こしが更新されました。採用中の版から KT を再抽出してください。');
          }
          return store.addScenarioCandidate(asset.id, transcript?.id ?? null, body).id;
        }, () => ['Playwright']);
      }
    }
    const onlyLectures = job.scope === 'lectures';
    if (onlyLectures && !canAnnotate) throw new Problem(422, 'レクチャーの自動注釈には言語モデルの設定が必要です。');
    if (lectureModel && canAnnotate && !store.lectures(asset.id).length) {
      const { key, images, asset: current } = store.lectureSource(asset.id);
      const start = onlyLectures ? 12 : kt || job.scope === 'all' ? 96 : job.scope === 'scenes' ? 64 : 83;
      if (onlyLectures || images.length) {
        try {
          await stage('lectures', '発話と画面をレクチャーポイントに整理', start, async () => {
            redactor = await projectRedactor(vault, asset.projectId, store.secretInfos(asset.projectId).map(s => s.name));
            const drafts = await generateLectures(lectureModel, {
              segments: store.transcript(asset.id, current.transcriptId)?.segments ?? [], evidence: store.evidence(asset.id),
              knowledge: store.items(asset.id).filter(i => i.draft.transcriptId === current.transcriptId),
              durationUs: current.info.durationUs, directory, redactor, signal,
              authorize: (origin, kind) => store.allowProvider(asset.projectId, origin, kind),
              progress: (done, total) => store.progress(job, 'レクチャーに注釈を作成　' + done + ' / ' + total,
                Math.floor(start + (99 - start) * done / total)),
            });
            const latest = await projectRedactor(vault, asset.projectId, store.secretInfos(asset.projectId).map(s => s.name));
            return drafts.map(point => ({ ...point, title: latest.text(point.title), note: latest.text(point.note) }));
          }, points => store.saveLectures(asset.id, key, points), () => [lectureModel.llmModel || lectureModel.knowledgeModel]);
        } catch (error) {
          signal.throwIfAborted();
          if (onlyLectures) throw error;
          notices.push('レクチャーの自動注釈を作成できませんでした。' + messageOf(error));
        }
      }
    }
    signal.throwIfAborted();
    store.finish(job, 'succeeded', null, [...new Set(notices.map((notice) => redactor.text(notice)))]);
  } catch (error) {
    options.onError?.(error);
    const state = store.job(job.id).cancelRequested ? 'cancelled' : 'failed';
    store.finish(job, state, redactor.text(messageOf(error)), [...new Set(notices.map((notice) => redactor.text(notice)))]);
  } finally {
    clearInterval(lease);
    await cleanAttempts(config, store, job, true);
  }
}

/**
 * 検証ジョブを追加する。秘密情報は parameters に含められない。画面表示の検証はローカル構成でだけ使える。
 */
export async function enqueueVerify(config: Config, store: Store, vault: Vault, actor: string, scenarioId: string, input: {
  revision?: string; parameters: Record<string, string>; headed: boolean; allowDestructive: boolean; mode?: Mode; browser?: 'brave';
}): Promise<Job> {
  const { item, asset } = store.scenarioFor(scenarioId, actor, 'editor');
  const brave = input.browser === 'brave';
  if (input.allowDestructive || brave) store.access(asset.projectId, actor, 'owner');
  if (brave) requireLocalBrave(config, input.allowDestructive);
  if (input.headed && config.tokens.size) throw new Problem(422, '画面を表示した検証は、ローカルで起動した環境でだけ実行できます。');
  const revision = store.scenarioRevisionOf(item.id, input.revision || item.draftId);
  const blocked = ktBlocker(revision.body);
  if (blocked) throw new Problem(422, blocked);
  const infos = store.secretInfos(asset.projectId).map((secret) => secret.name);
  const secrets = new Set([...infos, ...revision.body.secrets,
    ...revision.body.parameters.filter((parameter) => parameter.kind === 'sensitive').map((parameter) => parameter.name)]);
  const names = Object.keys(input.parameters);
  if (names.some((name) => !new RegExp(paramNamePattern).test(name))) throw new Problem(400, 'パラメータの名前が不正です。');
  if (names.some((name) => secrets.has(name))) throw new Problem(422, '秘密情報の名前は parameters に指定できません。値は保管庫から読み込まれます。');
  const redactor = await projectRedactor(vault, asset.projectId, infos);
  if (redactor.containsValue(input.parameters).length) {
    throw new Problem(422, 'パラメータに登録済みの秘密情報の値が含まれています。秘密情報は保管庫から読み込まれます。');
  }
  const allowed = store.allowedVerifyOrigins(asset.projectId, revision.body);
  if (!allowed.length) {
    throw new Problem(422, '検証を許可された接続先がありません。プロジェクトの検証用接続先に、シナリオの接続先を登録してください。');
  }
  if (brave) bravePlan(revision.body, input.parameters, allowed);
  return store.enqueue(asset.id, input.mode || 'Fast', 'verify', null, {
    ...(brave ? { browser: 'brave' as const } : {}),
    scenarioId: item.id, revisionId: revision.id, parameters: input.parameters,
    headed: input.headed, allowDestructive: input.allowDestructive,
  });
}
