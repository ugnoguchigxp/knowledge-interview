import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { availableParallelism, totalmem } from 'node:os';
import { configuration } from '../src/config.js';
import { modes, type Mode } from '../src/contracts.js';
import { writeReport } from '../src/export.js';
import { ingest, sampleFrames, inspectMedia } from '../src/media.js';
import { planFrames, processClaim } from '../src/pipeline.js';
import { run } from '../src/process.js';
import { Store } from '../src/store.js';
import { syntheticInput, temporary, testConfig, utterance } from './fixtures.js';

function cer(reference: string, transcript: string) {
  const clean = (text: string) => Array.from(text.normalize('NFKC').replace(/[\p{P}\p{Z}\s]/gu, ''));
  const source = clean(reference);
  const found = clean(transcript);
  let previous = Array.from({ length: found.length + 1 }, (_, i) => i);
  for (const [row, char] of source.entries()) {
    const current = [row + 1];
    for (const [column, other] of found.entries()) current.push(
      Math.min(previous[column] + (char === other ? 0 : 1), previous[column + 1] + 1, current[column] + 1),
    );
    previous = current;
  }
  return source.length ? previous.at(-1)! / source.length : null;
}

async function directorySize(path: string): Promise<number> {
  let size = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    size += entry.isDirectory() ? await directorySize(join(path, entry.name)) : (await stat(join(path, entry.name))).size;
  }
  return size;
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { minutes: { type: 'string' }, mode: { type: 'string', default: 'Fast' }, reference: { type: 'string' },
    visual: { type: 'boolean' }, consent: { type: 'boolean' } },
});
const mode = values.mode as Mode;
if (!modes.includes(mode)) throw new Error('モードを指定してください。');
if (positionals.length && !values.consent) throw new Error('利用を許可された実素材は --consent を指定してください。');
const minutes = values.minutes == null ? undefined : Number(values.minutes);
if (minutes != null && ![5, 15, 30].includes(minutes)) throw new Error('--minutes は 5、15、30 のいずれかです。');
if (positionals.length && minutes != null) throw new Error('素材ファイルまたは --minutes のいずれかを指定してください。');
const scratch = await temporary();
const env = configuration();
const config = { ...env, dataDir: testConfig(scratch.path).dataDir };
const store = new Store(config);
try {
  const source = positionals[0] ? resolve(positionals[0]) : await syntheticInput(config, scratch.path);
  const media = minutes ? join(scratch.path, 'benchmark-' + minutes + '.mp4') : source;
  if (minutes) {
    await run(config.ffmpeg, ['-v', 'error', '-stream_loop', '-1', '-i', source, '-t', String(minutes * 60),
      '-vf', 'scale=1920:1080:flags=fast_bilinear,fps=24', '-c:v', 'libx264', '-threads', '3',
      '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', media], { timeoutMs: 600_000 });
  }
  const project = store.createProject('local', { name: 'Benchmark' });
  store.setTerms(project.id, 'local', [{ spelling: '点灯', alias: '', reading: 'てんとう', approved: true }]);
  const id = randomUUID();
  const intakeStarted = performance.now();
  const input = await ingest(config, id, basename(media), createReadStream(media));
  const { job } = store.registerAsset(project.id, 'local', id, input, mode);
  const ingestMs = Math.round(performance.now() - intakeStarted);
  const stageMs: Record<string, number> = {};
  const workStarted = performance.now();
  await processClaim(config, store, store.claim()!, {
    onStage: (stage, milliseconds) => { stageMs[stage] = milliseconds; },
    onError: (error) => { process.stderr.write(String(error) + '\n'); },
  });
  const workerMs = Math.round(performance.now() - workStarted);
  const state = store.job(job.id);
  if (state.state !== 'succeeded') throw new Error(state.error || state.state);
  const exported = performance.now();
  const report = await writeReport(config, store, id, 'local', 'html', {
    audience: 'review', template: 'interview', includeOriginal: false,
  });
  const exportMs = Math.round(performance.now() - exported);
  await report.cleanup();

  const asset = store.asset(id);
  const transcript = store.transcript(id, asset.transcriptId);
  const spoken = transcript?.segments.map((segment) => segment.text).join('') || '';
  const expected = values.reference || (minutes || positionals.length ? undefined : utterance);
  let imageComparison: Record<string, unknown> | undefined;
  if (values.visual && !minutes && !positionals.length) {
    const info = await inspectMedia(config, media);
    const frames = await sampleFrames(config, media, info);
    const positive = (at: number) => at >= 4_200_000 && at <= 7_900_000;
    const evaluate = (ats: number[]) => {
      const hit = ats.findIndex(positive);
      return { timesUs: ats, recallAt3: +(hit !== -1), precisionAt1: +(hit === 0), reciprocalRank: hit === -1 ? 0 : 1 / (hit + 1) };
    };
    const controlled = [{ id: 'reference', text: 'このあとに黄色いランプが点灯します。', startUs: 400_000, endUs: 2_400_000 }];
    const nearest = frames.slice().sort((a, b) => Math.abs(a.timeUs - 1_400_000) - Math.abs(b.timeUs - 1_400_000));
    const scene = frames.slice().sort((a, b) => b.change - a.change);
    imageComparison = {
      fixed: evaluate(frames.filter((f) => f.timeUs <= 4_000_000 && f.timeUs % 2_000_000 === 0).map((f) => f.timeUs).slice(0, 3)),
      nearest: evaluate(nearest.slice(0, 3).map((f) => f.timeUs)),
      sceneChange: evaluate(scene.slice(0, 3).map((f) => f.timeUs)),
      speechWindow: evaluate(planFrames(frames, controlled, info.durationUs)[0].frames.map((f) => f.timeUs)),
    };
  }
  const info = await run(config.ffmpeg, ['-version'], { outputLimit: 8000 });
  console.log(JSON.stringify({
    source: { name: basename(media), size: input.size, durationUs: input.info.durationUs,
      width: input.info.video?.width, height: input.info.video?.height },
    platform: process.platform + '/' + process.arch, node: process.version, cpuCount: availableParallelism(),
    memoryBytes: totalmem(), ffmpeg: info.stdout.toString().split('\n')[0], mode,
    providers: { asr: transcript?.provider, temporal: mode !== 'Fast' && config.python ? config.temporalModel : null },
    ingestMs, workerMs, exportMs, totalProcessingMs: workerMs + exportMs, stageMs,
    diskBytes: await directorySize(config.dataDir), nodePeakRssKiB: process.resourceUsage().maxRSS,
    counts: { segments: transcript?.segments.length || 0, groups: asset.groups.length,
      evidence: store.evidence(id).length, knowledge: store.items(id).length },
    asr: expected ? { cer: cer(expected, spoken), terms: ['ポンプ', '点灯', '停止'].map((term) => ({ term, matched: spoken.includes(term) })) } : undefined,
    imageComparison, notices: state.notices,
  }, null, 2));
} finally {
  store.close();
  await scratch.cleanup();
}
