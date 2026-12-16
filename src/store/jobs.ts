import { randomUUID } from 'node:crypto';
import { Problem, now } from '../config.js';
import type { Job, JobScope, JobState, Mode, StageRun, VerifyTarget } from '../contracts.js';
import { Domain, type Row, encode, decode } from './shared.js';
import type { ClaimedJob } from './types.js';

function toJob(r: Row): Job {
  return {
    id: r.id, assetId: r.asset_id, mode: r.mode, scope: r.scope, section: decode(r.section || 'null'),
    target: decode(r.target || 'null'),
    state: r.state, stage: r.stage, progress: r.progress, cancelRequested: !!r.cancel_requested,
    attempts: r.attempts, error: r.error, notices: decode(r.notices),
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

export class Jobs extends Domain {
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
  private checkBrave(target: VerifyTarget | null) {
    if (target?.browser === 'brave' && this.one(
      "SELECT 1 FROM jobs WHERE scope='verify' AND state IN ('queued','running') AND json_extract(target, '$.browser')='brave'")) {
      throw new Problem(409, '別の Brave 検証が進行中です。完了後に実行してください。');
    }
  }
  enqueue(asset: string, mode: Mode, scope: JobScope, section: Job['section'], target: VerifyTarget | null = null, startUrl?: string): Job {
    return this.write(() => {
      const input = this.s.assets.asset(asset);
      if ((scope === 'verify') !== !!target) throw new Problem(400, '検証ジョブには対象の操作手順が必要です。');
      if (['screen', 'kt', 'playwright'].includes(scope) && (input.capture !== 'screen' || !input.info.video)) {
        throw new Problem(422, '画面操作の解析は、映像のある画面録画の素材で実行できます。素材の種別を画面録画にしてください。');
      }
      if (startUrl && scope !== 'playwright') throw new Problem(400, '開始 URL は録画からの Playwright 作成用です。');
      const correction = scope === 'correction' || scope === 'dictionary';
      if (correction && (section || !this.s.transcripts.transcript(asset, input.transcriptId)?.segments.length)) {
        throw new Problem(422, '補正には採用中の文字起こし全体が必要です。');
      }
      if (scope === 'scenes' && !input.info.video) throw new Problem(422, '場面の抽出には映像が必要です。');
      if (scope === 'lectures' && (!input.info.video || section)) throw new Problem(422, 'レクチャーは動画全体から作成します。');
      if (section && scope === 'kt') throw new Problem(400, 'KT の抽出は録画全体を対象にします。');
      if (section && (section.startUs < 0 || section.endUs > input.info.durationUs || section.endUs <= section.startUs)) {
        throw new Problem(400, '対象区間が原本の範囲にありません。');
      }
      const active = this.one("SELECT * FROM jobs WHERE asset_id=? AND state IN ('queued','running')", asset);
      if (active) {
        if (active.mode === mode && active.scope === scope && active.section === encode(section)
            && (scope !== 'playwright' || this.step(active.id, 'playwright-url') === startUrl)
            && (!correction || this.step(active.id, 'correction-base') === input.transcriptId)
            && (active.target ?? 'null') === encode(target)) return toJob(active);
        throw new Problem(409, 'この素材を処理中です。完了またはキャンセル後に再実行してください。');
      }
      this.checkBrave(target);
      const id = randomUUID();
      this.exec(`INSERT INTO jobs(id,asset_id,mode,scope,section,target,state,stage,progress,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'queued','待機',0,?,?)`, id, asset, mode, scope, encode(section), target ? encode(target) : null, now(), now());
      if (startUrl) this.exec('INSERT INTO steps VALUES (?,?,?)', id, 'playwright-url', encode(startUrl));
      if (correction) this.exec('INSERT INTO steps VALUES (?,?,?)', id, 'correction-base', encode(input.transcriptId));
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
      this.s.assets.asset(job.assetId);
      this.checkBrave(job.target);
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
}
