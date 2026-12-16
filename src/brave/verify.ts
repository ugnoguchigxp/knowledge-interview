import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { McpTransportError, startMcpSession, type McpSession } from 'eumenes-interact/adapters/mcp/session';
import { parseTabList, parseToolResult, type McpToolResult } from 'eumenes-interact/adapters/playwright-mcp/response';
import { Problem } from '../config.js';
import type { StepRunResult } from '../contracts.js';
import type { bravePlan } from './plan.js';
import { outcomes, replayCode, type Outcome } from './replay.js';

type Verification = {
  executable: string; plan: ReturnType<typeof bravePlan>; stepIds: string[]; signal: AbortSignal;
  beforeStep: (index: number) => void;
  start?: typeof startMcpSession;
};

const unavailable = () => new Problem(422, 'Brave に接続できません。Playwright MCP Bridge を有効にし、接続を許可してください。');

export async function verifyBrave({ executable, plan, stepIds, signal, beforeStep, start = startMcpSession }: Verification) {
  signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), 'ki-brave-'));
  let session: McpSession | undefined;
  try {
    const cli = join(dirname(createRequire(import.meta.url).resolve('@playwright/mcp/package.json')), 'cli.js');
    const child = start({
      command: process.execPath,
      args: [cli, '--extension', '--output-dir', dir, '--no-webmcp', '--snapshot-mode', 'none', '--image-responses', 'omit', '--codegen', 'none'],
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', PLAYWRIGHT_MCP_EXECUTABLE_PATH: executable,
        ...(process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN ? { PLAYWRIGHT_MCP_EXTENSION_TOKEN: process.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN } : {}),
      },
    });
    session = child;
    await child.request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Knowledge Interview', version: '1' },
    }, { signal, timeoutMs: 15_000 });
    child.notify('notifications/initialized');
    const tabs = async (action: 'list' | 'new') => {
      const raw = await child.request('tools/call', { name: 'browser_tabs', arguments: { action } },
        { signal, timeoutMs: action === 'list' ? 240_000 : 30_000 });
      const reply = parseToolResult(raw as McpToolResult);
      const list = parseTabList(reply.result);
      if (reply.isError || !list) throw unavailable();
      return list;
    };
    const original = await tabs('list').catch(error => {
      if (error instanceof McpTransportError && error.reason === 'timeout') {
        throw new Problem(422, '接続を4分間待ちました。検証を再実行し、Brave の Playwright MCP Bridge で新しい接続を許可してください。');
      }
      throw error;
    });
    const selected = original.find(t => t.current);
    // Bridge が既存タブを公開しない場合、MCP の ensureTab が空のタブを返す。
    // そのタブも触らず、検証専用の新規タブを別に確保する。
    const empty = original.length === 1 && selected?.url === 'about:blank';
    if (!selected || (!empty && new URL(selected.url).origin !== plan.origin)) {
      throw new Problem(422, '接続先が異なります。Brave で開始 URL と同じサイトのログイン済みタブを選んでください。');
    }
    beforeStep(0);
    signal.throwIfAborted();
    const opened = await tabs('new');
    const current = opened.find(t => t.current);
    if (current?.url !== 'about:blank' || current.index !== original.length || opened.length !== original.length + 1
      || original.some(t => opened[t.index]?.url !== t.url)) {
      throw new Problem(422, 'Brave の新しいタブを識別できないため操作を停止しました。');
    }

    const results: StepRunResult[] = [];
    const marker = randomUUID();
    let stopped = false;
    for (const [i, operation] of plan.operations.entries()) {
      signal.throwIfAborted();
      const started = performance.now();
      let status: Outcome = 'skipped';
      if (!stopped && operation.action !== 'skip') {
        beforeStep(i);
        signal.throwIfAborted();
        const code = replayCode({ marker, origin: plan.origin, operation });
        try {
          const raw = await child.request('tools/call', { name: 'browser_run_code_unsafe', arguments: { code } },
            { signal, timeoutMs: 90_000 });
          const reply = parseToolResult(raw as McpToolResult);
          const outcome = reply.isError ? null : JSON.parse(reply.result ?? 'null');
          status = typeof outcome === 'string' && Object.hasOwn(outcomes, outcome) ? outcome as Outcome : 'connection';
        } catch {
          signal.throwIfAborted();
          status = 'connection';
        }
      }
      const state = status === 'passed' || status === 'skipped' ? status : 'failed';
      results.push({
        stepId: stepIds[i], state, message: stopped ? '先行手順の失敗により未実行です。'
          : operation.action === 'skip' ? '実行対象から外した手順です。' : outcomes[status],
        beforeMatch: null, afterMatch: null, used: null, repair: null, evidenceId: null,
        elapsedMs: Math.round(performance.now() - started),
      });
      if (state === 'failed') stopped = true;
    }
    return results;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Problem) throw error;
    throw unavailable();
  } finally {
    // 既存の Brave やタブを閉じない。MCP が生成した一時ファイルは失敗・中断時も消す。
    try { await session?.close(); } finally { await rm(dir, { recursive: true, force: true }); }
  }
}
