import { inflateRawSync } from 'node:zlib';
import { extname } from 'node:path';
import { Problem } from './config.js';
import type { Segment } from './contracts.js';

/** 取り込める文字起こしファイルの拡張子。 */
export const transcriptExtensions = ['.vtt', '.srt', '.txt', '.docx'] as const;
export const maxTranscriptBytes = 20 * 1024 ** 2;
const maxSegments = 3000;

export type ParsedTranscript = {
  segments: Segment[];
  /** 文字起こしの由来（Providerとして保存） */
  provider: string;
  /** 時刻の由来。ファイルに時刻がない場合は文字数から推定する。 */
  timeSource: string;
  timed: boolean;
  speakers: string[];
};

/** colonは「名前: 発言」から読んだ話者。ファイル内で繰り返し現れる名前だけを話者として採用する。 */
type Cue = { startUs: number; endUs: number | null; speaker?: string; text: string; colon?: boolean };

/** Teams等の会議文字起こし（VTT、SRT、DOCX、テキスト）を話者付きの発話区間に変換する。 */
export function parseTranscriptFile(filename: string, bytes: Buffer): ParsedTranscript {
  const extension = extname(filename).toLowerCase();
  if (!(transcriptExtensions as readonly string[]).includes(extension)) {
    throw new Problem(415, '文字起こしはVTT、SRT、DOCX、またはテキストファイルを選んでください。');
  }
  if (bytes.length === 0) throw new Problem(422, '空のファイルは取り込めません。');
  if (bytes.length > maxTranscriptBytes) throw new Problem(413, '文字起こしファイルの容量が上限を超えています。');
  let cues: Cue[];
  let format: string;
  if (extension === '.docx') {
    const lines = docxParagraphs(bytes);
    cues = lines.some((line) => line.includes('-->')) ? arrowLines(lines, true) : headerLines(lines) ?? colonLines(lines);
    format = 'DOCX';
  } else {
    const text = decodeText(bytes);
    if (extension === '.vtt' || extension === '.srt' || text.includes('-->')) {
      cues = cueBlocks(text);
      format = extension === '.srt' ? 'SRT' : 'VTT';
    } else {
      const lines = text.split('\n');
      cues = headerLines(lines) ?? colonLines(lines);
      format = 'テキスト';
    }
  }
  const counts = new Map<string, number>();
  for (const cue of cues) if (cue.colon && cue.speaker) counts.set(cue.speaker, (counts.get(cue.speaker) || 0) + 1);
  const usable = cues.map(({ colon, ...cue }) => colon && cue.speaker && (counts.get(cue.speaker) || 0) < 2
    ? { ...cue, speaker: undefined, text: cue.speaker + ': ' + cue.text } : cue)
    .map((cue) => ({ ...cue, text: cue.text.replace(/\s+/gu, ' ').trim() })).filter((cue) => cue.text);
  if (!usable.length) throw new Problem(422, '文字起こしから発話を読み取れませんでした。形式を確認してください。');
  const timed = usable.some((cue) => cue.startUs > 0 || cue.endUs !== null);
  const segments = toSegments(timed ? usable : estimateTimes(usable));
  if (segments.length > maxSegments) {
    throw new Problem(413, '発話が' + maxSegments.toLocaleString('ja-JP') + '件を超えています。会議を分けて取り込んでください。');
  }
  return {
    segments,
    provider: '会議の文字起こし（' + format + '）',
    timeSource: timed ? '文字起こしファイルの時刻' : '文字数からの推定（原本時刻なし）',
    timed,
    speakers: [...new Set(segments.flatMap((segment) => segment.speaker ? [segment.speaker] : []))],
  };
}

function decodeText(bytes: Buffer) {
  let text: string;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder('utf-16le').decode(bytes.subarray(2));
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) text = new TextDecoder('utf-16be').decode(bytes.subarray(2));
  else {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { text = new TextDecoder('shift_jis').decode(bytes); }
  }
  return text.replace(/^﻿/u, '').replace(/\r\n?/gu, '\n');
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
function decodeEntities(text: string) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/giu, (whole, name: string) => {
    if (name[0] === '#') {
      const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return entities[name.toLowerCase()] ?? whole;
  });
}

/** 「1:02:03.5」「00:01.000」「0:0:3,120」などの時刻をマイクロ秒にする。 */
export function parseClock(value: string): number | null {
  const match = /^(\d{1,3}(?::\d{1,2}){0,2})(?:[.,](\d{1,9}))?$/u.exec(value.trim());
  if (!match) return null;
  const parts = match[1].split(':').map(Number);
  if (parts.slice(1).some((part) => part >= 60)) return null;
  const whole = parts.reduce((total, part) => total * 60 + part, 0);
  return Math.round((whole + (match[2] ? Number('0.' + match[2]) : 0)) * 1e6);
}

