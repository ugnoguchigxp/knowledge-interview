import { Domain } from './shared.js';

/** ログインセッションの永続化。idは不透明な文字列（呼び出し側がクッキー値のSHA-256を渡す）。 */
export class Sessions extends Domain {
  saveSession(id: string, actor: string, expiresMs: number): void {
    this.exec(`INSERT INTO sessions(id,actor,expires_at) VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET actor=excluded.actor,expires_at=excluded.expires_at`, id, actor, expiresMs);
  }
  /** 有効なら利用者を返す。期限切れなら行を消してnullを返す。 */
  sessionActor(id: string, nowMs: number): string | null {
    const row = this.one('SELECT actor,expires_at FROM sessions WHERE id=?', id);
    if (!row) return null;
    if (row.expires_at <= nowMs) {
      this.exec('DELETE FROM sessions WHERE id=?', id);
      return null;
    }
    return row.actor;
  }
  deleteSession(id: string): void {
    this.exec('DELETE FROM sessions WHERE id=?', id);
  }
  pruneSessions(nowMs: number): void {
    this.exec('DELETE FROM sessions WHERE expires_at<=?', nowMs);
  }
  /** 指定した利用者以外のセッションを消す（アクセス鍵を外した利用者のセッションを再起動で失効させる）。 */
  pruneSessionsExcept(actors: string[]): void {
    this.write(() => {
      const keep = new Set(actors);
      for (const row of this.all('SELECT DISTINCT actor FROM sessions')) {
        if (!keep.has(row.actor)) this.exec('DELETE FROM sessions WHERE actor=?', row.actor);
      }
    });
  }
}
