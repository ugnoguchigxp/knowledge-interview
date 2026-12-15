import { createHash, randomUUID } from 'node:crypto';
import { Problem } from '../config.js';
import type { Lecture, LectureDraft, LectureReviewInput } from '../contracts.js';
import { isSceneImage } from '../scene-timeline.js';
import { decode, Domain, encode } from './shared.js';

/** 元の文字起こしと画像を戻した時は、その版での確認結果も復元する。 */
export class Lectures extends Domain {
  source(id: string) {
    const asset = this.s.assets.asset(id);
    const images = this.s.transcripts.evidence(id).filter(isSceneImage).sort((a, b) => a.startUs - b.startUs);
    const key = createHash('sha256').update(encode([asset.transcriptId, asset.capture, asset.screen.roi, images.map(e => e.id)])).digest('hex');
    return { key, images, asset };
  }
  private read(id: string, key: string): Lecture[] {
    const row = this.one('SELECT points FROM lecture_sets WHERE asset_id=? AND source=?', id, key);
    return row ? decode(row.points) : [];
  }
  /** 同じ録画・画像で音声認識の版だけが変わった時は、注釈と確認状態を保持して発話を再対応させる。 */
  relink(id: string, prior: Lecture[]) {
    if (!prior.length) return;
    const { key, images, asset } = this.source(id);
    if (this.read(id, key).length) return;
    const previous = prior.flatMap(p => p.imageIds);
    if (previous.length !== images.length || images.some((image, i) => image.id !== previous[i])) return;
    const speech = this.s.transcripts.transcript(id, asset.transcriptId)?.segments ?? [];
    let i = 0;
    const points = prior.map(point => {
      const start = i;
      while (speech[i]?.startUs < point.endUs) i++;
      return { ...point, revision: randomUUID(), segmentIds: speech.slice(start, i).map(s => s.id) };
    });
    if (i !== speech.length || points.some(p => !p.imageIds.length && !p.segmentIds.length)) return;
    this.exec('INSERT INTO lecture_sets(asset_id,source,points) VALUES(?,?,?)', id, key, encode(points));
    this.audit(asset.projectId, 'pipeline', 'lectures.relink', id);
  }
  list(id: string) {
    return this.read(id, this.source(id).key);
  }
  save(id: string, source: string, drafts: LectureDraft[]) {
    return this.write(() => {
      const { key, images, asset } = this.source(id);
      if (key !== source) throw new Problem(409, '文字起こしまたは画像が更新されました。レクチャーを作り直してください。');
      const saved = this.read(id, key);
      if (saved.length) return saved.length;
      const speech = this.s.transcripts.transcript(id, asset.transcriptId)?.segments ?? [];
      const invalid = () => new Problem(422, 'レクチャーの区間と発話・画像の対応が不正です。');
      if (!drafts.length || !images.length || drafts.at(-1)?.endUs !== asset.info.durationUs) throw invalid();
      let si = 0;
      let fi = 0;
      const points: Lecture[] = drafts.map((draft, i) => {
        const { title, note, startUs, endUs, segmentIds, imageIds, highlights } = draft;
        if (startUs !== (drafts[i - 1]?.endUs ?? 0) || !Number.isSafeInteger(endUs) || endUs <= startUs ||
          !title.trim() || !note.trim() || (!segmentIds.length && !imageIds.length)) throw invalid();
        const s = si;
        const f = fi;
        while (speech[si]?.startUs < endUs) si++;
        while (images[fi]?.startUs < endUs) fi++;
        if (segmentIds.length !== si - s || segmentIds.some((id, j) => speech[s + j].id !== id)
          || imageIds.length !== fi - f || imageIds.some((id, j) => images[f + j].id !== id)
          || highlights.length < Math.min(2, imageIds.length) || new Set(highlights).size !== highlights.length
          || highlights.some(id => !imageIds.includes(id))) throw invalid();
        return { ...draft, id: randomUUID(), revision: randomUUID(), suggestion: { title, note }, status: 'pending' };
      });
      if (si !== speech.length || fi !== images.length) throw invalid();
      this.exec('INSERT INTO lecture_sets(asset_id,source,points) VALUES(?,?,?)', id, key, encode(points));
      this.audit(asset.projectId, 'pipeline', 'lectures.generate', id);
      return points.length;
    });
  }
  review(id: string, actor: string, point: string, input: LectureReviewInput) {
    return this.write(() => {
      const asset = this.s.assets.assetFor(id, actor, 'editor');
      const { key } = this.source(id);
      const points = this.read(id, key);
      const lecture = points.find(p => p.id === point);
      if (!lecture || lecture.revision !== input.base) throw new Problem(409, 'レクチャーが更新されました。再読み込みして内容を確認してください。');
      if (input.correction) {
        lecture.title = input.correction.title.trim();
        lecture.note = input.correction.note.trim();
        lecture.status = 'edited';
      } else if (lecture.status === 'pending') lecture.status = 'accepted';
      lecture.revision = randomUUID();
      this.exec('UPDATE lecture_sets SET points=? WHERE asset_id=? AND source=?', encode(points), id, key);
      this.audit(asset.projectId, actor, input.correction ? 'lecture.edit' : 'lecture.accept', point);
      return lecture;
    });
  }
}
