import { Type, type Static } from 'typebox';

export const modes = ['Fast', 'Balanced', 'High Accuracy'] as const;
export type Mode = (typeof modes)[number];

export const roles = ['viewer', 'editor', 'reviewer', 'owner'] as const;
export type Role = (typeof roles)[number];

export const kinds = [
  '手順', '判断基準', 'トラブルシューティング', '注意', '例外', '設定値',
  '構成部品', '経験', '品質', '感覚知', '安全', '未解決質問', '発話記録',
] as const;

const identifier = Type.String({ minLength: 1, maxLength: 100 });
const time = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const strict = { additionalProperties: false };

export const projectInput = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 150 }),
  equipment: Type.Optional(Type.String({ maxLength: 200 })),
  site: Type.Optional(Type.String({ maxLength: 200 })),
  process: Type.Optional(Type.String({ maxLength: 200 })),
  tags: Type.Optional(Type.Array(Type.String({ maxLength: 50 }), { maxItems: 20 })),
}, strict);
export type ProjectInput = Static<typeof projectInput>;

export const wordSchema = Type.Object({
  text: Type.String({ maxLength: 500 }),
  startUs: time,
  endUs: time,
}, strict);
export const segmentSchema = Type.Object({
  id: identifier,
  startUs: time,
  endUs: time,
  text: Type.String({ maxLength: 6000 }),
  speaker: Type.Optional(Type.String({ maxLength: 100 })),
  score: Type.Optional(Type.Number()),
  words: Type.Optional(Type.Array(wordSchema, { maxItems: 500 })),
}, strict);
export type Segment = Static<typeof segmentSchema>;

export const transcriptInput = Type.Object({
  base: Type.Union([identifier, Type.Null()]),
  segments: Type.Array(segmentSchema, { maxItems: 3000 }),
}, strict);
export type TranscriptInput = Static<typeof transcriptInput>;

export type Transcript = {
  id: string;
  assetId: string;
  createdAt: string;
  provider: string;
  timeSource: string;
  segments: Segment[];
  parent: string | null;
};

export const claimSchema = Type.Object({
  text: Type.String({ minLength: 1, maxLength: 4000 }),
  source: Type.Union([
    Type.Literal('発話'), Type.Literal('映像'), Type.Literal('音声'), Type.Literal('推定'), Type.Literal('未確認'),
  ]),
  segmentIds: Type.Array(identifier, { maxItems: 30, uniqueItems: true }),
  evidenceIds: Type.Array(identifier, { maxItems: 30, uniqueItems: true }),
}, strict);
export const knowledgeSchema = Type.Object({
  kind: Type.Enum(kinds),
  title: Type.String({ minLength: 1, maxLength: 160 }),
  claims: Type.Array(claimSchema, { minItems: 1, maxItems: 40 }),
  conditions: Type.String({ maxLength: 3000 }),
  questions: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 25 }),
  related: Type.Array(identifier, { maxItems: 30, uniqueItems: true }),
}, strict);
export type KnowledgeBody = Static<typeof knowledgeSchema>;

export const editKnowledgeSchema = Type.Object({
  base: Type.Union([identifier, Type.Null()]),
  transcriptId: Type.Union([identifier, Type.Null()]),
  body: knowledgeSchema,
}, strict);
export type KnowledgeInput = Static<typeof editKnowledgeSchema>;

export type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type JobScope = 'all' | 'audio' | 'visual' | 'knowledge' | 'alignment';
export type Job = {
  id: string;
  assetId: string;
  mode: Mode;
  scope: JobScope;
  section: { startUs: number; endUs: number } | null;
  state: JobState;
  stage: string;
  progress: number;
  cancelRequested: boolean;
  attempts: number;
  error: string | null;
  notices: string[];
  createdAt: string;
  updatedAt: string;
};

export type StageRun = {
  jobId: string;
  stage: string;
  elapsedMs: number;
  providers: string[];
  sourceSha256: string;
  version: string;
};

export type VideoStream = {
  index: number;
  startUs: number;
  timeBase: string;
  width: number;
  height: number;
  codec: string;
  frameRate: string;
  vfr: boolean | null;
  rotation: number;
};
export type AudioStream = {
  index: number;
  startUs: number;
  timeBase: string;
  rate: number;
  channels: number;
  codec: string;
};
export type MediaInfo = {
  originUs: number;
  durationUs: number;
  format: string;
  video: VideoStream | null;
  audio: AudioStream | null;
};

export type Evidence = {
  id: string;
  assetId: string;
  kind: 'image' | 'video' | 'audio';
  startUs: number;
  endUs: number | null;
  pts: string | null;
  timeBase: string | null;
  streamIndex?: number;
  reason: string;
  parentId: string | null;
};

export type CandidateGroup = {
  label: string;
  segmentId: string | null;
  startUs: number;
  endUs: number;
  evidenceIds: string[];
  reason: string;
  observations?: string[];
};

export type KnowledgeItem = {
  id: string;
  assetId: string;
  draftId: string | null;
  publishedId: string | null;
  status: 'draft' | 'approved' | 'needs_review';
  origin: 'generated' | 'human';
  draft: KnowledgeRevision;
};
export type KnowledgeRevision = {
  id: string;
  transcriptId: string | null;
  createdAt: string;
  actor: string;
  body: KnowledgeBody;
};

export type DocumentLayout = { title: string; introduction: string; order: string[] };
