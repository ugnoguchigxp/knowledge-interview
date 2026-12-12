/**
 * 秘密情報の保管庫。値はここにだけ置き、DBには情報（名前・方針）だけを置く。
 * 担当: coder E
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Problem, type Config } from './config.js';
import { Redactor } from './redact.js';

export interface Vault {
  readonly kind: Config['vault'];
  /** 値。未登録ならnull */
  get(project: string, name: string): Promise<string | null>;
  set(project: string, name: string, value: string): Promise<void>;
  remove(project: string, name: string): Promise<void>;
}

/** 保管庫は値をコマンドライン引数・ログ・エラーメッセージに出さない。 */
const unavailable = () => new Problem(503, 'OSの資格情報ストアを利用できません。KI_VAULT=file か KI_VAULT=env を設定してください。');

/** OSの資格情報ストア。サービス名 knowledge-interview/<project>、ユーザー名 <name>。読み込みは初回利用時まで遅らせる。 */
class KeyringVault implements Vault {
  readonly kind = 'keyring' as const;
  #module: Promise<typeof import('@napi-rs/keyring')> | undefined;
  async #entry(project: string, name: string) {
    this.#module ??= import('@napi-rs/keyring');
    const { Entry } = await this.#module.catch(() => { throw unavailable(); });
    return new Entry('knowledge-interview/' + project, name);
  }
  async get(project: string, name: string) {
    const entry = await this.#entry(project, name);
    try { return entry.getPassword() ?? null; } catch { throw unavailable(); }
  }
  async set(project: string, name: string, value: string) {
    const entry = await this.#entry(project, name);
    try { entry.setPassword(value); } catch { throw unavailable(); }
  }
  async remove(project: string, name: string) {
    const entry = await this.#entry(project, name);
    try { entry.deletePassword(); } catch { throw unavailable(); }
  }
}

/** 環境変数 KI_SECRET_<NAME> の読み取り専用の保管庫。CIや画面のない環境向け。 */
class EnvVault implements Vault {
  readonly kind = 'env' as const;
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}
  async get(_project: string, name: string) { return this.env['KI_SECRET_' + name] || null; }
  async set(): Promise<void> { throw new Problem(409, '環境変数の保管庫は読み取り専用です。KI_SECRET_<名前> を環境に設定してください。'); }
  async remove(): Promise<void> { throw new Problem(409, '環境変数の保管庫は読み取り専用です。環境変数を取り除いてください。'); }
}

/** AES-256-GCMで暗号化したJSONファイル。鍵は KI_VAULT_KEY（Base64の32バイト）。 */
class FileVault implements Vault {
  readonly kind = 'file' as const;
  readonly #path: string;
  readonly #key: Buffer;
  #queue: Promise<unknown> = Promise.resolve();
  constructor(config: Config) {
    this.#path = join(config.dataDir, 'vault.json.enc');
    this.#key = Buffer.from(config.vaultKey || '', 'base64');
    if (this.#key.length !== 32) throw new Error('KI_VAULT=file には、Base64で32バイトの KI_VAULT_KEY が必要です。');
  }
  async #read(): Promise<Record<string, Record<string, string>>> {
    let text: string;
    try { text = await readFile(this.#path, 'utf8'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    try {
      const file = JSON.parse(text) as { iv: string; tag: string; data: string };
      const iv = Buffer.from(file.iv, 'base64');
      const tag = Buffer.from(file.tag, 'base64');
      // 短い認証タグを受け入れると改ざん検出が弱まるため、長さを固定する
      if (iv.length !== 12 || tag.length !== 16) throw new Error('vault header');
      const decipher = createDecipheriv('aes-256-gcm', this.#key, iv, { authTagLength: 16 });
      decipher.setAuthTag(tag);
      return JSON.parse(Buffer.concat([decipher.update(Buffer.from(file.data, 'base64')), decipher.final()]).toString('utf8'));
    } catch { throw new Problem(500, '保管庫ファイルを復号できません。KI_VAULT_KEY を確認してください。'); }
  }
  async #write(values: Record<string, Record<string, string>>) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(values), 'utf8'), cipher.final()]);
    const body = JSON.stringify({ v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') });
    await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
    const temporary = this.#path + '.' + randomBytes(6).toString('hex') + '.tmp';
    try {
      await writeFile(temporary, body, { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.#path);
    } catch (error) { await rm(temporary, { force: true }); throw error; }
  }
  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
    this.#queue = next.catch(() => {});
    return next;
  }
  get(project: string, name: string) { return this.#serial(async () => (await this.#read())[project]?.[name] ?? null); }
  set(project: string, name: string, value: string) {
    return this.#serial(async () => {
      const values = await this.#read();
      values[project] = { ...values[project], [name]: value };
      await this.#write(values);
    });
  }
  remove(project: string, name: string) {
    return this.#serial(async () => {
      const values = await this.#read();
      if (!values[project]?.[name]) return;
      delete values[project][name];
      if (!Object.keys(values[project]).length) delete values[project];
      await this.#write(values);
    });
  }
}

const opened = new WeakMap<Config, Vault>();
/** KI_VAULT に応じた保管庫。同じ設定からは同じ保管庫を返す（memoryの共有のため）。 */
export function openVault(config: Config): Vault {
  let vault = opened.get(config);
  if (!vault) {
    vault = config.vault === 'file' ? new FileVault(config) : config.vault === 'env' ? new EnvVault()
      : config.vault === 'memory' ? new MemoryVault() : new KeyringVault();
    opened.set(config, vault);
  }
  return vault;
}

/** 試験用。 */
export class MemoryVault implements Vault {
  readonly kind = 'memory' as const;
  readonly #values = new Map<string, string>();
  async get(project: string, name: string) { return this.#values.get(project + '\0' + name) ?? null; }
  async set(project: string, name: string, value: string) { this.#values.set(project + '\0' + name, value); }
  async remove(project: string, name: string) { this.#values.delete(project + '\0' + name); }
}

/** プロジェクトの登録済み秘密情報から伏字処理器を作る。 */
export async function projectRedactor(vault: Vault, project: string, names: readonly string[]): Promise<Redactor> {
  const entries: { name: string; value: string }[] = [];
  for (const name of names) {
    const value = await vault.get(project, name);
    if (value) entries.push({ name, value });
  }
  return new Redactor(entries);
}
