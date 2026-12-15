import { Problem, now } from '../config.js';
import type {
  CandidateGroup, CaptureKind, JobScope, Keyframe, KeyframeExclusion, MediaInfo, Mode, Role, NavigationEntry, ScreenSettings,
} from '../contracts.js';
import type { PreparedMedia } from '../media.js';
import { cleanUrl, maxNavigationEntries } from '../navigation.js';
import { Domain, type Row, encode, decode } from './shared.js';
import type { Asset } from './types.js';

function toAsset(r: Row): Asset {
  return {
    id: r.id, projectId: r.project_id, name: r.name, sha256: r.sha256, size: r.size, path: r.path,
    info: decode(r.info), prepared: decode(r.prepared), transcriptId: r.transcript_id,
    groups: decode(r.groups), createdAt: r.created_at, deleted: !!r.deleted_at,
    capture: r.capture === 'screen' ? 'screen' : 'camera', screen: decode(r.screen || '{"roi":null}'),
    keyframes: decode(r.keyframes || '[]'), keyframeExclusions: decode(r.keyframe_exclusions || '[]'),
  };
}
/** URLの記録を時刻順に並べ、保存できないURLを除き、同じURLの連続をまとめる。 */
function cleanNavigation(entries: readonly NavigationEntry[]): NavigationEntry[] {
  const result: NavigationEntry[] = [];
  for (const entry of [...entries].sort((a, b) => a.atUs - b.atUs)) {
    const url = cleanUrl(entry.url);
    if (!url) throw new Problem(422, 'URLの記録に使えないURLがあります（http(s)のみ。利用者名・パスワードを含むURLは使えません）。');
    if (result.at(-1)?.url !== url) result.push({ atUs: entry.atUs, url });
  }
  return result.slice(0, maxNavigationEntries);
}

