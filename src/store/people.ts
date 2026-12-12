import { randomUUID } from 'node:crypto';
import { Problem, now } from '../config.js';
import type { Role } from '../contracts.js';
import type { Participant, ParticipantInput, ProfileBody, ProfileRevision } from '../people.js';
import type { PublishConsentInput } from '../presentation/contracts.js';
import { Domain, type Row, encode, decode, nameKey } from './shared.js';

function toParticipant(r: Row): Participant {
  return {
    id: r.id, projectId: r.project_id, name: r.name, note: r.note, consent: !!r.consent, consentNote: r.consent_note,
    consentActor: r.consent_actor, consentAt: r.consent_at, profileId: r.profile_id, approvedProfileId: r.approved_profile_id,
    publishFace: !!r.publish_face, publishVoice: !!r.publish_voice, publishNote: r.publish_note ?? '',
    publishActor: r.publish_actor ?? null, publishAt: r.publish_at ?? null,
    updatedAt: r.updated_at,
  };
}
function toProfile(r: Row): ProfileRevision {
  return { id: r.id, participantId: r.participant_id, body: decode(r.body), origin: r.origin, provider: r.provider,
    actor: r.actor, sources: decode(r.sources), createdAt: r.created_at };
}

export class People extends Domain {
  participants(project: string): Participant[] {
    return this.all('SELECT * FROM participants WHERE project_id=? ORDER BY name_key', project).map(toParticipant);
  }
  participant(id: string): Participant {
    const row = this.one('SELECT * FROM participants WHERE id=?', id);
    if (!row) throw new Problem(404, '参加者が見つかりません。');
    return toParticipant(row);
  }
  participantFor(id: string, actor: string, role: Role = 'editor'): Participant {
    const person = this.participant(id);
    this.access(person.projectId, actor, role);
    return person;
  }
  findOrCreateParticipant(project: string, actor: string, name: string, note = ''): Participant {
    const key = nameKey(name);
    if (!key) throw new Problem(400, '参加者の名前を入力してください。');
    const found = this.one('SELECT * FROM participants WHERE project_id=? AND name_key=?', project, key);
    if (found) return toParticipant(found);
    const id = randomUUID();
    this.exec('INSERT INTO participants(id,project_id,name,name_key,note,updated_at) VALUES (?,?,?,?,?,?)',
      id, project, name.trim().slice(0, 100), key, note, now());
    this.audit(project, actor, 'participant.create', id);
    return this.participant(id);
  }
  createParticipant(project: string, actor: string, input: ParticipantInput): Participant {
    return this.write(() => {
      this.access(project, actor, 'editor');
      if (this.one('SELECT 1 FROM participants WHERE project_id=? AND name_key=?', project, nameKey(input.name))) {
        throw new Problem(409, '同じ名前の参加者が登録されています。');
      }
      return this.findOrCreateParticipant(project, actor, input.name, input.note?.trim() || '');
    });
  }
  updateParticipant(id: string, actor: string, input: ParticipantInput): Participant {
    return this.write(() => {
      const person = this.participantFor(id, actor, 'editor');
      const key = nameKey(input.name);
      if (!key) throw new Problem(400, '参加者の名前を入力してください。');
      if (this.one('SELECT 1 FROM participants WHERE project_id=? AND name_key=? AND id<>?', person.projectId, key, id)) {
        throw new Problem(409, '同じ名前の参加者が登録されています。');
      }
      this.exec('UPDATE participants SET name=?,name_key=?,note=?,updated_at=? WHERE id=?',
        input.name.trim(), key, input.note?.trim() ?? person.note, now(), id);
      this.audit(person.projectId, actor, 'participant.update', id);
      return this.participant(id);
    });
  }
  setConsent(id: string, actor: string, consent: boolean, note: string): Participant {
    return this.write(() => {
      const person = this.participantFor(id, actor, 'reviewer');
      this.exec('UPDATE participants SET consent=?,consent_note=?,consent_actor=?,consent_at=?,updated_at=? WHERE id=?',
        consent ? 1 : 0, note.trim(), actor, now(), now(), id);
      this.audit(person.projectId, actor, consent ? 'participant.consent' : 'participant.withdraw', id);
      return this.participant(id);
    });
  }
  deleteParticipant(id: string, actor: string) {
    this.write(() => {
      const person = this.participantFor(id, actor, 'owner');
      this.s.cascade.invalidatePresentationsWhere(person.projectId, (revision) => this.s.cascade.usesParticipant(revision, id));
      this.exec('DELETE FROM speaker_links WHERE participant_id=?', id);
      this.exec('DELETE FROM participant_profiles WHERE participant_id=?', id);
      this.exec('DELETE FROM participants WHERE id=?', id);
      this.audit(person.projectId, actor, 'participant.delete', id);
    });
  }
  profiles(participantId: string): ProfileRevision[] {
    return this.all('SELECT * FROM participant_profiles WHERE participant_id=? ORDER BY created_at DESC, rowid DESC', participantId)
      .map(toProfile);
  }
  profile(id: string): ProfileRevision | null {
    const row = this.one('SELECT * FROM participant_profiles WHERE id=?', id);
    return row ? toProfile(row) : null;
  }
  addProfile(participantId: string, actor: string, base: string | null, body: ProfileBody,
    origin: ProfileRevision['origin'], provider: string, sources: string[]): ProfileRevision {
    return this.write(() => {
      const person = this.participantFor(participantId, actor, 'editor');
      if (person.profileId !== base) throw new Problem(409, '考察が更新されています。最新の版を確認してください。');
      const known = new Set(this.all('SELECT id FROM assets WHERE project_id=? AND deleted_at IS NULL', person.projectId).map((row) => row.id));
      const cited = [...new Set([...sources, ...body.findings.flatMap((f) => f.refs.map((ref) => ref.assetId))])];
      if (cited.some((id) => !known.has(id))) throw new Problem(400, 'このプロジェクトの素材の発言を出典にしてください。');
      // 人による編集の版は、元の版の生成に使った素材も出典として引き継ぐ（素材の削除時に一緒に削除するため）。
      if (origin === 'human' && base) for (const id of this.profile(base)?.sources ?? []) if (!cited.includes(id)) cited.push(id);
      const id = randomUUID();
      this.exec('INSERT INTO participant_profiles VALUES (?,?,?,?,?,?,?,?)',
        id, participantId, encode(body), origin, provider, actor, encode(cited), now());
      this.exec('UPDATE participants SET profile_id=?,updated_at=? WHERE id=?', id, now(), participantId);
      this.audit(person.projectId, actor, 'profile.' + (origin === 'generated' ? 'generate' : 'edit'), id);
      return this.profile(id)!;
    });
  }
  approveProfile(participantId: string, actor: string, profileId: string): Participant {
    return this.write(() => {
      const person = this.participantFor(participantId, actor, 'reviewer');
      if (person.profileId !== profileId) throw new Problem(409, '考察が更新されています。最新の版を確認してください。');
      this.exec('UPDATE participants SET approved_profile_id=?,updated_at=? WHERE id=?', profileId, now(), participantId);
      this.audit(person.projectId, actor, 'profile.approve', profileId);
      return this.participant(participantId);
    });
  }
  setPublishConsent(id: string, actor: string, input: PublishConsentInput): Participant {
    return this.write(() => {
      const person = this.participantFor(id, actor, 'reviewer');
      const faceRevoked = person.publishFace && !input.face;
      const voiceRevoked = person.publishVoice && !input.voice;
      if (faceRevoked || voiceRevoked) {
        this.s.cascade.invalidatePresentationsWhere(person.projectId, (revision) =>
          (faceRevoked && this.s.cascade.usesParticipantFace(revision, id)) || (voiceRevoked && this.s.cascade.usesParticipantVoice(revision, id)));
      }
      this.exec('UPDATE participants SET publish_face=?,publish_voice=?,publish_note=?,publish_actor=?,publish_at=?,updated_at=? WHERE id=?',
        input.face ? 1 : 0, input.voice ? 1 : 0, input.note.trim(), actor, now(), now(), id);
      this.audit(person.projectId, actor, input.face || input.voice ? 'participant.publish' : 'participant.unpublish', id);
      return this.participant(id);
    });
  }
  removeProfilesFrom(assetId: string, participants?: string[]) {
    const affected = this.all(`SELECT id,participant_id FROM participant_profiles p
      WHERE EXISTS (SELECT 1 FROM json_each(p.sources) WHERE value=?)`, assetId)
      .filter((row) => !participants || participants.includes(row.participant_id));
    for (const row of affected) {
      this.exec('DELETE FROM participant_profiles WHERE id=?', row.id);
      this.exec('UPDATE participants SET profile_id=NULL WHERE id=? AND profile_id=?', row.participant_id, row.id);
      this.exec('UPDATE participants SET approved_profile_id=NULL WHERE id=? AND approved_profile_id=?', row.participant_id, row.id);
    }
  }
}
