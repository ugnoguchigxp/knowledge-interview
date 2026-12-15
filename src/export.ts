import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import archiver from 'archiver';
import { Document, HeadingLevel, ImageRun, Packer, Paragraph } from 'docx';
import { chromium } from 'playwright';
import sharp from 'sharp';
import { Problem, type Config } from './config.js';
import { addBraveRunner } from './brave/export.js';
import { generateProject, lintScenario, type CodegenOptions, type GeneratedFile } from './codegen.js';
import { kinds, type KnowledgeRevision, type ScenarioItem, type Segment } from './contracts.js';
import { assetDir, containedPath } from './media.js';
import { isSceneImage, lectureStates, sceneLabels, timelineRows } from './scene-timeline.js';
import type { Redactor } from './redact.js';
import type { Asset, Store, StoredEvidence } from './store.js';
import { openVault, projectRedactor, type Vault } from './vault.js';

// 単体の本文・JSON・字幕は Knowledge Package（ZIP）に同梱する。
export const formats = ['zip', 'pdf', 'docx'] as const;
export type Format = (typeof formats)[number];
export const templates = {
  guide: '作業手順書', maintenance: '設備保全マニュアル', troubleshooting: 'トラブルシューティング',
  faq: 'FAQ', training: '教育教材', interview: 'インタビュー記録', tacit: '暗黙知一覧',
  decisions: '判断基準一覧', open: '未確認事項一覧', questions: '追加質問票',
} as const;
export type Template = keyof typeof templates;
export type ReportOptions = { audience: 'review' | 'approved'; template: Template };

const mime: Record<Format, string> = {
  pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', zip: 'application/zip',
};
const includeKinds: Partial<Record<Template, string[]>> = {
  guide: ['手順', '判断基準', '注意', '設定値', '安全'],
  maintenance: ['手順', '判断基準', 'トラブルシューティング', '注意', '例外', '設定値', '構成部品', '品質', '感覚知', '安全'],
  troubleshooting: ['トラブルシューティング', '例外', '判断基準', '感覚知'],
  training: kinds.filter(kind => kind !== '未解決質問'),
  tacit: ['経験', '例外', '感覚知', '判断基準'],
  decisions: ['判断基準', '品質', '設定値'],
  open: ['未解決質問'],
};

export type Report = {
  asset: Asset;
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

/** パッケージに同梱する根拠画像の名前。動画・音声は重いため同梱せず、時刻と理由だけを記載する。 */
function mediaName(e: Pick<StoredEvidence, 'id' | 'kind'>) {
  return e.kind === 'image' ? 'frames/' + e.id + '.webp' : null;
}

export function snapshot(store: Store, assetId: string, actor: string, options: ReportOptions): Report {
  const asset = store.assetFor(assetId, actor, options.audience === 'review' ? 'editor' : 'viewer');
  const all = options.audience === 'approved' ? store.publicItems(assetId)
    : store.items(assetId).map((item) => ({ id: item.id, revision: item.draft }));
  if (options.audience === 'approved' && !all.length) throw new Problem(409, '公開用に承認済みの知識がありません。');
  const filter = includeKinds[options.template];
  const layout = store.layout(assetId);
  const topic = options.template === 'training' && options.audience === 'review' ? store.projectContext(asset.projectId) : null;
  const intro = [topic?.learners && '学ぶ人　' + topic.learners, topic?.goal && '目標　' + topic.goal].filter(Boolean).join('\n');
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
    asset, options, evidence, segments,
    items: options.template === 'training' ? items.map(({ id, revision }) => ({
      id, revision: { ...revision, body: { ...revision.body, questions: [] } },
    })) : items,
    title: (layout.title || topic?.name || asset.name) + ' — ' + templates[options.template],
    introduction: options.audience === 'review' ? layout.introduction || intro : '',
    generatedAt: new Date().toISOString(),
  };
}

