import { randomUUID } from 'node:crypto';
import { Problem, now } from '../config.js';
import { Value } from 'typebox/value';
import { roles, projectInput, type TeachingNote, type TeachingNoteInput, type ProjectInput, type ProjectContext, type ProviderKind, type Role } from '../contracts.js';
import { Domain, encode, decode } from './shared.js';
import type { Project } from './types.js';

function subject(input: ProjectInput) {
  if (!Value.Check(projectInput, input)) throw new Problem(400, '題材と各項目の長さを確認してください。');
  return {
    name: input.name.trim(), learners: input.learners?.trim() ?? '', goal: input.goal?.trim() ?? '',
    about: input.about?.trim() ?? '', tags: [...new Set((input.tags ?? []).map(t => t.trim()).filter(Boolean))],
  };
}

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
        id: r.id, version: r.version, name: r.name, learners: r.learners, goal: r.goal, about: r.about, equipment: r.equipment, site: r.site, process: r.process,
        tags: decode(r.tags), updatedAt: r.updated_at, role: r.role, assets: r.assets, knowledge: r.knowledge,
        pending: r.role === 'viewer' ? 0 : r.pending, processing: r.role === 'viewer' ? 0 : r.processing,
      }));
  }
  createProject(actor: string, input: ProjectInput): Project {
    const id = randomUUID();
    const { name, learners, goal, about, tags } = subject(input);
    const { equipment = '', site = '', process = '' } = input;
    const updatedAt = now();
    this.write(() => {
      this.exec('INSERT INTO projects(id,name,equipment,site,process,tags,updated_at,learners,goal,about) VALUES (?,?,?,?,?,?,?,?,?,?)',
        id, name, equipment, site, process, encode(tags), updatedAt, learners, goal, about);
      this.exec('INSERT INTO members VALUES (?,?,?)', id, actor, 'owner');
      this.audit(id, actor, 'project.create', id);
    });
    return { id, version: 1, name, learners, goal, about, equipment, site, process, tags, updatedAt, role: 'owner', assets: 0, knowledge: 0, pending: 0, processing: 0 };
  }
  updateProject(id: string, actor: string, base: number, input: ProjectInput) {
    return this.write(() => {
      this.access(id, actor, 'editor');
      const { name, learners, goal, about, tags } = subject(input);
      const changed = this.exec(`UPDATE projects SET name=?,learners=?,goal=?,about=?,tags=?,updated_at=?,version=version+1,
        equipment=coalesce(?,equipment),site=coalesce(?,site),process=coalesce(?,process) WHERE id=? AND version=?`,
        name, learners, goal, about, encode(tags), now(), input.equipment ?? null, input.site ?? null, input.process ?? null, id, base);
      if (!changed.changes) throw new Problem(409, '題材がほかで更新されました。再読み込みして内容を確認してください。');
      this.audit(id, actor, 'project.update', id);
      return { version: base + 1 };
    });
  }
  teachingNotes(project: string, actor: string): TeachingNote[] {
    this.access(project, actor, 'editor');
    return this.all('SELECT * FROM teaching_notes WHERE project_id=? ORDER BY rowid DESC', project)
      .map(row => ({ ...decode<TeachingNote>(row.body), id: row.id, revision: row.revision }));
  }
  saveNote(project: string, actor: string, input: TeachingNoteInput, id?: string): TeachingNote {
    return this.write(() => {
      this.access(project, actor, 'editor');
      const { base, ...body } = input;
      if (!Object.values(body).some(s => s.trim())) throw new Problem(400, 'メモの内容を入力してください。');
      const revision = randomUUID();
      const key = id ?? randomUUID();
      if (id) {
        const result = this.exec('UPDATE teaching_notes SET revision=?,body=? WHERE id=? AND project_id=? AND revision=?',
          revision, encode(body), key, project, base);
        if (!result.changes) throw new Problem(409, 'メモが変更されました。最新の内容を確認してください。');
      } else {
        if (base !== null) throw new Problem(400, '新しいメモに更新元は指定できません。');
        this.exec('INSERT INTO teaching_notes VALUES (?,?,?,?)', key, project, revision, encode(body));
      }
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), project);
      this.audit(project, actor, 'note.save', key);
      return { ...body, id: key, revision };
    });
  }
  deleteNote(project: string, actor: string, id: string, revision: string) {
    this.write(() => {
      this.access(project, actor, 'editor');
      if (!this.exec('DELETE FROM teaching_notes WHERE project_id=? AND id=? AND revision=?', project, id, revision).changes) {
        throw new Problem(409, 'メモが変更されました。最新の内容を確認してください。');
      }
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), project);
      this.audit(project, actor, 'note.delete', id);
    });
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
  projectContext(project: string): ProjectContext {
    const row = this.one('SELECT name,equipment,site,process,learners,goal,about FROM projects WHERE id=?', project);
    if (!row) throw new Problem(404, 'プロジェクトが見つかりません。');
    return { name: String(row.name), equipment: String(row.equipment), site: String(row.site), process: String(row.process),
      ...(row.learners && { learners: String(row.learners) }), ...(row.goal && { goal: String(row.goal) }),
      ...(row.about && { about: String(row.about) }) };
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
