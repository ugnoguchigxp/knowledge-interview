import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import type { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import archiver from 'archiver';
import { Document, HeadingLevel, ImageRun, Packer, Paragraph } from 'docx';
import { chromium } from 'playwright';
import { Problem, type Config } from './config.js';
import { generateProject, lintScenario, type CodegenOptions, type GeneratedFile } from './codegen.js';
import type { KnowledgeRevision, ScenarioItem, Segment } from './contracts.js';
import { assetDir, containedPath } from './media.js';
import type { Redactor } from './redact.js';
import type { Asset, Store, StoredEvidence } from './store.js';
import { openVault, projectRedactor, type Vault } from './vault.js';

export const formats = ['html', 'md', 'json', 'jsonl', 'csv', 'vtt', 'srt', 'pdf', 'docx', 'zip'] as const;
export type Format = (typeof formats)[number];
export const templates = {
  guide: '作業手順書', maintenance: '設備保全マニュアル', troubleshooting: 'トラブルシューティング',
  faq: 'FAQ', training: '教育教材', interview: 'インタビュー記録', tacit: '暗黙知一覧',
  decisions: '判断基準一覧', open: '未確認事項一覧', questions: '追加質問票',
} as const;
export type Template = keyof typeof templates;
export type ReportOptions = { audience: 'review' | 'approved'; template: Template; includeOriginal: boolean };

const mime: Record<Format, string> = {
  html: 'text/html; charset=utf-8', md: 'text/markdown; charset=utf-8', json: 'application/json',
  jsonl: 'application/x-ndjson', csv: 'text/csv; charset=utf-8', vtt: 'text/vtt; charset=utf-8',
  srt: 'application/x-subrip', pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', zip: 'application/zip',
};
const includeKinds: Partial<Record<Template, string[]>> = {
  guide: ['手順', '判断基準', '注意', '設定値', '安全'],
  maintenance: ['手順', '判断基準', 'トラブルシューティング', '注意', '例外', '設定値', '構成部品', '品質', '感覚知', '安全'],
  troubleshooting: ['トラブルシューティング', '例外', '判断基準', '感覚知'],
  training: ['手順', '判断基準', '注意', '経験', '品質', '感覚知', '安全'],
  tacit: ['経験', '例外', '感覚知', '判断基準'],
  decisions: ['判断基準', '品質', '設定値'],
  open: ['未解決質問'],
};

export type Report = {
  asset: Asset;
  originalFile: string | null;
  title: string;
  introduction: string;
  generatedAt: string;
  options: ReportOptions;
  items: { id: string; revision: KnowledgeRevision }[];
  evidence: StoredEvidence[];
  segments: Segment[];
};

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (s) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[s]!);
const md = (value: string) => value.replace(/[\\`*_{}[\]()#+.!<>|]/g, '\\$&').replace(/\r?\n/g, ' ');
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';

/** 出力に登録済みの秘密情報の値が含まれていれば、出力を止める（422）。 */
export function guardSecrets(redactor: Redactor, ...parts: (string | Uint8Array)[]) {
  if (parts.some((part) => redactor.contains(part).length)) {
    throw new Problem(422, '出力に登録済みの秘密情報の値が含まれているため、出力を中止しました。該当箇所を伏字にしてから出力してください。');
  }
}

export function timecode(micros: number, separator = '.'): string {
  const millis = Math.max(0, Math.floor(micros / 1000));
  return [Math.floor(millis / 3_600_000), Math.floor(millis / 60_000) % 60, Math.floor(millis / 1000) % 60]
    .map((n) => String(n).padStart(2, '0')).join(':') + separator + String(millis % 1000).padStart(3, '0');
}

function mediaName(e: StoredEvidence) {
  if (e.kind === 'image') return 'frames/' + e.id + '.png';
  if (e.kind === 'video') return 'clips/' + e.id + '.mp4';
  return 'audio/' + e.id + '.wav';
}

export function snapshot(store: Store, assetId: string, actor: string, options: ReportOptions): Report {
  const asset = store.assetFor(assetId, actor, options.includeOriginal ? 'owner' : options.audience === 'review' ? 'editor' : 'viewer');
  const all = options.audience === 'approved' ? store.publicItems(assetId)
    : store.items(assetId).map((item) => ({ id: item.id, revision: item.draft }));
  if (options.audience === 'approved' && !all.length) throw new Problem(409, '公開用に承認済みの知識がありません。');
  const filter = includeKinds[options.template];
  const layout = store.layout(assetId);
  const rank = new Map(layout.order.map((id, index) => [id, index]));
  const active = store.transcript(assetId, asset.transcriptId);
  const stored = store.evidence(assetId);
  const sourceTimes = new Map([...(active?.segments || []), ...stored].map((entry) => [entry.id, entry.startUs]));
  function at(entry: Report['items'][number]) {
    return Math.min(...entry.revision.body.claims.flatMap((claim) => [...claim.segmentIds, ...claim.evidenceIds])
      .map((key) => sourceTimes.get(key) ?? Infinity));
  }
  const items = all.filter(({ revision: { body } }) => {
    if (options.template === 'questions') return body.questions.length > 0;
    if (options.template === 'open') return body.kind === '未解決質問' || body.claims.some((claim) => claim.source === '未確認');
    return !filter || filter.includes(body.kind);
  }).sort((a, b) => (rank.get(a.id) ?? Infinity) - (rank.get(b.id) ?? Infinity) || at(a) - at(b));
  const evidenceIds = new Set(items.flatMap((entry) => entry.revision.body.claims.flatMap((claim) => claim.evidenceIds)));
  const evidence = stored.filter((e) => evidenceIds.has(e.id));
  const segmentIds = new Set(items.flatMap((entry) => entry.revision.body.claims.flatMap((claim) => claim.segmentIds)));
  const segments = options.audience === 'approved'
    ? (active?.segments || []).filter((s) => segmentIds.has(s.id)) : active?.segments || [];
  return {
    asset, options, items, evidence, segments,
    originalFile: options.includeOriginal ? 'original/' + asset.path : null,
    title: (layout.title || asset.name) + ' — ' + templates[options.template],
    introduction: options.audience === 'review' ? layout.introduction : '',
    generatedAt: new Date().toISOString(),
  };
}

export function recheck(store: Store, report: Report, actor: string) {
  store.assetFor(report.asset.id, actor, report.options.includeOriginal ? 'owner'
    : report.options.audience === 'review' ? 'editor' : 'viewer');
  if (report.options.audience === 'approved') {
    const approved = new Set(store.publicItems(report.asset.id).map((item) => item.revision.id));
    if (report.items.some((item) => !approved.has(item.revision.id))) {
      throw new Problem(409, '公開対象の承認状態が変わりました。出力範囲を確認してください。');
    }
  }
  const current = new Set(store.evidence(report.asset.id).map((e) => e.id));
  if (report.evidence.some((e) => !current.has(e.id))) throw new Problem(409, '根拠の一部が削除されました。');
}

function publicJson(report: Report) {
  return {
    schemaVersion: 1, audience: report.options.audience, template: report.options.template, generatedAt: report.generatedAt,
    source: { id: report.asset.id, name: report.asset.name, sha256: report.asset.sha256, file: report.originalFile,
      timeUnit: 'microseconds', originUs: report.asset.info.originUs },
    items: report.items.map(({ id, revision }) => ({ ...revision, id, revisionId: revision.id,
      body: { ...revision.body, related: revision.body.related.filter((id) => report.items.some((i) => i.id === id)) } })),
    evidence: report.evidence.map(({ path: _path, ...e }) => ({ ...e, file: mediaName({ ...e, path: '' }) })),
  };
}

function paragraphs(report: Report) {
  let step = 0;
  return report.items.map(({ id, revision }) => {
    const title = report.options.template === 'guide' && revision.body.kind === '手順'
      ? String(++step) + '. ' + revision.body.title : revision.body.title;
    return { id, title, version: revision.id, category: revision.body.kind,
      conditions: revision.body.conditions, questions: revision.body.questions,
      claims: report.options.template === 'questions' ? [] : revision.body.claims.map((claim) => ({
        ...claim, segments: report.segments.filter((segment) => claim.segmentIds.includes(segment.id)),
        evidence: report.evidence.filter((e) => claim.evidenceIds.includes(e.id)),
      })),
    };
  });
}

function html(report: Report, imageUrls: ReadonlyMap<string, string> = new Map(), bundle = true) {
  const contents = paragraphs(report).map((item) => {
    const claims = item.claims.map((claim) => {
      const quotes = claim.segments.map((s) =>
        '<blockquote><time>' + timecode(s.startUs) + '</time> ' + escapeHtml(s.text) + '</blockquote>').join('');
      const media = claim.evidence.map((e) => {
        const target = imageUrls.get(e.id) || (bundle ? mediaName(e) : '');
        const caption = '<figcaption>' + timecode(e.startUs) + ' · ' + escapeHtml(e.reason) + '</figcaption>';
        if (target && e.kind === 'image') return '<figure><img src="' + escapeHtml(target) + '" alt="原本の証拠画像">' + caption + '</figure>';
        if (target && e.kind === 'video') return '<figure><video controls preload="metadata" src="' + escapeHtml(target) + '"></video>' + caption + '</figure>';
        if (target && e.kind === 'audio') return '<figure><audio controls preload="metadata" src="' + escapeHtml(target) + '"></audio>' + caption + '</figure>';
        return '<p>原本 ' + timecode(e.startUs) + ' · ' + escapeHtml(e.reason) + '</p>';
      }).join('');
      return '<div class="claim"><p>' + escapeHtml(claim.text) + ' <small>' + escapeHtml(claim.source) + '</small></p>' + quotes + media + '</div>';
    }).join('');
    const questions = item.questions.length
      ? '<details open><summary>確認事項</summary><ul>' + item.questions.map((q) => '<li>' + escapeHtml(q) + '</li>').join('') + '</ul></details>' : '';
    return '<section><h2>' + escapeHtml(item.title) + '</h2><p class="meta">' + escapeHtml(item.category)
      + ' · 版 ' + escapeHtml(item.version) + '</p>' + (item.conditions ? '<p>' + escapeHtml(item.conditions) + '</p>' : '')
      + claims + questions + '</section>';
  }).join('');
  const badge = report.options.audience === 'approved' ? '承認済み版' : 'レビュー用';
  const original = bundle && report.originalFile
    ? '<a href="' + escapeHtml(report.originalFile) + '">原本ファイルを開く</a>'
    : '原本ファイルはこの資料に含まれていません。素材IDと時刻から照合できます。';
  const transcript = report.options.template === 'interview'
    ? '<section><h2>文字起こし</h2>' + report.segments.map((s) => '<p><time>' + timecode(s.startUs) + '</time> ' + escapeHtml(s.text) + '</p>').join('') + '</section>' : '';
  return '<!doctype html><html lang="ja"><meta charset="utf-8"><title>' + escapeHtml(report.title) + '</title>'
    + '<meta name="viewport" content="width=device-width,initial-scale=1"><style>'
    + 'body{font:16px/1.65 system-ui,sans-serif;margin:40px auto;max-width:900px;padding:0 20px;color:#17202a}'
    + 'h1{line-height:1.3}section{border-top:1px solid #cbd8da;margin-top:24px;break-inside:avoid}'
    + '.meta,small,figcaption,time{color:#40565c}blockquote{border-left:3px solid #73aaa5;padding-left:12px;margin-left:0}'
    + 'img,video{max-width:100%;max-height:430px}figure{margin:12px 0}small{margin-left:8px}'
    + '</style><main><p class="meta">' + badge + '</p><h1>' + escapeHtml(report.title) + '</h1><p>'
    + escapeHtml(report.asset.name) + ' · 素材ID ' + report.asset.id + '</p><p>' + original + '</p><p class="meta">'
    + report.generatedAt + '</p>' + (report.introduction ? '<p style="white-space:pre-wrap">' + escapeHtml(report.introduction) + '</p>' : '')
    + (contents || '<p>この資料に該当する知識はありません。</p>') + transcript + '</main></html>';
}

function markdown(report: Report) {
  const lines = ['# ' + md(report.title), '', report.options.audience === 'review' ? 'レビュー用' : '承認済み版',
    '', '素材ID ' + report.asset.id + ' · 原本 ' + md(report.asset.name), ''];
  if (report.originalFile) lines.push('[原本](' + report.originalFile + ')', '');
  if (report.introduction) lines.push(...report.introduction.split('\n').map(md), '');
  for (const item of paragraphs(report)) {
    lines.push('## ' + md(item.title), '', md(item.category) + ' · 版 ' + item.version, '');
    if (item.conditions) lines.push(md(item.conditions), '');
    for (const claim of item.claims) {
      lines.push(md(claim.text) + '（' + claim.source + '）', '');
      for (const s of claim.segments) lines.push('> ' + timecode(s.startUs) + ' ' + md(s.text), '');
      for (const e of claim.evidence) {
        const prefix = e.kind === 'image' ? '!' : '';
        lines.push(prefix + '[' + timecode(e.startUs) + ' ' + md(e.reason) + '](' + mediaName(e) + ')', '');
      }
    }
    if (item.questions.length) lines.push(...item.questions.map((question) => '- ' + md(question)), '');
  }
  if (report.options.template === 'interview') lines.push('## 文字起こし', '',
    ...report.segments.flatMap((segment) => ['- ' + timecode(segment.startUs) + ' ' + md(segment.text)]), '');
  return lines.join('\n');
}

function subtitles(report: Report, srt: boolean) {
  const separator = srt ? ',' : '.';
  const cues = report.segments.map((s, i) => [
    ...(srt ? [String(i + 1)] : []), timecode(s.startUs, separator) + ' --> ' + timecode(s.endUs, separator),
    s.text.replaceAll('-->', '→').replace(/<[^>]*>/g, '').replace(/\r?\n/g, ' '),
  ].join('\n'));
  return (srt ? '' : 'WEBVTT\n\n') + cues.join('\n\n') + '\n';
}

function csv(report: Report) {
  const safe = (value: string) => {
    const cell = /^[ \t\r\n]*[=+\-@]/u.test(value) ? "'" + value : value;
    return '"' + cell.replaceAll('"', '""') + '"';
  };
  return ['知識ID,版,種類,題名,根拠時刻,記述', ...paragraphs(report).flatMap((item) => item.claims.map((claim) => [
    item.id, item.version, item.category, item.title,
    [...claim.segments.map((s) => timecode(s.startUs)), ...claim.evidence.map((e) => timecode(e.startUs))].join(' / '),
    claim.text,
  ].map(safe).join(',')))].join('\r\n') + '\r\n';
}

async function embedded(config: Config, report: Report) {
  const images = new Map<string, string>();
  let total = 0;
  for (const e of report.evidence) {
    if (e.kind !== 'image') continue;
    const target = containedPath(assetDir(config, e.assetId), e.path);
    total += (await stat(target)).size;
    if (total > 80_000_000) throw new Problem(413, '埋め込み画像の容量を超えています。Knowledge Packageを利用してください。');
    images.set(e.id, 'data:image/png;base64,' + (await readFile(target)).toString('base64'));
  }
  return images;
}

async function docx(config: Config, report: Report) {
  const children = [new Paragraph({ text: report.title, heading: HeadingLevel.TITLE }),
    new Paragraph((report.options.audience === 'review' ? 'レビュー用' : '承認済み版') + ' · ' + report.asset.id)];
  if (report.introduction) children.push(...report.introduction.split('\n').map((line) => new Paragraph(line)));
  for (const item of paragraphs(report)) {
    children.push(new Paragraph({ text: item.title, heading: HeadingLevel.HEADING_1 }),
      new Paragraph(item.category + ' · 版 ' + item.version));
    if (item.conditions) children.push(new Paragraph(item.conditions));
    for (const claim of item.claims) {
      children.push(new Paragraph(claim.text + '（' + claim.source + '）'));
      for (const s of claim.segments) children.push(new Paragraph(timecode(s.startUs) + ' ' + s.text));
      for (const e of claim.evidence) {
        children.push(new Paragraph(timecode(e.startUs) + ' ' + e.reason));
        if (e.kind === 'image') {
          const buffer = await readFile(containedPath(assetDir(config, e.assetId), e.path));
          const width = buffer.readUInt32BE(16);
          const height = buffer.readUInt32BE(20);
          const scale = Math.min(540 / width, 370 / height, 1);
          children.push(new Paragraph({ children: [new ImageRun({
            type: 'png', data: buffer, transformation: { width: Math.round(width * scale), height: Math.round(height * scale) },
          })] }));
        }
      }
    }
    for (const q of item.questions) children.push(new Paragraph('確認事項　' + q));
  }
  if (report.options.template === 'interview') {
    children.push(new Paragraph({ text: '文字起こし', heading: HeadingLevel.HEADING_1 }));
    for (const s of report.segments) children.push(new Paragraph(timecode(s.startUs) + ' ' + s.text));
  }
  return Packer.toBuffer(new Document({ sections: [{ children }] }));
}

async function pdf(config: Config, report: Report) {
  const content = html(report, await embedded(config, report), false);
  const browser = await chromium.launch({ executablePath: config.chromium, headless: true, timeout: 25_000 });
  try {
    const page = await browser.newPage({ offline: true });
    await page.setContent(content, { timeout: 30_000, waitUntil: 'load' });
    return await page.pdf({ format: 'A4', printBackground: true, margin: { top: '12mm', bottom: '12mm' } });
  } finally {
    await browser.close();
  }
}

async function zip(config: Config, report: Report, stream: Writable, redactor: Redactor) {
  const archive = archiver('zip', { zlib: { level: 5 } });
  archive.on('warning', (error) => archive.destroy(error));
  archive.on('error', (error) => stream.destroy(error));
  archive.pipe(stream);
  const done = finished(stream);
  // Attach the listener before production so stream errors can't go unhandled.
  void done.catch(() => {});
  try {
    // 圧縮前の本文を検査する（圧縮後のバイト列では値を照合できない）。
    const add = (content: string, name: string) => { guardSecrets(redactor, content); archive.append(content, { name }); };
    add(html(report), 'index.html');
    add(markdown(report), 'report.md');
    add(json(publicJson(report)), 'knowledge.json');
    add(json({ version: 1, title: report.title, generatedAt: report.generatedAt, audience: report.options.audience,
      original: report.originalFile, entrypoint: 'index.html', references: 'evidence/source-mapping.json' }), 'manifest.json');
    add(subtitles(report, false), 'transcript.vtt');
    add(json(report.segments), 'transcript.json');
    add(json(report.items.flatMap(({ id, revision }) => revision.body.questions.map((text) => ({ id, text })))), 'questions.json');
    add(json(publicJson(report).evidence), 'evidence/source-mapping.json');
    archive.append(await docx(config, report), { name: 'report.docx' });
    archive.append(await pdf(config, report), { name: 'report.pdf' });
    for (const e of report.evidence) archive.file(containedPath(assetDir(config, e.assetId), e.path), { name: mediaName(e) });
    if (report.originalFile) archive.file(containedPath(assetDir(config, report.asset.id), report.asset.path), { name: report.originalFile });
    await archive.finalize();
    await done;
  } catch (error) {
    archive.abort();
    stream.destroy();
    await done.catch(() => {});
    throw error;
  }
}

export async function writeReport(
  config: Config, store: Store, assetId: string, actor: string, format: Format, options: ReportOptions,
  vault: Vault = openVault(config),
) {
  if (options.includeOriginal && format !== 'zip') throw new Problem(400, '原本はKnowledge Packageに同梱できます。');
  const report = snapshot(store, assetId, actor, options);
  const redactor = await projectRedactor(vault, report.asset.projectId, store.secretInfos(report.asset.projectId).map((s) => s.name));
  // docx・pdf・zipは圧縮されるため、元になる本文を先に検査する。
  guardSecrets(redactor, JSON.stringify({
    title: report.title, introduction: report.introduction, name: report.asset.name,
    items: report.items.map((entry) => entry.revision.body), segments: report.segments, evidence: report.evidence.map((e) => e.reason),
  }));
  const dir = await mkdtemp(join(tmpdir(), 'ki-export-'));
  const path = join(dir, 'report.' + format);
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    switch (format) {
      case 'html': await writeFile(path, html(report, await embedded(config, report), false)); break;
      case 'md': await writeFile(path, markdown(report)); break;
      case 'json': await writeFile(path, json(publicJson(report))); break;
      case 'jsonl': {
        const data = publicJson(report);
        await writeFile(path, data.items.map((entry) => JSON.stringify({
          sourceId: report.asset.id, sourceSha256: report.asset.sha256, ...entry,
          evidence: data.evidence.filter((media) => entry.body.claims.some((claim) => claim.evidenceIds.includes(media.id))),
          segments: report.segments.filter((segment) => entry.body.claims.some((claim) => claim.segmentIds.includes(segment.id))),
        })).join('\n') + '\n');
        break;
      }
      case 'csv': await writeFile(path, '\uFEFF' + csv(report)); break;
      case 'vtt': await writeFile(path, subtitles(report, false)); break;
      case 'srt': await writeFile(path, subtitles(report, true)); break;
      case 'docx': await writeFile(path, await docx(config, report)); break;
      case 'pdf': await writeFile(path, await pdf(config, report)); break;
      case 'zip': {
        await zip(config, report, createWriteStream(path, { mode: 0o600 }), redactor);
        break;
      }
    }
    if (!['docx', 'pdf', 'zip'].includes(format)) guardSecrets(redactor, await readFile(path));
    recheck(store, report, actor);
    return { path, mime: mime[format], size: (await stat(path)).size, cleanup, stream: () => createReadStream(path) };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

let runtimeText: Promise<string> | undefined;
/** 生成するプロジェクトに同梱する ki-runtime.ts。ビルド後（dist/src）とtsx実行（src）の両方で探す。 */
function runtimeSource() {
  runtimeText ??= (async () => {
    for (const path of ['../../runtime/ki-runtime.ts', '../runtime/ki-runtime.ts']) {
      const file = fileURLToPath(new URL(path, import.meta.url));
      if (existsSync(file)) return readFile(file, 'utf8');
    }
    throw new Problem(500, '実行補助（ki-runtime.ts）が見つかりません。');
  })();
  runtimeText.catch(() => { runtimeText = undefined; });
  return runtimeText;
}

/** シナリオの版からPlaywrightのプロジェクトを生成する。生成できない場合は files が空で、理由が problems に入る。 */
export async function generateScenario(
  store: Store, item: ScenarioItem, asset: Asset, revisionId: string, audience: CodegenOptions['audience'],
) {
  const revision = store.scenarioRevisionOf(item.id, revisionId);
  const secrets = store.secretInfos(asset.projectId);
  const problems = lintScenario(revision.body, secrets.map((secret) => secret.name));
  let files: GeneratedFile[] = [];
  try {
    files = generateProject(revision.body, {
      scenarioId: item.id, revisionId: revision.id, projectId: asset.projectId, sourceName: asset.name, audience,
      secrets: secrets.map(({ name, kind, origins, passwordOnly }) => ({ name, kind, origins, passwordOnly })),
      generatedAt: new Date().toISOString(),
    }, await runtimeSource());
  } catch (error) {
    if (error instanceof Problem) throw error;
    if (!problems.length) problems.push('コードを生成できませんでした。');
  }
  return { revision, files, problems };
}

/**
 * シナリオのZIP（生成コード一式。review は前後の証拠画像を evidence/ に含む）を一時ファイルに作る。
 * 圧縮の前に各ファイルを登録済みの秘密情報の値で検査し、見つかれば出力しない。
 */
export async function writeScenario(
  config: Config, store: Store, scenarioId: string, actor: string, audience: 'review' | 'approved', vault: Vault = openVault(config),
) {
  const role = audience === 'review' ? 'editor' : 'viewer';
  const { item, asset } = store.scenarioFor(scenarioId, actor, role);
  if (audience === 'approved' && !item.publishedId) throw new Problem(409, '承認済みの操作手順がありません。');
  const { revision, files, problems } = await generateScenario(store, item, asset, audience === 'approved' ? item.publishedId! : item.draftId, audience);
  if (!files.length) throw new Problem(422, 'コードを生成できません。' + problems.join(' '));
  const images: { name: string; path: string }[] = [];
  if (audience === 'review') {
    const stored = new Map(store.evidence(asset.id).map((entry) => [entry.id, entry]));
    for (const [index, step] of revision.body.steps.entries()) for (const side of ['before', 'after'] as const) {
      const entry = step.evidence[side] ? stored.get(step.evidence[side]!) : undefined;
      // ZIPの項目名に利用者が編集できるIDを使わない（../ による展開先外への書き込みを防ぐ）
      const label = String(index + 1).padStart(3, '0') + '-' + step.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
      if (entry?.kind === 'image') images.push({ name: 'evidence/' + label + '-' + side + '.png', path: containedPath(assetDir(config, asset.id), entry.path) });
    }
  }
  const redactor = await projectRedactor(vault, asset.projectId, store.secretInfos(asset.projectId).map((secret) => secret.name));
  for (const file of files) guardSecrets(redactor, file.path, file.content);
  const dir = await mkdtemp(join(tmpdir(), 'ki-scenario-'));
  const path = join(dir, 'scenario.zip');
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    const out = createWriteStream(path, { mode: 0o600 });
    const done = finished(out);
    void done.catch(() => {});
    const archive = archiver('zip', { zlib: { level: 5 } });
    archive.on('error', (error) => out.destroy(error));
    archive.pipe(out);
    for (const file of files) archive.append(file.content, { name: file.path });
    for (const image of images) archive.file(image.path, { name: image.name });
    await archive.finalize();
    await done;
    store.scenarioFor(scenarioId, actor, role);
    return { path, mime: 'application/zip', size: (await stat(path)).size, cleanup, stream: () => createReadStream(path),
      filename: 'scenario-' + item.id.slice(0, 8) + '-' + audience + '.zip' };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
