import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { Problem, now, type Config } from './config.js';
import {
  paramNamePattern, roles, type CandidateGroup, type CaptureKind, type DocumentLayout, type Evidence, type Job, type JobScope, type JobState,
  type KnowledgeBody, type KnowledgeInput, type KnowledgeItem, type KnowledgeRevision, type MediaInfo,
  type Mode, type ProjectInput, type ProviderKind, type Role, type ScenarioBody, type ScenarioInput, type ScenarioItem,
  type NavigationEntry, type ScenarioRevision, type ScenarioRun, type ScreenSettings, type Segment, type SecretInfo, type SecretInfoInput,
  type StageRun, type StepRunResult, type Transcript, type TranscriptInput, type VerifyTarget,
} from './contracts.js';
import type { PreparedMedia } from './media.js';
import { migrate } from './schema.js';
import { cleanUrl, maxNavigationEntries } from './navigation.js';
import {
  genericSpeaker, type Meeting, type Participant, type ParticipantInput, type ProfileBody, type ProfileRevision,
} from './people.js';
import type { ParsedTranscript } from './transcript-import.js';
import type {
  CheckKind, ClaimedRender, PresentationBody, PresentationCheck, PresentationItem, PresentationRevision, PresentationSources,
  PublishConsentInput, RenderAudience, RenderInput, RenderJob, RenderOutput, RenderStats,
} from './presentation/contracts.js';

export type Project = Required<ProjectInput> & {
  id: string; role: Role; updatedAt: string; assets: number; knowledge: number; pending: number; processing: number;
};
export type Asset = {
  id: string; projectId: string; name: string; path: string; sha256: string; size: number;
  info: MediaInfo; prepared: PreparedMedia | null; transcriptId: string | null;
  groups: CandidateGroup[]; createdAt: string; deleted: boolean;
  capture: CaptureKind; screen: ScreenSettings;
};
export type StoredEvidence = Evidence & { path: string };
export type ClaimedJob = Job & { token: string };
export type Term = { id: string; spelling: string; alias: string; reading: string; approved: boolean };
export type SearchHit = {
  id: string; revisionId: string; assetId: string; projectId: string; title: string; excerpt: string; atUs: number | null;
  kind: KnowledgeBody['kind'];
};
type Row = Record<string, any>;

const encode = (value: unknown) => JSON.stringify(value);
const decode = <T>(value: string): T => JSON.parse(value) as T;
const normalized = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ja');
export const groupKey = (group: CandidateGroup) => group.segmentId || group.startUs + '-' + group.endUs;

