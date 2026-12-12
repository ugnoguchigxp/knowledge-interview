/**
 * URLの記録（録画とは別に渡す、時刻とURLの列）。
 *
 * 画面録画にはURLが写らないことが多い（Playwrightの録画はページの中だけ、Teamsの共有は解像度やウィンドウの範囲による）。
 * そこで、録画の開始からの時刻とURLの組を別に受け取り、開くURL・接続先・遷移後のURLの確認に使う。
 * ブラウザに依存しないため、サーバー・CLI・画面で共用する。
 */
import type { NavigationEntry } from './contracts.js';

export const maxNavigationEntries = 500;
/** 録画の長さの上限（24時間） */
export const maxNavigationUs = 24 * 3600 * 1_000_000;

/**
 * パスの区切りがトークンらしいか（パスワード再設定や招待のリンクなど）。大文字・小文字・数字が混ざる20文字以上の並び、
 * 24文字以上の16進数、UUID。記事名のような %xx の並びや、小文字とハイフンの見出し（slug）は含めない。
 */
function tokenLike(segment: string): boolean {
  if (segment.includes('%')) return false;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return true;
  if (/^[0-9a-f]{24,}$/i.test(segment)) return true;
  return segment.length >= 20 && /^[A-Za-z0-9_~.-]+$/.test(segment) && /[A-Z]/.test(segment) && /[a-z]/.test(segment) && /[0-9]/.test(segment);
}

/**
 * URLを保存できる形にする。http(s)だけを受け付け、利用者名・パスワード、クエリ（?以降）とフラグメント（#以降）は捨てる。
 * クエリにはセッションやワンタイムのトークンが入ることがあるため保存しない。パスの中のトークンらしい区切りがあれば、
 * その手前までにする（例 /reset/AbC…123 → /reset/）。受け付けられなければ null。
 */
