import { setTimeout } from 'node:timers/promises';
import { rm } from 'node:fs/promises';
import { configuration } from './config.js';
import { assetDir } from './media.js';
import { processClaim } from './pipeline.js';
import { Store } from './store.js';

const once = process.argv.includes('--once');
const config = configuration();
const store = new Store(config);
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
          store.purged(id);
        } catch { process.stderr.write('期限切れメディアの削除を再試行します。\n'); }
      }
      lastSweep = Date.now();
    }
    const job = store.claim();
    if (job) await processClaim(config, store, job, {
      onError(error) { process.stderr.write(job.id + ' ' + (error instanceof Error ? error.name : 'Error') + '\n'); },
    });
    if (once) break;
    if (!job) await setTimeout(750);
  }
} finally {
  store.close();
}