function toJob(r: Row): Job {
  return {
    id: r.id, assetId: r.asset_id, mode: r.mode, scope: r.scope, section: decode(r.section || 'null'),
    target: decode(r.target || 'null'),
    state: r.state, stage: r.stage, progress: r.progress, cancelRequested: !!r.cancel_requested,
    attempts: r.attempts, error: r.error, notices: decode(r.notices),
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
function toAsset(r: Row): Asset {
  return {
    id: r.id, projectId: r.project_id, name: r.name, sha256: r.sha256, size: r.size, path: r.path,
    info: decode(r.info), prepared: decode(r.prepared), transcriptId: r.transcript_id,
    groups: decode(r.groups), createdAt: r.created_at, deleted: !!r.deleted_at,
    capture: r.capture === 'screen' ? 'screen' : 'camera', screen: decode(r.screen || '{"roi":null}'),
  };
}
function toRevision(r: Row): KnowledgeRevision {
  return { id: r.id, transcriptId: r.transcript_id, body: decode(r.body), actor: r.actor, createdAt: r.created_at };
}

function toScenarioRevision(r: Row): ScenarioRevision {
  return { id: r.id, scenarioId: r.scenario_id, transcriptId: r.transcript_id, createdAt: r.created_at, actor: r.actor, body: decode(r.body) };
}
function toScenarioRun(r: Row): ScenarioRun {
  return { id: r.id, jobId: r.job_id, scenarioId: r.scenario_id, revisionId: r.revision_id, createdAt: r.created_at,
    results: decode(r.results), questions: decode(r.questions) };
}
function toSecret(r: Row): SecretInfo {
  return { name: r.name, kind: r.kind, description: r.description, origins: decode(r.origins),
    passwordOnly: !!r.password_only, setAt: r.set_at, setBy: r.set_by };
}
/** URLを接続元（スキーム・ホスト・ポート）の正規形にする。不正ならnull。 */
export function originOf(value: string): string | null {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname ? url.origin : null;
  } catch { return null; }
}

export class Store {
  private readonly db: Database.Database;

  constructor(config: Config) {
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    this.db = new Database(join(config.dataDir, 'knowledge.sqlite'), { timeout: 5000 });
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('secure_delete = ON');
    migrate(this.db);
  }

  close() { this.db.close(); }

  private one(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }
  private all(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).all(...params) as Row[];
  }
  private exec(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).run(...params);
  }
  private write<T>(action: () => T): T {
    return this.db.transaction(action).immediate();
  }
  private audit(project: string, actor: string, action: string, entity: string) {
    this.exec('INSERT INTO audit(project_id,actor,action,entity,time) VALUES (?,?,?,?,?)', project, actor, action, entity, now());
  }

  access(project: string, actor: string, required: Role = 'viewer'): Role {
    const role: Role | undefined = this.one('SELECT role FROM members WHERE project_id=? AND actor=?', project, actor)?.role;
    if (!role) throw new Problem(404, 'プロジェクトを参照できません。');
    if (roles.indexOf(role) < roles.indexOf(required)) throw new Problem(403, 'この操作を行う権限がありません。');
    return role;
  }

  listProjects(actor: string): Project[] {
    return this.all(`SELECT p.*, m.role,
      (SELECT COUNT(*) FROM assets a WHERE a.project_id=p.id AND a.deleted_at IS NULL) assets,
      (SELECT COUNT(*) FROM items i JOIN assets a ON a.id=i.asset_id WHERE a.project_id=p.id
        AND a.deleted_at IS NULL AND i.published_id IS NOT NULL) knowledge,
      (SELECT COUNT(*) FROM items i JOIN assets a ON a.id=i.asset_id WHERE a.project_id=p.id
        AND a.deleted_at IS NULL AND i.status<>'approved') pending,
      (SELECT COUNT(*) FROM jobs j JOIN assets a ON a.id=j.asset_id WHERE a.project_id=p.id
        AND a.deleted_at IS NULL AND j.state IN ('queued','running')) processing
      FROM projects p JOIN members m ON p.id=m.project_id WHERE m.actor=? ORDER BY p.updated_at DESC`, actor)
      .map((r) => ({
        id: r.id, name: r.name, equipment: r.equipment, site: r.site, process: r.process,
        tags: decode(r.tags), updatedAt: r.updated_at, role: r.role, assets: r.assets, knowledge: r.knowledge,
        pending: r.role === 'viewer' ? 0 : r.pending, processing: r.role === 'viewer' ? 0 : r.processing,
      }));
  }
  createProject(actor: string, input: ProjectInput): Project {
    const id = randomUUID();
    const { name, equipment = '', site = '', process = '', tags = [] } = input;
    const updatedAt = now();
    this.write(() => {
      this.exec('INSERT INTO projects VALUES (?,?,?,?,?,?,?)', id, name, equipment, site, process, encode(tags), updatedAt);
      this.exec('INSERT INTO members VALUES (?,?,?)', id, actor, 'owner');
      this.audit(id, actor, 'project.create', id);
    });
    return { id, name, equipment, site, process, tags, updatedAt, role: 'owner', assets: 0, knowledge: 0, pending: 0, processing: 0 };
  }
  grant(project: string, owner: string, actor: string, role: Role) {
    this.access(project, owner, 'owner');
    if (!roles.includes(role)) throw new Problem(400, '権限の指定が不正です。');
    this.write(() => {
      if (owner === actor && role !== 'owner') throw new Problem(409, '自分のオーナー権限は変更できません。');
      this.exec('INSERT INTO members VALUES (?,?,?) ON CONFLICT(project_id,actor) DO UPDATE SET role=excluded.role', project, actor, role);
      this.audit(project, owner, 'project.grant', actor);
    });
  }
  members(project: string, actor: string) {
    this.access(project, actor, 'owner');
    return this.all('SELECT actor,role FROM members WHERE project_id=? ORDER BY actor', project);
  }
  providerPermissions(project: string, actor: string) {
    this.access(project, actor, 'owner');
    return this.all('SELECT origin,kind,1 AS allow FROM provider_permissions WHERE project_id=? ORDER BY origin,kind', project)
      .map((row) => ({ origin: row.origin, kind: row.kind, allow: true }));
  }
  auditTrail(project: string, actor: string) {
    this.access(project, actor, 'owner');
    return this.all('SELECT actor,action,entity,time FROM audit WHERE project_id=? ORDER BY id DESC LIMIT 200', project);
  }
  allowProvider(project: string, origin: string, kind: ProviderKind) {
    const host = new URL(origin).hostname;
    if (['127.0.0.1', 'localhost', '[::1]'].includes(host)) return;
    if (!this.one('SELECT 1 FROM provider_permissions WHERE project_id=? AND origin=? AND kind=?', project, origin, kind)) {
      throw new Problem(403, 'このプロジェクトとデータ種別には外部送信の許可がありません。');
    }
  }
  setProviderPermission(project: string, actor: string, origin: string, kind: ProviderKind, allow: boolean) {
    this.write(() => {
      this.access(project, actor, 'owner');
      if (allow) this.exec('INSERT OR IGNORE INTO provider_permissions VALUES (?,?,?)', project, origin, kind);
      else this.exec('DELETE FROM provider_permissions WHERE project_id=? AND origin=? AND kind=?', project, origin, kind);
      this.audit(project, actor, allow ? 'provider.allow' : 'provider.revoke', origin);
    });
  }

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
      return { asset: this.asset(id), job: this.enqueue(id, mode, scope, null) };
    });
  }
  /** 画面録画の種別と共有範囲、URLの記録を保存する。navigationを省くと保存済みの記録を残す。 */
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
      this.removeAsset(asset.id, asset.projectId, actor);
      return asset;
    });
  }
  private removeAsset(id: string, project: string, actor: string) {
    this.exec("UPDATE assets SET deleted_at=?, name='', path='', sha256='', size=0, info='{}', prepared='null', transcript_id=NULL,groups='[]',screen='{\"roi\":null}' WHERE id=?", now(), id);
    this.exec("UPDATE jobs SET state='cancelled',stage='削除',cancel_requested=1,token=NULL,lease_until=NULL,notices='[]',error=NULL,updated_at=? WHERE asset_id=?", now(), id);
    this.exec('DELETE FROM steps WHERE job_id IN (SELECT id FROM jobs WHERE asset_id=?)', id);
    this.exec('DELETE FROM stage_runs WHERE job_id IN (SELECT id FROM jobs WHERE asset_id=?)', id);
    this.exec('DELETE FROM job_events WHERE asset_id=?', id);
    this.exec('DELETE FROM knowledge_fts WHERE item_id IN (SELECT id FROM items WHERE asset_id=?)', id);
    this.exec('DELETE FROM revisions WHERE item_id IN (SELECT id FROM items WHERE asset_id=?)', id);
    this.exec('DELETE FROM scenario_runs WHERE scenario_id IN (SELECT id FROM scenarios WHERE asset_id=?)', id);
    this.exec('DELETE FROM scenario_revisions WHERE scenario_id IN (SELECT id FROM scenarios WHERE asset_id=?)', id);
    this.exec('DELETE FROM scenarios WHERE asset_id=?', id);
    for (const table of ['items', 'transcripts', 'evidence', 'candidate_reviews', 'layouts', 'document_settings']) {
      this.exec('DELETE FROM ' + table + ' WHERE asset_id=?', id);
    }
    this.exec('DELETE FROM speaker_links WHERE asset_id=?', id);
    this.removeProfilesFrom(id);
    this.removePresentationsFrom(id);
    this.exec('INSERT OR IGNORE INTO purge_queue VALUES (?)', id);
    this.audit(project, actor, 'asset.delete', id);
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

  job(id: string): Job {
    const row = this.one('SELECT * FROM jobs WHERE id=?', id);
    if (!row) throw new Problem(404, '処理ジョブが見つかりません。');
    return toJob(row);
  }
  jobs(asset: string): Job[] {
    return this.all('SELECT * FROM jobs WHERE asset_id=? ORDER BY created_at DESC,rowid DESC', asset).map(toJob);
  }
  jobSnapshot(asset: string): { id: number; jobs: Job[] } {
    return this.db.transaction(() => ({
      id: this.one('SELECT MAX(id) id FROM job_events WHERE asset_id=?', asset)?.id ?? 0,
      jobs: this.jobs(asset),
    }))();
  }
  eventsAfter(asset: string, after: number): { id: number; value: string }[] {
    return this.all('SELECT id,value FROM job_events WHERE asset_id=? AND id>? ORDER BY id LIMIT 32', asset, after)
      .map(({ id, value }) => ({ id, value }));
  }
  private recordJobs(asset: string) {
    this.exec('INSERT INTO job_events(asset_id,value) VALUES (?,?)', asset, encode(this.jobs(asset).slice(0, 24)));
    this.exec(`DELETE FROM job_events WHERE asset_id=? AND id<(
      SELECT id FROM job_events WHERE asset_id=? ORDER BY id DESC LIMIT 1 OFFSET 120)`, asset, asset);
  }
  enqueue(asset: string, mode: Mode, scope: JobScope, section: Job['section'], target: VerifyTarget | null = null): Job {
    return this.write(() => {
      const input = this.asset(asset);
      if ((scope === 'verify') !== !!target) throw new Problem(400, '検証ジョブには対象の操作手順が必要です。');
      if (scope === 'screen' && (input.capture !== 'screen' || !input.info.video)) {
        throw new Problem(422, '画面操作の解析は、映像のある画面録画の素材で実行できます。素材の種別を画面録画にしてください。');
      }
      if (section && (section.startUs < 0 || section.endUs > input.info.durationUs || section.endUs <= section.startUs)) {
        throw new Problem(400, '対象区間が原本の範囲にありません。');
      }
      const active = this.one("SELECT * FROM jobs WHERE asset_id=? AND state IN ('queued','running')", asset);
      if (active) {
        if (active.mode === mode && active.scope === scope && active.section === encode(section)
            && (active.target ?? 'null') === encode(target)) return toJob(active);
        throw new Problem(409, 'この素材を処理中です。完了またはキャンセル後に再実行してください。');
      }
      const id = randomUUID();
      this.exec(`INSERT INTO jobs(id,asset_id,mode,scope,section,target,state,stage,progress,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'queued','待機',0,?,?)`, id, asset, mode, scope, encode(section), target ? encode(target) : null, now(), now());
      this.recordJobs(asset);
      return this.job(id);
    });
  }
  cancel(id: string) {
    return this.write(() => {
      const update = this.exec(`UPDATE jobs SET state=CASE state WHEN 'queued' THEN 'cancelled' ELSE state END,
        stage=CASE state WHEN 'queued' THEN 'キャンセル' ELSE stage END,
        cancel_requested=1,updated_at=? WHERE id=? AND state IN ('queued','running') AND cancel_requested=0`, now(), id);
      const job = this.job(id);
      if (update.changes) this.recordJobs(job.assetId);
      return job;
    });
  }
  retry(id: string): Job {
    return this.write(() => {
      const job = this.job(id);
      this.asset(job.assetId);
      if (!['failed', 'cancelled'].includes(job.state)) throw new Problem(409, '再実行できるのは失敗またはキャンセルした処理です。');
      if (this.one("SELECT 1 FROM jobs WHERE asset_id=? AND state IN ('queued','running')", job.assetId)) {
        throw new Problem(409, 'この素材の別の処理が進行中です。');
      }
      this.exec("UPDATE jobs SET state='queued',stage='待機',cancel_requested=0,attempts=0,token=NULL,lease_until=NULL,error=NULL,updated_at=? WHERE id=?", now(), id);
      this.recordJobs(job.assetId);
      return this.job(id);
    });
  }
  claim(leaseMs = 30_000): ClaimedJob | null {
    return this.write(() => {
      const clock = Date.now();
      const cancelled = this.all(`UPDATE jobs SET state='cancelled',stage='キャンセル',token=NULL,lease_until=NULL,updated_at=?
        WHERE state='running' AND lease_until<=? AND cancel_requested=1 RETURNING asset_id`, now(), clock);
      const failed = this.all(`UPDATE jobs SET state='failed',stage='失敗',token=NULL,lease_until=NULL,
        error='処理の再開上限を超えました。',updated_at=?
        WHERE state='running' AND lease_until<=? AND attempts>=3 RETURNING asset_id`, now(), clock);
      // 検証は実際の画面を操作するため、中断した試行を自動では再開しない（送信・削除の重複を避ける）
      const interrupted = this.all(`UPDATE jobs SET state='failed',stage='失敗',token=NULL,lease_until=NULL,
        error='検証の途中で中断しました。操作の重複を避けるため、自動では再実行しません。',updated_at=?
        WHERE state='running' AND lease_until<=? AND scope='verify' RETURNING asset_id`, now(), clock);
      for (const entry of [...cancelled, ...failed, ...interrupted]) this.recordJobs(entry.asset_id);
      const row = this.one(`SELECT j.id FROM jobs j JOIN assets a ON a.id=j.asset_id
        WHERE a.deleted_at IS NULL AND (j.state='queued' OR (j.state='running' AND j.lease_until<=?))
        AND j.cancel_requested=0 ORDER BY j.created_at LIMIT 1`, clock);
      if (!row) return null;
      const token = randomUUID();
      this.exec("UPDATE jobs SET state='running',token=?,lease_until=?,attempts=attempts+1,updated_at=? WHERE id=?",
        token, clock + leaseMs, now(), row.id);
      const job = this.job(row.id);
      this.recordJobs(job.assetId);
      return { ...job, token };
    });
  }
  heartbeat(job: ClaimedJob, leaseMs = 30_000): boolean {
    const clock = Date.now();
    return this.exec(`UPDATE jobs SET lease_until=? WHERE id=? AND token=? AND state='running'
      AND lease_until>? AND cancel_requested=0 AND EXISTS(SELECT 1 FROM assets a WHERE a.id=jobs.asset_id AND a.deleted_at IS NULL)`,
    clock + leaseMs, job.id, job.token, clock).changes === 1;
  }
  private assertClaim(job: ClaimedJob) {
    if (!this.one(`SELECT 1 FROM jobs j JOIN assets a ON a.id=j.asset_id WHERE j.id=? AND j.token=?
      AND j.state='running' AND j.cancel_requested=0 AND j.lease_until>? AND a.deleted_at IS NULL`, job.id, job.token, Date.now())) {
      throw new DOMException('試行が失効しました。', 'AbortError');
    }
  }
  progress(job: ClaimedJob, stage: string, progress: number) {
    this.write(() => {
      this.assertClaim(job);
      this.exec('UPDATE jobs SET stage=?,progress=?,updated_at=? WHERE id=?', stage, progress, now(), job.id);
      this.recordJobs(job.assetId);
    });
  }
  step<T>(jobId: string, stage: string): T | undefined {
    const row = this.one('SELECT value FROM steps WHERE job_id=? AND stage=?', jobId, stage);
    return row ? decode<T>(row.value) : undefined;
  }
  commitStep<T>(job: ClaimedJob, stage: string, apply: () => T, run?: StageRun): T {
    return this.write(() => {
      this.assertClaim(job);
      const existing = this.step<T>(job.id, stage);
      if (existing !== undefined) return existing;
      const result = apply();
      this.exec('INSERT INTO steps VALUES (?,?,?)', job.id, stage, encode(result));
      if (run) this.exec('INSERT INTO stage_runs VALUES (?,?,?)', job.id, stage, encode(run));
      return result;
    });
  }
  stageRuns(assetId: string): StageRun[] {
    return this.all(`SELECT s.info FROM stage_runs s JOIN jobs j ON s.job_id=j.id
      WHERE j.asset_id=? ORDER BY j.created_at DESC,s.rowid ASC LIMIT 50`, assetId).map((row) => decode(row.info));
  }
  finish(job: ClaimedJob, state: Exclude<JobState, 'queued' | 'running'>, error: string | null, notices: string[]) {
    return this.write(() => {
      const row = this.one('SELECT token,state,cancel_requested,lease_until FROM jobs WHERE id=?', job.id);
      if (!row || row.token !== job.token || row.state !== 'running' || row.lease_until <= Date.now()) return;
      if (row.cancel_requested) state = 'cancelled';
      if (state === 'succeeded') this.assertClaim(job);
      this.exec('UPDATE jobs SET state=?,stage=?,progress=CASE WHEN ? THEN 100 ELSE progress END,error=?,notices=?,token=NULL,lease_until=NULL,updated_at=? WHERE id=?',
        state, state === 'succeeded' ? '完了' : state === 'cancelled' ? 'キャンセル' : '失敗',
        state === 'succeeded' ? 1 : 0, state === 'failed' ? error : null, encode(notices), now(), job.id);
      this.recordJobs(job.assetId);
    });
  }
  prepare(asset: string, value: PreparedMedia) {
    this.exec("UPDATE assets SET prepared=? WHERE id=? AND deleted_at IS NULL", encode(value), asset);
  }
  setGroups(asset: string, value: CandidateGroup[]) {
    this.exec("UPDATE assets SET groups=? WHERE id=? AND deleted_at IS NULL", encode(value), asset);
  }
  selections(asset: string): Record<string, string | null> {
    return Object.fromEntries(this.all('SELECT group_key,evidence_id FROM candidate_reviews WHERE asset_id=?', asset)
      .map((row) => [row.group_key, row.evidence_id]));
  }
  selectEvidence(assetId: string, actor: string, key: string, id: string | null) {
    return this.write(() => {
      const asset = this.assetFor(assetId, actor, 'editor');
      const group = asset.groups.find((candidate) => groupKey(candidate) === key);
      if (!group) throw new Problem(404, '対象の発話・映像区間が見つかりません。');
      if (id) {
        const entry = this.evidenceById(id);
        if (entry.assetId !== asset.id || !(group.evidenceIds.includes(id) || (entry.parentId && group.evidenceIds.includes(entry.parentId)))) {
          throw new Problem(400, '対象区間の根拠候補を選んでください。');
        }
      }
      this.exec(`INSERT INTO candidate_reviews VALUES (?,?,?)
        ON CONFLICT(asset_id,group_key) DO UPDATE SET evidence_id=excluded.evidence_id`, assetId, key, id);
      this.audit(asset.projectId, actor, id ? 'evidence.select' : 'evidence.skip', id ?? key);
    });
  }

  transcripts(assetId: string): Transcript[] {
    return this.all('SELECT * FROM transcripts WHERE asset_id=? ORDER BY created_at DESC', assetId).map((r) => ({
      id: r.id, assetId: r.asset_id, parent: r.parent, provider: r.provider, timeSource: r.time_source,
      segments: decode(r.segments), createdAt: r.created_at,
    }));
  }
  transcript(assetId: string, id: string | null): Transcript | null {
    return id ? (this.transcripts(assetId).find((t) => t.id === id) || null) : null;
  }
  private validateSegments(asset: Asset, segments: Segment[]) {
    const ids = new Set<string>();
    let lastStart = -1;
    for (const s of segments) {
      if (ids.has(s.id) || !Number.isSafeInteger(s.startUs) || !Number.isSafeInteger(s.endUs) ||
          s.startUs < 0 || s.startUs < lastStart || s.endUs <= s.startUs || s.endUs > asset.info.durationUs ||
          s.words?.some((w) => w.startUs < s.startUs || w.endUs > s.endUs || w.endUs <= w.startUs)) {
        throw new Problem(400, '文字起こしの区間、順序、または識別子を確認してください。');
      }
      ids.add(s.id);
      lastStart = s.startUs;
    }
  }
  addTranscript(assetId: string, segments: Segment[], provider: string, timeSource: string, parent: string | null, adoptInitial = true) {
    const asset = this.asset(assetId);
    this.validateSegments(asset, segments);
    const id = randomUUID();
    this.exec('INSERT INTO transcripts VALUES (?,?,?,?,?,?,?)', id, assetId, parent, provider, timeSource, encode(segments), now());
    if (adoptInitial) this.exec('UPDATE assets SET transcript_id=? WHERE id=? AND transcript_id IS NULL', id, assetId);
    return id;
  }
  saveTranscript(assetId: string, actor: string, input: TranscriptInput) {
    return this.write(() => {
      const asset = this.assetFor(assetId, actor, 'editor');
      if (asset.transcriptId !== input.base) throw new Problem(409, '文字起こしが更新されています。内容を比較してください。');
      const base = this.transcript(assetId, input.base);
      const previous = new Map(base?.segments.map((s) => [s.id, s]) || []);
      const revised = input.segments.map((segment) => {
        const old = previous.get(segment.id);
        const { words: _words, score: _score, ...rest } = segment;
        if (old && old.text === segment.text && old.startUs === segment.startUs && old.endUs === segment.endUs) {
          return { ...rest, ...(old.words ? { words: old.words } : {}), ...(old.score != null ? { score: old.score } : {}) };
        }
        return rest;
      });
      const id = this.addTranscript(assetId, revised, '人による編集', '原本時刻', input.base, false);
      const existing = new Set((base?.segments || []).flatMap((segment) => termsInText(segment.text)));
      const proposals = new Set(revised.flatMap((segment) => termsInText(segment.text)).filter((term) => !existing.has(term)));
      for (const term of [...proposals].slice(0, 25)) {
        this.exec('INSERT OR IGNORE INTO terms VALUES (?,?,?,?,?,0)', randomUUID(), asset.projectId, term, '', '');
      }
      return this.adoptTranscript(assetId, actor, id, input.base);
    });
  }
  adoptTranscript(assetId: string, actor: string, id: string, base: string | null) {
    return this.write(() => {
      const asset = this.assetFor(assetId, actor, 'editor');
      if (asset.transcriptId !== base) throw new Problem(409, '文字起こしが更新されています。内容を比較してください。');
      const incoming = this.transcript(assetId, id);
      if (!incoming) throw new Problem(404, '文字起こしの版が見つかりません。');
      const current = new Map(incoming.segments.map((s) => [s.id, s]));
      for (const item of this.publicItems(assetId)) {
        const before = this.transcript(assetId, item.revision.transcriptId);
        const old = new Map(before?.segments.map((s) => [s.id, s]) || []);
        const changed = item.revision.body.claims.some((claim) => claim.segmentIds.some((id) => {
          const a = old.get(id);
          const b = current.get(id);
          return !a || !b || a.text !== b.text || a.startUs !== b.startUs || a.endUs !== b.endUs;
        }));
        if (changed) this.invalidate(item.id);
      }
      for (const scenario of this.publicScenarios(assetId)) {
        const before = this.transcript(assetId, scenario.revision.transcriptId);
        const old = new Map(before?.segments.map((s) => [s.id, s]) || []);
        const changed = scenario.revision.body.steps.some((step) => step.segmentIds.some((id) => {
          const a = old.get(id);
          const b = current.get(id);
          return !a || !b || a.text !== b.text || a.startUs !== b.startUs || a.endUs !== b.endUs;
        }));
        if (changed) this.invalidateScenario(scenario.id);
      }
      // 原音の語りは採用中の発話を参照するため、採用版が変われば確認し直す。
      if (asset.transcriptId !== id) this.invalidatePresentationsWhere(asset.projectId, (revision) => this.usesOriginalVoice(revision, assetId));
      this.exec('UPDATE assets SET transcript_id=? WHERE id=?', id, assetId);
      this.audit(asset.projectId, actor, 'transcript.adopt', id);
      return incoming;
    });
  }
  evidence(assetId: string): StoredEvidence[] {
    return this.all('SELECT info FROM evidence WHERE asset_id=?', assetId).map((r) => decode(r.info));
  }
  evidenceById(id: string): StoredEvidence {
    const row = this.one('SELECT info FROM evidence WHERE id=?', id);
    if (!row) throw new Problem(404, '根拠メディアが見つかりません。');
    return decode(row.info);
  }
  addEvidence(item: StoredEvidence) {
    this.asset(item.assetId);
    this.exec('INSERT INTO evidence VALUES (?,?,?)', item.id, item.assetId, encode(item));
    return item;
  }
  detachEvidence(assetId: string, id: string, actor: string) {
    return this.write(() => {
      const asset = this.assetFor(assetId, actor, 'editor');
      const evidence = this.evidenceById(id);
      if (evidence.assetId !== assetId) throw new Problem(404, '根拠メディアが見つかりません。');
      for (const item of this.publicItems(assetId)) {
        if (item.revision.body.claims.some((claim) => claim.evidenceIds.includes(id))) this.invalidate(item.id);
      }
      for (const scenario of this.publicScenarios(assetId)) {
        if (scenario.revision.body.steps.some((step) => step.evidence.before === id || step.evidence.after === id)) {
          this.invalidateScenario(scenario.id);
        }
      }
      this.invalidatePresentationsWhere(asset.projectId, (revision) => this.usesEvidence(revision, id));
      this.exec('DELETE FROM evidence WHERE id=?', id);
      this.exec('DELETE FROM candidate_reviews WHERE asset_id=? AND evidence_id=?', assetId, id);
      this.setGroups(assetId, asset.groups.map((group) => ({
        ...group, evidenceIds: group.evidenceIds.filter((candidate) => candidate !== id),
      })));
      this.audit(asset.projectId, actor, 'evidence.detach', id);
      return evidence;
    });
  }
  private invalidate(itemId: string) {
    this.exec("UPDATE items SET status='needs_review',published_id=NULL WHERE id=?", itemId);
    this.exec('DELETE FROM knowledge_fts WHERE item_id=?', itemId);
    // この知識の版を出典にする解説動画も要再確認にする。
    this.invalidatePresentationsWhere(null, (revision) => revision.sources.items.some((source) => source.itemId === itemId));
  }

  private revision(id: string): KnowledgeRevision {
    const row = this.one('SELECT * FROM revisions WHERE id=?', id);
    if (!row) throw new Problem(404, '知識の版が見つかりません。');
    return toRevision(row);
  }
  item(id: string): KnowledgeItem {
    const r = this.one('SELECT * FROM items WHERE id=?', id);
    if (!r) throw new Problem(404, '知識が見つかりません。');
    return {
      id: r.id, assetId: r.asset_id, draftId: r.draft_id, publishedId: r.published_id,
      status: r.status, origin: r.origin, draft: this.revision(r.draft_id),
    };
  }
  items(assetId: string): KnowledgeItem[] {
    return this.all('SELECT id FROM items WHERE asset_id=? ORDER BY created_at DESC', assetId).map((r) => this.item(r.id));
  }
  revisions(itemId: string): KnowledgeRevision[] {
    return this.all('SELECT * FROM revisions WHERE item_id=? ORDER BY created_at DESC', itemId).map(toRevision);
  }
  publicItems(assetId: string): { id: string; revision: KnowledgeRevision }[] {
    return this.all('SELECT id,published_id FROM items WHERE asset_id=? AND published_id IS NOT NULL', assetId)
      .map((r) => ({ id: r.id, revision: this.revision(r.published_id) }));
  }
  private checkLinks(assetId: string, transcriptId: string | null, body: KnowledgeBody) {
    const transcript = this.transcript(assetId, transcriptId);
    if (transcriptId && !transcript) throw new Problem(400, 'この素材の文字起こしの版を選択してください。');
    const segments = new Set(transcript?.segments.map((s) => s.id));
    const evidence = new Set(this.evidence(assetId).map((e) => e.id));
    if (body.claims.some((claim) => claim.segmentIds.some((id) => !segments.has(id)) ||
        claim.evidenceIds.some((id) => !evidence.has(id)))) {
      throw new Problem(400, 'この素材の発話と根拠メディアを選択してください。');
    }
  }
  private saveItem(assetId: string, actor: string, input: KnowledgeInput, item: KnowledgeItem | null, origin: 'human' | 'generated') {
    this.checkLinks(assetId, input.transcriptId, input.body);
    const id = item?.id || randomUUID();
    const revision = randomUUID();
    if (item) {
      this.exec("UPDATE items SET draft_id=?,status='draft',origin='human' WHERE id=?", revision, id);
    } else {
      this.exec("INSERT INTO items(id,asset_id,draft_id,status,origin,created_at) VALUES (?,?,?,'draft',?,?)",
        id, assetId, revision, origin, now());
    }
    this.exec('INSERT INTO revisions VALUES (?,?,?,?,?,?)', revision, id, input.transcriptId, encode(input.body), actor, now());
    return this.item(id);
  }
  addCandidate(assetId: string, transcriptId: string | null, body: KnowledgeBody) {
    const same = this.one(`SELECT i.id FROM items i JOIN revisions r ON r.id=i.draft_id
      WHERE i.asset_id=? AND r.transcript_id IS ? AND r.body=? LIMIT 1`, assetId, transcriptId, encode(body));
    if (same) return this.item(same.id);
    return this.saveItem(assetId, '解析', { base: null, transcriptId, body }, null, 'generated');
  }
  saveKnowledge(assetId: string, actor: string, input: KnowledgeInput, id?: string) {
    return this.write(() => {
      const asset = this.assetFor(assetId, actor, 'editor');
      const item = id ? this.item(id) : null;
      if (item && item.assetId !== assetId) throw new Problem(404, '知識が見つかりません。');
      if ((item?.draftId ?? null) !== input.base) throw new Problem(409, '知識が更新されています。差分を確認してください。');
      for (const related of input.body.related) this.assetFor(this.item(related).assetId, actor);
      const updated = this.saveItem(assetId, actor, input, item, 'human');
      this.audit(asset.projectId, actor, 'knowledge.save', updated.id);
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), asset.projectId);
      return updated;
    });
  }
  approve(id: string, actor: string, base: string) {
    return this.write(() => {
      const item = this.item(id);
      const asset = this.assetFor(item.assetId, actor, 'reviewer');
      if (item.draftId !== base) throw new Problem(409, '承認対象が更新されています。');
      const draft = item.draft;
      this.checkLinks(asset.id, draft.transcriptId, draft.body);
      const active = this.transcript(asset.id, asset.transcriptId);
      const cited = this.transcript(asset.id, draft.transcriptId);
      const segments = new Map(cited?.segments.map((s) => [s.id, s]) || []);
      const current = new Map(active?.segments.map((s) => [s.id, s]) || []);
      for (const claim of draft.body.claims) {
        if (claim.source === '未確認' || claim.source === '推定' ||
            (claim.source === '発話' ? !claim.segmentIds.length : !claim.evidenceIds.length)) {
          throw new Problem(422, '承認には各記述を支える発話・映像・音声の根拠が必要です。');
        }
        if (claim.segmentIds.some((id) => {
          const a = segments.get(id);
          const b = current.get(id);
          return !a || !b || a.text !== b.text || a.startUs !== b.startUs || a.endUs !== b.endUs;
        })) throw new Problem(409, '採用済みの文字起こしから根拠を確認し直してください。');
        if (claim.source === '映像' && !claim.evidenceIds.some((id) => ['image', 'video'].includes(this.evidenceById(id).kind))) {
          throw new Problem(422, '映像を出典とする記述には画像または動画が必要です。');
        }
        if (claim.source === '音声' && !claim.evidenceIds.some((id) => this.evidenceById(id).kind === 'audio')) {
          throw new Problem(422, '音声を出典とする記述には音声クリップが必要です。');
        }
      }
      this.exec("UPDATE items SET published_id=?,status='approved' WHERE id=?", base, id);
      // 以前の版を出典にしていた解説動画は、新しい版で確認し直す。
      this.invalidatePresentationsWhere(asset.projectId, (revision) =>
        revision.sources.items.some((source) => source.itemId === id && source.revisionId !== base));
      this.exec('DELETE FROM knowledge_fts WHERE item_id=?', id);
      this.exec('INSERT INTO knowledge_fts VALUES (?,?)', id, normalized([
        draft.body.title, draft.body.kind, draft.body.conditions, ...draft.body.claims.map((c) => c.text),
      ].join(' ')));
      this.audit(asset.projectId, actor, 'knowledge.approve', base);
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), asset.projectId);
      return this.item(id);
    });
  }
  search(actor: string, query: string, project?: string, limit = 30): SearchHit[] {
    if (project) this.access(project, actor);
    const term = normalized(query.trim()).slice(0, 250);
    if (!term) return [];
    const useTrigrams = Array.from(term).length >= 3;
    const rows = this.all(`SELECT i.id,i.published_id,a.id asset_id,a.project_id
      FROM knowledge_fts f JOIN items i ON i.id=f.item_id JOIN assets a ON a.id=i.asset_id
      JOIN members m ON m.project_id=a.project_id
      WHERE i.published_id IS NOT NULL AND a.deleted_at IS NULL AND m.actor=?
      AND (? IS NULL OR a.project_id=?) AND ${useTrigrams ? 'knowledge_fts MATCH ?' : 'instr(f.body,?)>0'}
      ORDER BY i.created_at DESC LIMIT ?`,
    actor, project ?? null, project ?? null, useTrigrams ? '"' + term.replaceAll('"', '""') + '"' : term, limit);
    return rows.map((r) => this.searchHit(r));
  }
  searchable(actor: string, project?: string, limit = 150): SearchHit[] {
    if (project) this.access(project, actor);
    return this.all(`SELECT i.id,i.published_id,a.id asset_id,a.project_id FROM items i JOIN assets a ON a.id=i.asset_id
      JOIN members m ON m.project_id=a.project_id WHERE m.actor=? AND a.deleted_at IS NULL AND i.published_id IS NOT NULL
      AND (? IS NULL OR a.project_id=?) ORDER BY a.created_at DESC LIMIT ?`, actor, project ?? null, project ?? null, limit)
      .map((r) => this.searchHit(r));
  }
  reference(id: string, actor: string): SearchHit {
    const item = this.item(id);
    const asset = this.assetFor(item.assetId, actor);
    if (!item.publishedId) throw new Problem(404, '承認済みの知識が見つかりません。');
    return this.searchHit({ id, published_id: item.publishedId, asset_id: asset.id, project_id: asset.projectId });
  }
  suggestions(id: string, actor: string) {
    const item = this.item(id);
    this.assetFor(item.assetId, actor, 'editor');
    const body = item.draft.body;
    const text = normalized(body.title + ' ' + body.claims.map((claim) => claim.text).join(' ')).slice(0, 900);
    const terms = trigrams(text);
    const values = measurementValues(text);
    return this.searchable(actor, undefined, 250).flatMap((hit) => {
      if (hit.id === id) return [];
      const compare = normalized(hit.title + ' ' + hit.excerpt);
      const other = trigrams(compare);
      const shared = Array.from(terms).filter((part) => other.has(part)).length;
      const score = shared / Math.max(terms.size, other.size, 1);
      if (score < .28 || shared < 3) return [];
      const otherValues = measurementValues(compare);
      const conflict = values.some((a) => otherValues.some((b) => a.unit === b.unit && a.value !== b.value));
      return [{ ...hit, score, relation: conflict ? '矛盾候補' : '類似',
        reason: conflict ? '似た記述に同じ単位で異なる値があります。適用条件を比較してください。'
          : '題名や記述に共通する文字列があります。' }];
    }).sort((a, b) => b.score - a.score).slice(0, 12);
  }
  private searchHit(r: Row): SearchHit {
    const revision = this.revision(r.published_id);
    const claim = revision.body.claims[0];
    const transcript = this.transcript(r.asset_id, revision.transcriptId);
    const atUs = transcript?.segments.find((s) => claim?.segmentIds.includes(s.id))?.startUs
      ?? this.evidence(r.asset_id).find((e) => claim?.evidenceIds.includes(e.id))?.startUs ?? null;
    return {
      id: r.id, revisionId: r.published_id, assetId: r.asset_id, projectId: r.project_id,
      title: revision.body.title, kind: revision.body.kind,
      excerpt: revision.body.claims.map((c) => c.text).join(' ').slice(0, 700), atUs,
    };
  }

  terms(project: string) {
    return this.all('SELECT id,spelling,alias,reading,approved FROM terms WHERE project_id=? ORDER BY spelling', project).map(toTerm);
  }
  organizationTerms() {
    return this.all('SELECT id,spelling,alias,reading,approved FROM organization_terms ORDER BY spelling').map(toTerm);
  }
  approvedTerms(project: string) {
    return [...new Map([...this.organizationTerms(), ...this.terms(project)].filter((term) => term.approved)
      .map((term) => [term.spelling + '\0' + term.alias, term])).values()];
  }
  setTerms(project: string, actor: string, terms: Omit<Term, 'id'>[]) {
    return this.write(() => {
      const role = this.access(project, actor, 'editor');
      const current = this.terms(project);
      validateTerms(terms);
      const approved = (values: Omit<Term, 'id'>[]) => values.filter((term) => term.approved)
        .map(({ spelling, alias, reading }) => encode([spelling, alias, reading])).sort().join('\n');
      if (role === 'editor' && approved(current) !== approved(terms)) {
        throw new Problem(403, '承認済み用語の追加・変更は承認権限が必要です。');
      }
      this.exec('DELETE FROM terms WHERE project_id=?', project);
      for (const term of terms) this.exec('INSERT INTO terms VALUES (?,?,?,?,?,?)',
        current.find((old) => old.spelling === term.spelling && old.alias === term.alias)?.id || randomUUID(),
        project, term.spelling, term.alias, term.reading, term.approved ? 1 : 0);
      this.audit(project, actor, 'dictionary.update', project);
      return this.terms(project);
    });
  }
  setOrganizationTerms(project: string, actor: string, terms: Omit<Term, 'id'>[]) {
    return this.write(() => {
      this.access(project, actor, 'owner');
      validateTerms(terms);
      const current = this.organizationTerms();
      this.exec('DELETE FROM organization_terms');
      for (const term of terms) this.exec('INSERT INTO organization_terms VALUES (?,?,?,?,?)',
        current.find((old) => old.spelling === term.spelling && old.alias === term.alias)?.id || randomUUID(),
        term.spelling, term.alias, term.reading, term.approved ? 1 : 0);
      this.audit(project, actor, 'organization.dictionary.update', project);
      return this.organizationTerms();
    });
  }
  layout(asset: string): DocumentLayout {
    const newer = this.one('SELECT config FROM document_settings WHERE asset_id=?', asset);
    return newer ? decode(newer.config) : {
      title: this.one('SELECT title FROM layouts WHERE asset_id=?', asset)?.title || '', introduction: '', order: [],
    };
  }
  saveLayout(assetId: string, actor: string, layout: DocumentLayout) {
    return this.write(() => {
      const asset = this.assetFor(assetId, actor, 'editor');
      const ids = new Set(this.items(assetId).map((item) => item.id));
      if (layout.order.some((id) => !ids.has(id))) throw new Problem(400, 'この素材に属する知識を指定してください。');
      this.exec('INSERT INTO document_settings VALUES (?,?) ON CONFLICT(asset_id) DO UPDATE SET config=excluded.config',
        assetId, encode(layout));
      this.audit(asset.projectId, actor, 'document.layout', assetId);
    });
  }

  // -------------------------------------------------------------------------
  // 画面操作: シナリオの版・承認、検証結果、秘密情報の情報、検証を許す接続先
  // -------------------------------------------------------------------------

  private scenarioRevision(id: string): ScenarioRevision {
    const row = this.one('SELECT * FROM scenario_revisions WHERE id=?', id);
    if (!row) throw new Problem(404, '操作手順の版が見つかりません。');
    return toScenarioRevision(row);
  }
  scenario(id: string): ScenarioItem {
    const r = this.one('SELECT * FROM scenarios WHERE id=?', id);
    if (!r) throw new Problem(404, '操作手順が見つかりません。');
    return {
      id: r.id, assetId: r.asset_id, draftId: r.draft_id, publishedId: r.published_id,
      status: r.status, origin: r.origin, createdAt: r.created_at, draft: this.scenarioRevision(r.draft_id),
    };
  }
  scenarioFor(id: string, actor: string, role: Role = 'viewer'): { item: ScenarioItem; asset: Asset } {
    const item = this.scenario(id);
    return { item, asset: this.assetFor(item.assetId, actor, role) };
  }
  scenarios(assetId: string): ScenarioItem[] {
    return this.all('SELECT id FROM scenarios WHERE asset_id=? ORDER BY created_at DESC,rowid DESC', assetId).map((r) => this.scenario(r.id));
  }
  scenarioRevisions(id: string): ScenarioRevision[] {
    return this.all('SELECT * FROM scenario_revisions WHERE scenario_id=? ORDER BY created_at DESC,rowid DESC', id).map(toScenarioRevision);
  }
  /** 版を指定して取り出す。別の操作手順の版は404。 */
  scenarioRevisionOf(scenarioId: string, revisionId: string): ScenarioRevision {
    const revision = this.scenarioRevision(revisionId);
    if (revision.scenarioId !== scenarioId) throw new Problem(404, '操作手順の版が見つかりません。');
    return revision;
  }
  publicScenarios(assetId: string): { id: string; revision: ScenarioRevision }[] {
    return this.all('SELECT id,published_id FROM scenarios WHERE asset_id=? AND published_id IS NOT NULL ORDER BY created_at DESC,rowid DESC', assetId)
      .map((r) => ({ id: r.id, revision: this.scenarioRevision(r.published_id) }));
  }
  /** 承認済みの版だけを、下書きの位置に入れた一覧（editor未満向け）。 */
  publicScenarioItems(assetId: string): ScenarioItem[] {
    return this.all('SELECT * FROM scenarios WHERE asset_id=? AND published_id IS NOT NULL ORDER BY created_at DESC,rowid DESC', assetId)
      .map((r) => ({
        id: r.id, assetId: r.asset_id, draftId: r.published_id, publishedId: r.published_id, status: 'approved' as const,
        origin: r.origin, createdAt: r.created_at, draft: this.scenarioRevision(r.published_id),
      }));
  }
  private invalidateScenario(id: string) {
    this.exec("UPDATE scenarios SET status='needs_review',published_id=NULL WHERE id=?", id);
  }
  private checkScenarioLinks(assetId: string, transcriptId: string | null, body: ScenarioBody, status: 400 | 422) {
    const transcript = this.transcript(assetId, transcriptId);
    if (transcriptId && !transcript) throw new Problem(status, 'この素材の文字起こしの版を選択してください。');
    const segments = new Set(transcript?.segments.map((s) => s.id));
    const evidence = new Set(this.evidence(assetId).map((e) => e.id));
    if (body.steps.some((step) => step.segmentIds.some((id) => !segments.has(id)) ||
        [step.evidence.before, step.evidence.after].some((id) => id && !evidence.has(id)))) {
      throw new Problem(status, 'この素材の発話と根拠画像を選択してください。');
    }
  }
  private checkScenarioBody(body: ScenarioBody) {
    const ids = body.steps.map((step) => step.id);
    if (new Set(ids).size !== ids.length) throw new Problem(400, 'ステップの識別子が重複しています。');
    if (body.parameters.some((parameter) => parameter.kind === 'sensitive' && parameter.example !== undefined)) {
      throw new Problem(422, '機微な値のパラメータには例を保存できません。例を取り除いてください。');
    }
    const names = body.parameters.map((parameter) => parameter.name);
    if (new Set(names).size !== names.length) throw new Problem(400, 'パラメータの名前が重複しています。');
    const secretUse = (value: { text?: { kind: string } } | undefined) => value?.text?.kind === 'secret';
    if (body.steps.some((step) => step.expect.some(secretUse) || secretUse(step.when)
        || (step.url as { kind: string } | undefined)?.kind === 'secret')) {
      throw new Problem(422, '期待状態・実行条件・遷移先には秘密情報を使えません。');
    }
  }
  private saveScenarioItem(assetId: string, actor: string, input: ScenarioInput, item: ScenarioItem | null, origin: 'human' | 'generated') {
    this.checkScenarioLinks(assetId, input.transcriptId, input.body, 400);
    const id = item?.id || randomUUID();
    const revision = randomUUID();
    if (item) this.exec("UPDATE scenarios SET draft_id=?,status='draft',origin='human' WHERE id=?", revision, id);
    else this.exec("INSERT INTO scenarios(id,asset_id,draft_id,status,origin,created_at) VALUES (?,?,?,'draft',?,?)",
      id, assetId, revision, origin, now());
    this.exec('INSERT INTO scenario_revisions VALUES (?,?,?,?,?,?)', revision, id, input.transcriptId, encode(input.body), actor, now());
    return this.scenario(id);
  }
  /** 解析が作る下書き。同じ文字起こし・本体なら既存を返す。機微なパラメータの例は保存しない。 */
  addScenarioCandidate(assetId: string, transcriptId: string | null, body: ScenarioBody) {
    const safe: ScenarioBody = { ...body, parameters: body.parameters.map((parameter) => {
      const { example: _example, ...rest } = parameter;
      return parameter.kind === 'sensitive' ? rest : parameter;
    }) };
    const same = this.one(`SELECT s.id FROM scenarios s JOIN scenario_revisions r ON r.id=s.draft_id
      WHERE s.asset_id=? AND r.transcript_id IS ? AND r.body=? LIMIT 1`, assetId, transcriptId, encode(safe));
    if (same) return this.scenario(same.id);
    return this.saveScenarioItem(assetId, '解析', { base: null, transcriptId, body: safe }, null, 'generated');
  }
  saveScenario(assetId: string, actor: string, input: ScenarioInput, id?: string) {
    return this.write(() => {
      const asset = this.assetFor(assetId, actor, 'editor');
      const item = id ? this.scenario(id) : null;
      if (item && item.assetId !== assetId) throw new Problem(404, '操作手順が見つかりません。');
      if ((item?.draftId ?? null) !== input.base) throw new Problem(409, '操作手順が更新されています。差分を確認してください。');
      this.checkScenarioBody(input.body);
      const updated = this.saveScenarioItem(assetId, actor, input, item, 'human');
      this.audit(asset.projectId, actor, 'scenario.save', updated.id);
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), asset.projectId);
      return updated;
    });
  }
  deleteScenario(id: string, actor: string) {
    this.write(() => {
      const { item, asset } = this.scenarioFor(id, actor, 'editor');
      this.exec('DELETE FROM scenario_runs WHERE scenario_id=?', id);
      this.exec('DELETE FROM scenario_revisions WHERE scenario_id=?', id);
      this.exec('DELETE FROM scenarios WHERE id=?', id);
      this.audit(asset.projectId, actor, 'scenario.delete', item.id);
    });
  }
  /**
   * 承認する。lintやヴォールトの値の照合など、保管庫が要る検査は呼び出し側が行い、問題をextraで渡す。
   */
  approveScenario(id: string, actor: string, base: string, extra: readonly string[] = []) {
    return this.write(() => {
      const { item, asset } = this.scenarioFor(id, actor, 'reviewer');
      if (item.draftId !== base) throw new Problem(409, '承認対象が更新されています。');
      const draft = item.draft;
      this.checkScenarioLinks(asset.id, draft.transcriptId, draft.body, 422);
      const active = this.transcript(asset.id, asset.transcriptId);
      const cited = this.transcript(asset.id, draft.transcriptId);
      const segments = new Map(cited?.segments.map((s) => [s.id, s]) || []);
      const current = new Map(active?.segments.map((s) => [s.id, s]) || []);
      const body = draft.body;
      if (body.steps.some((step) => step.segmentIds.some((segment) => {
        const a = segments.get(segment);
        const b = current.get(segment);
        return !a || !b || a.text !== b.text || a.startUs !== b.startUs || a.endUs !== b.endUs;
      }))) throw new Problem(409, '採用済みの文字起こしから根拠を確認し直してください。');
      const problems: string[] = [];
      if (!body.origins.length) problems.push('操作を許す接続先を1件以上指定してください。');
      const unconfirmed = body.steps.filter((step) => step.source === '未確認').map((step) => step.id);
      if (unconfirmed.length) problems.push('未確認のステップがあります（' + unconfirmed.join('、') + '）。');
      const unsupported = body.steps.filter((step) => step.action !== 'human' && !step.evidence.before && !step.evidence.after
        && !step.segmentIds.length).map((step) => step.id);
      if (unsupported.length) problems.push('前後の画像または発話の根拠がないステップがあります（' + unsupported.join('、') + '）。');
      const registered = new Set(this.secretInfos(asset.projectId).map((secret) => secret.name));
      const missing = [...new Set([...body.secrets, ...body.parameters.filter((parameter) => parameter.kind === 'sensitive')
        .map((parameter) => parameter.name)])].filter((name) => !registered.has(name));
      if (missing.length) problems.push('プロジェクトに登録されていない秘密情報があります（' + missing.join('、') + '）。');
      problems.push(...extra);
      if (problems.length) throw new Problem(422, '承認できません。' + problems.join(' '));
      this.exec("UPDATE scenarios SET published_id=?,status='approved' WHERE id=?", base, id);
      this.audit(asset.projectId, actor, 'scenario.approve', base);
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), asset.projectId);
      return this.scenario(id);
    });
  }

  addScenarioRun(jobId: string, scenarioId: string, revisionId: string, results: StepRunResult[], questions: string[]): ScenarioRun {
    const id = randomUUID();
    this.exec('INSERT INTO scenario_runs VALUES (?,?,?,?,?,?,?)', id, jobId, scenarioId, revisionId, encode(results), encode(questions), now());
    return toScenarioRun(this.one('SELECT * FROM scenario_runs WHERE id=?', id)!);
  }
  scenarioRuns(scenarioId: string): ScenarioRun[] {
    return this.all('SELECT * FROM scenario_runs WHERE scenario_id=? ORDER BY created_at DESC,rowid DESC LIMIT 50', scenarioId).map(toScenarioRun);
  }

  /** 秘密情報の情報。値は持たない。 */
  secrets(project: string, actor: string): SecretInfo[] {
    this.access(project, actor, 'editor');
    return this.secretInfos(project);
  }
  secretInfos(project: string): SecretInfo[] {
    return this.all('SELECT * FROM secrets WHERE project_id=? ORDER BY name', project).map(toSecret);
  }
  private secretName(name: string) {
    if (!new RegExp(paramNamePattern).test(name)) throw new Problem(400, '秘密情報の名前は英大文字・数字・_ で、英大文字から始めてください。');
  }
  /** 値の登録・削除の前に、権限と登録の有無を確かめる。 */
  secretFor(project: string, actor: string, name: string): SecretInfo {
    this.access(project, actor, 'owner');
    this.secretName(name);
    const row = this.one('SELECT * FROM secrets WHERE project_id=? AND name=?', project, name);
    if (!row) throw new Problem(404, '先に秘密情報の方針を登録してください。');
    return toSecret(row);
  }
  putSecret(project: string, actor: string, name: string, input: SecretInfoInput): SecretInfo {
    return this.write(() => {
      this.access(project, actor, 'owner');
      this.secretName(name);
      this.exec(`INSERT INTO secrets(project_id,name,kind,description,origins,password_only) VALUES (?,?,?,?,?,?)
        ON CONFLICT(project_id,name) DO UPDATE SET kind=excluded.kind,description=excluded.description,
        origins=excluded.origins,password_only=excluded.password_only`,
      project, name, input.kind, input.description, encode([...new Set(input.origins)]), input.passwordOnly ? 1 : 0);
      this.audit(project, actor, 'secret.policy', name);
      return toSecret(this.one('SELECT * FROM secrets WHERE project_id=? AND name=?', project, name)!);
    });
  }
  markSecretSet(project: string, actor: string, name: string) {
    this.write(() => {
      this.secretFor(project, actor, name);
      this.exec('UPDATE secrets SET set_at=?,set_by=? WHERE project_id=? AND name=?', now(), actor, project, name);
      this.audit(project, actor, 'secret.set', name);
    });
  }
  deleteSecret(project: string, actor: string, name: string) {
    this.write(() => {
      this.secretFor(project, actor, name);
      this.exec('DELETE FROM secrets WHERE project_id=? AND name=?', project, name);
      this.audit(project, actor, 'secret.delete', name);
    });
  }

  verifyOrigins(project: string, actor: string): string[] {
    this.access(project, actor, 'editor');
    return this.verifyOriginList(project);
  }
  verifyOriginList(project: string): string[] {
    return this.all('SELECT origin FROM verify_origins WHERE project_id=? ORDER BY origin', project).map((row) => row.origin);
  }
  setVerifyOrigins(project: string, actor: string, origins: string[]): string[] {
    return this.write(() => {
      this.access(project, actor, 'owner');
      const normalized = [...new Set(origins.map((origin) => {
        const value = originOf(origin);
        if (!value) throw new Problem(400, '接続先は http(s)://ホスト[:ポート] の形式で指定してください。');
        return value;
      }))];
      this.exec('DELETE FROM verify_origins WHERE project_id=?', project);
      for (const origin of normalized) this.exec('INSERT INTO verify_origins VALUES (?,?)', project, origin);
      this.audit(project, actor, 'verify-origins.update', project);
      return this.verifyOriginList(project);
    });
  }
  /** 検証で操作してよい接続先: プロジェクトの許可とシナリオのoriginsの積集合。 */
  allowedVerifyOrigins(project: string, body: Pick<ScenarioBody, 'origins'>): string[] {
    const allowed = new Set(this.verifyOriginList(project));
    return [...new Set(body.origins.flatMap((origin) => { const value = originOf(origin); return value && allowed.has(value) ? [value] : []; }))];
  }

  // -------------------------------------------------------------------------
  // 会議の参加者、話者ラベルの対応、人物の考察
  // -------------------------------------------------------------------------

  participants(project: string): Participant[] {
    return this.all('SELECT * FROM participants WHERE project_id=? ORDER BY name_key', project).map(toParticipant);
  }
  participant(id: string): Participant {
    const row = this.one('SELECT * FROM participants WHERE id=?', id);
    if (!row) throw new Problem(404, '参加者が見つかりません。');
    return toParticipant(row);
  }
  participantFor(id: string, actor: string, role: Role = 'editor'): Participant {
    const person = this.participant(id);
    this.access(person.projectId, actor, role);
    return person;
  }
  private findOrCreateParticipant(project: string, actor: string, name: string, note = ''): Participant {
    const key = nameKey(name);
    if (!key) throw new Problem(400, '参加者の名前を入力してください。');
    const found = this.one('SELECT * FROM participants WHERE project_id=? AND name_key=?', project, key);
    if (found) return toParticipant(found);
    const id = randomUUID();
    this.exec('INSERT INTO participants(id,project_id,name,name_key,note,updated_at) VALUES (?,?,?,?,?,?)',
      id, project, name.trim().slice(0, 100), key, note, now());
    this.audit(project, actor, 'participant.create', id);
    return this.participant(id);
  }
  createParticipant(project: string, actor: string, input: ParticipantInput): Participant {
    return this.write(() => {
      this.access(project, actor, 'editor');
      if (this.one('SELECT 1 FROM participants WHERE project_id=? AND name_key=?', project, nameKey(input.name))) {
        throw new Problem(409, '同じ名前の参加者が登録されています。');
      }
      return this.findOrCreateParticipant(project, actor, input.name, input.note?.trim() || '');
    });
  }
  updateParticipant(id: string, actor: string, input: ParticipantInput): Participant {
    return this.write(() => {
      const person = this.participantFor(id, actor, 'editor');
      const key = nameKey(input.name);
      if (!key) throw new Problem(400, '参加者の名前を入力してください。');
      if (this.one('SELECT 1 FROM participants WHERE project_id=? AND name_key=? AND id<>?', person.projectId, key, id)) {
        throw new Problem(409, '同じ名前の参加者が登録されています。');
      }
      this.exec('UPDATE participants SET name=?,name_key=?,note=?,updated_at=? WHERE id=?',
        input.name.trim(), key, input.note?.trim() ?? person.note, now(), id);
      this.audit(person.projectId, actor, 'participant.update', id);
      return this.participant(id);
    });
  }
  setConsent(id: string, actor: string, consent: boolean, note: string): Participant {
    return this.write(() => {
      const person = this.participantFor(id, actor, 'reviewer');
      this.exec('UPDATE participants SET consent=?,consent_note=?,consent_actor=?,consent_at=?,updated_at=? WHERE id=?',
        consent ? 1 : 0, note.trim(), actor, now(), now(), id);
      this.audit(person.projectId, actor, consent ? 'participant.consent' : 'participant.withdraw', id);
      return this.participant(id);
    });
  }
  deleteParticipant(id: string, actor: string) {
    this.write(() => {
      const person = this.participantFor(id, actor, 'owner');
      this.invalidatePresentationsWhere(person.projectId, (revision) => this.usesParticipant(revision, id));
      this.exec('DELETE FROM speaker_links WHERE participant_id=?', id);
      this.exec('DELETE FROM participant_profiles WHERE participant_id=?', id);
      this.exec('DELETE FROM participants WHERE id=?', id);
      this.audit(person.projectId, actor, 'participant.delete', id);
    });
  }

  /** 素材ごとの採用中の文字起こしと話者対応。文字起こしのない素材も含める。 */
  meetings(project: string): Meeting[] {
    return this.all('SELECT id FROM assets WHERE project_id=? AND deleted_at IS NULL ORDER BY created_at', project)
      .map((row) => this.meeting(row.id));
  }
  meeting(assetId: string): Meeting {
    const asset = this.asset(assetId);
    const row = asset.transcriptId ? this.one('SELECT provider,segments FROM transcripts WHERE id=? AND asset_id=?', asset.transcriptId, asset.id) : undefined;
    const transcript = row ? { id: asset.transcriptId!, provider: row.provider as string, segments: decode<Segment[]>(row.segments) } : null;
    const links = Object.fromEntries(this.all('SELECT label,participant_id FROM speaker_links WHERE asset_id=?', asset.id)
      .map((row) => [row.label, row.participant_id]));
    return { assetId: asset.id, name: asset.name, createdAt: asset.createdAt, transcriptId: transcript?.id ?? null,
      provider: transcript?.provider ?? '', segments: transcript?.segments ?? [], links };
  }
  linkSpeaker(assetId: string, actor: string, label: string, participantId: string | null) {
    return this.write(() => {
      const asset = this.assetFor(assetId, actor, 'editor');
      const labels = new Set((this.transcript(asset.id, asset.transcriptId)?.segments || []).flatMap((s) => s.speaker?.trim() ? [s.speaker.trim()] : []));
      if (!labels.has(label)) throw new Problem(400, '採用中の文字起こしにこの話者はいません。');
      const previous: string | undefined = this.one('SELECT participant_id FROM speaker_links WHERE asset_id=? AND label=?', asset.id, label)?.participant_id;
      if (previous === (participantId ?? undefined)) return this.meeting(asset.id);
      if (participantId === null) this.exec('DELETE FROM speaker_links WHERE asset_id=? AND label=?', asset.id, label);
      else {
        const target = this.participant(participantId);
        if (target.projectId !== asset.projectId) throw new Problem(400, '同じプロジェクトの参加者を選んでください。');
        // 同意済みの人物の学習データに発言を加える操作は、同意を記録できる権限に限る。
        if (target.consent) this.access(asset.projectId, actor, 'reviewer');
        this.exec(`INSERT INTO speaker_links VALUES (?,?,?) ON CONFLICT(asset_id,label) DO UPDATE SET participant_id=excluded.participant_id`,
          asset.id, label, participantId);
      }
      // 発言の帰属が変わった人物の、この素材に基づく考察は失効させる。
      this.removeProfilesFrom(asset.id, [previous, participantId].filter((id): id is string => !!id));
      // 原音の語りの話者（声の配布同意の対象）が変わる。
      this.invalidatePresentationsWhere(asset.projectId, (revision) => this.usesOriginalVoice(revision, asset.id));
      this.audit(asset.projectId, actor, 'speaker.link', asset.id);
      return this.meeting(asset.id);
    });
  }
  linkSpeakerByName(assetId: string, actor: string, label: string, name: string) {
    return this.write(() => {
      const asset = this.assetFor(assetId, actor, 'editor');
      return this.linkSpeaker(assetId, actor, label, this.findOrCreateParticipant(asset.projectId, actor, name).id);
    });
  }
  /**
   * 人名の話者ラベルを同じ名前の参加者に対応付ける。なければ登録する（学習利用の同意は未記録）。
   * 同名の別人を同意済みの人物に混ぜないよう、同意済みの参加者には自動で対応付けない。
   */
  private autoLink(asset: Asset, actor: string, labels: string[]) {
    for (const label of new Set(labels.map((value) => value.trim()))) {
      if (!label || genericSpeaker(label)) continue;
      const found = this.one('SELECT consent FROM participants WHERE project_id=? AND name_key=?', asset.projectId, nameKey(label));
      if (found?.consent) continue;
      const person = this.findOrCreateParticipant(asset.projectId, actor, label);
      this.exec('INSERT OR IGNORE INTO speaker_links VALUES (?,?,?)', asset.id, label.trim(), person.id);
    }
  }
  /** 録画・録音に、Teams等の文字起こしを話者付きの版として追加し採用する。 */
  importTranscript(assetId: string, actor: string, parsed: ParsedTranscript, base: string | null) {
    return this.write(() => {
      const asset = this.assetFor(assetId, actor, 'editor');
      if (!parsed.timed && asset.info.format !== 'transcript') {
        throw new Problem(422, '時刻のない文字起こしは録画・録音と対応付けられません。時刻付きのVTTかDOCXを選んでください。');
      }
      const durationUs = asset.info.durationUs;
      const segments = parsed.segments.filter((s) => s.startUs < durationUs)
        .map((s) => ({ ...s, endUs: Math.min(s.endUs, durationUs) })).filter((s) => s.endUs > s.startUs);
      if (!segments.length) throw new Problem(422, '文字起こしの時刻が素材の長さの範囲にありません。');
      const id = this.addTranscript(asset.id, segments, parsed.provider, parsed.timeSource, asset.transcriptId, false);
      this.adoptTranscript(asset.id, actor, id, base);
      this.autoLink(asset, actor, segments.flatMap((s) => s.speaker ? [s.speaker] : []));
      this.audit(asset.projectId, actor, 'transcript.import', id);
      return { transcriptId: id, segments: segments.length, dropped: parsed.segments.length - segments.length };
    });
  }
  /** 録画のない会議の文字起こしを素材として登録し、知識候補の工程を待機させる。 */
  registerTranscriptAsset(project: string, actor: string, id: string,
    input: { name: string; path: string; size: number; sha256: string }, parsed: ParsedTranscript) {
    return this.write(() => {
      this.access(project, actor, 'editor');
      const durationUs = Math.max(1, ...parsed.segments.map((s) => s.endUs));
      const info: MediaInfo = { originUs: 0, durationUs, format: 'transcript', video: null, audio: null };
      this.exec('INSERT INTO assets(id,project_id,name,path,size,sha256,info,created_at) VALUES (?,?,?,?,?,?,?,?)',
        id, project, input.name, input.path, input.size, input.sha256, encode(info), now());
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), project);
      const asset = this.asset(id);
      this.addTranscript(id, parsed.segments, parsed.provider, parsed.timeSource, null);
      this.autoLink(asset, actor, parsed.speakers);
      this.audit(project, actor, 'asset.import', id);
      return { asset: this.asset(id), job: this.enqueue(id, 'Fast', 'knowledge', null) };
    });
  }

  profiles(participantId: string): ProfileRevision[] {
    return this.all('SELECT * FROM participant_profiles WHERE participant_id=? ORDER BY created_at DESC, rowid DESC', participantId)
      .map(toProfile);
  }
  profile(id: string): ProfileRevision | null {
    const row = this.one('SELECT * FROM participant_profiles WHERE id=?', id);
    return row ? toProfile(row) : null;
  }
  addProfile(participantId: string, actor: string, base: string | null, body: ProfileBody,
    origin: ProfileRevision['origin'], provider: string, sources: string[]): ProfileRevision {
    return this.write(() => {
      const person = this.participantFor(participantId, actor, 'editor');
      if (person.profileId !== base) throw new Problem(409, '考察が更新されています。最新の版を確認してください。');
      const known = new Set(this.all('SELECT id FROM assets WHERE project_id=? AND deleted_at IS NULL', person.projectId).map((row) => row.id));
      const cited = [...new Set([...sources, ...body.findings.flatMap((f) => f.refs.map((ref) => ref.assetId))])];
      if (cited.some((id) => !known.has(id))) throw new Problem(400, 'このプロジェクトの素材の発言を出典にしてください。');
      // 人による編集の版は、元の版の生成に使った素材も出典として引き継ぐ（素材の削除時に一緒に削除するため）。
      if (origin === 'human' && base) for (const id of this.profile(base)?.sources ?? []) if (!cited.includes(id)) cited.push(id);
      const id = randomUUID();
      this.exec('INSERT INTO participant_profiles VALUES (?,?,?,?,?,?,?,?)',
        id, participantId, encode(body), origin, provider, actor, encode(cited), now());
      this.exec('UPDATE participants SET profile_id=?,updated_at=? WHERE id=?', id, now(), participantId);
      this.audit(person.projectId, actor, 'profile.' + (origin === 'generated' ? 'generate' : 'edit'), id);
      return this.profile(id)!;
    });
  }
  approveProfile(participantId: string, actor: string, profileId: string): Participant {
    return this.write(() => {
      const person = this.participantFor(participantId, actor, 'reviewer');
      if (person.profileId !== profileId) throw new Problem(409, '考察が更新されています。最新の版を確認してください。');
      this.exec('UPDATE participants SET approved_profile_id=?,updated_at=? WHERE id=?', profileId, now(), participantId);
      this.audit(person.projectId, actor, 'profile.approve', profileId);
      return this.participant(participantId);
    });
  }
  recordExport(project: string, actor: string, action: string, entity: string) {
    this.audit(project, actor, action, entity);
  }

  // -------------------------------------------------------------------------
  // 解説動画: 構成の版・承認、人の確認記録、描画ジョブ、配布同意、失効の連鎖
  // -------------------------------------------------------------------------

  private presentationRevision(id: string): PresentationRevision {
    const row = this.one('SELECT * FROM presentation_revisions WHERE id=?', id);
    if (!row) throw new Problem(404, '解説動画の版が見つかりません。');
    return toPresentationRevision(row);
  }
  presentation(id: string): PresentationItem {
    const r = this.one('SELECT * FROM presentations WHERE id=?', id);
    if (!r) throw new Problem(404, '解説動画が見つかりません。');
    return {
      id: r.id, projectId: r.project_id, draftId: r.draft_id, publishedId: r.published_id, status: r.status,
      origin: r.origin, createdAt: r.created_at, draft: this.presentationRevision(r.draft_id),
    };
  }
  presentationFor(id: string, actor: string, role: Role = 'viewer'): PresentationItem {
    const item = this.presentation(id);
    const granted = this.access(item.projectId, actor, role);
    // 編集権限のない利用者には承認済みの版だけを見せる。
    if (roles.indexOf(granted) < roles.indexOf('editor')) {
      if (!item.publishedId) throw new Problem(404, '解説動画が見つかりません。');
      return { ...item, draftId: item.publishedId, status: 'approved', draft: this.presentationRevision(item.publishedId) };
    }
    return item;
  }
  presentations(project: string, actor: string): PresentationItem[] {
    const role = this.access(project, actor, 'viewer');
    const viewer = roles.indexOf(role) < roles.indexOf('editor');
    return this.all('SELECT id FROM presentations WHERE project_id=? ORDER BY created_at DESC,rowid DESC', project)
      .map((r) => this.presentation(r.id))
      .filter((item) => !viewer || item.publishedId)
      .map((item) => viewer ? { ...item, draftId: item.publishedId!, status: 'approved' as const,
        draft: this.presentationRevision(item.publishedId!) } : item);
  }
  presentationRevisions(id: string, limit = 50): PresentationRevision[] {
    return this.all('SELECT * FROM presentation_revisions WHERE presentation_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?', id, limit)
      .map(toPresentationRevision);
  }
  /** 版を指定して取り出す。別の解説動画の版は404。 */
  presentationRevisionOf(presentationId: string, revisionId: string): PresentationRevision {
    const revision = this.presentationRevision(revisionId);
    if (revision.presentationId !== presentationId) throw new Problem(404, '解説動画の版が見つかりません。');
    return revision;
  }
  /** 下書きの生成に使う、プロジェクト内の承認済みの知識。未承認・別プロジェクトの知識は422。 */
  publishedKnowledge(project: string, itemIds: readonly string[]): { item: KnowledgeItem; revision: KnowledgeRevision }[] {
    return itemIds.map((id) => {
      const item = this.item(id);
      const asset = this.asset(item.assetId);
      if (asset.projectId !== project || asset.deleted) throw new Problem(404, '知識が見つかりません。');
      if (!item.publishedId) throw new Problem(422, '解説動画には承認済みの知識だけを使えます（' + item.draft.body.title + '）。');
      return { item, revision: this.revision(item.publishedId) };
    });
  }
  /** 本文が参照する知識の版と素材を計算し、参照先がプロジェクト内にあるかを検査する。 */
  private presentationSources(project: string, body: PresentationBody, previous: PresentationSources | null): PresentationSources {
    const scenes = body.chapters.flatMap((chapter) => chapter.scenes);
    const ids = [...body.chapters.map((chapter) => chapter.id), ...scenes.flatMap((scene) => [
      scene.id, ...scene.overlays.map((overlay) => overlay.id), ...scene.captions.map((caption) => caption.id),
    ])];
    if (new Set(ids).size !== ids.length) throw new Problem(400, '章・場面・注釈・字幕の識別子が重複しています。');
    const assets = new Set<string>();
    const useAsset = (assetId: string) => {
      const asset = this.one('SELECT project_id,deleted_at FROM assets WHERE id=?', assetId);
      if (!asset || asset.project_id !== project || asset.deleted_at) throw new Problem(400, '同じプロジェクトの素材を選んでください。');
      assets.add(assetId);
    };
    const useEvidence = (id: string) => {
      const row = this.one('SELECT asset_id FROM evidence WHERE id=?', id);
      if (!row) throw new Problem(400, '根拠メディアが見つかりません（' + id + '）。');
      useAsset(row.asset_id);
    };
    const pinned = new Map(previous?.items.map((entry) => [entry.itemId, entry]) || []);
    const items = new Map<string, PresentationSources['items'][number]>();
    for (const scene of scenes) {
      if (scene.visual.kind === 'clip' || scene.visual.kind === 'still') useEvidence(scene.visual.evidenceId);
      if (scene.narration?.kind === 'original') useAsset(scene.narration.assetId);
      if (scene.pip) {
        useEvidence(scene.pip.evidenceId);
        const person = this.one('SELECT project_id FROM participants WHERE id=?', scene.pip.participantId);
        if (!person || person.project_id !== project) throw new Problem(400, '同じプロジェクトの参加者を選んでください。');
      }
      const itemId = scene.source.itemId;
      if (!itemId || items.has(itemId)) continue;
      const kept = pinned.get(itemId);
      if (kept) { items.set(itemId, kept); continue; }
      const item = this.one('SELECT i.asset_id,i.published_id,a.project_id FROM items i JOIN assets a ON a.id=i.asset_id WHERE i.id=?', itemId);
      if (!item || item.project_id !== project) throw new Problem(400, '同じプロジェクトの知識を選んでください。');
      if (!item.published_id) throw new Problem(422, '解説動画の出典には承認済みの知識だけを使えます。');
      items.set(itemId, { assetId: item.asset_id, itemId, revisionId: item.published_id });
      assets.add(item.asset_id);
    }
    if (body.settings.bgm) useAsset(body.settings.bgm.assetId);
    return { items: [...items.values()], assets: [...assets] };
  }
  private insertPresentationRevision(presentationId: string, actor: string, body: PresentationBody,
    sources: PresentationSources, checks: PresentationCheck[]) {
    const id = randomUUID();
    this.exec('INSERT INTO presentation_revisions VALUES (?,?,?,?,?,?,?)', id, presentationId, encode(body), encode(sources),
      encode(checks), actor, now());
    return id;
  }
  createPresentation(project: string, actor: string, body: PresentationBody, origin: 'generated' | 'human' = 'generated') {
    return this.write(() => {
      this.access(project, actor, 'editor');
      const sources = this.presentationSources(project, body, null);
      const id = randomUUID();
      const revision = randomUUID();
      this.exec("INSERT INTO presentations(id,project_id,draft_id,status,origin,created_at) VALUES (?,?,?,'draft',?,?)",
        id, project, revision, origin, now());
      this.exec('INSERT INTO presentation_revisions VALUES (?,?,?,?,?,?,?)', revision, id, encode(body), encode(sources), '[]', actor, now());
      this.audit(project, actor, 'presentation.create', id);
      return this.presentation(id);
    });
  }
  /** 新しい版を保存する。内容の変わらない場面の確認記録は引き継ぐ。 */
  /** repin: 出典の知識を現在の公開版に固定し直す（下書きの再生成）。 */
  savePresentation(id: string, actor: string, base: string, body: PresentationBody, options: { repin?: boolean } = {}) {
    return this.write(() => {
      const item = this.presentationFor(id, actor, 'editor');
      if (item.draftId !== base) throw new Problem(409, '解説動画が更新されています。差分を確認してください。');
      const previous = item.draft;
      const sources = this.presentationSources(item.projectId, body, options.repin ? null : previous.sources);
      const before = new Map(previous.body.chapters.flatMap((chapter) => chapter.scenes).map((scene) => [scene.id, encode(scene)]));
      const after = new Map(body.chapters.flatMap((chapter) => chapter.scenes).map((scene) => [scene.id, encode(scene)]));
      const checks = previous.checks.filter((check) => after.has(check.sceneId) && after.get(check.sceneId) === before.get(check.sceneId));
      const revision = this.insertPresentationRevision(id, actor, body, sources, checks);
      this.exec("UPDATE presentations SET draft_id=?,status=CASE WHEN published_id=? THEN 'approved' ELSE 'draft' END WHERE id=?",
        revision, revision, id);
      this.audit(item.projectId, actor, 'presentation.save', revision);
      return this.presentation(id);
    });
  }
  /** 人の確認（人物の映り込み・マスク）を記録した版を作る。 */
  recordPresentationCheck(id: string, actor: string, base: string, sceneId: string, kind: CheckKind) {
    return this.write(() => {
      const item = this.presentationFor(id, actor, 'reviewer');
      if (item.draftId !== base) throw new Problem(409, '解説動画が更新されています。差分を確認してください。');
      const draft = item.draft;
      if (!draft.body.chapters.some((chapter) => chapter.scenes.some((scene) => scene.id === sceneId))) {
        throw new Problem(404, '場面が見つかりません。');
      }
      const checks = [...draft.checks.filter((check) => !(check.sceneId === sceneId && check.kind === kind)),
        { sceneId, kind, actor, at: now() }];
      const revision = this.insertPresentationRevision(id, actor, draft.body, draft.sources, checks);
      this.exec("UPDATE presentations SET draft_id=?,status='draft' WHERE id=?", revision, id);
      this.audit(item.projectId, actor, 'presentation.check', revision);
      return this.presentation(id);
    });
  }
  /** 承認する。公開の条件（evaluateGate）は呼び出し側が検査し、問題をproblemsで渡す。 */
  approvePresentation(id: string, actor: string, base: string, problems: readonly string[] = []) {
    return this.write(() => {
      const item = this.presentationFor(id, actor, 'reviewer');
      if (item.draftId !== base) throw new Problem(409, '承認対象が更新されています。');
      for (const source of item.draft.sources.items) {
        if (this.one('SELECT published_id FROM items WHERE id=?', source.itemId)?.published_id !== source.revisionId) {
          problems = [...problems, '出典の知識が更新されているか、要再確認です。下書きを作り直してください。'];
          break;
        }
      }
      if (problems.length) throw new Problem(422, '承認できません。' + problems.join(' '));
      this.exec("UPDATE presentations SET published_id=?,status='approved' WHERE id=?", base, id);
      this.purgeRenders(id, (render) => render.audience === 'approved' && render.revision_id !== base);
      this.audit(item.projectId, actor, 'presentation.approve', base);
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), item.projectId);
      return this.presentation(id);
    });
  }
  deletePresentation(id: string, actor: string) {
    this.write(() => {
      const item = this.presentationFor(id, actor, 'editor');
      this.purgeRenders(id, () => true);
      this.exec('DELETE FROM presentation_revisions WHERE presentation_id=?', id);
      this.exec('DELETE FROM presentations WHERE id=?', id);
      this.audit(item.projectId, actor, 'presentation.delete', id);
    });
  }
  /**
   * 公開の条件の検査に要る事実のうち、Storeから分かるもの。
   * 秘密情報・OCR・lintは呼び出し側が加えて GateInput にする。
   */
  presentationFacts(revision: PresentationRevision) {
    const item = this.presentation(revision.presentationId);
    const scenes = revision.body.chapters.flatMap((chapter) => chapter.scenes);
    const publishedItems = new Map<string, string | null>();
    for (const source of revision.sources.items) {
      publishedItems.set(source.itemId, this.one('SELECT published_id FROM items WHERE id=?', source.itemId)?.published_id ?? null);
    }
    const segmentSpeakers = new Map<string, string | null>();
    for (const scene of scenes) {
      if (scene.narration?.kind !== 'original') continue;
      const asset = this.asset(scene.narration.assetId);
      const segments = new Map(this.transcript(asset.id, asset.transcriptId)?.segments.map((s) => [s.id, s]) || []);
      for (const segmentId of scene.narration.segmentIds) {
        const label = segments.get(segmentId)?.speaker?.trim();
        const link = label ? this.one('SELECT participant_id FROM speaker_links WHERE asset_id=? AND label=?', asset.id, label) : undefined;
        segmentSpeakers.set(asset.id + ':' + segmentId, link?.participant_id ?? null);
      }
    }
    const consent = new Map<string, { face: boolean; voice: boolean }>();
    for (const person of this.participants(item.projectId)) consent.set(person.id, { face: person.publishFace, voice: person.publishVoice });
    const evidenceKinds = new Map<string, 'image' | 'video' | 'audio'>();
    for (const scene of scenes) {
      for (const id of [scene.visual.kind === 'clip' || scene.visual.kind === 'still' ? scene.visual.evidenceId : null, scene.pip?.evidenceId]) {
        if (!id || evidenceKinds.has(id)) continue;
        const row = this.one('SELECT info FROM evidence WHERE id=?', id);
        if (row) evidenceKinds.set(id, decode<Evidence>(row.info).kind);
      }
    }
    const usesScreenCapture = revision.sources.assets.some((id) => this.one('SELECT capture FROM assets WHERE id=?', id)?.capture === 'screen');
    return { approved: item.publishedId === revision.id, publishedItems, segmentSpeakers, consent, evidenceKinds, usesScreenCapture };
  }
  private invalidatePresentation(id: string) {
    this.exec("UPDATE presentations SET status='needs_review',published_id=NULL WHERE id=? AND published_id IS NOT NULL", id);
    this.purgeRenders(id, (render) => render.audience === 'approved');
  }
  /** 公開中の版が条件に当たる解説動画を要再確認にする。 */
  private invalidatePresentationsWhere(project: string | null, predicate: (revision: PresentationRevision) => boolean) {
    const rows = project === null
      ? this.all('SELECT id,published_id FROM presentations WHERE published_id IS NOT NULL')
      : this.all('SELECT id,published_id FROM presentations WHERE project_id=? AND published_id IS NOT NULL', project);
    for (const row of rows) if (predicate(this.presentationRevision(row.published_id))) this.invalidatePresentation(row.id);
  }
  private projectOfAsset(assetId: string): string {
    return this.one('SELECT project_id FROM assets WHERE id=?', assetId)?.project_id;
  }
  /** 描画の成果物を削除待ちにして、行を消す。成果物のディレクトリはWorkerが消す。 */
  private purgeRenders(presentationId: string, predicate: (render: Row) => boolean) {
    for (const render of this.all('SELECT id,audience,revision_id,state FROM renders WHERE presentation_id=?', presentationId)) {
      if (!predicate(render)) continue;
      this.exec('INSERT OR IGNORE INTO render_purge VALUES (?)', render.id);
      this.exec('DELETE FROM renders WHERE id=?', render.id);
    }
  }
  /** 素材の削除: その素材を参照する版を消す。版が残らない解説動画は消す。 */
  private removePresentationsFrom(assetId: string) {
    const affected = this.all(`SELECT DISTINCT r.presentation_id FROM presentation_revisions r
      WHERE EXISTS (SELECT 1 FROM json_each(r.sources,'$.assets') WHERE value=?)`, assetId).map((row) => row.presentation_id as string);
    for (const id of affected) {
      const doomed = this.all(`SELECT r.id FROM presentation_revisions r WHERE r.presentation_id=?
        AND EXISTS (SELECT 1 FROM json_each(r.sources,'$.assets') WHERE value=?)`, id, assetId).map((row) => row.id as string);
      this.purgeRenders(id, (render) => doomed.includes(render.revision_id));
      for (const revision of doomed) this.exec('DELETE FROM presentation_revisions WHERE id=?', revision);
      const latest = this.one('SELECT id FROM presentation_revisions WHERE presentation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1', id);
      if (!latest) {
        this.purgeRenders(id, () => true);
        this.exec('DELETE FROM presentations WHERE id=?', id);
        continue;
      }
      const row = this.one('SELECT draft_id,published_id FROM presentations WHERE id=?', id)!;
      if (doomed.includes(row.published_id)) {
        this.exec("UPDATE presentations SET published_id=NULL,status='needs_review' WHERE id=?", id);
        this.purgeRenders(id, (render) => render.audience === 'approved');
      }
      if (doomed.includes(row.draft_id)) {
        this.exec("UPDATE presentations SET draft_id=?,status=CASE WHEN published_id IS NULL THEN 'needs_review' ELSE status END WHERE id=?", latest.id, id);
      }
    }
  }
  private usesEvidence(revision: PresentationRevision, evidenceId: string) {
    return revision.body.chapters.some((chapter) => chapter.scenes.some((scene) =>
      ((scene.visual.kind === 'clip' || scene.visual.kind === 'still') && scene.visual.evidenceId === evidenceId)
      || scene.pip?.evidenceId === evidenceId));
  }
  private usesOriginalVoice(revision: PresentationRevision, assetId: string) {
    return revision.body.chapters.some((chapter) => chapter.scenes.some((scene) =>
      scene.narration?.kind === 'original' && scene.narration.assetId === assetId));
  }
  private usesParticipant(revision: PresentationRevision, participantId: string) {
    return this.usesParticipantFace(revision, participantId) || this.usesParticipantVoice(revision, participantId);
  }
  private usesParticipantFace(revision: PresentationRevision, participantId: string) {
    return revision.body.chapters.some((chapter) => chapter.scenes.some((scene) => scene.pip?.participantId === participantId));
  }
  private usesParticipantVoice(revision: PresentationRevision, participantId: string) {
    const voiced = new Set(revision.body.chapters.flatMap((chapter) => chapter.scenes)
      .flatMap((scene) => scene.narration?.kind === 'original' ? [scene.narration.assetId] : []));
    return [...voiced].some((assetId) => !!this.one('SELECT 1 FROM speaker_links WHERE asset_id=? AND participant_id=?', assetId, participantId));
  }

  setPublishConsent(id: string, actor: string, input: PublishConsentInput): Participant {
    return this.write(() => {
      const person = this.participantFor(id, actor, 'reviewer');
      const faceRevoked = person.publishFace && !input.face;
      const voiceRevoked = person.publishVoice && !input.voice;
      if (faceRevoked || voiceRevoked) {
        this.invalidatePresentationsWhere(person.projectId, (revision) =>
          (faceRevoked && this.usesParticipantFace(revision, id)) || (voiceRevoked && this.usesParticipantVoice(revision, id)));
      }
      this.exec('UPDATE participants SET publish_face=?,publish_voice=?,publish_note=?,publish_actor=?,publish_at=?,updated_at=? WHERE id=?',
        input.face ? 1 : 0, input.voice ? 1 : 0, input.note.trim(), actor, now(), now(), id);
      this.audit(person.projectId, actor, input.face || input.voice ? 'participant.publish' : 'participant.unpublish', id);
      return this.participant(id);
    });
  }

  render(id: string): RenderJob {
    const row = this.one('SELECT * FROM renders WHERE id=?', id);
    if (!row) throw new Problem(404, '描画ジョブが見つかりません。');
    return toRender(row);
  }
  /** 描画ジョブと解説動画。公開用の成果物は閲覧者も、レビュー用は編集者以上が参照できる。 */
  renderFor(id: string, actor: string, role: Role = 'viewer'): { render: RenderJob; item: PresentationItem } {
    const render = this.render(id);
    const item = this.presentation(render.presentationId);
    const granted = this.access(item.projectId, actor, role);
    const viewer = roles.indexOf(granted) < roles.indexOf('editor');
    if (viewer && (render.audience === 'review' || render.state !== 'succeeded')) throw new Problem(404, '描画ジョブが見つかりません。');
    return { render: viewer ? forViewer(render) : render, item };
  }
  renders(presentationId: string, actor: string, limit = 20): RenderJob[] {
    const item = this.presentation(presentationId);
    const role = this.access(item.projectId, actor, 'viewer');
    const viewer = roles.indexOf(role) < roles.indexOf('editor');
    return this.all('SELECT * FROM renders WHERE presentation_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?', presentationId, limit)
      .map(toRender).filter((render) => !viewer || (render.audience === 'approved' && render.state === 'succeeded'))
      .map((render) => viewer ? forViewer(render) : render);
  }
  /** 公開中（承認済み）の解説動画の版。秘密情報の登録後の再検査に使う。 */
  publishedPresentationRevisions(projectId: string): PresentationRevision[] {
    return this.all('SELECT published_id FROM presentations WHERE project_id=? AND published_id IS NOT NULL', projectId)
      .map((row) => this.presentationRevision(String(row.published_id)));
  }
  /** 指定した版を公開している解説動画を要再確認にし、公開用の動画を消す。 */
  invalidatePresentationRevisions(projectId: string, revisionIds: readonly string[]) {
    if (!revisionIds.length) return;
    const ids = new Set(revisionIds);
    this.write(() => this.invalidatePresentationsWhere(projectId, (revision) => ids.has(revision.id)));
  }
  /** 失敗・キャンセルで確定した描画（成果物ディレクトリの掃除に使う）。 */
  settledRenderIds(): string[] {
    return this.all("SELECT id FROM renders WHERE state IN ('failed','cancelled')").map((row) => String(row.id));
  }
  enqueueRender(presentationId: string, actor: string, input: RenderInput): RenderJob {
    return this.write(() => {
      const item = this.presentationFor(presentationId, actor, input.audience === 'approved' ? 'reviewer' : 'editor');
      let revisionId: string;
      if (input.audience === 'approved') {
        if (!item.publishedId) throw new Problem(422, '公開用の描画には承認済みの版が必要です。');
        if (input.revisionId && input.revisionId !== item.publishedId) throw new Problem(422, '公開用に描画できるのは承認済みの版だけです。');
        revisionId = item.publishedId;
      } else {
        revisionId = input.revisionId ? this.presentationRevisionOf(presentationId, input.revisionId).id : item.draftId;
      }
      const quality = input.quality || (input.audience === 'approved' ? 'standard' : 'draft');
      const active = this.one(`SELECT * FROM renders WHERE presentation_id=? AND revision_id=? AND audience=? AND quality=?
        AND state IN ('queued','running')`, presentationId, revisionId, input.audience, quality);
      if (active) return toRender(active);
      const id = randomUUID();
      this.exec(`INSERT INTO renders(id,presentation_id,revision_id,audience,quality,state,stage,progress,created_at,updated_at)
        VALUES (?,?,?,?,?,'queued','待機',0,?,?)`, id, presentationId, revisionId, input.audience, quality, now(), now());
      this.audit(item.projectId, actor, 'render.enqueue', id);
      return this.render(id);
    });
  }
  cancelRender(id: string, actor: string): RenderJob {
    return this.write(() => {
      this.renderFor(id, actor, 'editor');
      this.exec(`UPDATE renders SET state=CASE state WHEN 'queued' THEN 'cancelled' ELSE state END,
        stage=CASE state WHEN 'queued' THEN 'キャンセル' ELSE stage END,
        cancel_requested=1,updated_at=? WHERE id=? AND state IN ('queued','running') AND cancel_requested=0`, now(), id);
      return this.render(id);
    });
  }
  retryRender(id: string, actor: string): RenderJob {
    return this.write(() => {
      const { render, item } = this.renderFor(id, actor, this.render(id).audience === 'approved' ? 'reviewer' : 'editor');
      if (!['failed', 'cancelled'].includes(render.state)) throw new Problem(409, '再実行できるのは失敗またはキャンセルした描画です。');
      if (render.audience === 'approved' && item.publishedId !== render.revisionId) throw new Problem(409, '承認済みの版が変わっています。');
      this.exec("UPDATE renders SET state='queued',stage='待機',progress=0,cancel_requested=0,attempts=0,token=NULL,lease_until=NULL,error=NULL,updated_at=? WHERE id=?", now(), id);
      return this.render(id);
    });
  }
  claimRender(leaseMs = 60_000): ClaimedRender | null {
    return this.write(() => {
      const clock = Date.now();
      this.exec(`UPDATE renders SET state='cancelled',stage='キャンセル',token=NULL,lease_until=NULL,updated_at=?
        WHERE state='running' AND lease_until<=? AND cancel_requested=1`, now(), clock);
      this.exec(`UPDATE renders SET state='failed',stage='失敗',token=NULL,lease_until=NULL,error='処理の再開上限を超えました。',updated_at=?
        WHERE state='running' AND lease_until<=? AND attempts>=3`, now(), clock);
      const row = this.one(`SELECT id FROM renders WHERE (state='queued' OR (state='running' AND lease_until<=?))
        AND cancel_requested=0 ORDER BY created_at LIMIT 1`, clock);
      if (!row) return null;
      const token = randomUUID();
      this.exec("UPDATE renders SET state='running',token=?,lease_until=?,attempts=attempts+1,updated_at=? WHERE id=?",
        token, clock + leaseMs, now(), row.id);
      return { ...this.render(row.id), token };
    });
  }
  /** 試行が有効か。公開用は、対象の版が今も承認済みであることも条件にする。 */
  private renderActive(job: ClaimedRender, clock: number) {
    return !!this.one(`SELECT 1 FROM renders r JOIN presentations p ON p.id=r.presentation_id WHERE r.id=? AND r.token=?
      AND r.state='running' AND r.cancel_requested=0 AND r.lease_until>?
      AND (r.audience<>'approved' OR p.published_id=r.revision_id)`, job.id, job.token, clock);
  }
  heartbeatRender(job: ClaimedRender, leaseMs = 60_000): boolean {
    const clock = Date.now();
    if (!this.renderActive(job, clock)) return false;
    return this.exec('UPDATE renders SET lease_until=? WHERE id=? AND token=?', clock + leaseMs, job.id, job.token).changes === 1;
  }
  /** 試行が失効していれば AbortError を投げる。 */
  assertRender(job: ClaimedRender) {
    if (!this.renderActive(job, Date.now())) throw new DOMException('試行が失効しました。', 'AbortError');
  }
  progressRender(job: ClaimedRender, stage: string, progress: number) {
    this.write(() => {
      this.assertRender(job);
      this.exec('UPDATE renders SET stage=?,progress=?,updated_at=? WHERE id=?', stage, Math.max(0, Math.min(100, Math.round(progress))), now(), job.id);
    });
  }
  finishRender(job: ClaimedRender, state: 'succeeded' | 'failed' | 'cancelled', result: {
    error?: string | null; output?: RenderOutput | null; stats?: RenderStats | null; cacheKey?: string | null;
  } = {}): boolean {
    return this.write(() => {
      const row = this.one('SELECT token,state,cancel_requested,lease_until FROM renders WHERE id=?', job.id);
      if (!row || row.token !== job.token || row.state !== 'running' || row.lease_until <= Date.now()) return false;
      if (row.cancel_requested) state = 'cancelled';
      if (state === 'succeeded' && !this.renderActive(job, Date.now())) return false;
      this.exec(`UPDATE renders SET state=?,stage=?,progress=CASE WHEN ? THEN 100 ELSE progress END,error=?,output=?,stats=?,
        cache_key=COALESCE(?,cache_key),token=NULL,lease_until=NULL,updated_at=? WHERE id=?`,
      state, state === 'succeeded' ? '完了' : state === 'cancelled' ? 'キャンセル' : '失敗', state === 'succeeded' ? 1 : 0,
      state === 'failed' ? (result.error || '描画に失敗しました。') : null,
      state === 'succeeded' && result.output ? encode(result.output) : null, result.stats ? encode(result.stats) : null,
      result.cacheKey ?? null, now(), job.id);
      return true;
    });
  }
  /** 同じキャッシュキーで成功した描画（同じ対象者向け）。 */
  cachedRender(cacheKey: string, audience: RenderAudience): RenderJob | null {
    const row = this.one(`SELECT * FROM renders WHERE cache_key=? AND audience=? AND state='succeeded' AND output IS NOT NULL
      ORDER BY updated_at DESC LIMIT 1`, cacheKey, audience);
    return row ? toRender(row) : null;
  }
  pendingRenderPurge(): string[] {
    return this.all('SELECT render_id FROM render_purge').map((row) => row.render_id);
  }
  renderPurged(id: string) {
    this.exec('DELETE FROM render_purge WHERE render_id=?', id);
  }
  /** 削除した素材の発言に基づく考察は、ほかの素材の発言を含んでいても削除する。 */
  private removeProfilesFrom(assetId: string, participants?: string[]) {
    const affected = this.all(`SELECT id,participant_id FROM participant_profiles p
      WHERE EXISTS (SELECT 1 FROM json_each(p.sources) WHERE value=?)`, assetId)
      .filter((row) => !participants || participants.includes(row.participant_id));
    for (const row of affected) {
      this.exec('DELETE FROM participant_profiles WHERE id=?', row.id);
      this.exec('UPDATE participants SET profile_id=NULL WHERE id=? AND profile_id=?', row.participant_id, row.id);
      this.exec('UPDATE participants SET approved_profile_id=NULL WHERE id=? AND approved_profile_id=?', row.participant_id, row.id);
    }
  }
}