export function recheck(store: Store, report: Report, actor: string) {
  store.assetFor(report.asset.id, actor, report.options.audience === 'review' ? 'editor' : 'viewer');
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
    schemaVersion: 2, audience: report.options.audience, template: report.options.template, generatedAt: report.generatedAt,
    source: { id: report.asset.id, name: report.asset.name, sha256: report.asset.sha256,
      timeUnit: 'microseconds', originUs: report.asset.info.originUs },
    items: report.items.map(({ id, revision }) => ({ ...revision, id, revisionId: revision.id,
      body: { ...revision.body, related: revision.body.related.filter((id) => report.items.some((i) => i.id === id)) } })),
    evidence: report.evidence.map(({ path: _path, ...e }) => ({ ...e, file: mediaName(e) })),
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

/** imageUrls を渡すと画像を埋め込み（PDF用）、渡さないとパッケージ内の画像を相対パスで参照する。 */
function html(report: Report, imageUrls?: ReadonlyMap<string, string>) {
  const contents = paragraphs(report).map((item) => {
    const claims = item.claims.map((claim) => {
      const quotes = claim.segments.map((s) =>
        '<blockquote><time>' + timecode(s.startUs) + '</time> ' + escapeHtml(s.text) + '</blockquote>').join('');
      const media = claim.evidence.map((e) => {
        const target = imageUrls ? imageUrls.get(e.id) : mediaName(e);
        const caption = '<figcaption>' + timecode(e.startUs) + ' · ' + escapeHtml(e.reason) + '</figcaption>';
        if (target && e.kind === 'image') return '<figure><img src="' + escapeHtml(target) + '" alt="原本の証拠画像">' + caption + '</figure>';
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
  const original = '原本ファイルはこの資料に含まれていません。素材IDと時刻から照合できます。';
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
  if (report.introduction) lines.push(...report.introduction.split('\n').map(md), '');
  for (const item of paragraphs(report)) {
    lines.push('## ' + md(item.title), '', md(item.category) + ' · 版 ' + item.version, '');
    if (item.conditions) lines.push(md(item.conditions), '');
    for (const claim of item.claims) {
      lines.push(md(claim.text) + '（' + claim.source + '）', '');
      for (const s of claim.segments) lines.push('> ' + timecode(s.startUs) + ' ' + md(s.text), '');
      for (const e of claim.evidence) {
        const file = mediaName(e);
        const label = timecode(e.startUs) + ' ' + md(e.reason);
        lines.push(file ? '![' + label + '](' + file + ')' : '原本 ' + label, '');
      }
    }
    if (item.questions.length) lines.push(...item.questions.map((question) => '- ' + md(question)), '');
  }
  if (report.options.template === 'interview') lines.push('## 文字起こし', '',
    ...report.segments.flatMap((segment) => ['- ' + timecode(segment.startUs) + ' ' + md(segment.text)]), '');
  return lines.join('\n');
}

function subtitles(report: Pick<Report, 'segments'>, srt: boolean) {
  const separator = srt ? ',' : '.';
  const cues = report.segments.map((s, i) => [
    ...(srt ? [String(i + 1)] : []), timecode(s.startUs, separator) + ' --> ' + timecode(s.endUs, separator),
    s.text.replaceAll('-->', '→').replace(/<[^>]*>/g, '').replace(/\r?\n/g, ' '),
  ].join('\n'));
  return (srt ? '' : 'WEBVTT\n\n') + cues.join('\n\n') + '\n';
}

/** 根拠画像を非可逆で縮める（パッケージはWebP品質85、PDF・DOCXはJPEG品質75）。
 * 解像度は保ち、画面の小さな文字も読めるようにする。無劣化の画像は素材の保存先に残る。 */
const compressed = (config: Config, e: StoredEvidence, format: 'webp' | 'jpeg') => {
  const image = sharp(containedPath(assetDir(config, e.assetId), e.path), { limitInputPixels: 40_000_000 }).rotate();
  return (format === 'webp' ? image.webp({ quality: 85 }) : image.flatten({ background: '#ffffff' }).jpeg({ quality: 75, mozjpeg: true }))
    .toBuffer({ resolveWithObject: true });
};

// ChromiumはWebPをPDFへ展開して格納するため、PDFではそのまま格納されるJPEGを使う。
async function embedded(config: Config, report: Report) {
  const images = new Map<string, string>();
  let total = 0;
  for (const e of report.evidence) {
    if (e.kind !== 'image') continue;
    const { data } = await compressed(config, e, 'jpeg');
    total += data.length;
    if (total > 80_000_000) throw new Problem(413, '埋め込み画像の容量を超えています。Knowledge Package（ZIP）で出力するか、対象を絞ってください。');
    images.set(e.id, 'data:image/jpeg;base64,' + data.toString('base64'));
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
          // WordはWebPを表示できないため、JPEGで埋め込む。
          const { data, info: { width, height } } = await compressed(config, e, 'jpeg');
          const scale = Math.min(540 / width, 370 / height, 1);
          children.push(new Paragraph({ children: [new ImageRun({
            type: 'jpg', data, transformation: { width: Math.round(width * scale), height: Math.round(height * scale) },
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
  const content = html(report, await embedded(config, report));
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
    add(json({ version: 2, title: report.title, generatedAt: report.generatedAt, audience: report.options.audience,
      entrypoint: 'index.html', document: 'report.md', knowledge: 'knowledge.json',
      transcript: ['transcript.json', 'transcript.vtt'], images: 'frames/' }), 'manifest.json');
    add(json(report.segments), 'transcript.json');
    add(subtitles(report, false), 'transcript.vtt');
    // 画像はWebPで同梱する。PDF・DOCXの重複と、重い動画・音声・原本は入れない。
    for (const e of report.evidence) {
      const name = mediaName(e);
      if (name) archive.append((await compressed(config, e, 'webp')).data, { name, store: true });
    }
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
  const report = snapshot(store, assetId, actor, options);
  const redactor = await projectRedactor(vault, report.asset.projectId, store.secretInfos(report.asset.projectId).map((s) => s.name));
  // どの形式も圧縮されるため、元になる本文を先に検査する。
  guardSecrets(redactor, JSON.stringify({
    title: report.title, introduction: report.introduction, name: report.asset.name,
    items: report.items.map((entry) => entry.revision.body), segments: report.segments, evidence: report.evidence.map((e) => e.reason),
  }));
  const dir = await mkdtemp(join(tmpdir(), 'ki-export-'));
  const path = join(dir, 'report.' + format);
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    switch (format) {
      case 'docx': await writeFile(path, await docx(config, report)); break;
      case 'pdf': await writeFile(path, await pdf(config, report)); break;
      case 'zip': {
        await zip(config, report, createWriteStream(path, { mode: 0o600 }), redactor);
        break;
      }
    }
    recheck(store, report, actor);
    return { path, mime: mime[format], size: (await stat(path)).size, cleanup, stream: () => createReadStream(path) };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

let runtimeText: Promise<string> | undefined;
/** 生成するプロジェクトに同梱する ki-runtime.ts。 */
function runtimeSource() {
  runtimeText ??= readFile(new URL('../runtime/ki-runtime.ts', import.meta.url), 'utf8').catch(() => {
    runtimeText = undefined;
    throw new Problem(500, '実行補助（ki-runtime.ts）が見つかりません。');
  });
  return runtimeText;
}

/** シナリオの版からPlaywrightのプロジェクトを生成する。生成できない場合は files が空で、理由が problems に入る。 */
export async function generateScenario(
  store: Store, item: ScenarioItem, asset: Asset, revisionId: string, audience: CodegenOptions['audience'], scriptOnly = false,
) {
  const revision = store.scenarioRevisionOf(item.id, revisionId);
  const secrets = store.secretInfos(asset.projectId);
  const problems = lintScenario(revision.body, secrets.map((secret) => secret.name));
  let files: GeneratedFile[] = [];
  try {
    files = generateProject(revision.body, {
      scenarioId: item.id, revisionId: revision.id, projectId: asset.projectId, sourceName: asset.name, audience, scriptOnly,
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
  config: Config, store: Store, scenarioId: string, actor: string, audience: 'review' | 'approved', vault: Vault = openVault(config), scriptOnly = false,
) {
  const role = audience === 'review' ? 'editor' : 'viewer';
  const { item, asset } = store.scenarioFor(scenarioId, actor, role);
  if (audience === 'approved' && !item.publishedId) throw new Problem(409, '承認済みの操作手順がありません。');
  const { revision, files, problems } = await generateScenario(store, item, asset, audience === 'approved' ? item.publishedId! : item.draftId, audience, scriptOnly);
  if (!files.length) throw new Problem(422, 'コードを生成できません。' + problems.join(' '));
  if (scriptOnly && !problems.length && !config.tokens.size && store.access(asset.projectId, actor) === 'owner') {
    await addBraveRunner(files, revision.body);
  }
  const images: { name: string; path: string }[] = [];
  if (audience === 'review' && !scriptOnly) {
    const stored = new Map(store.evidence(asset.id).map((entry) => [entry.id, entry]));
    for (const [index, step] of revision.body.steps.entries()) for (const side of ['before', 'after'] as const) {
      const entry = step.evidence[side] ? stored.get(step.evidence[side]!) : undefined;
      // ZIPの項目名に利用者が編集できるIDを使わない（../ による展開先外への書き込みを防ぐ）
      const label = String(index + 1).padStart(3, '0') + '-' + step.id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40);
      if (entry?.kind === 'image') images.push({ name: 'evidence/' + label + '-' + side + (entry.path.endsWith('.webp') ? '.webp' : '.png'), path: containedPath(assetDir(config, asset.id), entry.path) });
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
      filename: 'scenario-' + item.id.slice(0, 8) + '-' + (scriptOnly ? 'script' : audience) + '.zip' };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** 編集者向けの時系列。承認用の資料と分け、無音区間も全出現を原本時刻で記録する。 */
export async function writeTimeline(config: Config, store: Store, assetId: string, actor: string, vault: Vault = openVault(config)) {
  const asset = store.assetFor(assetId, actor, 'editor');
  const redactor = await projectRedactor(vault, asset.projectId, store.secretInfos(asset.projectId).map(s => s.name));
  const segments = redactor.segments(store.transcript(assetId, asset.transcriptId)?.segments ?? []).segments;
  const stored = store.evidence(assetId);
  const sources = new Map(stored.map(e => [e.id, e.path]));
  const rows = timelineRows(stored.filter(isSceneImage), segments);
  const images: { path: string; name: string }[] = [];
  const events = rows.map(row => {
    if (row.speech) return { type: 'speech' as const, startUs: row.at, endUs: row.speech.endUs,
      text: row.speech.text, speaker: row.speech.speaker, id: row.speech.id };
    const image = row.image;
    const name = 'frames/' + String(images.length + 1).padStart(6, '0') + '-' + timecode(row.at).replaceAll(':', '-') + '.webp';
    images.push({ name, path: containedPath(assetDir(config, assetId), sources.get(image.id)!) });
    return { type: 'scene' as const, startUs: row.at, file: name, id: image.id, pts: image.pts, timeBase: image.timeBase,
      kind: image.scene.kind, label: sceneLabels[image.scene.kind] };
  });
  if (!images.length) throw new Problem(422, '先に場面画像を抽出してください。');
  const title = escapeHtml(redactor.text(asset.name));
  const lectures = store.lectures(assetId).map(({ title, note, startUs, endUs, status, basis, segmentIds, imageIds, highlights }) =>
    ({ title: redactor.text(title), note: redactor.text(note), startUs, endUs, status, basis, segmentIds, imageIds, highlights }));
  const byId = new Map(events.map(event => [event.id, event]));
  const render = (event: typeof events[number]) => '<article><time>' + timecode(event.startUs) + '</time>' +
    (event.type === 'scene' ? '<figure><figcaption>' + event.label + '</figcaption><a href="' + event.file +
      '"><img loading="lazy" src="' + event.file + '" alt="' + event.label + '"></a></figure>'
      : '<p>' + escapeHtml((event.speaker ? event.speaker + '　' : '') + event.text) + '</p>') + '</article>';
  const body = lectures.length ? lectures.map(p => {
    const selected = p.highlights.map(id => byId.get(id)).map(e => e?.type === 'scene'
      ? '<a href="' + e.file + '"><img loading="lazy" src="' + e.file + '" alt="' + timecode(e.startUs) + '"></a>' : '').join('');
    const source = events.filter(e => e.startUs >= p.startUs && e.startUs < p.endUs);
    return '<section><h2>' + timecode(p.startUs) + '　' + escapeHtml(p.title) + '</h2><p>' +
      lectureStates[p.status] + '　' + escapeHtml(p.note) + '</p><div class="shots">' + selected +
      '</div><details><summary>発話 ' + p.segmentIds.length + ' 件と画面 ' + p.imageIds.length + ' 枚</summary>' +
      source.map(render).join('\n') + '</details></section>';
  }).join('\n') : events.map(render).join('\n');
  const html = '<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>' + title + ' の時系列</title><style>body{margin:2rem auto;padding:0 1rem;max-width:58rem;font:16px/1.6 sans-serif;color:#163335}' +
    'article{display:grid;grid-template-columns:8em minmax(0,1fr);gap:.7em;padding:1em 0;border-top:1px solid #dce7e4}' +
    '.shots{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:.5em;margin:1em 0}section{margin:2em 0}' +
    'time,figcaption{color:#086552}time{font:14px monospace}figure,p{margin:0}img{width:100%}@media(max-width:540px){article{display:block}}</style>' +
    '<h1>' + title + '</h1><p>原本の時系列　' + images.length + ' 枚 · ' + segments.length + ' 発話　レビュー用</p>' + body + '</html>';
  const manifest = JSON.stringify({ assetId, transcriptId: asset.transcriptId, durationUs: asset.info.durationUs, lectures, events }, null, 2);
  const vtt = subtitles({ segments }, false);
  guardSecrets(redactor, manifest, html, vtt);
  const dir = await mkdtemp(join(tmpdir(), 'ki-timeline-'));
  const path = join(dir, 'timeline.zip');
  const cleanup = () => rm(dir, { recursive: true, force: true });
  const out = createWriteStream(path, { mode: 0o600 });
  const archive = archiver('zip', { zlib: { level: 5 } });
  try {
    const done = finished(out);
    void done.catch(() => {});
    archive.on('error', error => out.destroy(error));
    archive.on('warning', error => out.destroy(error));
    archive.pipe(out);
    archive.append(html, { name: 'index.html' });
    archive.append(manifest, { name: 'timeline.json' });
    archive.append(vtt, { name: 'transcript.vtt' });
    for (const image of images) {
      const entry = { name: image.name, store: true };
      archive.file(image.path, entry);
    }
    await Promise.all([archive.finalize(), done]);
    store.assetFor(assetId, actor, 'editor');
    store.recordExport(asset.projectId, actor, 'timeline.export.review', assetId);
    return { filename: 'timeline-' + assetId.slice(0, 8) + '.zip', stream: () => createReadStream(path),
      size: (await stat(path)).size, cleanup, path };
  } catch (error) {
    archive.abort();
    out.destroy();
    await cleanup();
    throw error;
  }
}