function arrow(line: string): { startUs: number; endUs: number } | null {
  const match = /^\s*(\S+)\s*-->\s*(\S+)/u.exec(line);
  if (!match) return null;
  const startUs = parseClock(match[1]);
  const endUs = parseClock(match[2]);
  return startUs === null || endUs === null ? null : { startUs, endUs };
}

// タグの本体に'<'を含めないことで、閉じていない'<'が続く入力でも線形時間で処理する。
const voice = /<v(?:\.[^\s<>]*)?\s+([^<>]+)>([\s\S]*?)(?:<\/v>|(?=<v[\s.])|$)/gu;
/** 「山田: 発言」形式の話者。文の一部を話者と誤認しないよう句読点を含む名前は除く。 */
const colonSpeaker = /^([^:：。、！？!?「」]{1,40}?)\s*[:：]\s*(.+)$/u;

function cueText(lines: string[]): { speaker?: string; text: string; colon?: boolean }[] {
  const joined = lines.join('\n');
  const voices = [...joined.matchAll(voice)];
  if (voices.length) {
    return voices.map((found) => ({ speaker: clean(found[1]), text: clean(found[2]) }));
  }
  const plain = clean(joined);
  const named = colonSpeaker.exec(plain);
  return named ? [{ speaker: named[1].trim(), text: named[2], colon: true }] : [{ text: plain }];
}

function clean(text: string) {
  return decodeEntities(text.replace(/<[^<>]*>/gu, '')).replace(/\s+/gu, ' ').trim();
}

/** VTT・SRTの空行区切りのキュー。 */
function cueBlocks(text: string): Cue[] {
  const cues: Cue[] = [];
  for (const block of text.split(/\n[ \t]*\n/u)) {
    const lines = block.split('\n').filter((line) => line.trim());
    const index = lines.findIndex((line) => line.includes('-->'));
    if (index < 0) continue;
    const time = arrow(lines[index]);
    if (!time) continue;
    for (const part of cueText(lines.slice(index + 1))) cues.push({ ...time, ...part });
  }
  return cues;
}

/** DOCXの旧Teams形式（時刻行、話者行、本文）。 */
function arrowLines(lines: string[], nameLine: boolean): Cue[] {
  const cues: Cue[] = [];
  let current: { time: { startUs: number; endUs: number }; body: string[] } | null = null;
  const flush = () => {
    if (!current) return;
    const body = current.body.filter((line) => line.trim());
    if (nameLine && body.length >= 2 && isName(body[0])) {
      cues.push({ ...current.time, speaker: body[0].trim(), text: body.slice(1).join(' ') });
    } else for (const part of cueText(body)) cues.push({ ...current.time, ...part });
  };
  for (const line of lines) {
    const time = line.includes('-->') ? arrow(line) : null;
    if (time) { flush(); current = { time, body: [] }; }
    else current?.body.push(line);
  }
  flush();
  return cues;
}

function isName(line: string) {
  const value = line.trim();
  return value.length <= 40 && !/[。、！？!?「」:：]/u.test(value);
}

/** Teamsの新しい形式「山田 太郎   1:02:15」の見出しと、それに続く本文。 */
function headerLines(lines: string[]): Cue[] | null {
  const header = /^(.{1,60}?)\s+(\d{1,2}(?::\d{1,2}){1,2})\s*$/u;
  const cues: Cue[] = [];
  let current: Cue | null = null;
  for (const line of lines) {
    const found = header.exec(line.trim());
    const at = found ? parseClock(found[2]) : null;
    if (found && at !== null && isName(found[1])) {
      if (current) cues.push(current);
      current = { startUs: at, endUs: null, speaker: found[1].trim(), text: '' };
    } else if (current && line.trim()) current.text += (current.text ? ' ' : '') + line.trim();
  }
  if (current) cues.push(current);
  return cues.length ? cues : null;
}

/** 時刻のない「名前: 発言」形式。 */
function colonLines(lines: string[]): Cue[] {
  const cues: Cue[] = [];
  for (const line of lines.map((value) => value.trim()).filter(Boolean)) {
    const named = colonSpeaker.exec(line);
    if (named) cues.push({ startUs: 0, endUs: null, speaker: named[1].trim(), text: named[2], colon: true });
    else if (cues.length) cues[cues.length - 1].text += ' ' + line;
    else cues.push({ startUs: 0, endUs: null, text: line });
  }
  return cues;
}

