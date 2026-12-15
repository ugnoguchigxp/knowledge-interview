import { randomUUID } from 'node:crypto';
import { Problem, now } from '../config.js';
import { japaneseModel } from '../japanese-asr.js';
import { isCorrection, type Job, type Segment, type Transcript, type TranscriptInput } from '../contracts.js';
import { Domain, encode, decode, groupKey } from './shared.js';
import type { Asset, StoredEvidence } from './types.js';

function termsInText(text: string) {
  return (text.normalize('NFKC').match(/[A-Z][A-Z0-9._-]{2,24}/gu) || [])
    .map((term) => term.replace(/[._-]+$/u, ''))
    .filter((term) => /[0-9]/u.test(term));
}

export class Transcripts extends Domain {
  selections(asset: string): Record<string, string | null> {
    return Object.fromEntries(this.all('SELECT group_key,evidence_id FROM candidate_reviews WHERE asset_id=?', asset)
      .map((row) => [row.group_key, row.evidence_id]));
  }
  selectEvidence(assetId: string, actor: string, key: string, id: string | null) {
    return this.write(() => {
      const asset = this.s.assets.assetFor(assetId, actor, 'editor');
      const group = asset.groups.find((candidate) => groupKey(candidate) === key);
      if (!group) throw new Problem(404, '対象の発話・映像区間が見つかりません。');
      if (id) {
        const entry = this.evidenceById(id);
        if (entry.assetId !== asset.id || !(group.evidenceIds.includes(id) || (entry.parentId && group.evidenceIds.includes(entry.parentId)))) {
          throw new Problem(400, '対象区間の根拠候補を選んでください。');
        }
      }
      this.exec(`INSERT INTO candidate_reviews VALUES (?,?,?)
        ON CONFLICT(asset_id,group_key) DO UPDATE SET evidence_id=excluded.evidence_id`, assetId, key, id);
      this.audit(asset.projectId, actor, id ? 'evidence.select' : 'evidence.skip', id ?? key);
    });
  }
  transcripts(assetId: string): Transcript[] {
    return this.all('SELECT * FROM transcripts WHERE asset_id=? ORDER BY created_at DESC', assetId).map((r) => ({
      id: r.id, assetId: r.asset_id, parent: r.parent, provider: r.provider, timeSource: r.time_source,
      segments: decode(r.segments), createdAt: r.created_at,
    }));
  }
  transcript(assetId: string, id: string | null): Transcript | null {
    return id ? (this.transcripts(assetId).find((t) => t.id === id) || null) : null;
  }
  private validateSegments(asset: Asset, segments: Segment[]) {
    const ids = new Set<string>();
    let lastStart = -1;
    for (const s of segments) {
      if (ids.has(s.id) || !Number.isSafeInteger(s.startUs) || !Number.isSafeInteger(s.endUs) ||
          s.startUs < 0 || s.startUs < lastStart || s.endUs <= s.startUs || s.endUs > asset.info.durationUs ||
          s.words?.some((w) => w.startUs < s.startUs || w.endUs > s.endUs || w.endUs <= w.startUs)) {
        throw new Problem(400, '文字起こしの区間、順序、または識別子を確認してください。');
      }
      ids.add(s.id);
      lastStart = s.startUs;
    }
  }
  addTranscript(assetId: string, segments: Segment[], provider: string, timeSource: string, parent: string | null, adoptInitial = true) {
    const asset = this.s.assets.asset(assetId);
    this.validateSegments(asset, segments);
    const id = randomUUID();
    this.exec('INSERT INTO transcripts VALUES (?,?,?,?,?,?,?)', id, assetId, parent, provider, timeSource, encode(segments), now());
    if (adoptInitial) this.exec('UPDATE assets SET transcript_id=? WHERE id=? AND transcript_id IS NULL', id, assetId);
    return id;
  }
  saveTranscript(assetId: string, actor: string, input: TranscriptInput) {
    return this.write(() => {
      const asset = this.s.assets.assetFor(assetId, actor, 'editor');
      if (asset.transcriptId !== input.base) throw new Problem(409, '文字起こしが更新されています。内容を比較してください。');
      const base = this.transcript(assetId, input.base);
      const previous = new Map(base?.segments.map((s) => [s.id, s]) || []);
      const revised = input.segments.map((segment) => {
        const old = previous.get(segment.id);
        const { words: _words, score: _score, ...rest } = segment;
        if (old && old.text === segment.text && old.startUs === segment.startUs && old.endUs === segment.endUs) {
          return { ...rest, ...(old.words ? { words: old.words } : {}), ...(old.score != null ? { score: old.score } : {}) };
        }
        return rest;
      });
      const id = this.addTranscript(assetId, revised, '人による編集', '原本時刻', input.base, false);
      const existing = new Set((base?.segments || []).flatMap((segment) => termsInText(segment.text)));
      const proposals = new Set(revised.flatMap((segment) => termsInText(segment.text)).filter((term) => !existing.has(term)));
      for (const term of [...proposals].slice(0, 25)) {
        this.exec('INSERT OR IGNORE INTO terms VALUES (?,?,?,?,?,0)', randomUUID(), asset.projectId, term, '', '');
      }
      return this.adoptTranscript(assetId, actor, id, input.base);
    });
  }
  adoptTranscript(assetId: string, actor: string, id: string, base: string | null, selected?: string[]) {
    return this.write(() => {
      const asset = this.s.assets.assetFor(assetId, actor, 'editor');
      if (!selected) return this.switchTranscript(asset, actor, id, base);
      const candidate = this.transcript(assetId, id);
      const current = this.transcript(assetId, base);
      if (!current || asset.transcriptId !== base || candidate?.parent !== base || !isCorrection(candidate.provider)) {
        throw new Problem(409, 'この補正案は採用中の版と対応していません。');
      }
      const chosen = new Set(selected);
      const edits = new Map(candidate.segments.map(s => [s.id, s]));
      let count = 0;
      const segments = current.segments.map(s => {
        const edit = edits.get(s.id);
        if (!edit || edit.text === s.text || edit.startUs !== s.startUs || edit.endUs !== s.endUs) return s;
        count++;
        return chosen.delete(s.id) ? edit : s;
      });
      if (!selected.length || chosen.size || new Set(selected).size !== selected.length) {
        throw new Problem(422, '採用する補正案を選んでください。');
      }
      const version = count === selected.length ? id : this.addTranscript(assetId, segments, candidate.provider, current.timeSource, base, false);
      return this.switchTranscript(asset, actor, version, base);
    });
  }
  /** 解析の工程が作った版を採用する。採用中の版が base のときだけ切り替える。 */
  adoptGenerated(assetId: string, id: string, base: string) {
    return this.write(() => {
      const asset = this.s.assets.asset(assetId);
      if (asset.transcriptId !== base) return false;
      this.switchTranscript(asset, 'pipeline', id, base);
      return true;
    });
  }
  private switchTranscript(asset: Asset, actor: string, id: string, base: string | null) {
    const assetId = asset.id;
    if (asset.transcriptId !== base) throw new Problem(409, '文字起こしが更新されています。内容を比較してください。');
    const incoming = this.transcript(assetId, id);
    if (!incoming) throw new Problem(404, '文字起こしの版が見つかりません。');
    const current = new Map(incoming.segments.map((s) => [s.id, s]));
    for (const item of this.s.knowledge.publicItems(assetId)) {
      const before = this.transcript(assetId, item.revision.transcriptId);
      const old = new Map(before?.segments.map((s) => [s.id, s]) || []);
      const changed = item.revision.body.claims.some((claim) => claim.segmentIds.some((id) => {
        const a = old.get(id);
        const b = current.get(id);
        return !a || !b || a.text !== b.text || a.startUs !== b.startUs || a.endUs !== b.endUs;
      }));
      if (changed) this.s.knowledge.invalidate(item.id);
    }
    for (const scenario of this.s.scenarios.publicScenarios(assetId)) {
      const before = this.transcript(assetId, scenario.revision.transcriptId);
      const old = new Map(before?.segments.map((s) => [s.id, s]) || []);
      const changed = scenario.revision.body.steps.some((step) => step.segmentIds.some((id) => {
        const a = old.get(id);
        const b = current.get(id);
        return !a || !b || a.text !== b.text || a.startUs !== b.startUs || a.endUs !== b.endUs;
      }));
      if (changed) this.s.scenarios.invalidateScenario(scenario.id);
    }
    // 原音の語りは採用中の発話を参照するため、採用版が変われば確認し直す。
    if (asset.transcriptId !== id) this.s.cascade.invalidatePresentationsWhere(asset.projectId, (revision) => this.s.cascade.usesOriginalVoice(revision, assetId));
    const rebind = incoming.provider.startsWith(japaneseModel) || isCorrection(incoming.provider);
    const lectures = rebind && base && base !== id ? this.s.lectures.list(assetId) : [];
    this.exec('UPDATE assets SET transcript_id=? WHERE id=?', id, assetId);
    if (lectures.length) this.s.lectures.relink(assetId, lectures);
    this.audit(asset.projectId, actor, 'transcript.adopt', id);
    return incoming;
  }
  evidence(assetId: string): StoredEvidence[] {
    return this.all('SELECT info FROM evidence WHERE asset_id=?', assetId).map((r) => decode(r.info));
  }
  evidenceById(id: string): StoredEvidence {
    const row = this.one('SELECT info FROM evidence WHERE id=?', id);
    if (!row) throw new Problem(404, '根拠メディアが見つかりません。');
    return decode(row.info);
  }
  addEvidence(item: StoredEvidence) {
    this.s.assets.asset(item.assetId);
    this.exec('INSERT INTO evidence VALUES (?,?,?)', item.id, item.assetId, encode(item));
    return item;
  }
  /** 再抽出で外れた画像は時系列からのみ外し、引用と版履歴は壊さない。 */
  saveScenes(assetId: string, scenes: StoredEvidence[], section: Job['section']) {
    return this.write(() => {
      const asset = this.s.assets.asset(assetId);
      const inRange = (t: number) => !section || (t >= section.startUs && t <= section.endUs);
      const current = this.evidence(assetId).filter(e => e.scene && inRange(e.startUs));
      const prior = new Set(current.map(e => e.id));
      const keep = new Set<string>();
      const positions = new Set<string>();
      for (const entry of scenes) {
        if (entry.assetId !== assetId || !entry.scene || entry.scene.capture !== asset.capture || entry.kind !== 'image'
          || !entry.path.endsWith('.webp') || !entry.pts || entry.parentId || !inRange(entry.startUs) || positions.has(entry.pts)) {
          throw new Problem(409, '場面画像と素材の設定または時刻が一致しません。');
        }
        if (asset.keyframeExclusions.some(e => Math.abs(e.timeUs - entry.startUs) <= 500_000)) continue;
        if (!prior.has(entry.id)) this.addEvidence(entry);
        keep.add(entry.id);
        positions.add(entry.pts);
      }
      for (const { scene: _scene, ...old } of current) {
        if (!keep.has(old.id)) this.exec('UPDATE evidence SET info=? WHERE id=?', encode(old), old.id);
      }
      return keep.size;
    });
  }
  detachEvidence(assetId: string, id: string, actor: string) {
    return this.write(() => {
      const asset = this.s.assets.assetFor(assetId, actor, 'editor');
      const evidence = this.evidenceById(id);
      if (evidence.assetId !== assetId) throw new Problem(404, '根拠メディアが見つかりません。');
      for (const item of this.s.knowledge.publicItems(assetId)) {
        if (item.revision.body.claims.some((claim) => claim.evidenceIds.includes(id))) this.s.knowledge.invalidate(item.id);
      }
      for (const scenario of this.s.scenarios.publicScenarios(assetId)) {
        if (scenario.revision.body.steps.some((step) => step.evidence.before === id || step.evidence.after === id)) {
          this.s.scenarios.invalidateScenario(scenario.id);
        }
      }
      this.s.cascade.invalidatePresentationsWhere(asset.projectId, (revision) => this.s.cascade.usesEvidence(revision, id));
      this.exec('DELETE FROM evidence WHERE id=?', id);
      this.exec('DELETE FROM candidate_reviews WHERE asset_id=? AND evidence_id=?', assetId, id);
      this.s.assets.setGroups(assetId, asset.groups.map((group) => ({
        ...group, evidenceIds: group.evidenceIds.filter((candidate) => candidate !== id),
      })));
      // 人が外した場面画像は、再解析で同じフレームから作り直さない（docs/keyframe-vision-plan.md「保存」）。
      const removed = asset.keyframes.filter((keyframe) => keyframe.evidenceId === id);
      if (evidence.scene && evidence.pts && !removed.length) {
        this.s.assets.setKeyframeExclusions(assetId, [...asset.keyframeExclusions, { pts: evidence.pts, timeUs: evidence.startUs }]);
      }
      if (removed.length) {
        this.s.assets.setKeyframes(assetId, asset.keyframes.filter((keyframe) => keyframe.evidenceId !== id));
        this.s.assets.setKeyframeExclusions(assetId, [...asset.keyframeExclusions,
          ...removed.map((keyframe) => ({ pts: keyframe.pts, timeUs: keyframe.timeUs }))]);
      }
      this.audit(asset.projectId, actor, 'evidence.detach', id);
      return evidence;
    });
  }
}
