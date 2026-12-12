/** 解説動画の Knowledge Package（ZIP）。担当: integration */
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finished } from 'node:stream/promises';
import archiver from 'archiver';
import { Problem, type Config } from '../config.js';
import type { KnowledgeRevision, Segment } from '../contracts.js';
import { guardSecrets, timecode } from '../export.js';
import type { Store } from '../store.js';
import { projectRedactor, type Vault } from '../vault.js';
import { escapeHtml } from './compose.js';
import type { RenderJob } from './contracts.js';
import { buildGateInput } from './facts.js';
import { evaluateGate } from './gate.js';
import { hyperframesVersion, renderFile } from './job.js';

export type PackageFile = { path: string; size: number; cleanup: () => Promise<void> };

const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const clock = (us: number) => timecode(us, '.').slice(0, 8);

type ChapterFile = { chapterId: string; title: string; startUs: number; endUs: number; itemIds: string[] };
type SourceKnowledge = { itemId: string; revision: KnowledgeRevision; segments: Map<string, Segment>;
  evidence: Map<string, { kind: string; startUs: number; reason: string }> };

/** 出典の知識の本文と、出典の発話・証拠（原本時刻）を集める。 */
function knowledgeOf(store: Store, sources: { assetId: string; itemId: string; revisionId: string }[]): SourceKnowledge[] {
  return sources.map((source) => {
    const revision = store.revisions(source.itemId).find((entry) => entry.id === source.revisionId);
    if (!revision) throw new Problem(409, '出典の知識の版が見つかりません。');
    const transcript = store.transcript(source.assetId, revision.transcriptId);
    const segments = new Map((transcript?.segments ?? []).map((segment) => [segment.id, segment]));
    const evidence = new Map(store.evidence(source.assetId).map((entry) => [entry.id,
      { kind: entry.kind, startUs: entry.startUs, reason: entry.reason }]));
    return { itemId: source.itemId, revision, segments, evidence };
  });
}

function indexHtml(title: string, description: string, audience: string, chapters: ChapterFile[], knowledge: SourceKnowledge[]) {
  const byItem = new Map(knowledge.map((entry) => [entry.itemId, entry]));
  const chapterList = chapters.map((chapter) => '<li><button type="button" data-start="' + (chapter.startUs / 1_000_000) + '">'
    + escapeHtml(clock(chapter.startUs) + ' ' + chapter.title) + '</button>'
    + chapter.itemIds.filter((id) => byItem.has(id)).map((id) => ' <a href="#k-' + escapeHtml(id) + '">出典の知識</a>').join('') + '</li>').join('\n');
  const sections = knowledge.map((entry) => {
    const body = entry.revision.body;
    const claims = body.claims.map((claim) => '<li><p>' + escapeHtml(claim.text) + '（' + escapeHtml(claim.source) + '）</p>'
      + claim.segmentIds.flatMap((id) => {
        const segment = entry.segments.get(id);
        return segment ? ['<blockquote>原本 ' + escapeHtml(clock(segment.startUs)) + '〜' + escapeHtml(clock(segment.endUs)) + ' '
          + escapeHtml(segment.text) + '</blockquote>'] : [];
      }).join('')
      + claim.evidenceIds.flatMap((id) => {
        const evidence = entry.evidence.get(id);
        return evidence ? ['<p class="evidence">証拠（' + escapeHtml(evidence.kind) + '）原本 ' + escapeHtml(clock(evidence.startUs)) + ' '
          + escapeHtml(evidence.reason) + '</p>'] : [];
      }).join('') + '</li>').join('\n');
    return '<section id="k-' + escapeHtml(entry.itemId) + '"><h2>' + escapeHtml(body.title) + '</h2><p>' + escapeHtml(body.kind)
      + (body.conditions ? '：' + escapeHtml(body.conditions) : '') + '</p><ul>' + claims + '</ul></section>';
  }).join('\n');
  return '<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>' + escapeHtml(title) + '</title><style>body{font-family:system-ui,sans-serif;max-width:60rem;margin:0 auto;padding:1rem;line-height:1.6}'
    + 'video{width:100%;background:#000}blockquote{margin:.25rem 0 .25rem 1rem;color:#444}.evidence{color:#444}button{font:inherit;cursor:pointer}</style></head><body>'
    + '<h1>' + escapeHtml(title) + '</h1>' + (audience === 'review' ? '<p><strong>レビュー用（未承認）</strong></p>' : '')
    + (description ? '<p>' + escapeHtml(description) + '</p>' : '')
    + '<video id="player" controls preload="metadata" src="presentation.mp4"><track kind="captions" srclang="ja" label="日本語" src="captions.vtt"></video>'
    + '<p>字幕は映像に焼き込まれています。<a href="captions.vtt" download>字幕ファイル（VTT）を保存</a></p>'
    + '<h2>チャプター</h2><ol>' + chapterList + '</ol>' + sections
    + '<script>document.querySelectorAll("button[data-start]").forEach(function(b){b.addEventListener("click",function(){'
    + 'var v=document.getElementById("player");v.currentTime=Number(b.dataset.start);v.play();});});</script></body></html>\n';
}

