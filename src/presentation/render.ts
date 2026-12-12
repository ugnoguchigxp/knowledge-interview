/** HyperFrames のアダプター。@hyperframes/producer を読み込むのはこのファイルだけ。担当: render */
import { existsSync, readdirSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { Problem, type Config } from '../config.js';
import type { RenderProgress, VideoRenderOptions, VideoRenderResult } from './contracts.js';

const headlessShellDirectory = /^chromium_headless_shell-(\d+)$/;

/** Playwright が chrome-headless-shell を置く場所の候補。 */
function playwrightCaches(): string[] {
  const configured = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (configured && configured !== '0') return [configured];
  if (process.platform === 'darwin') return [join(homedir(), 'Library', 'Caches', 'ms-playwright')];
  if (process.platform === 'win32') return [join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ms-playwright')];
  return [join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ms-playwright')];
}

/** Playwright の導入済みの chrome-headless-shell のうち、最新の版の実行ファイル。 */
function installedHeadlessShell(): string | null {
  const executable = process.platform === 'win32' ? 'chrome-headless-shell.exe' : 'chrome-headless-shell';
  for (const cache of playwrightCaches()) {
    let revisions: { revision: number; directory: string }[];
    try {
      revisions = readdirSync(cache).flatMap((name) => {
        const match = headlessShellDirectory.exec(name);
        return match ? [{ revision: Number(match[1]), directory: join(cache, name) }] : [];
      }).sort((a, b) => b.revision - a.revision);
    } catch { continue; }
    for (const { directory } of revisions) {
      let platforms: string[];
      try { platforms = readdirSync(directory).filter((name) => name.startsWith('chrome-headless-shell-')); } catch { continue; }
      // 実行環境に合う CPU の方を先にする。
      const preferred = process.arch === 'arm64' ? /arm64/ : /x64|linux64|win64/;
      platforms.sort((a, b) => Number(preferred.test(b)) - Number(preferred.test(a)));
      for (const platform of platforms) {
        const path = join(directory, platform, executable);
        if (existsSync(path)) return path;
      }
    }
  }
  return null;
}

/** 描画に使う chrome-headless-shell の場所。見つからなければ null。 */
export function renderBrowserPath(config: Config): string | null {
  if (config.renderBrowser) return existsSync(config.renderBrowser) ? config.renderBrowser : null;
  return installedHeadlessShell();
}

type Producer = typeof import('@hyperframes/producer');

async function loadProducer(config: Config): Promise<{ producer: Producer; browser: string }> {
  const browser = renderBrowserPath(config);
  if (!browser) {
    throw new Problem(503, '動画の描画に使うブラウザ（chrome-headless-shell）が見つかりません。KI_RENDER_BROWSER にパスを指定するか、Playwright のブラウザを導入してください。');
  }
  try {
    return { producer: await import('@hyperframes/producer'), browser };
  } catch {
    throw new Problem(503, '動画の描画ライブラリ（@hyperframes/producer）を読み込めません。');
  }
}

/** ログは捨て、警告だけ集める（描画のログに利用者の素材の中身は出さない）。 */
function collectingLogger(notes: string[]) {
  const keep = (level: string) => (message: string) => {
    if (notes.length < 50) notes.push(level + ': ' + String(message).slice(0, 300));
  };
  const quiet = () => {};
  return { error: keep('error'), warn: keep('warn'), info: quiet, debug: quiet, isLevelEnabled: (level: string) => level === 'warn' || level === 'error' };
}

function failure(error: unknown, signal: AbortSignal): Error {
  if (signal.aborted) return signal.reason instanceof Error ? signal.reason : new DOMException('中止', 'AbortError');
  if (error instanceof Problem) return error;
  const message = error instanceof Error ? error.message.split('\n')[0]!.slice(0, 300) : String(error).slice(0, 300);
  return new Problem(500, '動画の描画に失敗しました: ' + message);
}

type RenderRequest = {
  fps: number; quality: VideoRenderOptions['quality'];
  format: 'mp4' | 'png-sequence'; range?: { startSeconds: number; endSeconds: number };
  workers?: number;
};

async function execute(config: Config, projectDir: string, outPath: string, request: RenderRequest,
  onProgress: RenderProgress, signal: AbortSignal): Promise<VideoRenderResult> {
  signal.throwIfAborted();
  const { producer, browser } = await loadProducer(config);
  const notes: string[] = [];
  const started = Date.now();
  // 動画のフレームの抽出キャッシュは既定では共有の一時ディレクトリに残るため、呼び出しごとに専用の場所を使って消す
  // （証拠の映像のフレームを描画後に残さない）。
  const extractCache = await mkdtemp(join(tmpdir(), 'ki-extract-'));
  const job = producer.createRenderJob({
    fps: request.fps, quality: request.quality, format: request.format,
    ...(request.range ? { range: request.range } : {}),
    ...(request.workers ? { workers: request.workers } : {}),
    logger: collectingLogger(notes),
    // ブラウザは設定で渡す（環境変数 PRODUCER_HEADLESS_SHELL_PATH はプロセス全体に効くので使わない）。
    producerConfig: producer.resolveConfig({ chromePath: browser, extractCacheDir: extractCache }),
  });
  let last = 0;
  try {
    await producer.executeRenderJob(job, projectDir, outPath, (current, message) => {
      const percent = Math.max(last, Math.min(100, Math.round(Number(current.progress) || 0)));
      last = percent;
      onProgress(percent, message);
    }, signal);
  } catch (error) {
    throw failure(error, signal);
  } finally {
    await rm(extractCache, { recursive: true, force: true });
  }
  const captureMode = job.perfSummary?.observability?.capture.captureMode ?? null;
  for (const warning of job.warnings ?? []) {
    if (notes.length < 50) notes.push('warn: ' + String(warning.message ?? warning.code ?? warning).slice(0, 300));
  }
  if (captureMode) notes.unshift('captureMode: ' + captureMode);
  onProgress(100, '描画完了');
  return {
    frames: job.framesRendered ?? job.totalFrames ?? 0, elapsedMs: Date.now() - started, captureMode, notes,
  };
}

/** 無音のMP4を描画する。 */
export async function renderVideo(config: Config, projectDir: string, outPath: string, options: VideoRenderOptions,
  onProgress: RenderProgress, signal: AbortSignal): Promise<VideoRenderResult> {
  return await execute(config, projectDir, outPath, {
    fps: options.fps, quality: options.quality, format: 'mp4',
    ...(options.range ? { range: { startSeconds: options.range.startUs / 1e6, endSeconds: options.range.endUs / 1e6 } } : {}),
  }, onProgress, signal);
}

/**
 * 連番のPNG（frame_000001.png から）を outDir に描画する。範囲を省略すると全体。
 * 静止画の取得と、全体描画との一致の確認に使う補助。
 */
export async function renderFrames(config: Config, projectDir: string, outDir: string, options: VideoRenderOptions,
  onProgress: RenderProgress, signal: AbortSignal): Promise<VideoRenderResult> {
  return await execute(config, projectDir, outDir, {
    fps: options.fps, quality: options.quality, format: 'png-sequence',
    ...(options.range ? { range: { startSeconds: options.range.startUs / 1e6, endSeconds: options.range.endUs / 1e6 } } : {}),
  }, onProgress, signal);
}

/**
 * 指定時刻（動画の先頭からのマイクロ秒）の静止画をPNGで書く。
 * 時刻は最も近いフレームに丸める（HyperFramesの範囲指定と同じ）。1フレームだけの範囲 [n/fps, (n+1)/fps) を png-sequence で描き、
 * 呼び出しごとの一時ディレクトリに出して outPng へ移す。
 */
export async function renderStill(config: Config, projectDir: string, atUs: number, fps: number, outPng: string,
  signal: AbortSignal): Promise<void> {
  const frame = Math.max(0, Math.round(atUs * fps / 1e6));
  const directory = await mkdtemp(join(tmpdir(), 'ki-still-'));
  try {
    await execute(config, projectDir, directory, {
      fps, quality: 'standard', format: 'png-sequence', workers: 1,
      range: { startSeconds: frame / fps, endSeconds: (frame + 1) / fps },
    }, () => {}, signal);
    await copyFile(join(directory, 'frame_000001.png'), outPng);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
