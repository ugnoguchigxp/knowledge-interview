import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { basename, extname, join } from 'node:path';
import type { Readable } from 'node:stream';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { Type, type Static } from 'typebox';
import { Problem, type Config } from './config.js';
import { assetDir } from './media.js';
import {
  consentInput, corpusRows, dialogueRows, editProfileInput, generateProfile, jsonl, learningKinds, learningSummary,
  participantInput, personStats, profileRows, speakerLinkInput, speakerSummary, utterancesOf,
  type LearningKind, type Meeting, type Participant, type ParticipantInput, type ProfileRevision, type SpeakerLinkInput,
} from './people.js';
import type { Store } from './store.js';
import { maxTranscriptBytes, parseTranscriptFile } from './transcript-import.js';

const strict = { additionalProperties: false };
const identifier = Type.String({ minLength: 1, maxLength: 100 });

async function readCapped(stream: Readable, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Problem(413, '文字起こしファイルの容量が上限を超えています。');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function transcriptUpload(req: FastifyRequest) {
  const part = await req.file();
  if (!part) throw new Problem(400, '文字起こしファイルを選んでください。');
  const name = basename(part.filename.replaceAll('\\', '/')).slice(0, 250);
  const bytes = await readCapped(part.file, maxTranscriptBytes);
  return { name, bytes, parsed: parseTranscriptFile(name, bytes) };
}

/** 参照中の素材・発話に限って、考察の出典を表示用に解決する。 */
function references(meetings: Meeting[], profile: ProfileRevision | null) {
  if (!profile) return [];
  const wanted = new Set(profile.body.findings.flatMap((f) => f.refs.map((ref) => ref.assetId + '/' + ref.segmentId)));
  return meetings.flatMap((meeting) => meeting.segments.filter((s) => wanted.has(meeting.assetId + '/' + s.id)).map((s) => ({
    assetId: meeting.assetId, meeting: meeting.name, segmentId: s.id, startUs: s.startUs, endUs: s.endUs, text: s.text,
  })));
}

export function registerPeopleRoutes(app: FastifyInstance, config: Config, store: Store, actor: (req: FastifyRequest) => string) {
  const vocabulary = (project: string) => store.terms(project).map((term) => term.spelling);
  const directory = (project: string) => new Map(store.participants(project).map((person) => [person.id, person]));

  // 録画のない会議の文字起こしを素材として取り込む。
  app.post<{ Params: { project: string }; Querystring: { consent?: string } }>('/api/projects/:project/transcripts', {
    schema: { querystring: Type.Object({ consent: Type.Literal('yes') }, strict) },
  }, async (req, reply) => {
    const name = actor(req);
    store.access(req.params.project, name, 'editor');
    const upload = await transcriptUpload(req);
    const id = randomUUID();
    const folder = assetDir(config, id);
    const path = 'original' + extname(upload.name).toLowerCase();
    try {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(join(folder, path), upload.bytes, { mode: 0o600, flag: 'wx' });
      const value = store.registerTranscriptAsset(req.params.project, name, id, {
        name: upload.name, path, size: upload.bytes.length, sha256: createHash('sha256').update(upload.bytes).digest('hex'),
      }, upload.parsed);
      const { path: _path, prepared: _prepared, ...asset } = value.asset;
      return reply.code(201).send({ asset: { ...asset, playbackReady: false, playbackOffsetUs: 0 }, job: value.job,
        speakers: upload.parsed.speakers.length, segments: upload.parsed.segments.length });
    } catch (error) {
      await rm(folder, { recursive: true, force: true });
      throw error;
    }
  });

  // 録画・録音の素材に、Teams等の文字起こしを話者付きの版として追加する。
  app.post<{ Params: { asset: string }; Querystring: { base?: string } }>('/api/assets/:asset/transcripts/import', {
    schema: { querystring: Type.Object({ base: Type.Optional(identifier) }, strict) },
  }, async (req) => {
    const name = actor(req);
    store.assetFor(req.params.asset, name, 'editor');
    const upload = await transcriptUpload(req);
    const result = store.importTranscript(req.params.asset, name, upload.parsed, req.query.base ?? null);
    return { ...result, speakers: upload.parsed.speakers };
  });

  app.get<{ Params: { asset: string } }>('/api/assets/:asset/speakers', async (req) => {
    const asset = store.assetFor(req.params.asset, actor(req), 'editor');
    return { ...speakerSummary(store.meeting(asset.id)), people: store.participants(asset.projectId) };
  });
  app.put<{ Params: { asset: string }; Body: SpeakerLinkInput }>('/api/assets/:asset/speakers', {
    schema: { body: speakerLinkInput },
  }, async (req) => {
    const name = actor(req);
    const body = req.body;
    const meeting = 'name' in body ? store.linkSpeakerByName(req.params.asset, name, body.label, body.name)
      : store.linkSpeaker(req.params.asset, name, body.label, body.participantId);
    return { ...speakerSummary(meeting), people: store.participants(store.asset(meeting.assetId).projectId) };
  });

  app.get<{ Params: { project: string } }>('/api/projects/:project/participants', async (req) => {
    store.access(req.params.project, actor(req), 'editor');
    const meetings = store.meetings(req.params.project);
    return store.participants(req.params.project).map((person) => {
      const stats = personStats(meetings, person.id);
      return { ...person, meetings: stats.meetings.length, segments: stats.segments, speakingUs: stats.speakingUs };
    });
  });
  app.post<{ Params: { project: string }; Body: ParticipantInput }>('/api/projects/:project/participants', {
    schema: { body: participantInput },
  }, async (req, reply) => reply.code(201).send(store.createParticipant(req.params.project, actor(req), req.body)));
  app.put<{ Params: { participant: string }; Body: ParticipantInput }>('/api/participants/:participant', {
    schema: { body: participantInput },
  }, async (req) => store.updateParticipant(req.params.participant, actor(req), req.body));
  app.put<{ Params: { participant: string }; Body: Static<typeof consentInput> }>('/api/participants/:participant/consent', {
    schema: { body: consentInput },
  }, async (req) => store.setConsent(req.params.participant, actor(req), req.body.consent, req.body.note));
  app.delete<{ Params: { participant: string } }>('/api/participants/:participant', async (req) => {
    store.deleteParticipant(req.params.participant, actor(req));
    return { ok: true };
  });

  app.get<{ Params: { participant: string } }>('/api/participants/:participant', async (req) => {
    const user = actor(req);
    const person = store.participantFor(req.params.participant, user);
    const role = store.access(person.projectId, user);
    const meetings = store.meetings(person.projectId);
    const profile = person.profileId ? store.profile(person.profileId) : null;
    const utterances = utterancesOf(meetings, person.id);
    return {
      participant: person, role, stats: personStats(meetings, person.id, vocabulary(person.projectId)),
      profile, history: store.profiles(person.id).map(({ id, origin, provider, actor, createdAt }) => ({ id, origin, provider, actor, createdAt })),
      references: references(meetings, profile),
      utterances: utterances.slice(0, 400).map((u) => ({ assetId: u.assetId, meeting: u.meeting, segmentId: u.segment.id,
        startUs: u.segment.startUs, endUs: u.segment.endUs, text: u.segment.text })),
      total: utterances.length,
    };
  });
  app.post<{ Params: { participant: string } }>('/api/participants/:participant/profile', async (req) => {
    const user = actor(req);
    const person = store.participantFor(req.params.participant, user, 'editor');
    const meetings = store.meetings(person.projectId);
    const utterances = utterancesOf(meetings, person.id);
    const stats = personStats(meetings, person.id, vocabulary(person.projectId));
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.raw.once('close', abort);
    try {
      const result = await generateProfile(config, person, utterances, stats, directory(person.projectId),
        (origin, kind) => store.allowProvider(person.projectId, origin, kind), controller.signal);
      const profile = store.addProfile(person.id, user, person.profileId, result.body, 'generated', result.provider,
        [...new Set(utterances.map((u) => u.assetId))]);
      return { profile, notice: result.notice ?? null };
    } finally {
      req.raw.off('close', abort);
    }
  });
  app.put<{ Params: { participant: string }; Body: Static<typeof editProfileInput> }>('/api/participants/:participant/profile', {
    schema: { body: editProfileInput },
  }, async (req) => store.addProfile(req.params.participant, actor(req), req.body.base, req.body.body, 'human', '人による編集', []));
  app.post<{ Params: { participant: string }; Body: { profile: string } }>('/api/participants/:participant/profile/approve', {
    schema: { body: Type.Object({ profile: identifier }, strict) },
  }, async (req) => store.approveProfile(req.params.participant, actor(req), req.body.profile));

  app.get<{ Params: { project: string } }>('/api/projects/:project/learning-data', async (req) => {
    store.access(req.params.project, actor(req), 'editor');
    return learningSummary(store.meetings(req.params.project), directory(req.params.project));
  });
  app.get<{ Params: { project: string; kind: LearningKind }; Querystring: { participant?: string } }>(
    '/api/projects/:project/learning-data/:kind', {
      schema: {
        params: Type.Object({ project: identifier, kind: Type.Union(learningKinds.map((kind) => Type.Literal(kind))) }, strict),
        querystring: Type.Object({ participant: Type.Optional(identifier) }, strict),
      },
    }, async (req, reply) => {
      const user = actor(req);
      const { project, kind } = req.params;
      store.access(project, user, 'editor');
      const people = directory(project);
      const only = req.query.participant;
      if (only) {
        const person: Participant | undefined = people.get(only);
        if (!person) throw new Problem(404, '参加者が見つかりません。');
        if (!person.consent) throw new Problem(409, 'この参加者の学習利用の同意が記録されていません。');
      }
      const meetings = store.meetings(project);
      const rows = kind === 'corpus' ? corpusRows(meetings, people, only)
        : kind === 'dialogue' ? dialogueRows(meetings, people, only).rows
          : profileRows(meetings, people, new Map([...people.values()].flatMap((person) => {
            const found = person.approvedProfileId ? store.profile(person.approvedProfileId) : null;
            return found ? [[found.id, found] as const] : [];
          })), vocabulary(project), only);
      store.recordExport(project, user, 'learning.' + kind, only ?? project);
      return reply.header('content-type', 'application/x-ndjson; charset=utf-8')
        .header('content-disposition', 'attachment; filename="' + kind + (only ? '-' + only.slice(0, 8) : '') + '.jsonl"')
        .send(jsonl(rows));
    });
}
