import { randomUUID } from 'node:crypto';
import { Problem, now } from '../config.js';
import { roles, type Role } from '../contracts.js';
import type { ClaimedRender, PresentationItem, RenderAudience, RenderInput, RenderJob, RenderOutput, RenderStats } from '../presentation/contracts.js';
import { Domain, type Row, encode, decode } from './shared.js';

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

export class Renders extends Domain {
  purgeRenders(presentationId: string, predicate: (render: Row) => boolean) {
    const ids: string[] = [];
    for (const render of this.all('SELECT id,audience,revision_id,state FROM renders WHERE presentation_id=?', presentationId)) {
      if (!predicate(render)) continue;
      this.exec('INSERT OR IGNORE INTO render_purge VALUES (?)', render.id);
      this.exec('DELETE FROM renders WHERE id=?', render.id);
      ids.push(render.id);
    }
    return ids;
  }
  render(id: string): RenderJob {
    const row = this.one('SELECT * FROM renders WHERE id=?', id);
    if (!row) throw new Problem(404, '描画ジョブが見つかりません。');
    return toRender(row);
  }
  renderFor(id: string, actor: string, role: Role = 'viewer'): { render: RenderJob; item: PresentationItem } {
    const render = this.render(id);
    const item = this.s.presentations.presentation(render.presentationId);
    const granted = this.access(item.projectId, actor, role);
    const viewer = roles.indexOf(granted) < roles.indexOf('editor');
    if (viewer && (render.audience === 'review' || render.state !== 'succeeded')) throw new Problem(404, '描画ジョブが見つかりません。');
    return { render: viewer ? forViewer(render) : render, item };
  }
  renders(presentationId: string, actor: string, limit = 20): RenderJob[] {
    const item = this.s.presentations.presentation(presentationId);
    const role = this.access(item.projectId, actor, 'viewer');
    const viewer = roles.indexOf(role) < roles.indexOf('editor');
    return this.all('SELECT * FROM renders WHERE presentation_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?', presentationId, limit)
      .map(toRender).filter((render) => !viewer || (render.audience === 'approved' && render.state === 'succeeded'))
      .map((render) => viewer ? forViewer(render) : render);
  }
  settledRenderIds(): string[] {
    return this.all("SELECT id FROM renders WHERE state IN ('failed','cancelled')").map((row) => String(row.id));
  }
  /**
   * 失敗・キャンセルで確定した描画の作業ディレクトリを消す。再実行（retry）や取得（claim）と競合しないよう、
   * 書き込みトランザクション（BEGIN IMMEDIATE）の中で状態を確認し、同じトランザクションの中で remove（同期処理。ロックを長く持たないよう退避のrenameだけにする）を実行する。
   * トランザクションの間は他のプロセスが retry/claim の書き込みを開始できず、確定していなければ何も消さない。
   */
  removeSettledRender(id: string, remove: () => void): boolean {
    return this.write(() => {
      if (!this.one("SELECT 1 FROM renders WHERE id=? AND state IN ('failed','cancelled')", id)) return false;
      remove();
      return true;
    });
  }
  enqueueRender(presentationId: string, actor: string, input: RenderInput): RenderJob {
    return this.write(() => {
      const item = this.s.presentations.presentationFor(presentationId, actor, input.audience === 'approved' ? 'reviewer' : 'editor');
      let revisionId: string;
      if (input.audience === 'approved') {
        if (!item.publishedId) throw new Problem(422, '公開用の描画には承認済みの版が必要です。');
        if (input.revisionId && input.revisionId !== item.publishedId) throw new Problem(422, '公開用に描画できるのは承認済みの版だけです。');
        revisionId = item.publishedId;
      } else {
        revisionId = input.revisionId ? this.s.presentations.presentationRevisionOf(presentationId, input.revisionId).id : item.draftId;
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
}
