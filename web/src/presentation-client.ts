import { useEffect, useState } from 'react';
import type { Evidence, KnowledgeItem } from '../../src/contracts.js';
import { assetUrl, errorText, projectUrl, request, RequestError, send, type Asset, type Detail } from './client.js';
import type {
  Caption, Chapter, CheckKind, GateReport, LintIssue, Overlay, PresentationBody, PresentationCreateInput, PresentationItem,
  PresentationOp, PresentationRevision, PublishConsentInput, Rect, RectKeyframe, RenderAudience, RenderJob, RenderQuality, Scene,
  Visual,
} from '../../src/presentation/contracts.js';

export type {
  Caption, Chapter, CheckKind, GateReport, LintIssue, Overlay, PresentationBody, PresentationCreateInput, PresentationItem,
  PresentationOp, PresentationRevision, Rect, RectKeyframe, RenderAudience, RenderJob, RenderQuality, Scene, Visual,
};

/** GET /api/presentations/:id の応答（docs/video-presentation-api.md）。 */
export type PresentationDetail = {
  item: PresentationItem; revisions: PresentationRevision[]; renders: RenderJob[]; lint: LintIssue[]; gate: GateReport;
};
export type RewriteResult = { text: string; problems: string[] };

export const presentationsUrl = (project: string) => projectUrl(project) + '/presentations';
export const presentationUrl = (id: string) => '/api/presentations/' + id;
export const renderUrl = (id: string) => '/api/renders/' + id;
/** 静止画。at は動画の先頭からのマイクロ秒。revision を付けると、その版（省略時は下書き）で描く。 */
export const stillUrl = (id: string, atUs: number, revision?: string) =>
  presentationUrl(id) + '/still?at=' + Math.max(0, Math.round(atUs)) + (revision ? '&revision=' + encodeURIComponent(revision) : '');

export const createPresentation = (project: string, input: PresentationCreateInput) =>
  send<PresentationItem>(presentationsUrl(project), 'POST', input);
export const applyOps = (id: string, base: string, ops: PresentationOp[]) =>
  send<PresentationItem>(presentationUrl(id) + '/ops', 'POST', { base, ops });
export const savePresentation = (id: string, base: string, body: PresentationBody) =>
  send<PresentationItem>(presentationUrl(id), 'PUT', { base, body });
/** 削除は204（本文なし）を返すため、request（JSON前提）を使わない。 */
export async function removePresentation(id: string) {
  const response = await fetch(presentationUrl(id), { method: 'DELETE' });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new RequestError(response.status, body?.error ?? '削除できませんでした。');
  }
}
export const fetchRevision = (id: string, revision: string) =>
  request<PresentationRevision>(presentationUrl(id) + '/revisions/' + encodeURIComponent(revision));
export const recordCheck = (id: string, base: string, sceneId: string, kind: CheckKind) =>
  send<PresentationItem>(presentationUrl(id) + '/checks', 'POST', { base, sceneId, kind });
export const approvePresentation = (id: string, base: string) =>
  send<PresentationItem>(presentationUrl(id) + '/approve', 'POST', { base });
export const redraftPresentation = (id: string, base: string) =>
  send<PresentationItem>(presentationUrl(id) + '/redraft', 'POST', { base });
export const rewriteNarration = (id: string, sceneId: string) =>
  send<RewriteResult>(presentationUrl(id) + '/rewrite', 'POST', { sceneId });
export const createRender = (id: string, audience: RenderAudience, quality?: RenderQuality, revisionId?: string) =>
  send<RenderJob>(presentationUrl(id) + '/renders', 'POST', { audience, ...(quality ? { quality } : {}), ...(revisionId ? { revisionId } : {}) });
export const renderStatus = (id: string) => request<RenderJob>(renderUrl(id));
export const renderAction = (id: string, action: 'cancel' | 'retry') => send<RenderJob>(renderUrl(id) + '/' + action, 'POST');
export const saveConsent = <T>(participant: string, input: PublishConsentInput) =>
  send<T>('/api/participants/' + participant + '/publish-consent', 'PUT', input);

// ---------------------------------------------------------------------------
// プロジェクトの素材（承認済みの知識と根拠）

export type MaterialItem = { item: KnowledgeItem; assetId: string; assetName: string };
export type MaterialEvidence = { evidence: Evidence; assetName: string };
export type Material = {
  loading: boolean; error?: string; items: MaterialItem[]; evidence: Map<string, MaterialEvidence>;
};

/** プロジェクトの全素材の知識と根拠を読む（既存の素材一覧・素材詳細APIを使う）。 */
export function useProjectMaterial(projectId: string, enabled: boolean, version = 0): Material {
  const [state, setState] = useState<{ key: string; value: Omit<Material, 'loading'> }>();
  const key = projectId + ':' + version;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const init = { signal: controller.signal };
    void (async () => {
      try {
        const assets = await request<Asset[]>(projectUrl(projectId) + '/assets', init);
        const details = await Promise.all(assets.map((asset) => request<Detail>(assetUrl(asset.id), init)));
        const items: MaterialItem[] = [];
        const evidence = new Map<string, MaterialEvidence>();
        for (const detail of details) {
          const assetName = detail.asset.name;
          for (const item of detail.items) items.push({ item, assetId: detail.asset.id, assetName });
          for (const entry of detail.evidence) evidence.set(entry.id, { evidence: entry, assetName });
        }
        setState({ key, value: { items, evidence } });
      } catch (error) {
        if (!controller.signal.aborted) setState({ key, value: { items: [], evidence: new Map(), error: errorText(error) } });
      }
    })();
    return () => controller.abort();
  }, [projectId, enabled, key]);
  if (!enabled) return { loading: false, items: [], evidence: new Map() };
  return state?.key === key ? { loading: false, ...state.value } : { loading: true, items: [], evidence: new Map() };
}