/** 読み上げ速度をおよそ毎秒7文字として、時刻のない発話に連続した区間を割り当てる。 */
function estimateTimes(cues: Cue[]): Cue[] {
  let cursor = 0;
  return cues.map((cue) => {
    const startUs = cursor;
    const endUs = startUs + Math.max(1_000_000, Math.round([...cue.text].length / 7 * 1e6));
    cursor = endUs + 300_000;
    return { ...cue, startUs, endUs };
  });
}

const speechUsPerChar = 150_000;
function toSegments(cues: Cue[]): Segment[] {
  const ordered = cues.map((cue, order) => ({ cue, order }))
    .sort((a, b) => a.cue.startUs - b.cue.startUs || a.order - b.order).map(({ cue }) => cue);
  const merged: Cue[] = [];
  for (const [index, cue] of ordered.entries()) {
    const next = ordered.slice(index + 1).find((entry) => entry.startUs > cue.startUs);
    const estimated = cue.startUs + Math.max(1_000_000, [...cue.text].length * speechUsPerChar);
    const endUs = cue.endUs !== null && cue.endUs > cue.startUs ? cue.endUs
      : next ? Math.min(next.startUs, estimated) : estimated;
    const previous = merged.at(-1);
    // 同じ話者の細切れのキュー（Teamsの字幕単位）は短い間隔なら1つの発話にまとめる。
    if (previous && previous.speaker === cue.speaker && cue.startUs - previous.endUs! <= 1_000_000
        && [...previous.text].length + [...cue.text].length <= 400 && endUs >= previous.endUs!) {
      previous.text += ' ' + cue.text;
      previous.endUs = endUs;
      continue;
    }
    merged.push({ ...cue, endUs: Math.max(endUs, cue.startUs + 1) });
  }
  // 6,000字を超える発話は切り捨てずに、同じ区間の複数の発話に分ける。
  return merged.flatMap((cue) => {
    const characters = [...cue.text];
    return Array.from({ length: Math.ceil(characters.length / 6000) }, (_, part) => ({
      startUs: cue.startUs, endUs: cue.endUs!, text: characters.slice(part * 6000, (part + 1) * 6000).join(''),
      ...(cue.speaker ? { speaker: cue.speaker.slice(0, 100) } : {}),
    }));
  }).map((segment, index) => ({ id: 'import-' + index, ...segment }));
}

/** DOCX（ZIP）の word/document.xml から段落のテキストを取り出す。 */
export function docxParagraphs(bytes: Buffer): string[] {
  const xml = zipEntry(bytes, 'word/document.xml').toString('utf8');
  return xml.split(/<\/w:p>/u).map((paragraph) => decodeEntities(paragraph
    .replace(/<w:(?:br|cr)\b[^>]*\/>/gu, '\n').replace(/<w:tab\b[^>]*\/>/gu, '\t')
    .replace(/<(?!\/?w:t\b)[^<>]*>/gu, '').replace(/<\/?w:t\b[^<>]*>/gu, '')))
    .flatMap((paragraph) => paragraph.split('\n'));
}

function zipEntry(bytes: Buffer, name: string): Buffer {
  const invalid = () => new Problem(422, 'DOCXファイルを読み取れません。');
  let end = -1;
  for (let index = bytes.length - 22; index >= Math.max(0, bytes.length - 65_557); index--) {
    if (bytes.readUInt32LE(index) === 0x06054b50) { end = index; break; }
  }
  if (end < 0) throw invalid();
  const count = bytes.readUInt16LE(end + 10);
  let cursor = bytes.readUInt32LE(end + 16);
  for (let entry = 0; entry < count; entry++) {
    if (cursor + 46 > bytes.length || bytes.readUInt32LE(cursor) !== 0x02014b50) throw invalid();
    const method = bytes.readUInt16LE(cursor + 10);
    const compressed = bytes.readUInt32LE(cursor + 20);
    const size = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extra = bytes.readUInt16LE(cursor + 30);
    const comment = bytes.readUInt16LE(cursor + 32);
    const offset = bytes.readUInt32LE(cursor + 42);
    const entryName = bytes.subarray(cursor + 46, cursor + 46 + nameLength).toString('utf8');
    cursor += 46 + nameLength + extra + comment;
    if (entryName !== name) continue;
    if (size > maxTranscriptBytes || offset + 30 > bytes.length || bytes.readUInt32LE(offset) !== 0x04034b50) throw invalid();
    const start = offset + 30 + bytes.readUInt16LE(offset + 26) + bytes.readUInt16LE(offset + 28);
    const data = bytes.subarray(start, start + compressed);
    if (data.length !== compressed) throw invalid();
    try {
      if (method === 0) return Buffer.from(data);
      if (method === 8) return inflateRawSync(data, { maxOutputLength: maxTranscriptBytes });
    } catch { throw invalid(); }
    throw invalid();
  }
  throw invalid();
}
