import { setTimeout } from 'node:timers/promises';
import { readdir, rm, stat } from 'node:fs/promises';
import { configuration } from './config.js';
import { assetDir } from './media.js';
import { processClaim } from './pipeline.js';
import { Store } from './store.js';
import { openVault } from './vault.js';
import { processRender, removeSettledRenderDir, removingPrefix, renderDir } from './presentation/job.js';
import { assetCacheDir, ttsCacheDir, ttsCacheMaxAgeMs } from './presentation/assets.js';
import { join } from 'node:path';

/** 一定期間使われていないキャッシュのファイルを消す。 */
async function sweepOld(directory: string, maxAgeMs: number) {
  const limit = Date.now() - maxAgeMs;
  for (const name of await readdir(directory).catch(() => [] as string[])) {
    const path = join(directory, name);
    const info = await stat(path).catch(() => null);
    if (info?.isFile() && info.mtimeMs < limit) await rm(path, { force: true }).catch(() => undefined);
  }
}

const once = process.argv.includes('--once');
const config = configuration();
const store = new Store(config);
const vault = openVault(config);
let turn = 0;
let stopping = false;
let lastSweep = 0;
process.once('SIGINT', () => { stopping = true; });
process.once('SIGTERM', () => { stopping = true; });

try {
  while (!stopping) {
    if (Date.now() - lastSweep > 60_000) {
      store.expireAssets();
      for (const id of store.pendingPurge()) {
        try {
          await rm(assetDir(config, id), { recursive: true, force: true });
          // 解説動画の描画キャッシュにある、この原本から切り出した映像・音声も消す。
          await rm(assetCacheDir(join(config.dataDir, 'render-cache'), id), { recursive: true, force: true });
          store.purged(id);
        } catch { process.stderr.write('期限切れメディアの削除を再試行します。\n'); }
      }
      for (const id of store.pendingRenderPurge()) {
        try {
          await rm(renderDir(config, id), { recursive: true, force: true });
          store.renderPurged(id);
        } catch { process.stderr.write('解説動画の成果物の削除を再試行します。\n'); }
      }
      // 失敗・キャンセルで確定した描画の成果物と作業ファイル（プロセスの停止で残ったものを含む）を消す。
      // retry/claim と競合しないよう、確定の確認と退避を1つの書き込みトランザクションで行う（removeSettledRenderDir）。
      for (const id of store.settledRenderIds()) {
        await removeSettledRenderDir(store, config, id).catch(() => process.stderr.write('描画の作業ファイルの削除を再試行します。\n'));
      }
      // 退避した後、削除の途中でプロセスが止まったものを消す。
      const renders = join(config.dataDir, 'renders');
      for (const name of await readdir(renders).catch(() => [] as string[])) {
        if (name.startsWith(removingPrefix)) await rm(join(renders, name), { recursive: true, force: true }).catch(() => undefined);
      }
      await sweepOld(ttsCacheDir(join(config.dataDir, 'render-cache')), ttsCacheMaxAgeMs);
      lastSweep = Date.now();
    }
    // 解析ジョブと描画ジョブを交互に取得し、どちらかが待たされ続けないようにする。
    turn += 1;
    let worked = false;
    for (const kind of turn % 2 ? ['job', 'render'] as const : ['render', 'job'] as const) {
      if (kind === 'job') {
        const job = store.claim();
        if (!job) continue;
        await processClaim(config, store, job, {
          onError(error) { process.stderr.write(job.id + ' ' + (error instanceof Error ? error.name : 'Error') + '\n'); },
        });
      } else {
        const render = store.claimRender();
        if (!render) continue;
        await processRender(config, store, vault, render);
      }
      worked = true;
      break;
    }
    if (once) break;
    if (!worked) await setTimeout(750);
  }
} finally {
  store.close();
}