export function cleanUrl(text: string): string | null {
  let url: URL;
  try { url = new URL(text.trim()); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (!url.hostname || url.username || url.password) return null;
  if (url.origin.length > 200) return null;
  const segments = url.pathname.split('/');
  const cut = segments.findIndex(tokenLike);
  const path = cut < 0 ? url.pathname : segments.slice(0, cut).join('/') + '/';
  const clean = url.origin + path;
  return clean.length <= 2000 ? clean : null;
}

/** 「h:mm:ss.sss」「mm:ss」「12.5」「12.5s」「1500ms」を μs にする。 */
function parseTime(text: string): number | null {
  const value = text.trim();
  let match = /^(\d+(?:\.\d+)?)\s*ms$/i.exec(value);
  if (match) return Math.round(Number(match[1]) * 1000);
  match = /^(\d+(?:\.\d+)?)\s*s?$/i.exec(value);
  if (match) return Math.round(Number(match[1]) * 1_000_000);
  match = /^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/.exec(value);
  if (match) return Math.round(((Number(match[1]) * 60 + Number(match[2])) * 60 + Number(match[3])) * 1_000_000);
  match = /^(\d+):(\d{1,2}(?:\.\d+)?)$/.exec(value);
  if (match) return Math.round((Number(match[1]) * 60 + Number(match[2])) * 1_000_000);
  return null;
}

type Parsed = { entries: NavigationEntry[]; problems: string[] };

function finish(raw: { atUs: number; url: string; line: string }[], problems: string[]): Parsed {
  const entries: NavigationEntry[] = [];
  for (const entry of raw.sort((a, b) => a.atUs - b.atUs)) {
    if (!Number.isFinite(entry.atUs) || entry.atUs > maxNavigationUs) { problems.push(entry.line + ': 時刻が範囲外です。'); continue; }
    // 記録の基準がわずかに遅い（録画の開始より前の時刻になる）ことがある。録画の開始とみなす
    entry.atUs = Math.max(0, entry.atUs);
    const url = cleanUrl(entry.url);
    if (!url) { problems.push(entry.line + ': http(s) のURLとして読めません（利用者名やパスワードを含むURLは使えません）。'); continue; }
    // 同じURLが続く記録（同じページ内の再描画、クエリだけの変化）はまとめる
    if (entries.at(-1)?.url === url) continue;
    entries.push({ atUs: Math.round(entry.atUs), url });
  }
  if (entries.length > maxNavigationEntries) problems.push('記録は ' + maxNavigationEntries + ' 件までです。それより後は使いません。');
  return { entries: entries.slice(0, maxNavigationEntries), problems };
}

/**
 * URLの記録を読む。次の形式を受け付ける。
 *
 * - JSON: `[{ "atMs": 0, "url": "https://..." }, ...]`、または `{ "startedAt": "ISO時刻", "entries": [...] }`。
 *   各項目の時刻は `atMs`、`atUs`、`at`（秒または "mm:ss"）、`time`（ISO時刻。startedAt からの差）のいずれか。
 * - テキスト: 1行に「時刻 URL」（例 `0:00 https://example.com/`、`12.5 https://...`）。時刻を省いた1行目は録画の開始（0秒）とする。
 */
export function parseNavigationLog(text: string): Parsed {
  const problems: string[] = [];
  const trimmed = text.trim();
  if (!trimmed) return { entries: [], problems };
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let data: unknown;
    try { data = JSON.parse(trimmed); } catch { return { entries: [], problems: ['JSONとして読めません。'] }; }
    const object = data && typeof data === 'object' && !Array.isArray(data) ? data as Record<string, unknown> : null;
    const list = Array.isArray(data) ? data : Array.isArray(object?.entries) ? object.entries as unknown[] : null;
    if (!list) return { entries: [], problems: ['entries の配列がありません。'] };
    const started = typeof object?.startedAt === 'string' ? Date.parse(object.startedAt) : NaN;
    const raw: { atUs: number; url: string; line: string }[] = [];
    list.forEach((item, index) => {
      const line = (index + 1) + '件目';
      if (!item || typeof item !== 'object') { problems.push(line + ': 形式が違います。'); return; }
      const entry = item as Record<string, unknown>;
      if (typeof entry.url !== 'string') { problems.push(line + ': url がありません。'); return; }
      let atUs: number | null = null;
      if (typeof entry.atUs === 'number') atUs = entry.atUs;
      else if (typeof entry.atMs === 'number') atUs = entry.atMs * 1000;
      else if (typeof entry.at === 'number') atUs = entry.at * 1_000_000;
      else if (typeof entry.at === 'string') atUs = parseTime(entry.at);
      else if (typeof entry.time === 'string' && Number.isFinite(started)) {
        const time = Date.parse(entry.time);
        atUs = Number.isFinite(time) ? (time - started) * 1000 : null;
      } else if (index === 0 && entry.atUs === undefined && entry.atMs === undefined && entry.at === undefined && entry.time === undefined) atUs = 0;
      if (atUs === null) { problems.push(line + ': 時刻（atMs、atUs、at、または startedAt と time）がありません。'); return; }
      raw.push({ atUs, url: entry.url, line });
    });
    return finish(raw, problems);
  }
  const raw: { atUs: number; url: string; line: string }[] = [];
  trimmed.split(/\r?\n/).forEach((source, index) => {
    const value = source.trim();
    if (!value || value.startsWith('#')) return;
    const line = (index + 1) + '行目';
    const match = /^(\S+)\s+(\S+)$/.exec(value);
    if (match && /^https?:/i.test(match[2]!)) {
      const atUs = parseTime(match[1]!);
      if (atUs === null) { problems.push(line + ': 時刻を読めません（例 0:12、12.5）。'); return; }
      raw.push({ atUs, url: match[2]!, line });
    } else if (/^https?:\S+$/i.test(value) && raw.length === 0) {
      raw.push({ atUs: 0, url: value, line });
    } else {
      problems.push(line + ': 「時刻 URL」の形で書いてください（時刻を省けるのは最初の1行だけです）。');
    }
  });
  return finish(raw, problems);
}

/** 画面に表示する形（1行に「m:ss.sss URL」、1時間以上は「h:mm:ss.sss URL」）。読み直すと同じ時刻（ミリ秒まで）になる。 */
export function formatNavigationLog(entries: readonly NavigationEntry[]): string {
  return entries.map((entry) => {
    const ms = Math.round(entry.atUs / 1000);
    const hours = Math.floor(ms / 3_600_000);
    const minutes = Math.floor(ms / 60_000) % 60;
    const seconds = (ms % 60_000) / 1000;
    const secondText = (seconds < 10 ? '0' : '') + seconds.toFixed(3).replace(/\.?0+$/, '');
    return (hours ? hours + ':' + String(minutes).padStart(2, '0') : String(minutes)) + ':' + secondText + ' ' + entry.url;
  }).join('\n');
}

/** 時刻 atUs の時点で表示していたURL（記録の前なら null）。 */
export function urlAt(entries: readonly NavigationEntry[], atUs: number): string | null {
  let current: string | null = null;
  for (const entry of entries) {
    if (entry.atUs > atUs) break;
    current = entry.url;
  }
  return current;
}