/**
 * 成功した描画から Knowledge Package（ZIP）を一時ファイルに作る。
 * 公開用は出力の直前に公開の条件を再検査し、文字の部分は登録済みの秘密情報の値で検査する。
 */
export async function exportPresentationPackage(config: Config, store: Store, vault: Vault, renderId: string,
  actor: string): Promise<PackageFile> {
  const audience = store.render(renderId).audience;
  const { render, item } = store.renderFor(renderId, actor, audience === 'approved' ? 'viewer' : 'editor');
  const output = successful(render);
  const revision = store.presentationRevisionOf(item.id, render.revisionId);
  if (render.audience === 'approved') {
    if (item.publishedId !== revision.id) throw new Problem(409, '承認済みの版が変わっています。');
    // 描画時のOCRの結果（stats.notes）を使う。画面録画を含むのにOCRの記録がなければ公開の条件を満たさない。
    const ocr = render.stats?.notes.includes('ocr:clean') ? [] : null;
    const report = evaluateGate(await buildGateInput(config, store, vault, revision, { ocrSecretHits: ocr }));
    if (!report.ok) throw new Problem(409, '公開の条件を満たしていません。' + report.problems.map((problem) => problem.message).join(' '));
  }
  const redactor = await projectRedactor(vault, item.projectId, store.secretInfos(item.projectId).map((secret) => secret.name));
  const files = {
    video: renderFile(config, render.id, output.video),
    captions: await readFile(renderFile(config, render.id, output.captions), 'utf8'),
    chapters: await readFile(renderFile(config, render.id, output.chapters), 'utf8'),
  };
  await stat(files.video).catch(() => { throw new Problem(404, '成果物を参照できません。'); });
  let chapters: ChapterFile[] = [];
  try { chapters = JSON.parse(files.chapters) as ChapterFile[]; } catch { throw new Problem(409, 'チャプターの記録を読み取れません。'); }
  const knowledge = knowledgeOf(store, revision.sources.items);
  const body = revision.body;
  const manifest = json({
    version: 1, entrypoint: 'index.html', audience: render.audience, generatedAt: new Date().toISOString(),
    presentation: { id: item.id, revisionId: revision.id, title: body.title },
    settings: body.settings, hyperframes: hyperframesVersion(), cacheKey: render.cacheKey,
    render: { id: render.id, quality: render.quality, createdAt: render.createdAt },
    sources: revision.sources.items.map((source) => ({ itemId: source.itemId, revisionId: source.revisionId })),
    files: [output.video, output.captions, output.chapters, 'index.html'],
  });
  const index = indexHtml(body.title, body.description, render.audience, chapters, knowledge);
  // 圧縮の前に文字の部分を検査する。
  guardSecrets(redactor, index, files.captions, files.chapters, manifest);

  const directory = await mkdtemp(join(tmpdir(), 'ki-presentation-'));
  const path = join(directory, 'presentation.zip');
  const cleanup = () => rm(directory, { recursive: true, force: true });
  try {
    const out = createWriteStream(path, { mode: 0o600 });
    const done = finished(out);
    void done.catch(() => {});
    const archive = archiver('zip', { zlib: { level: 5 } });
    archive.on('error', (error) => out.destroy(error));
    archive.pipe(out);
    archive.append(index, { name: 'index.html' });
    archive.file(files.video, { name: 'presentation.mp4' });
    archive.append(files.captions, { name: 'captions.vtt' });
    archive.append(files.chapters, { name: 'chapters.json' });
    archive.append(manifest, { name: 'manifest.json' });
    await archive.finalize();
    await done;
    // 出力の最中に権限や承認が変わっていないことを確かめて、監査に残す。
    store.renderFor(renderId, actor, audience === 'approved' ? 'viewer' : 'editor');
    store.recordExport(item.projectId, actor, 'presentation.export', render.id);
    return { path, size: (await stat(path)).size, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function successful(render: RenderJob) {
  if (render.state !== 'succeeded' || !render.output) throw new Problem(409, '描画が完了していません。');
  return render.output;
}
