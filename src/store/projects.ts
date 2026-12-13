import { randomUUID } from 'node:crypto';
import { Problem, now } from '../config.js';
import { roles, type ProjectInput, type ProviderKind, type Role } from '../contracts.js';
import { Domain, encode, decode } from './shared.js';
import type { Project } from './types.js';

export class Projects extends Domain {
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
  /** 解析の工程がモデルへ渡すプロジェクトの説明。 */
  projectContext(project: string) {
    const row = this.one('SELECT name,equipment,site,process FROM projects WHERE id=?', project);
    if (!row) throw new Problem(404, 'プロジェクトが見つかりません。');
    return { name: String(row.name), equipment: String(row.equipment), site: String(row.site), process: String(row.process) };
  }
  allowProvider(project: string, origin: string, kind: ProviderKind) {
    if (!this.providerAllowed(project, origin, kind)) {
      throw new Problem(403, 'このプロジェクトとデータ種別には外部送信の許可がありません。');
    }
  }
  /** 例外を投げずに外部送信の許可を確かめる。同じホストの接続先は常に許可。 */
  providerAllowed(project: string, origin: string, kind: ProviderKind): boolean {
    const host = new URL(origin).hostname;
    if (['127.0.0.1', 'localhost', '[::1]'].includes(host)) return true;
    return !!this.one('SELECT 1 FROM provider_permissions WHERE project_id=? AND origin=? AND kind=?', project, origin, kind);
  }
  /** 画像を外部へ送ったことを監査に残す。値や画像は記録しない。 */
  recordProviderSend(project: string, origin: string, kind: ProviderKind, count: number, jobId: string) {
    this.write(() => this.audit(project, 'system', 'provider.send-images', origin + ' ' + kind + '×' + count + ' job:' + jobId));
  }
  setProviderPermission(project: string, actor: string, origin: string, kind: ProviderKind, allow: boolean) {
    this.write(() => {
      this.access(project, actor, 'owner');
      if (allow) this.exec('INSERT OR IGNORE INTO provider_permissions VALUES (?,?,?)', project, origin, kind);
      else this.exec('DELETE FROM provider_permissions WHERE project_id=? AND origin=? AND kind=?', project, origin, kind);
      this.audit(project, actor, allow ? 'provider.allow' : 'provider.revoke', origin);
    });
  }
  recordExport(project: string, actor: string, action: string, entity: string) {
    this.audit(project, actor, action, entity);
  }
}
