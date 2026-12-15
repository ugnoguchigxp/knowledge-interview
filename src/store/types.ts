import type {
  CandidateGroup, CaptureKind, Evidence, Job, Keyframe, KeyframeExclusion, KnowledgeBody, MediaInfo, ProjectInput, Role, ScreenSettings,
} from '../contracts.js';
import type { PreparedMedia } from '../media.js';

export type Project = Required<ProjectInput> & {
  id: string; version: number; role: Role; updatedAt: string; assets: number; knowledge: number; pending: number; processing: number;
};
export type Asset = {
  id: string; projectId: string; name: string; path: string; sha256: string; size: number;
  info: MediaInfo; prepared: PreparedMedia | null; transcriptId: string | null;
  groups: CandidateGroup[]; createdAt: string; deleted: boolean;
  capture: CaptureKind; screen: ScreenSettings;
  keyframes: Keyframe[]; keyframeExclusions: KeyframeExclusion[];
};
export type StoredEvidence = Evidence & { path: string };
export type ClaimedJob = Job & { token: string };
export type Term = { id: string; spelling: string; alias: string; reading: string; approved: boolean };
export type SearchHit = {
  id: string; revisionId: string; assetId: string; projectId: string; title: string; excerpt: string; atUs: number | null;
  kind: KnowledgeBody['kind'];
};
