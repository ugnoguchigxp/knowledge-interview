import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import Database from 'better-sqlite3';
import { Problem, now, type Config } from './config.js';
import {
  roles, type CandidateGroup, type DocumentLayout, type Evidence, type Job, type JobScope, type JobState,
  type KnowledgeBody, type KnowledgeInput, type KnowledgeItem, type KnowledgeRevision, type MediaInfo,
  type Mode, type ProjectInput, type Role, type Segment, type StageRun, type Transcript, type TranscriptInput,
} from './contracts.js';
import type { PreparedMedia } from './media.js';

export type Project = Required<ProjectInput> & {
  id: string; role: Role; updatedAt: string; assets: number; knowledge: number; pending: number; processing: number;
};
export type Asset = {
  id: string; projectId: string; name: string; path: string; sha256: string; size: number;
  info: MediaInfo; prepared: PreparedMedia | null; transcriptId: string | null;
  groups: CandidateGroup[]; createdAt: string; deleted: boolean;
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
  };
}
function toRevision(r: Row): KnowledgeRevision {
  return { id: r.id, transcriptId: r.transcript_id, body: decode(r.body), actor: r.actor, createdAt: r.created_at };
}

export class Store {
  private readonly db: Database.Database;

  constructor(config: Config) {
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    this.db = new Database(join(config.dataDir, 'knowledge.sqlite'), { timeout: 5000 });
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('secure_delete = ON');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, equipment TEXT NOT NULL, site TEXT NOT NULL,
        process TEXT NOT NULL, tags TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS members (
        project_id TEXT NOT NULL REFERENCES projects(id), actor TEXT NOT NULL, role TEXT NOT NULL,
        PRIMARY KEY (project_id, actor)
      );
      CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        name TEXT NOT NULL, path TEXT NOT NULL, sha256 TEXT NOT NULL, size INTEGER NOT NULL,
        info TEXT NOT NULL, prepared TEXT NOT NULL DEFAULT 'null', transcript_id TEXT,
        groups TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, deleted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS assets_project ON assets(project_id, deleted_at);
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES assets(id), mode TEXT NOT NULL,
        scope TEXT NOT NULL, section TEXT, state TEXT NOT NULL, stage TEXT NOT NULL, progress INTEGER NOT NULL,
        cancel_requested INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
        token TEXT, lease_until INTEGER, error TEXT, notices TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS active_job ON jobs(asset_id)
        WHERE state IN ('queued','running');
      CREATE TABLE IF NOT EXISTS steps (
        job_id TEXT NOT NULL REFERENCES jobs(id), stage TEXT NOT NULL, value TEXT NOT NULL,
        PRIMARY KEY (job_id, stage)
      );
      CREATE TABLE IF NOT EXISTS job_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, asset_id TEXT NOT NULL REFERENCES assets(id), value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS stage_runs (
        job_id TEXT NOT NULL REFERENCES jobs(id), stage TEXT NOT NULL, info TEXT NOT NULL,
        PRIMARY KEY(job_id,stage)
      );
      CREATE INDEX IF NOT EXISTS job_events_asset ON job_events(asset_id,id);
      CREATE TABLE IF NOT EXISTS transcripts (
        id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES assets(id), parent TEXT,
        provider TEXT NOT NULL, time_source TEXT NOT NULL, segments TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS evidence (
        id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES assets(id), info TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS items (
        id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES assets(id), draft_id TEXT NOT NULL,
        published_id TEXT, status TEXT NOT NULL, origin TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS revisions (
        id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id), transcript_id TEXT,
        body TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(item_id UNINDEXED, body, tokenize='trigram');
      CREATE TABLE IF NOT EXISTS terms (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
        spelling TEXT NOT NULL, alias TEXT NOT NULL, reading TEXT NOT NULL, approved INTEGER NOT NULL,
        UNIQUE(project_id, spelling, alias)
      );
      CREATE TABLE IF NOT EXISTS layouts (
        asset_id TEXT PRIMARY KEY REFERENCES assets(id), title TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY, project_id TEXT NOT NULL, actor TEXT NOT NULL,
        action TEXT NOT NULL, entity TEXT NOT NULL, time TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS provider_permissions (
        project_id TEXT NOT NULL REFERENCES projects(id), origin TEXT NOT NULL, kind TEXT NOT NULL,
        PRIMARY KEY(project_id,origin,kind)
      );
      CREATE TABLE IF NOT EXISTS candidate_reviews (
        asset_id TEXT NOT NULL REFERENCES assets(id), group_key TEXT NOT NULL, evidence_id TEXT,
        PRIMARY KEY(asset_id,group_key)
      );
      CREATE TABLE IF NOT EXISTS document_settings (
        asset_id TEXT PRIMARY KEY REFERENCES assets(id), config TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS organization_terms (
        id TEXT PRIMARY KEY, spelling TEXT NOT NULL, alias TEXT NOT NULL, reading TEXT NOT NULL, approved INTEGER NOT NULL,
        UNIQUE(spelling,alias)
      );
      CREATE TABLE IF NOT EXISTS retention (
        project_id TEXT PRIMARY KEY REFERENCES projects(id), days INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS purge_queue (
        asset_id TEXT PRIMARY KEY REFERENCES assets(id)
      );
    `);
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
  allowProvider(project: string, origin: string, kind: 'audio' | 'transcript') {
    const host = new URL(origin).hostname;
    if (['127.0.0.1', 'localhost', '[::1]'].includes(host)) return;
    if (!this.one('SELECT 1 FROM provider_permissions WHERE project_id=? AND origin=? AND kind=?', project, origin, kind)) {
      throw new Problem(403, 'このプロジェクトとデータ種別には外部送信の許可がありません。');
    }
  }
  setProviderPermission(project: string, actor: string, origin: string, kind: 'audio' | 'transcript', allow: boolean) {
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
    input: { name: string; path: string; size: number; sha256: string; info: MediaInfo }, mode: Mode) {
    return this.write(() => {
      this.access(project, actor, 'editor');
      this.exec('INSERT INTO assets(id,project_id,name,path,size,sha256,info,created_at) VALUES (?,?,?,?,?,?,?,?)',
        id, project, input.name, input.path, input.size, input.sha256, encode(input.info), now());
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), project);
      this.audit(project, actor, 'asset.import', id);
      return { asset: this.asset(id), job: this.enqueue(id, mode, 'all', null) };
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
    this.exec("UPDATE assets SET deleted_at=?, name='', path='', sha256='', size=0, info='{}', prepared='null', transcript_id=NULL,groups='[]' WHERE id=?", now(), id);
    this.exec("UPDATE jobs SET state='cancelled',stage='削除',cancel_requested=1,token=NULL,lease_until=NULL,notices='[]',error=NULL,updated_at=? WHERE asset_id=?", now(), id);
    this.exec('DELETE FROM steps WHERE job_id IN (SELECT id FROM jobs WHERE asset_id=?)', id);
    this.exec('DELETE FROM stage_runs WHERE job_id IN (SELECT id FROM jobs WHERE asset_id=?)', id);
    this.exec('DELETE FROM job_events WHERE asset_id=?', id);
    this.exec('DELETE FROM knowledge_fts WHERE item_id IN (SELECT id FROM items WHERE asset_id=?)', id);
    this.exec('DELETE FROM revisions WHERE item_id IN (SELECT id FROM items WHERE asset_id=?)', id);
    for (const table of ['items', 'transcripts', 'evidence', 'candidate_reviews', 'layouts', 'document_settings']) {
      this.exec('DELETE FROM ' + table + ' WHERE asset_id=?', id);
    }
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
  enqueue(asset: string, mode: Mode, scope: JobScope, section: Job['section']): Job {
    return this.write(() => {
      const input = this.asset(asset);
      if (section && (section.startUs < 0 || section.endUs > input.info.durationUs || section.endUs <= section.startUs)) {
        throw new Problem(400, '対象区間が原本の範囲にありません。');
      }
      const active = this.one("SELECT * FROM jobs WHERE asset_id=? AND state IN ('queued','running')", asset);
      if (active) {
        if (active.mode === mode && active.scope === scope && active.section === encode(section)) return toJob(active);
        throw new Problem(409, 'この素材を処理中です。完了またはキャンセル後に再実行してください。');
      }
      const id = randomUUID();
      this.exec(`INSERT INTO jobs(id,asset_id,mode,scope,section,state,stage,progress,created_at,updated_at)
        VALUES (?,?,?,?,?,'queued','待機',0,?,?)`, id, asset, mode, scope, encode(section), now(), now());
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
      for (const entry of [...cancelled, ...failed]) this.recordJobs(entry.asset_id);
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
