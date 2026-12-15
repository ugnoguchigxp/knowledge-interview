import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from './config.js';
import { assetDir } from './media.js';
import { assetCacheDir } from './presentation/assets.js';
import { renderDir } from './presentation/job.js';
import type { Store } from './store.js';

/** DB で削除が確定したものだけを消す。失敗した分はキューに残し、Worker が再試行する。 */
export async function purgeFiles(config: Config, store: Store, assetIds: string[], renderIds: string[]) {
  let pending = false;
  for (const id of assetIds) {
    try {
      await rm(assetDir(config, id), { recursive: true, force: true });
      await rm(assetCacheDir(join(config.dataDir, 'render-cache'), id), { recursive: true, force: true });
      store.purged(id);
    } catch { pending = true; }
  }
  for (const id of renderIds) {
    try {
      await rm(renderDir(config, id), { recursive: true, force: true });
      store.renderPurged(id);
    } catch { pending = true; }
  }
  return { purgePending: pending };
}
