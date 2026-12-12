/** 承認済みの知識から下書きを決定的に生成する（純粋関数）。担当: domain */
import { createHash } from 'node:crypto';
import { Problem } from '../config.js';
import type { KnowledgeBody, KnowledgeItem, KnowledgeRevision, Transcript } from '../contracts.js';
import type { StoredEvidence, Term } from '../store.js';
import {
  defaultSettings, maxCaptions, maxPresentationUs,
  type Caption, type Chapter, type Narration, type PresentationBody, type PresentationSettings, type Scene, type Visual,
} from './contracts.js';
import { captionLineChars, captionMaxLines, captionNeedUs, glossaryLimit, speechUs } from './lint.js';
import { buildTimeline } from './time.js';

export type DraftInput = {
  title: string;
  description?: string;
  settings?: PresentationSettings;
  /** 章の順に並べた承認済みの知識。 */
  items: { item: KnowledgeItem; revision: KnowledgeRevision }[];
  /** 知識が参照する証拠。 */
  evidence: ReadonlyMap<string, StoredEvidence>;
  /** 素材ごとの採用中の文字起こし。 */
  transcripts: ReadonlyMap<string, Transcript | null>;
  /** 承認済みの用語（プロジェクトと組織）。 */
  terms: readonly Term[];
  /** 発話の話者が声の配布に同意しているか。 */
  voiceAllowed: (assetId: string, segmentId: string) => boolean;
  /** 総尺の上限（マイクロ秒）。省略時は maxPresentationUs。 */
  maxUs?: number;
};

const titleSceneUs = 3_000_000;
const minSceneUs = 3_000_000;
const maxSceneUs = 60_000_000;
const sceneMarginUs = 500_000;
const defaultClipUs = 5_000_000;
const maxBullets = 6;
const maxBulletChars = 200;
const maxCaptionChars = captionLineChars * captionMaxLines;
const maxSegments = 20;
const maxNarration = 1500;

const length = (text: string) => [...text].length;
const clip = (text: string, max: number) => length(text) <= max ? text : [...text].slice(0, max).join('');
const fold = (text: string) => text.normalize('NFKC').toLocaleLowerCase('ja');

/** 記述の本文を、句点・改行で文に分け、長い文は読点で、さらに長ければ文字数で区切る（1枚48字以内）。 */
export function splitCaptions(text: string): string[] {
  const sentences = text.replace(/\r/gu, '').split('\n')
    .flatMap((line) => line.split(/(?<=[。！？!?])/u)).map((sentence) => sentence.replace(/\s+/gu, ' ').trim()).filter(Boolean);
  const captions: string[] = [];
  for (const sentence of sentences) {
    if (length(sentence) <= maxCaptionChars) { captions.push(sentence); continue; }
    let current = '';
    for (const clause of sentence.split(/(?<=[、，,；;])/u)) {
      if (length(current) + length(clause) <= maxCaptionChars) { current += clause; continue; }
      if (current) captions.push(current);
      current = '';
      const chars = [...clause];
      while (chars.length > maxCaptionChars) captions.push(chars.splice(0, maxCaptionChars).join(''));
      current = chars.join('');
    }
    if (current) captions.push(current);
  }
  return captions;
}

/** 枚数を超えるときも末尾を捨てない。文単位でまとめ、収まらない場合は文字数で配分する。 */
function captionParts(text: string): string[] {
  const parts = splitCaptions(text);
  if (parts.length <= maxCaptions) return parts;
  const distribute = (values: string[]) => Array.from({ length: maxCaptions }, (_, i) =>
    values.slice(Math.floor(i * values.length / maxCaptions), Math.floor((i + 1) * values.length / maxCaptions)).join(''));
  const grouped = distribute(parts);
  return grouped.every((part) => length(part) <= maxCaptionChars) ? grouped : distribute([...parts.join('')]);
}