export class Assets extends Domain {
  listAssets(project: string, actor: string): Asset[] {
    this.access(project, actor);
    return this.all('SELECT * FROM assets WHERE project_id=? AND deleted_at IS NULL ORDER BY created_at DESC', project).map(toAsset);
  }
  asset(id: string): Asset {
    const row = this.one('SELECT * FROM assets WHERE id=? AND deleted_at IS NULL', id);
    if (!row) throw new Problem(404, '素材を参照できません。');
    return toAsset(row);
  }
  assetFor(id: string, actor: string, role: Role = 'viewer'): Asset {
    const asset = this.asset(id);
    this.access(asset.projectId, actor, role);
    return asset;
  }
  registerAsset(project: string, actor: string, id: string,
    input: { name: string; path: string; size: number; sha256: string; info: MediaInfo }, mode: Mode, capture: CaptureKind = 'camera', scope: JobScope = 'all',
    navigation?: NavigationEntry[]) {
    return this.write(() => {
      this.access(project, actor, 'editor');
      const screen = capture === 'screen' && navigation?.length ? encode({ roi: null, navigation: cleanNavigation(navigation) }) : encode({ roi: null });
      this.exec('INSERT INTO assets(id,project_id,name,path,size,sha256,info,capture,screen,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
        id, project, input.name, input.path, input.size, input.sha256, encode(input.info), capture, screen, now());
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), project);
      this.audit(project, actor, 'asset.import', id);
      return { asset: this.asset(id), job: this.s.jobs.enqueue(id, mode, scope, null) };
    });
  }
  setScreen(assetId: string, actor: string, capture: CaptureKind, settings: ScreenSettings): Asset {
    return this.write(() => {
      const asset = this.assetFor(assetId, actor, 'editor');
      if (asset.info.format === 'transcript' || !asset.info.video) throw new Problem(422, '映像のある素材だけ画面録画として設定できます。');
      const roi = settings.roi;
      if (roi) {
        const rotated = Math.abs(asset.info.video.rotation) % 180 === 90;
        const width = rotated ? asset.info.video.height : asset.info.video.width;
        const height = rotated ? asset.info.video.width : asset.info.video.height;
        if (roi.x + roi.width > width || roi.y + roi.height > height) throw new Problem(422, '共有範囲が映像の範囲を超えています。');
      }
      const navigation = settings.navigation ? cleanNavigation(settings.navigation) : asset.screen.navigation ?? [];
      this.exec('UPDATE assets SET capture=?,screen=? WHERE id=?', capture, encode({ roi, ...(navigation.length ? { navigation } : {}) }), assetId);
      this.audit(asset.projectId, actor, 'asset.screen', assetId);
      return this.asset(assetId);
    });
  }
  deleteAsset(id: string, actor: string) {
    return this.write(() => {
      const asset = this.assetFor(id, actor, 'owner');
      const renderIds = this.removeAsset(asset.id, asset.projectId, actor);
      return { ...asset, renderIds };
    });
  }
  private removeAsset(id: string, project: string, actor: string) {
    const time = now();
    this.exec(`UPDATE assets SET deleted_at=?,name='',path='',sha256='',size=0,info='{}',prepared='null',transcript_id=NULL,
      groups='[]',capture='camera',screen='{"roi":null}',keyframes='[]',keyframe_exclusions='[]' WHERE id=?`, time, id);
    // 実行中の Worker が中止を確認できるようにし、検証の入力値や解析区間は残さない。
    this.exec(`UPDATE jobs SET state='cancelled',stage='削除',cancel_requested=1,token=NULL,lease_until=NULL,
      target=NULL,section=NULL,progress=0,notices='[]',error=NULL,updated_at=? WHERE asset_id=?`, time, id);
    this.exec('DELETE FROM steps WHERE job_id IN (SELECT id FROM jobs WHERE asset_id=?)', id);
    this.exec('DELETE FROM stage_runs WHERE job_id IN (SELECT id FROM jobs WHERE asset_id=?)', id);
    this.exec('DELETE FROM job_events WHERE asset_id=?', id);
    this.exec('DELETE FROM knowledge_fts WHERE item_id IN (SELECT id FROM items WHERE asset_id=?)', id);
    this.exec('DELETE FROM revisions WHERE item_id IN (SELECT id FROM items WHERE asset_id=?)', id);
    this.exec('DELETE FROM scenario_runs WHERE scenario_id IN (SELECT id FROM scenarios WHERE asset_id=?)', id);
    this.exec('DELETE FROM scenario_revisions WHERE scenario_id IN (SELECT id FROM scenarios WHERE asset_id=?)', id);
    this.exec('DELETE FROM scenarios WHERE asset_id=?', id);
    for (const table of ['lecture_sets', 'video_approvals', 'video_edits', 'items', 'transcripts', 'evidence', 'candidate_reviews', 'layouts', 'document_settings']) {
      this.exec('DELETE FROM ' + table + ' WHERE asset_id=?', id);
    }
    this.exec('DELETE FROM speaker_links WHERE asset_id=?', id);
    this.s.people.removeProfilesFrom(id);
    const renderIds = this.s.cascade.removePresentationsFrom(id);
    this.exec('INSERT OR IGNORE INTO purge_queue VALUES (?)', id);
    this.exec('UPDATE projects SET updated_at=? WHERE id=?', time, project);
    this.audit(project, actor, 'asset.delete', id);
    return renderIds;
  }
  pendingPurge(): string[] {
    return this.all('SELECT asset_id FROM purge_queue').map((row) => row.asset_id);
  }
  purged(id: string) {
    this.exec('DELETE FROM purge_queue WHERE asset_id=?', id);
  }
  retention(project: string, actor: string): number | null {
    this.access(project, actor, 'owner');
    return this.one('SELECT days FROM retention WHERE project_id=?', project)?.days ?? null;
  }
  retentionImpact(project: string, actor: string, days: number | null): number {
    this.access(project, actor, 'owner');
    if (days === null) return 0;
    return this.one('SELECT COUNT(*) n FROM assets WHERE project_id=? AND deleted_at IS NULL AND created_at<=?',
      project, new Date(Date.now() - days * 86_400_000).toISOString())!.n;
  }
  setRetention(project: string, actor: string, days: number | null) {
    this.write(() => {
      this.access(project, actor, 'owner');
      if (days === null) this.exec('DELETE FROM retention WHERE project_id=?', project);
      else this.exec('INSERT INTO retention VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET days=excluded.days', project, days);
      this.audit(project, actor, 'retention.update', project);
    });
  }
  expireAssets() {
    return this.write(() => {
      const expired = this.all(`SELECT a.id,a.project_id FROM assets a JOIN retention r ON r.project_id=a.project_id
        WHERE a.deleted_at IS NULL AND julianday(a.created_at)<=julianday('now')-r.days`);
      for (const row of expired) this.removeAsset(row.id, row.project_id, '保存期間');
      return expired.length;
    });
  }
  prepare(asset: string, value: PreparedMedia) {
    this.exec("UPDATE assets SET prepared=? WHERE id=? AND deleted_at IS NULL", encode(value), asset);
  }
  setGroups(asset: string, value: CandidateGroup[]) {
    this.exec("UPDATE assets SET groups=? WHERE id=? AND deleted_at IS NULL", encode(value), asset);
  }
  setKeyframes(asset: string, value: Keyframe[]) {
    this.exec("UPDATE assets SET keyframes=? WHERE id=? AND deleted_at IS NULL", encode(value), asset);
  }
  setKeyframeExclusions(asset: string, value: KeyframeExclusion[]) {
    this.exec("UPDATE assets SET keyframe_exclusions=? WHERE id=? AND deleted_at IS NULL", encode(value), asset);
  }
}
