import type { PresentationRevision } from '../presentation/contracts.js';
import { decode, Domain } from './shared.js';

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
    // 以前の編集版には、引き継いだ知識の出典が assets になく items にだけ残っているものがある。
    const affected = this.all(`SELECT r.presentation_id, json_group_array(r.id) AS revisions FROM presentation_revisions r
      WHERE EXISTS (SELECT 1 FROM json_each(r.sources,'$.assets') WHERE value=?)
         OR EXISTS (SELECT 1 FROM json_each(r.sources,'$.items') WHERE json_extract(value,'$.assetId')=?)
      GROUP BY r.presentation_id`, assetId, assetId);
    const renderIds: string[] = [];
    for (const { presentation_id: id, revisions } of affected) {
      const doomed = new Set(decode<string[]>(revisions));
      for (const revision of doomed) this.exec('DELETE FROM presentation_revisions WHERE id=?', revision);
      const latest = this.one('SELECT id FROM presentation_revisions WHERE presentation_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1', id);
      const row = this.one('SELECT draft_id,published_id FROM presentations WHERE id=?', id)!;
      const unpublished = doomed.has(row.published_id);
      renderIds.push(...this.s.renders.purgeRenders(id, render =>
        !latest || doomed.has(render.revision_id) || (unpublished && render.audience === 'approved')));
      if (!latest) {
        this.exec('DELETE FROM presentations WHERE id=?', id);
        continue;
      }
      if (unpublished) {
        this.exec("UPDATE presentations SET published_id=NULL,status='needs_review' WHERE id=?", id);
      }
      if (doomed.has(row.draft_id)) {
        this.exec("UPDATE presentations SET draft_id=?,status=CASE WHEN published_id IS NULL THEN 'needs_review' ELSE status END WHERE id=?", latest.id, id);
      }
    }
    return renderIds;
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