/** 字幕を場面の尺に順に割り付ける。1枚に必要な時間（1秒4文字、最短1.5秒）の比で尺を配分する。 */
function allocateCaptions(sceneId: string, parts: string[], durationUs: number): Caption[] {
  // 手で追加した場面のIDが最大長でも、字幕のIDを100文字以内にする。
  const key = ('cap-' + sceneId + '-' + maxCaptions).length <= 100 ? sceneId : createHash('sha256').update(sceneId).digest('hex');
  const needs = parts.map(captionNeedUs);
  const total = needs.reduce((a, b) => a + b, 0);
  let cumulative = 0;
  return parts.map((text, index) => {
    const startUs = Math.round(durationUs * cumulative / total);
    cumulative += needs[index]!;
    const endUs = index === parts.length - 1 ? durationUs : Math.round(durationUs * cumulative / total);
    return { id: 'cap-' + key + '-' + (index + 1), startUs, endUs, text };
  });
}

export function narrationCaptions(scene: Scene): Caption[] {
  if (scene.narration?.kind !== 'tts') throw new Problem(400, '語りから字幕を作れるのは合成音声の場面だけです。');
  const parts = captionParts(scene.narration.text);
  if (!parts.length) throw new Problem(400, '字幕を作るには語りの文を入力してください。');
  return allocateCaptions(scene.id, parts, scene.durationUs);
}

/** 文を句点・改行で分けた箇条書き（6件まで、1件200字まで）。 */
function bulletsOf(text: string): string[] {
  const bullets = text.replace(/\r/gu, '').split(/\n|(?<=。)/u)
    .map((line) => line.trim().replace(/。$/u, '').trim()).filter(Boolean).map((line) => clip(line, maxBulletChars));
  return (bullets.length ? bullets : [clip(text.trim() || '（記述なし）', maxBulletChars)]).slice(0, maxBullets);
}

type Glossary = Scene['glossary'];
type TermGroup = { spelling: string; keys: string[]; reading: string; aliases: string[] };

/** 承認済みの用語を綴りごとにまとめる（同じ綴りの別名・読みを集める）。 */
function groupTerms(terms: readonly Term[]): TermGroup[] {
  const groups = new Map<string, TermGroup>();
  for (const term of terms) {
    const spelling = term.spelling.trim();
    if (!term.approved || !spelling) continue;
    const key = fold(spelling);
    const group = groups.get(key) ?? { spelling, keys: [key], reading: '', aliases: [] };
    groups.set(key, group);
    const alias = term.alias.trim();
    if (alias && !group.aliases.includes(alias)) { group.aliases.push(alias); group.keys.push(fold(alias)); }
    if (!group.reading && term.reading.trim()) group.reading = term.reading.trim();
  }
  return [...groups.values()];
}

function glossaryFor(groups: readonly TermGroup[], text: string): Glossary {
  const haystack = fold(text);
  const entries: Glossary = [];
  for (const group of groups) {
    if (entries.length >= glossaryLimit) break;
    if (!group.keys.some((key) => haystack.includes(key))) continue;
    const note = [group.reading && '読み: ' + group.reading, group.aliases.length && '別名: ' + group.aliases.join('、')]
      .filter(Boolean).join(' / ');
    if (note) entries.push({ term: clip(group.spelling, 150), note: clip(note, 200) });
  }
  return entries;
}

function visualFor(body: KnowledgeBody, claimIndex: number, evidence: ReadonlyMap<string, StoredEvidence>): Visual {
  const claim = body.claims[claimIndex]!;
  const found = claim.evidenceIds.flatMap((id) => evidence.get(id) ?? []);
  const video = found.find((e) => e.kind === 'video');
  if (video) {
    const outUs = video.endUs !== null && video.endUs > video.startUs ? video.endUs : video.startUs + defaultClipUs;
    return { kind: 'clip', evidenceId: video.id, inUs: video.startUs, outUs, rate: 1 };
  }
  const image = found.find((e) => e.kind === 'image');
  if (image) return { kind: 'still', evidenceId: image.id };
  return { kind: 'slide', heading: clip(body.title, 120), bullets: bulletsOf(claim.text) };
}

function narrationFor(input: DraftInput, assetId: string, text: string, segmentIds: readonly string[]):
  { narration: Narration; us: number } {
  const transcript = input.transcripts.get(assetId);
  const segments = segmentIds.map((id) => transcript?.segments.find((segment) => segment.id === id));
  if (segmentIds.length && segmentIds.length <= maxSegments && segments.every((segment) => segment)
    && segmentIds.every((id) => input.voiceAllowed(assetId, id))) {
    const us = segments.reduce((sum, segment) => sum + Math.max(0, segment!.endUs - segment!.startUs), 0);
    return { narration: { kind: 'original', assetId, segmentIds: [...segmentIds] }, us };
  }
  const spoken = clip(text, maxNarration);
  return { narration: { kind: 'tts', text: spoken, origin: 'claim' }, us: speechUs(spoken) };
}

