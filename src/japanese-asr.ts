import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './process.js';

export const japaneseModel = 'Qwen3-ASR-1.7B / ja-t3-160';
export type JapaneseAsr = { root: string; python: string; backend: 'mlx' | 'cpu'; aligner?: string; readings?: boolean };

function installedAligner(dataDir: string) {
  const snapshots = resolve(dataDir, 'hf/hub/models--Qwen--Qwen3-ForcedAligner-0.6B/snapshots');
  if (!existsSync(snapshots)) return;
  const paths = readdirSync(snapshots).filter(id => /^[a-f0-9]{40}$/.test(id) &&
    existsSync(join(snapshots, id, 'model.safetensors')));
  if (paths.length === 1) return join(snapshots, paths[0]);
}

/** インストールは手動。起動や解析にネット接続を要求しない。 */
export function installedJapaneseAsr(dataDir: string, env: NodeJS.ProcessEnv): JapaneseAsr | undefined {
  if (env.KI_ASR_URL || env.KI_JA_ASR_DIR === '0' || (!env.KI_JA_ASR_DIR && env.KI_WHISPER_MODEL)) return;
  const root = resolve(env.KI_JA_ASR_DIR || join(dataDir, 'models/ASR-Mac'));
  for (const backend of ['mlx', 'cpu'] as const) {
    const runtime = join(root, '.runtime-' + (process.arch === 'arm64' ? 'arm64' : 'x86_64') + '-' + backend);
    const python = join(runtime, 'env/bin/python');
    if (![python, join(runtime, 'ready'), join(root, '.model-ready'), join(root, 'model/config.json'),
      ...['1', '2'].map(i => join(root, 'model/model-0000' + i + '-of-00002.safetensors'))].every(f => existsSync(f))) continue;
    if (readFileSync(join(root, '.model-ready'), 'utf8').trim() !== 'b800a9ae99797b070557a82e9dca7a3902dee5bf90fd66e36db25fdacb48a1c9') continue;
    const aligner = backend === 'mlx' && existsSync(join(runtime, 'ja-alignment-ready')) && env.KI_JA_ALIGNER !== '0'
      ? env.KI_JA_ALIGNER || installedAligner(dataDir) : undefined;
    return { root, backend, python, aligner, readings: existsSync(join(runtime, 'ja-readings-ready')) };
  }
  if (env.KI_JA_ASR_DIR) throw new Error('KI_JA_ASR_DIR の日本語 ASR は未準備です。bun run setup:ja-asr を実行してください。');
}

export async function homophones(asr: JapaneseAsr, lines: string[], reference: string,
  glossary: { spelling: string; reading: string }[], signal?: AbortSignal) {
  const script = fileURLToPath(new URL('../models/japanese_terms.py', import.meta.url));
  const { stdout } = await run(asr.python, ['-B', script], {
    input: JSON.stringify({ lines, reference, glossary }), signal,
    env: { ...process.env, PYTHONNOUSERSITE: '1' },
  });
  return JSON.parse(stdout.toString()) as [number, string, string][];
}

type AudioLine = { start: number; end: number; text: string; words?: { word: string; start: number; end: number }[] };

export async function runJapaneseAsr(asr: JapaneseAsr, path: string, startUs: number, endUs: number, context: string,
  signal?: AbortSignal, progress?: (ratio: number) => void) {
  const script = fileURLToPath(new URL('../models/japanese_asr.py', import.meta.url));
  let pending = '';
  const { stdout } = await run(asr.python, ['-B', script], {
    input: JSON.stringify({ model: join(asr.root, 'model'), backend: asr.backend, aligner: asr.aligner,
      path, startUs, endUs, context: context.slice(0, 800) }),
    env: { ...process.env, PYTHONNOUSERSITE: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1',
      HF_HUB_DISABLE_TELEMETRY: '1', TOKENIZERS_PARALLELISM: 'false' },
    signal, timeoutMs: 90 * 60_000, onStderr: chunk => {
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!.slice(-128);
      for (const line of lines) {
        const values = /^KI_ASR (\d+) (\d+)$/.exec(line);
        if (values && Number(values[2]) > 0) progress?.(Number(values[1]) / Number(values[2]));
      }
    },
  });
  const line = stdout.toString().split(/\r?\n/).findLast(row => row.startsWith('KI_JSON '));
  const result = line && JSON.parse(line.slice(8)) as { segments: AudioLine[]; fallback: number };
  if (!result || !Array.isArray(result.segments) || !Number.isInteger(result.fallback)
    || result.segments.some(s => typeof s.text !== 'string' || !Number.isFinite(s.start) || !Number.isFinite(s.end)
      || s.start < 0 || s.end <= s.start || s.end > (endUs - startUs) / 1e6 + .001)) {
    throw new Error('日本語 ASR の応答を読み取れませんでした。');
  }
  return result;
}
