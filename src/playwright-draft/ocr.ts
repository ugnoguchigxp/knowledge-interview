import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Problem, type Config } from '../config.js';
import { run } from '../process.js';
import type { OcrLine } from '../steps.js';

const script = fileURLToPath(new URL('./ocr.swift', import.meta.url));
export function recordingOcr(config: Config) {
  if (process.platform === 'darwin' && existsSync('/usr/bin/swift') && existsSync(script)
    && (existsSync('/Library/Developer/CommandLineTools/usr/bin/swift') || existsSync('/Applications/Xcode.app'))) return 'macos';
  return config.python && config.ocrModel ? 'configured' : 'none';
}

export async function macOcr(paths: string[], signal: AbortSignal): Promise<OcrLine[][]> {
  if (!paths.length) return [];
  const { stdout } = await run('/usr/bin/swift', [script], {
    input: JSON.stringify(paths), signal, env: { HOME: process.env.HOME, PATH: '/usr/bin:/bin' }, outputLimit: 64 * 1024 * 1024,
  });
  const rows = JSON.parse(stdout.toString());
  if (!Array.isArray(rows) || rows.length !== paths.length || !rows.every(Array.isArray)) {
    throw new Problem(422, 'macOS の文字認識の結果を読み取れませんでした。');
  }
  return rows;
}
