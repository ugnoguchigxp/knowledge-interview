import { Problem, now } from '../config.js';
import type { MediaInfo, Segment } from '../contracts.js';
import { genericSpeaker, type Meeting } from '../people.js';
import { Domain, encode, decode, nameKey } from './shared.js';
import type { Asset } from './types.js';
import type { ParsedTranscript } from '../transcript-import.js';

export class Meetings extends Domain {
  /** 素材の話者に結び付いた参加者の全員に学習利用の同意があるか。結び付きがなければ true。 */
  assetParticipantsConsented(assetId: string): boolean {
    return !this.one(`SELECT 1 FROM speaker_links l JOIN participants p ON p.id=l.participant_id
      WHERE l.asset_id=? AND NOT p.consent LIMIT 1`, assetId);
  }
  meetings(project: string): Meeting[] {
    return this.all('SELECT id FROM assets WHERE project_id=? AND deleted_at IS NULL ORDER BY created_at', project)
      .map((row) => this.meeting(row.id));
  }
  meeting(assetId: string): Meeting {
    const asset = this.s.assets.asset(assetId);
    const row = asset.transcriptId ? this.one('SELECT provider,segments FROM transcripts WHERE id=? AND asset_id=?', asset.transcriptId, asset.id) : undefined;
    const transcript = row ? { id: asset.transcriptId!, provider: row.provider as string, segments: decode<Segment[]>(row.segments) } : null;
    const links = Object.fromEntries(this.all('SELECT label,participant_id FROM speaker_links WHERE asset_id=?', asset.id)
      .map((row) => [row.label, row.participant_id]));
    return { assetId: asset.id, name: asset.name, createdAt: asset.createdAt, transcriptId: transcript?.id ?? null,
      provider: transcript?.provider ?? '', segments: transcript?.segments ?? [], links };
  }
  linkSpeaker(assetId: string, actor: string, label: string, participantId: string | null) {
    return this.write(() => {
      const asset = this.s.assets.assetFor(assetId, actor, 'editor');
      const labels = new Set((this.s.transcripts.transcript(asset.id, asset.transcriptId)?.segments || []).flatMap((s) => s.speaker?.trim() ? [s.speaker.trim()] : []));
      if (!labels.has(label)) throw new Problem(400, '採用中の文字起こしにこの話者はいません。');
      const previous: string | undefined = this.one('SELECT participant_id FROM speaker_links WHERE asset_id=? AND label=?', asset.id, label)?.participant_id;
      if (previous === (participantId ?? undefined)) return this.meeting(asset.id);
      if (participantId === null) this.exec('DELETE FROM speaker_links WHERE asset_id=? AND label=?', asset.id, label);
      else {
        const target = this.s.people.participant(participantId);
        if (target.projectId !== asset.projectId) throw new Problem(400, '同じプロジェクトの参加者を選んでください。');
        // 同意済みの人物の学習データに発言を加える操作は、同意を記録できる権限に限る。
        if (target.consent) this.access(asset.projectId, actor, 'reviewer');
        this.exec(`INSERT INTO speaker_links VALUES (?,?,?) ON CONFLICT(asset_id,label) DO UPDATE SET participant_id=excluded.participant_id`,
          asset.id, label, participantId);
      }
      // 発言の帰属が変わった人物の、この素材に基づく考察は失効させる。
      this.s.people.removeProfilesFrom(asset.id, [previous, participantId].filter((id): id is string => !!id));
      // 原音の語りの話者（声の配布同意の対象）が変わる。
      this.s.cascade.invalidatePresentationsWhere(asset.projectId, (revision) => this.s.cascade.usesOriginalVoice(revision, asset.id));
      this.audit(asset.projectId, actor, 'speaker.link', asset.id);
      return this.meeting(asset.id);
    });
  }
  linkSpeakerByName(assetId: string, actor: string, label: string, name: string) {
    return this.write(() => {
      const asset = this.s.assets.assetFor(assetId, actor, 'editor');
      return this.linkSpeaker(assetId, actor, label, this.s.people.findOrCreateParticipant(asset.projectId, actor, name).id);
    });
  }
  private autoLink(asset: Asset, actor: string, labels: string[]) {
    for (const label of new Set(labels.map((value) => value.trim()))) {
      if (!label || genericSpeaker(label)) continue;
      const found = this.one('SELECT consent FROM participants WHERE project_id=? AND name_key=?', asset.projectId, nameKey(label));
      if (found?.consent) continue;
      const person = this.s.people.findOrCreateParticipant(asset.projectId, actor, label);
      this.exec('INSERT OR IGNORE INTO speaker_links VALUES (?,?,?)', asset.id, label.trim(), person.id);
    }
  }
  importTranscript(assetId: string, actor: string, parsed: ParsedTranscript, base: string | null) {
    return this.write(() => {
      const asset = this.s.assets.assetFor(assetId, actor, 'editor');
      if (!parsed.timed && asset.info.format !== 'transcript') {
        throw new Problem(422, '時刻のない文字起こしは録画・録音と対応付けられません。時刻付きのVTTかDOCXを選んでください。');
      }
      const durationUs = asset.info.durationUs;
      const segments = parsed.segments.filter((s) => s.startUs < durationUs)
        .map((s) => ({ ...s, endUs: Math.min(s.endUs, durationUs) })).filter((s) => s.endUs > s.startUs);
      if (!segments.length) throw new Problem(422, '文字起こしの時刻が素材の長さの範囲にありません。');
      const id = this.s.transcripts.addTranscript(asset.id, segments, parsed.provider, parsed.timeSource, asset.transcriptId, false);
      this.s.transcripts.adoptTranscript(asset.id, actor, id, base);
      this.autoLink(asset, actor, segments.flatMap((s) => s.speaker ? [s.speaker] : []));
      this.audit(asset.projectId, actor, 'transcript.import', id);
      return { transcriptId: id, segments: segments.length, dropped: parsed.segments.length - segments.length };
    });
  }
  registerTranscriptAsset(project: string, actor: string, id: string,
    input: { name: string; path: string; size: number; sha256: string }, parsed: ParsedTranscript) {
    return this.write(() => {
      this.access(project, actor, 'editor');
      const durationUs = Math.max(1, ...parsed.segments.map((s) => s.endUs));
      const info: MediaInfo = { originUs: 0, durationUs, format: 'transcript', video: null, audio: null };
      this.exec('INSERT INTO assets(id,project_id,name,path,size,sha256,info,created_at) VALUES (?,?,?,?,?,?,?,?)',
        id, project, input.name, input.path, input.size, input.sha256, encode(info), now());
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), project);
      const asset = this.s.assets.asset(id);
      this.s.transcripts.addTranscript(id, parsed.segments, parsed.provider, parsed.timeSource, null);
      this.autoLink(asset, actor, parsed.speakers);
      this.audit(project, actor, 'asset.import', id);
      return { asset: this.s.assets.asset(id), job: this.s.jobs.enqueue(id, 'Fast', 'knowledge', null) };
    });
  }
}
