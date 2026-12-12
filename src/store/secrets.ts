import { Problem, now } from '../config.js';
import { paramNamePattern, type ScenarioBody, type SecretInfo, type SecretInfoInput } from '../contracts.js';
import { Domain, type Row, encode, decode } from './shared.js';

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

export class Secrets extends Domain {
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
  allowedVerifyOrigins(project: string, body: Pick<ScenarioBody, 'origins'>): string[] {
    const allowed = new Set(this.verifyOriginList(project));
    return [...new Set(body.origins.flatMap((origin) => { const value = originOf(origin); return value && allowed.has(value) ? [value] : []; }))];
  }
}
