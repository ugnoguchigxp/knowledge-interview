import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { Problem, now, type Config } from '../config.js';
import { roles, type CandidateGroup, type Role } from '../contracts.js';
import { migrate } from '../schema.js';
import type { Registry } from './registry.js';

// biome-ignore lint/suspicious/noExplicitAny: SQLite の行は列ごとに型が異なり、各 to* 関数が列を直接読むための緩い型。
export type Row = Record<string, any>;

export const encode = (value: unknown) => JSON.stringify(value);
export const decode = <T>(value: string): T => JSON.parse(value) as T;
export const normalized = (value: string) => value.normalize('NFKC').toLocaleLowerCase('ja');
export const nameKey = (name: string) => normalized(name).replace(/\s+/gu, ' ').trim();
export const groupKey = (group: CandidateGroup) => group.segmentId || group.startUs + '-' + group.endUs;

/** データベースの接続と、全ドメインが使う共通の操作（問い合わせ、トランザクション、監査、権限の検査）。 */
export class Core {
  readonly db: Database.Database;

  constructor(config: Config) {
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    this.db = new Database(join(config.dataDir, 'knowledge.sqlite'), { timeout: 5000 });
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.pragma('secure_delete = ON');
    migrate(this.db);
  }

  close() { this.db.close(); }

  one(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }
  all(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).all(...params) as Row[];
  }
  exec(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).run(...params);
  }
  write<T>(action: () => T): T {
    return this.db.transaction(action).immediate();
  }
  audit(project: string, actor: string, action: string, entity: string) {
    this.exec('INSERT INTO audit(project_id,actor,action,entity,time) VALUES (?,?,?,?,?)', project, actor, action, entity, now());
  }
  access(project: string, actor: string, required: Role = 'viewer'): Role {
    const role: Role | undefined = this.one('SELECT role FROM members WHERE project_id=? AND actor=?', project, actor)?.role;
    if (!role) throw new Problem(404, 'プロジェクトを参照できません。');
    if (roles.indexOf(role) < roles.indexOf(required)) throw new Problem(403, 'この操作を行う権限がありません。');
    return role;
  }
}

/**
 * ドメインごとの永続化の基底。接続と共通操作は Core に委ね、ほかのドメインは s（レジストリ）から呼ぶ。
 * 複数ドメインにまたがる操作は、呼び出し元の write() の中で実行されるため、同じトランザクションに入る。
 */
export abstract class Domain {
  constructor(protected readonly s: Registry) {}

  protected get db() { return this.s.core.db; }
  protected one(sql: string, ...params: unknown[]) { return this.s.core.one(sql, ...params); }
  protected all(sql: string, ...params: unknown[]) { return this.s.core.all(sql, ...params); }
  protected exec(sql: string, ...params: unknown[]) { return this.s.core.exec(sql, ...params); }
  protected write<T>(action: () => T): T { return this.s.core.write(action); }
  protected audit(project: string, actor: string, action: string, entity: string) { this.s.core.audit(project, actor, action, entity); }
  protected access(project: string, actor: string, required: Role = 'viewer'): Role { return this.s.core.access(project, actor, required); }
}
