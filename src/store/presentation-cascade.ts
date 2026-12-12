import type { PresentationRevision } from '../presentation/contracts.js';
import { Domain } from './shared.js';

export class PresentationCascade extends Domain {
  private invalidatePresentation(id: string) {
    this.exec("UPDATE presentations SET status='needs_review',published_id=NULL WHERE id=? AND published_id IS NOT NULL", id);
    this.s.renders.purgeRenders(id, (render) => render.audience === 'approved');
  }
  invalidatePresentationsWhere(project: string | null, predicate: (revision: PresentationRevision) => boolean) {
    const rows = project === null
      ? this.all('SELECT id,published_id FROM presentations WHERE published_id IS NOT NULL')
      : this.all('SELECT id,published_id FROM presentations WHERE project_id=? AND published_id IS NOT NULL', project);
    for (const row of rows) if (predicate(this.s.presentations.presentationRevision(row.published_id))) this.invalidatePresentation(row.id);
  }
  removePresentationsFrom(assetId: string) {
    const affected = this.all(`SELECT DISTINCT r.presentation_id FROM presentation_revisions r
      WHERE EXISTS (SELECT 1 FROM json_each(r.sources,'$.assets') WHERE value=?)`, assetId).map((row) => row.presentation_id as string);
    for (const id of affected) {
      const doomed = this.all(`SELECT r.id FROM presentation_revisions r WHERE r.presentation_id=?
        AND EXISTS (SELECT 1 FROM json_each(r.sources,'$.assets') WHERE value=?)`, id, assetId).map((row) => row.id as string);
      this.s.renders.purgeRenders(id, (render) => doomed.includes(render.revision_id));
      for (const revision of doomed) this.exec('DELETE FROM presentation_revisions WHERE id=?', revision);
      const latest = this.one('SELECT id FROM presentation_revisions WHERE presentation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1', id);
      if (!latest) {
        this.s.renders.purgeRenders(id, () => true);
        this.exec('DELETE FROM presentations WHERE id=?', id);
        continue;
      }
      const row = this.one('SELECT draft_id,published_id FROM presentations WHERE id=?', id)!;
      if (doomed.includes(row.published_id)) {
        this.exec("UPDATE presentations SET published_id=NULL,status='needs_review' WHERE id=?", id);
        this.s.renders.purgeRenders(id, (render) => render.audience === 'approved');
      }
      if (doomed.includes(row.draft_id)) {
        this.exec("UPDATE presentations SET draft_id=?,status=CASE WHEN published_id IS NULL THEN 'needs_review' ELSE status END WHERE id=?", latest.id, id);
      }
    }
  }
  usesEvidence(revision: PresentationRevision, evidenceId: string) {
    return revision.body.chapters.some((chapter) => chapter.scenes.some((scene) =>
      ((scene.visual.kind === 'clip' || scene.visual.kind === 'still') && scene.visual.evidenceId === evidenceId)
      || scene.pip?.evidenceId === evidenceId));
  }
  usesOriginalVoice(revision: PresentationRevision, assetId: string) {
    return revision.body.chapters.some((chapter) => chapter.scenes.some((scene) =>
      scene.narration?.kind === 'original' && scene.narration.assetId === assetId));
  }
  usesParticipant(revision: PresentationRevision, participantId: string) {
    return this.usesParticipantFace(revision, participantId) || this.usesParticipantVoice(revision, participantId);
  }
  usesParticipantFace(revision: PresentationRevision, participantId: string) {
    return revision.body.chapters.some((chapter) => chapter.scenes.some((scene) => scene.pip?.participantId === participantId));
  }
  usesParticipantVoice(revision: PresentationRevision, participantId: string) {
    const voiced = new Set(revision.body.chapters.flatMap((chapter) => chapter.scenes)
      .flatMap((scene) => scene.narration?.kind === 'original' ? [scene.narration.assetId] : []));
    return [...voiced].some((assetId) => !!this.one('SELECT 1 FROM speaker_links WHERE asset_id=? AND participant_id=?', assetId, participantId));
  }
}