const nameKey = (name: string) => normalized(name).replace(/\s+/gu, ' ').trim();
function toParticipant(r: Row): Participant {
  return {
    id: r.id, projectId: r.project_id, name: r.name, note: r.note, consent: !!r.consent, consentNote: r.consent_note,
    consentActor: r.consent_actor, consentAt: r.consent_at, profileId: r.profile_id, approvedProfileId: r.approved_profile_id,
    publishFace: !!r.publish_face, publishVoice: !!r.publish_voice, publishNote: r.publish_note ?? '',
    publishActor: r.publish_actor ?? null, publishAt: r.publish_at ?? null,
    updatedAt: r.updated_at,
  };
}
function toPresentationRevision(r: Row): PresentationRevision {
  return { id: r.id, presentationId: r.presentation_id, body: decode(r.body), sources: decode(r.sources), checks: decode(r.checks),
    actor: r.actor, createdAt: r.created_at };
}
/** 閲覧者に見せる描画ジョブ。失敗理由・統計・キャッシュキーは見せない。 */
function forViewer(render: RenderJob): RenderJob {
  return { ...render, error: null, stats: null, cacheKey: null };
}
function toRender(r: Row): RenderJob {
  return {
    id: r.id, presentationId: r.presentation_id, revisionId: r.revision_id, audience: r.audience, quality: r.quality,
    state: r.state, stage: r.stage, progress: r.progress, cancelRequested: !!r.cancel_requested, attempts: r.attempts,
    error: r.error, cacheKey: r.cache_key, output: r.output ? decode(r.output) : null, stats: r.stats ? decode(r.stats) : null,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}
function toProfile(r: Row): ProfileRevision {
  return { id: r.id, participantId: r.participant_id, body: decode(r.body), origin: r.origin, provider: r.provider,
    actor: r.actor, sources: decode(r.sources), createdAt: r.created_at };
}

function toTerm(row: Row): Term {
  return { id: row.id, spelling: row.spelling, alias: row.alias, reading: row.reading, approved: !!row.approved };
}

function validateTerms(terms: Omit<Term, 'id'>[]) {
  const keys = terms.map((term) => normalized(term.spelling.trim()) + '\0' + normalized(term.alias.trim()));
  if (terms.some((term) => !term.spelling.trim()) || new Set(keys).size !== keys.length) {
    throw new Problem(400, '空の表記や重複する用語を修正してください。');
  }
}

function trigrams(text: string) {
  const chars = Array.from(text.replace(/\s+/gu, ''));
  return new Set(chars.slice(2).map((char, index) => chars[index] + chars[index + 1] + char));
}

function measurementValues(text: string) {
  return Array.from(text.matchAll(/(-?\d+(?:[.,]\d+)?)\s*(mpa|kpa|pa|mm|cm|kg|rpm|nm|°c|℃|秒|分|%|hz|v|a)(?![a-z])/giu), (match) => ({
    value: Number(match[1].replace(',', '.')), unit: match[2].toLowerCase(),
  }));
}

function termsInText(text: string) {
  return (text.normalize('NFKC').match(/[A-Z][A-Z0-9._-]{2,24}/gu) || [])
    .map((term) => term.replace(/[._-]+$/u, ''))
    .filter((term) => /[0-9]/u.test(term));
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
