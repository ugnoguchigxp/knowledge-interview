import type { Segment } from './contracts.js';

/** 秘密情報を置き換えた後の表記。値の長さや一部を残さない。 */
export const redactionMark = (name: string) => '［伏字:' + name + '］';

/** 秘密情報として扱う最短の長さ。これより短い値は照合で誤検出が多いため登録時に拒否する。 */
export const minimumSecretLength = 4;

const htmlEscape = (value: string) => value.replace(/[&<>"']/g, (s) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[s]!);

/**
 * Base64の中に値が現れるときの、値のバイトだけで決まる部分文字列。
 * 前に任意のバイトが付いても照合できるよう、3通りの位置ずれを作る。
 */
function base64Fragments(value: string): string[] {
  const bytes = Buffer.from(value, 'utf8');
  const out: string[] = [];
  for (let k = 0; k < 3; k++) {
    const encoded = Buffer.concat([Buffer.alloc(k), bytes]).toString('base64');
    const start = 4 * Math.ceil(k / 3);
    const end = 4 * Math.floor((k + bytes.length) / 3);
    const fragment = encoded.slice(start, end);
    if (fragment.length >= 8) out.push(fragment, fragment.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  const whole = bytes.toString('base64');
  out.push(whole, whole.replace(/=+$/, ''), bytes.toString('base64url'));
  return out;
}

function variants(value: string): string[] {
  const forms = new Set<string>();
  const add = (v: string) => { if (v.length >= minimumSecretLength) forms.add(v); };
  for (const base of new Set([value, value.normalize('NFKC')])) {
    add(base);
    add(encodeURIComponent(base));
    add(encodeURIComponent(base).replace(/%20/g, '+'));
    add(JSON.stringify(base).slice(1, -1));
    add(htmlEscape(base));
    for (const fragment of base64Fragments(base)) add(fragment);
  }
  return [...forms];
}

/**
 * 登録済みの秘密情報の値を、テキスト・JSON・バイト列から取り除く。
 * 値はこのオブジェクトの中にだけ保持し、外部へ出す関数を持たない。
 */
export class Redactor {
  readonly #patterns: { name: string; text: string }[];

  constructor(entries: readonly { name: string; value: string }[]) {
    this.#patterns = entries.filter((entry) => entry.value.length >= minimumSecretLength)
      .flatMap((entry) => variants(entry.value).map((text) => ({ name: entry.name, text })))
      .sort((a, b) => b.text.length - a.text.length);
  }

  get empty() { return this.#patterns.length === 0; }

  /** 文字列中の一致をすべて伏字にする。NFKC正規化した形でも照合する。 */
  text(input: string): string {
    if (!input || this.empty) return input;
    let output = input;
    for (const { name, text } of this.#patterns) {
      if (output.includes(text)) output = output.split(text).join(redactionMark(name));
    }
    const normalized = output.normalize('NFKC');
    if (normalized !== output) {
      for (const { name, text } of this.#patterns) {
        if (normalized.includes(text)) return this.text(normalized.split(text).join(redactionMark(name)));
      }
    }
    return output;
  }

  /** 値が含まれる秘密情報の名前（重複なし）。バイト列はUTF-8とLatin-1の両方で照合する。 */
  contains(input: string | Uint8Array): string[] {
    if (this.empty) return [];
    const texts = typeof input === 'string' ? [input, input.normalize('NFKC')]
      : [Buffer.from(input).toString('utf8'), Buffer.from(input).toString('latin1')];
    const found = new Set<string>();
    for (const { name, text } of this.#patterns) {
      if (texts.some((value) => value.includes(text))) found.add(name);
    }
    return [...found];
  }

  /** JSONの文字列の値（キーは除く）に含まれる秘密情報の名前。キー名や構造の文字列との誤一致を避ける。 */
  containsValue(value: unknown): string[] {
    if (this.empty) return [];
    const found = new Set<string>();
    const walk = (entry: unknown) => {
      if (typeof entry === 'string') { for (const name of this.contains(entry)) found.add(name); return; }
      if (Array.isArray(entry)) { entry.forEach(walk); return; }
      if (entry && typeof entry === 'object') Object.values(entry).forEach(walk);
    };
    walk(value);
    return [...found];
  }

  /** JSONの値を再帰的に伏字にする（キーも対象）。 */
  json<T>(value: T): T {
    if (this.empty) return value;
    const walk = (entry: unknown): unknown => {
      if (typeof entry === 'string') return this.text(entry);
      if (Array.isArray(entry)) return entry.map(walk);
      if (entry && typeof entry === 'object') {
        return Object.fromEntries(Object.entries(entry).map(([key, inner]) => [this.text(key), walk(inner)]));
      }
      return entry;
    };
    return walk(value) as T;
  }

  /** 発話を伏字にする。置き換えた発話は語句時刻が値の位置を示しうるため、語句を外す。 */
  segments(segments: readonly Segment[]): { segments: Segment[]; redacted: string[] } {
    const redacted: string[] = [];
    const output = segments.map((segment) => {
      const words = segment.words?.map((word) => word.text).join('') ?? '';
      const text = this.text(segment.text);
      const hit = text !== segment.text || this.contains(words).length > 0;
      if (!hit) return segment;
      redacted.push(segment.id);
      const { words: _dropped, ...rest } = segment;
      return { ...rest, text };
    });
    return { segments: output, redacted };
  }

  /** エラーなどの任意の値を、伏字済みの短い文字列にする。 */
  message(error: unknown, limit = 500): string {
    const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : JSON.stringify(error);
    return this.text(String(raw ?? '')).slice(0, limit);
  }
}

/** 入力欄の現在値を表すロール。ARIAスナップショットではパスワード欄の値も平文で出る。 */
const valueRoles = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider']);

/**
 * page.ariaSnapshot() のYAMLから、入力欄の値を構造ごと取り除く。
 * 未登録の値（パスワード欄など）もモデルへ渡さないため、照合による伏字より前に必ず適用する。
 */
export function sanitizeAriaSnapshot(yaml: string): string {
  const lines = yaml.split('\n');
  const output: string[] = [];
  let skipDeeperThan = -1;
  for (const line of lines) {
    const indent = line.length - line.trimStart().length;
    if (skipDeeperThan >= 0) {
      if (indent > skipDeeperThan && line.trim()) continue;
      skipDeeperThan = -1;
    }
    const item = line.match(/^(\s*)- (.*)$/);
    if (!item) { output.push(line); continue; }
    const key = yamlKey(item[2]);
    if (!key) {
      // 閉じない引用符: 入力欄なら役割名だけを残し、子も落とす
      const role = item[2].match(/^['"]([a-z]+)\b/)?.[1];
      if (role && valueRoles.has(role)) { output.push(item[1] + '- ' + role); skipDeeperThan = indent; continue; }
      output.push(line);
      continue;
    }
    const role = key.text.match(/^([a-z]+)\b/)?.[1];
    if (!role || !valueRoles.has(role)) { output.push(line); continue; }
    if (key.quoted) {
      // 名前に ": " などを含むと、キー全体が引用符で囲まれる: - 'textbox "Memo: x" [ref=e5]': 値
      output.push(item[1] + '- ' + key.raw);
      if (key.rest.trim().startsWith(':')) skipDeeperThan = indent;
      continue;
    }
    const rest = key.text.slice(role.length);
    // 名前（引用符内）と [ref=…] [box=…] 等の属性を残し、": 値" または ":"（子に値）を除く。
    const head = rest.match(/^((?:\s+"(?:[^"\\]|\\.)*")?(?:\s+\[[^\]]*\])*)/)?.[1] ?? '';
    output.push(item[1] + '- ' + role + head);
    if (rest.slice(head.length).trim().startsWith(':')) skipDeeperThan = indent;
  }
  return output.join('\n');
}

/** YAMLの項目の先頭のキー。引用符付きなら外した文字列と、元の表記・残りを返す。 */
function yamlKey(body: string): { text: string; raw: string; rest: string; quoted: boolean } | null {
  const quote = body[0];
  if (quote !== "'" && quote !== '"') return { text: body, raw: body, rest: '', quoted: false };
  let text = '';
  for (let i = 1; i < body.length; i++) {
    const c = body[i]!;
    if (quote === "'" && c === "'") {
      if (body[i + 1] === "'") { text += "'"; i++; continue; }
      return { text, raw: body.slice(0, i + 1), rest: body.slice(i + 1), quoted: true };
    }
    if (quote === '"' && c === '\\') { text += body[i + 1] ?? ''; i++; continue; }
    if (quote === '"' && c === '"') return { text, raw: body.slice(0, i + 1), rest: body.slice(i + 1), quoted: true };
    text += c;
  }
  return null;
}

type AriaNode = { role?: string; text?: unknown; value?: unknown; children?: unknown[]; [key: string]: unknown };

/** page.ariaSnapshotJSON() の木から入力欄の値を取り除く。 */
export function sanitizeAriaJson<T>(tree: T): T {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    const entry = { ...(node as AriaNode) };
    if (typeof entry.role === 'string' && valueRoles.has(entry.role)) {
      delete entry.text;
      delete entry.value;
      delete entry.children;
      return entry;
    }
    if (Array.isArray(entry.children)) entry.children = entry.children.map(walk);
    return entry;
  };
  return walk(tree) as T;
}

/** 秘密情報の入力欄らしいラベル。 */
export function looksSecretLabel(text: string): boolean {
  return /パスワード|暗証|ＰＩＮ|PIN(?:コード)?|ピン番号|トークン|認証コード|確認コード|ワンタイム|シークレット|password|passcode|passphrase|secret|api[ _-]?key|access[ _-]?key|token|\botp\b/iu
    .test(text.normalize('NFKC'));
}

/** ●●●● のように伏字で表示された値。 */
export function looksMaskedText(text: string): boolean {
  const compact = text.normalize('NFKC').replace(/\s/g, '');
  return compact.length >= 4 && /^(?:[●•*・∙⦁◦·]|\u26AB|\uFE0E)+$/u.test(compact);
}
