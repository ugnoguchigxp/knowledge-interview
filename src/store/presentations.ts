import { randomUUID } from 'node:crypto';
import { Problem, now } from '../config.js';
import { roles, type Evidence, type KnowledgeItem, type KnowledgeRevision, type Role } from '../contracts.js';
import type { CheckKind, PresentationBody, PresentationCheck, PresentationItem, PresentationRevision, PresentationSources } from '../presentation/contracts.js';
import { Domain, type Row, encode, decode } from './shared.js';

function toPresentationRevision(r: Row): PresentationRevision {
  return { id: r.id, presentationId: r.presentation_id, body: decode(r.body), sources: decode(r.sources), checks: decode(r.checks),
    actor: r.actor, createdAt: r.created_at };
}

export class Presentations extends Domain {
  presentationRevision(id: string): PresentationRevision {
    const row = this.one('SELECT * FROM presentation_revisions WHERE id=?', id);
    if (!row) throw new Problem(404, '解説動画の版が見つかりません。');
    return toPresentationRevision(row);
  }
  presentation(id: string): PresentationItem {
    const r = this.one('SELECT * FROM presentations WHERE id=?', id);
    if (!r) throw new Problem(404, '解説動画が見つかりません。');
    return {
      id: r.id, projectId: r.project_id, draftId: r.draft_id, publishedId: r.published_id, status: r.status,
      origin: r.origin, createdAt: r.created_at, draft: this.presentationRevision(r.draft_id),
    };
  }
  presentationFor(id: string, actor: string, role: Role = 'viewer'): PresentationItem {
    const item = this.presentation(id);
    const granted = this.access(item.projectId, actor, role);
    // 編集権限のない利用者には承認済みの版だけを見せる。
    if (roles.indexOf(granted) < roles.indexOf('editor')) {
      if (!item.publishedId) throw new Problem(404, '解説動画が見つかりません。');
      return { ...item, draftId: item.publishedId, status: 'approved', draft: this.presentationRevision(item.publishedId) };
    }
    return item;
  }
  presentations(project: string, actor: string): PresentationItem[] {
    const role = this.access(project, actor, 'viewer');
    const viewer = roles.indexOf(role) < roles.indexOf('editor');
    return this.all('SELECT id FROM presentations WHERE project_id=? ORDER BY created_at DESC,rowid DESC', project)
      .map((r) => this.presentation(r.id))
      .filter((item) => !viewer || item.publishedId)
      .map((item) => viewer ? { ...item, draftId: item.publishedId!, status: 'approved' as const,
        draft: this.presentationRevision(item.publishedId!) } : item);
  }
  presentationRevisions(id: string, limit = 50): PresentationRevision[] {
    return this.all('SELECT * FROM presentation_revisions WHERE presentation_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?', id, limit)
      .map(toPresentationRevision);
  }
  presentationRevisionOf(presentationId: string, revisionId: string): PresentationRevision {
    const revision = this.presentationRevision(revisionId);
    if (revision.presentationId !== presentationId) throw new Problem(404, '解説動画の版が見つかりません。');
    return revision;
  }
  publishedKnowledge(project: string, itemIds: readonly string[]): { item: KnowledgeItem; revision: KnowledgeRevision }[] {
    return itemIds.map((id) => {
      const item = this.s.knowledge.item(id);
      const asset = this.s.assets.asset(item.assetId);
      if (asset.projectId !== project || asset.deleted) throw new Problem(404, '知識が見つかりません。');
      if (!item.publishedId) throw new Problem(422, '解説動画には承認済みの知識だけを使えます（' + item.draft.body.title + '）。');
      return { item, revision: this.s.knowledge.revision(item.publishedId) };
    });
  }
  private presentationSources(project: string, body: PresentationBody, previous: PresentationSources | null): PresentationSources {
    const scenes = body.chapters.flatMap((chapter) => chapter.scenes);
    const ids = [...body.chapters.map((chapter) => chapter.id), ...scenes.flatMap((scene) => [
      scene.id, ...scene.overlays.map((overlay) => overlay.id), ...scene.captions.map((caption) => caption.id),
    ])];
    if (new Set(ids).size !== ids.length) throw new Problem(400, '章・場面・注釈・字幕の識別子が重複しています。');
    const assets = new Set<string>();
    const useAsset = (assetId: string) => {
      const asset = this.one('SELECT project_id,deleted_at FROM assets WHERE id=?', assetId);
      if (!asset || asset.project_id !== project || asset.deleted_at) throw new Problem(400, '同じプロジェクトの素材を選んでください。');
      assets.add(assetId);
    };
    const useEvidence = (id: string) => {
      const row = this.one('SELECT asset_id FROM evidence WHERE id=?', id);
      if (!row) throw new Problem(400, '根拠メディアが見つかりません（' + id + '）。');
      useAsset(row.asset_id);
    };
    const pinned = new Map(previous?.items.map((entry) => [entry.itemId, entry]) || []);
    const items = new Map<string, PresentationSources['items'][number]>();
    for (const scene of scenes) {
      if (scene.visual.kind === 'clip' || scene.visual.kind === 'still') useEvidence(scene.visual.evidenceId);
      if (scene.narration?.kind === 'original') useAsset(scene.narration.assetId);
      if (scene.pip) {
        useEvidence(scene.pip.evidenceId);
        const person = this.one('SELECT project_id FROM participants WHERE id=?', scene.pip.participantId);
        if (!person || person.project_id !== project) throw new Problem(400, '同じプロジェクトの参加者を選んでください。');
      }
      const itemId = scene.source.itemId;
      if (!itemId || items.has(itemId)) continue;
      const kept = pinned.get(itemId);
      if (kept) { useAsset(kept.assetId); items.set(itemId, kept); continue; }
      const item = this.one('SELECT i.asset_id,i.published_id,a.project_id FROM items i JOIN assets a ON a.id=i.asset_id WHERE i.id=?', itemId);
      if (!item || item.project_id !== project) throw new Problem(400, '同じプロジェクトの知識を選んでください。');
      if (!item.published_id) throw new Problem(422, '解説動画の出典には承認済みの知識だけを使えます。');
      items.set(itemId, { assetId: item.asset_id, itemId, revisionId: item.published_id });
      assets.add(item.asset_id);
    }
    if (body.settings.bgm) useAsset(body.settings.bgm.assetId);
    return { items: [...items.values()], assets: [...assets] };
  }
  private insertPresentationRevision(presentationId: string, actor: string, body: PresentationBody,
    sources: PresentationSources, checks: PresentationCheck[]) {
    const id = randomUUID();
    this.exec('INSERT INTO presentation_revisions VALUES (?,?,?,?,?,?,?)', id, presentationId, encode(body), encode(sources),
      encode(checks), actor, now());
    return id;
  }
  createPresentation(project: string, actor: string, body: PresentationBody, origin: 'generated' | 'human' = 'generated') {
    return this.write(() => {
      this.access(project, actor, 'editor');
      const sources = this.presentationSources(project, body, null);
      const id = randomUUID();
      const revision = randomUUID();
      this.exec("INSERT INTO presentations(id,project_id,draft_id,status,origin,created_at) VALUES (?,?,?,'draft',?,?)",
        id, project, revision, origin, now());
      this.exec('INSERT INTO presentation_revisions VALUES (?,?,?,?,?,?,?)', revision, id, encode(body), encode(sources), '[]', actor, now());
      this.audit(project, actor, 'presentation.create', id);
      return this.presentation(id);
    });
  }
  savePresentation(id: string, actor: string, base: string, body: PresentationBody, options: { repin?: boolean } = {}) {
    return this.write(() => {
      const item = this.presentationFor(id, actor, 'editor');
      if (item.draftId !== base) throw new Problem(409, '解説動画が更新されています。差分を確認してください。');
      const previous = item.draft;
      const sources = this.presentationSources(item.projectId, body, options.repin ? null : previous.sources);
      const before = new Map(previous.body.chapters.flatMap((chapter) => chapter.scenes).map((scene) => [scene.id, encode(scene)]));
      const after = new Map(body.chapters.flatMap((chapter) => chapter.scenes).map((scene) => [scene.id, encode(scene)]));
      const checks = previous.checks.filter((check) => after.has(check.sceneId) && after.get(check.sceneId) === before.get(check.sceneId));
      const revision = this.insertPresentationRevision(id, actor, body, sources, checks);
      this.exec("UPDATE presentations SET draft_id=?,status=CASE WHEN published_id=? THEN 'approved' ELSE 'draft' END WHERE id=?",
        revision, revision, id);
      this.audit(item.projectId, actor, 'presentation.save', revision);
      return this.presentation(id);
    });
  }
  recordPresentationCheck(id: string, actor: string, base: string, sceneId: string, kind: CheckKind) {
    return this.write(() => {
      const item = this.presentationFor(id, actor, 'reviewer');
      if (item.draftId !== base) throw new Problem(409, '解説動画が更新されています。差分を確認してください。');
      const draft = item.draft;
      if (!draft.body.chapters.some((chapter) => chapter.scenes.some((scene) => scene.id === sceneId))) {
        throw new Problem(404, '場面が見つかりません。');
      }
      const checks = [...draft.checks.filter((check) => !(check.sceneId === sceneId && check.kind === kind)),
        { sceneId, kind, actor, at: now() }];
      const revision = this.insertPresentationRevision(id, actor, draft.body, draft.sources, checks);
      this.exec("UPDATE presentations SET draft_id=?,status='draft' WHERE id=?", revision, id);
      this.audit(item.projectId, actor, 'presentation.check', revision);
      return this.presentation(id);
    });
  }
  approvePresentation(id: string, actor: string, base: string, problems: readonly string[] = []) {
    return this.write(() => {
      const item = this.presentationFor(id, actor, 'reviewer');
      if (item.draftId !== base) throw new Problem(409, '承認対象が更新されています。');
      for (const source of item.draft.sources.items) {
        if (this.one('SELECT published_id FROM items WHERE id=?', source.itemId)?.published_id !== source.revisionId) {
          problems = [...problems, '出典の知識が更新されているか、要再確認です。下書きを作り直してください。'];
          break;
        }
      }
      if (problems.length) throw new Problem(422, '承認できません。' + problems.join(' '));
      this.exec("UPDATE presentations SET published_id=?,status='approved' WHERE id=?", base, id);
      this.s.renders.purgeRenders(id, (render) => render.audience === 'approved' && render.revision_id !== base);
      this.audit(item.projectId, actor, 'presentation.approve', base);
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), item.projectId);
      return this.presentation(id);
    });
  }
  deletePresentation(id: string, actor: string) {
    this.write(() => {
      const item = this.presentationFor(id, actor, 'editor');
      this.s.renders.purgeRenders(id, () => true);
      this.exec('DELETE FROM presentation_revisions WHERE presentation_id=?', id);
      this.exec('DELETE FROM presentations WHERE id=?', id);
      this.audit(item.projectId, actor, 'presentation.delete', id);
    });
  }
  presentationFacts(revision: PresentationRevision) {
    const item = this.presentation(revision.presentationId);
    const scenes = revision.body.chapters.flatMap((chapter) => chapter.scenes);
    const publishedItems = new Map<string, string | null>();
    for (const source of revision.sources.items) {
      publishedItems.set(source.itemId, this.one('SELECT published_id FROM items WHERE id=?', source.itemId)?.published_id ?? null);
    }
    const segmentSpeakers = new Map<string, string | null>();
    for (const scene of scenes) {
      if (scene.narration?.kind !== 'original') continue;
      const asset = this.s.assets.asset(scene.narration.assetId);
      const segments = new Map(this.s.transcripts.transcript(asset.id, asset.transcriptId)?.segments.map((s) => [s.id, s]) || []);
      for (const segmentId of scene.narration.segmentIds) {
        const label = segments.get(segmentId)?.speaker?.trim();
        const link = label ? this.one('SELECT participant_id FROM speaker_links WHERE asset_id=? AND label=?', asset.id, label) : undefined;
        segmentSpeakers.set(asset.id + ':' + segmentId, link?.participant_id ?? null);
      }
    }
    const consent = new Map<string, { face: boolean; voice: boolean }>();
    for (const person of this.s.people.participants(item.projectId)) consent.set(person.id, { face: person.publishFace, voice: person.publishVoice });
    const evidenceKinds = new Map<string, 'image' | 'video' | 'audio'>();
    for (const scene of scenes) {
      for (const id of [scene.visual.kind === 'clip' || scene.visual.kind === 'still' ? scene.visual.evidenceId : null, scene.pip?.evidenceId]) {
        if (!id || evidenceKinds.has(id)) continue;
        const row = this.one('SELECT info FROM evidence WHERE id=?', id);
        if (row) evidenceKinds.set(id, decode<Evidence>(row.info).kind);
      }
    }
    const usesScreenCapture = revision.sources.assets.some((id) => this.one('SELECT capture FROM assets WHERE id=?', id)?.capture === 'screen');
    return { approved: item.publishedId === revision.id, publishedItems, segmentSpeakers, consent, evidenceKinds, usesScreenCapture };
  }
  publishedPresentationRevisions(projectId: string): PresentationRevision[] {
    return this.all('SELECT published_id FROM presentations WHERE project_id=? AND published_id IS NOT NULL', projectId)
      .map((row) => this.presentationRevision(String(row.published_id)));
  }
  invalidatePresentationRevisions(projectId: string, revisionIds: readonly string[]) {
    if (!revisionIds.length) return;
    const ids = new Set(revisionIds);
    this.write(() => this.s.cascade.invalidatePresentationsWhere(projectId, (revision) => ids.has(revision.id)));
  }
}
