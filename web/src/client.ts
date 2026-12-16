import { useEffect, useState } from 'react';
import type {
  CandidateGroup, CaptureKind, DocumentLayout, Evidence, Job, Keyframe, KnowledgeItem, MediaInfo, ProjectInput, Role, ScreenSettings,
  Lecture, StageRun, Transcript,
} from '../../src/contracts.js';

export type {
  CaptureKind, Role, ScenarioBody, ScenarioItem, ScenarioParameter, ScenarioRevision, ScenarioRun, ScreenSettings, SecretInfo,
  SecretInfoInput, Step, StepRunResult, StepValue, Target, Expectation,
} from '../../src/contracts.js';

export type Project = Required<ProjectInput> & {
  id: string; version: number; role: Role; updatedAt: string; assets: number; knowledge: number; pending: number; processing: number;
};
export type Asset = {
  id: string; projectId: string; name: string; sha256: string; size: number; createdAt: string; info: MediaInfo;
  playbackReady: boolean; playbackOffsetUs: number; transcriptId: string | null; groups: CandidateGroup[];
  capture?: CaptureKind; screen?: ScreenSettings;
  /** 場面画像（時刻順とは限らない）。古いサーバーでは持たない。 */
  keyframes?: Keyframe[];
};
export type Detail = {
  lectures?: Lecture[];
  asset: Asset; role: Role; jobs: Job[]; transcripts: Transcript[]; evidence: Evidence[]; items: KnowledgeItem[];
  layout: DocumentLayout; selections?: Record<string, string | null>;
  stages?: StageRun[];
};
export type Term = { spelling: string; alias: string; reading: string; approved: boolean };
export type Hit = {
  id: string; revisionId: string; assetId: string; projectId: string; title: string; excerpt: string;
  atUs: number | null; kind?: string; relation?: '類似' | '矛盾候補';
};
export type Capabilities = {
  brave?: boolean;
  correction?: 'local' | 'external' | null;
  fast: boolean; temporal: boolean; aligner: boolean; generation: boolean; search: boolean;
  maxBytes: number; origins?: string[]; organization?: boolean;
  screen?: { kt?: boolean; playwright?: boolean; scenes?: boolean; lectures?: boolean; ocr: boolean; vision: boolean; vault: 'keyring' | 'file' | 'env' | 'memory'; llm: boolean };
};
export type Run = <T>(task: () => Promise<T>, done?: string | ((result: T) => string)) => Promise<T | undefined>;

export class RequestError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new RequestError(response.status, body?.error ?? '処理を続けられませんでした。');
  }
  // 204 No Content（秘密情報の値の保存、削除など）は本文を持たない
  if (response.status === 204 || response.headers.get('content-length') === '0') return undefined as T;
  return response.json();
}

export function send<T>(path: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown): Promise<T> {
  return request(path, {
    method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export function useRemote<T>(url: string | null, version: string | number = 0) {
  const [result, setResult] = useState<{ url: string; value?: T; error?: string }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: version は本体で参照しないが、値が変わったときに再取得するための意図的な依存
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void request<T>(url, { signal: controller.signal })
      .then((value) => setResult({ url, value }))
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setResult({ url, error: errorText(error) });
      });
    return () => controller.abort();
  }, [url, version]);
  return result?.url === url ? result : undefined;
}

export function upload(
  project: string, mode: string, file: File, progress: (value: number) => void, capture: CaptureKind = 'camera', prepareOnly = false, playwrightOnly = false,
) {
  return new Promise<{ asset: Asset; job: Job }>((resolve, reject) => {
    const transport = new XMLHttpRequest();
    transport.open('POST', '/api/projects/' + project + '/assets?mode=' + encodeURIComponent(mode) + '&consent=yes&capture=' + capture
      + (prepareOnly ? '&scope=media' : playwrightOnly ? '&scope=playwright' : capture === 'screen' ? '&scope=kt' : ''));
    transport.responseType = 'json';
    transport.upload.onprogress = (event) => { if (event.lengthComputable) progress(event.loaded / event.total); };
    transport.onload = () => {
      if (transport.status === 201) resolve(transport.response);
      else reject(new RequestError(transport.status, transport.response?.error || '取り込みに失敗しました。'));
    };
    transport.onerror = () => reject(new Error('送信が中断されました。接続を確認して再度取り込んでください。'));
    transport.onabort = transport.onerror;
    const body = new FormData();
    body.append('file', file);
    transport.send(body);
  });
}

export const assetUrl = (id: string) => '/api/assets/' + id;
export const evidenceUrl = (id: string) => '/api/evidence/' + id;
export const projectUrl = (id: string) => '/api/projects/' + id;
export const scenarioUrl = (id: string) => '/api/scenarios/' + id;
export const captureLabel: Record<CaptureKind, string> = { camera: '実演・対話などの映像', screen: '画面録画' };
export const modeOptions = ['Fast', 'Balanced', 'High Accuracy'] as const;
export const stageLabel: Record<Job['state'], string> = {
  queued: '待機中', running: '処理中', succeeded: '完了', failed: '失敗', cancelled: 'キャンセル済み',
};
export const canEdit = (role: Role) => role !== 'viewer';
export const canReview = (role: Role) => role === 'reviewer' || role === 'owner';
export const errorText = (error: unknown) => error instanceof Error ? error.message : '処理に失敗しました。';

export function clock(us: number, precise = false) {
  const millis = Math.max(0, Math.floor(us / 1000));
  const min = Math.floor(millis / 60_000);
  const sec = Math.floor(millis / 1000) % 60;
  return String(min).padStart(2, '0') + ':' + String(sec).padStart(2, '0')
    + (precise ? '.' + String(millis % 1000).padStart(3, '0') : '');
}

export function dateLabel(date: string) {
  return new Intl.DateTimeFormat('ja-JP', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(date));
}

export function bytesLabel(bytes: number) {
  return bytes < 1024 ** 2 ? (bytes / 1024).toFixed(0) + ' KB' : (bytes / 1024 ** 2).toFixed(1) + ' MB';
}

export function groupKey(group: CandidateGroup) {
  return group.segmentId || group.startUs + '-' + group.endUs;
}