type SceneParts = { id: string; role: KnowledgeBody['kind']; text: string; visual: Visual; narrated: ReturnType<typeof narrationFor>;
  glossary: Glossary; itemId: string; claimIndex: number | null; first: boolean };

function speechScene(parts: SceneParts): Scene {
  const captionTexts = captionParts(parts.text);
  const need = captionTexts.reduce((sum, text) => sum + captionNeedUs(text), 0);
  const durationUs = Math.min(maxSceneUs, Math.max(minSceneUs, parts.narrated.us + sceneMarginUs * 2, need));
  return {
    id: parts.id, role: parts.role, durationUs, visual: parts.visual, overlays: [],
    captions: allocateCaptions(parts.id, captionTexts, durationUs), narration: parts.narrated.narration, pip: null,
    glossary: parts.glossary, transition: parts.first ? 'fade' : 'cut',
    source: { itemId: parts.itemId, claimIndex: parts.claimIndex },
  };
}

function chapterFor(input: DraftInput, groups: readonly TermGroup[], item: KnowledgeItem, body: KnowledgeBody): Chapter {
  const chapterId = 'ch-' + item.id;
  const titleId = 'sc-' + item.id + '-title';
  const scenes: Scene[] = [{
    id: titleId, role: body.kind, durationUs: titleSceneUs,
    visual: { kind: 'title', title: clip(body.title, 120), subtitle: body.kind },
    overlays: [], captions: [], narration: null, pip: null, glossary: glossaryFor(groups, body.title),
    transition: 'fade', source: { itemId: item.id, claimIndex: null },
  }];
  body.claims.forEach((claim, index) => {
    const id = 'sc-' + item.id + '-' + index;
    scenes.push(speechScene({
      id, role: body.kind, text: claim.text, visual: visualFor(body, index, input.evidence),
      narrated: narrationFor(input, item.assetId, claim.text, claim.segmentIds),
      glossary: glossaryFor(groups, claim.text + '\n' + body.title), itemId: item.id, claimIndex: index, first: false,
    }));
  });
  const conditions = body.conditions.trim();
  if (conditions) {
    const spoken = clip(conditions, maxNarration);
    scenes.push(speechScene({
      id: 'sc-' + item.id + '-cond', role: '判断基準', text: conditions,
      visual: { kind: 'slide', heading: '判断基準', bullets: bulletsOf(conditions) },
      narrated: { narration: { kind: 'tts', text: spoken, origin: 'claim' }, us: speechUs(spoken) },
      glossary: glossaryFor(groups, conditions + '\n' + body.title), itemId: item.id, claimIndex: null, first: false,
    }));
  }
  if (scenes.length > 40) {
    throw new Problem(422, '知識「' + body.title + '」の記述が多く、1つの章（40場面まで）に収まりません。知識を分けてください。');
  }
  return { id: chapterId, title: clip(body.title, 120), scenes };
}

export function draftPresentation(input: DraftInput): PresentationBody {
  if (!input.items.length) throw new Problem(422, '解説動画にする知識が選ばれていません。');
  if (input.items.length > 60) throw new Problem(422, '1本の解説動画に入れられる知識は60件までです。');
  const groups = groupTerms(input.terms);
  const body: PresentationBody = {
    title: input.title,
    description: input.description ?? '',
    settings: input.settings ?? defaultSettings,
    chapters: input.items.map(({ item, revision }) => chapterFor(input, groups, item, revision.body)),
  };
  const limit = input.maxUs ?? maxPresentationUs;
  const total = buildTimeline(body).totalUs;
  if (total > limit) {
    throw new Problem(422, '下書きの総尺（' + Math.ceil(total / 1_000_000) + '秒）が上限（' + Math.floor(limit / 1_000_000)
      + '秒）を超えます。選ぶ知識を減らしてください。');
  }
  return body;
}