// ---------------------------------------------------------------------------
// 構成データの計算（純粋）

export const newId = (prefix: string) => prefix + Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-3);

export const secondsOf = (us: number) => Number((us / 1e6).toFixed(3));
export const toUs = (seconds: number) => Math.round(seconds * 1e6);
export const totalUs = (body: PresentationBody) =>
  body.chapters.reduce((sum, chapter) => sum + chapter.scenes.reduce((inner, scene) => inner + scene.durationUs, 0), 0);
export const sceneCount = (body: PresentationBody) => body.chapters.reduce((sum, chapter) => sum + chapter.scenes.length, 0);

/** 場面の動画内での開始時刻（場面は重ならず、章・場面の順に並ぶ）。 */
export function sceneStarts(body: PresentationBody): Map<string, number> {
  const starts = new Map<string, number>();
  let at = 0;
  for (const chapter of body.chapters) for (const scene of chapter.scenes) { starts.set(scene.id, at); at += scene.durationUs; }
  return starts;
}

export function findScene(body: PresentationBody, sceneId: string | null | undefined) {
  for (const [chapterIndex, chapter] of body.chapters.entries()) {
    const sceneIndex = chapter.scenes.findIndex((scene) => scene.id === sceneId);
    if (sceneIndex >= 0) return { chapter, chapterIndex, scene: chapter.scenes[sceneIndex], sceneIndex };
  }
  return undefined;
}

const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value));
const round4 = (value: number) => Math.round(value * 1e4) / 1e4;
export const normalizeRect = (x: number, y: number, w: number, h: number): Rect => {
  const left = clamp(x);
  const top = clamp(y);
  return [round4(left), round4(top), round4(clamp(w, 0, 1 - left)), round4(clamp(h, 0, 1 - top))];
};

/** キーフレーム間を線形補間した矩形。 */
export function rectAt(keyframes: RectKeyframe[], atUs: number): Rect {
  const first = keyframes[0];
  if (atUs <= first.atUs) return first.value;
  for (let index = 1; index < keyframes.length; index += 1) {
    const next = keyframes[index];
    if (atUs <= next.atUs) {
      const prev = keyframes[index - 1];
      const ratio = next.atUs === prev.atUs ? 1 : (atUs - prev.atUs) / (next.atUs - prev.atUs);
      return prev.value.map((value, at) => round4(value + (next.value[at] - value) * ratio)) as Rect;
    }
  }
  return keyframes[keyframes.length - 1].value;
}

/** 同じ時刻のキーフレームがあれば置き換え、なければ時刻順に挿入する。 */
export function upsertKeyframe(keyframes: RectKeyframe[], atUs: number, value: Rect): RectKeyframe[] {
  const rest = keyframes.filter((entry) => entry.atUs !== atUs);
  return [...rest, { atUs, value }].sort((a, b) => a.atUs - b.atUs);
}

/** マスク・ぼかしの確認で見せる時刻（場面の先頭からの時刻）。キーフレームと、その間の中点。 */
export function maskCheckTimes(scene: Scene, limit = 12): number[] {
  const times = new Set<number>();
  for (const overlay of scene.overlays) {
    if (overlay.kind !== 'mask' && overlay.kind !== 'blur') continue;
    const frames = [...overlay.area].sort((a, b) => a.atUs - b.atUs);
    frames.forEach((frame, index) => {
      times.add(frame.atUs);
      if (index > 0) times.add(Math.round((frames[index - 1].atUs + frame.atUs) / 2));
    });
    if (frames.length === 1) { times.add(overlay.startUs); times.add(overlay.endUs); }
  }
  const sorted = [...times].filter((at) => at >= 0 && at <= scene.durationUs).sort((a, b) => a - b);
  if (sorted.length <= limit) return sorted;
  const step = (sorted.length - 1) / (limit - 1);
  return Array.from({ length: limit }, (_, index) => sorted[Math.round(index * step)]);
}

export function blankScene(visual: Visual, role: Scene['role'] = '手順'): Scene {
  return {
    id: newId('sc'), role, durationUs: 5_000_000, visual, overlays: [], captions: [], narration: null, pip: null,
    glossary: [], transition: 'cut', source: { itemId: null, claimIndex: null },
  };
}

export function visualSummary(visual: Visual, evidence?: Map<string, MaterialEvidence>) {
  switch (visual.kind) {
    case 'clip': return '動画クリップ' + (evidence?.get(visual.evidenceId) ? '（' + evidence.get(visual.evidenceId)!.assetName + '）' : '');
    case 'still': return '静止画' + (evidence?.get(visual.evidenceId) ? '（' + evidence.get(visual.evidenceId)!.assetName + '）' : '');
    case 'slide': return 'スライド「' + visual.heading + '」';
    case 'title': return 'タイトル「' + visual.title + '」';
  }
}
