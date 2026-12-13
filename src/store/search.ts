import { Problem } from '../config.js';
import { Domain, type Row, normalized } from './shared.js';
import type { SearchHit } from './types.js';

function trigrams(text: string) {
  const chars = Array.from(text.replace(/\s+/gu, ''));
  return new Set(chars.slice(2).map((char, index) => chars[index] + chars[index + 1] + char));
}
function measurementValues(text: string) {
  return Array.from(text.matchAll(/(-?\d+(?:[.,]\d+)?)\s*(mpa|kpa|pa|mm|cm|kg|rpm|nm|°c|℃|秒|分|%|hz|v|a)(?![a-z])/giu), (match) => ({
    value: Number(match[1].replace(',', '.')), unit: match[2].toLowerCase(),
  }));
}

export class Search extends Domain {
  search(actor: string, query: string, project?: string, limit = 30): SearchHit[] {
    if (project) this.access(project, actor);
    const term = normalized(query.trim()).slice(0, 250);
    if (!term) return [];
    const useTrigrams = Array.from(term).length >= 3;
    const rows = this.all(`SELECT i.id,i.published_id,a.id asset_id,a.project_id
      FROM knowledge_fts f JOIN items i ON i.id=f.item_id JOIN assets a ON a.id=i.asset_id
      JOIN members m ON m.project_id=a.project_id
      WHERE i.published_id IS NOT NULL AND a.deleted_at IS NULL AND m.actor=?
      AND (? IS NULL OR a.project_id=?) AND ${useTrigrams ? 'knowledge_fts MATCH ?' : 'instr(f.body,?)>0'}
      ORDER BY i.created_at DESC LIMIT ?`,
    actor, project ?? null, project ?? null, useTrigrams ? '"' + term.replaceAll('"', '""') + '"' : term, limit);
    return rows.map((r) => this.searchHit(r));
  }
  searchable(actor: string, project?: string, limit = 150): SearchHit[] {
    if (project) this.access(project, actor);
    return this.all(`SELECT i.id,i.published_id,a.id asset_id,a.project_id FROM items i JOIN assets a ON a.id=i.asset_id
      JOIN members m ON m.project_id=a.project_id WHERE m.actor=? AND a.deleted_at IS NULL AND i.published_id IS NOT NULL
      AND (? IS NULL OR a.project_id=?) ORDER BY a.created_at DESC LIMIT ?`, actor, project ?? null, project ?? null, limit)
      .map((r) => this.searchHit(r));
  }
  /** 渡した版のうち、今も公開中で actor が閲覧できるものの id。件数によらず、資料の新しさで切り捨てない。 */
  published(actor: string, revisionIds: string[], project?: string): Set<string> {
    if (!revisionIds.length) return new Set();
    const rows = this.all(`SELECT i.published_id FROM items i JOIN assets a ON a.id=i.asset_id
      JOIN members m ON m.project_id=a.project_id WHERE m.actor=? AND a.deleted_at IS NULL
      AND (? IS NULL OR a.project_id=?) AND i.published_id IN (SELECT value FROM json_each(?))`,
    actor, project ?? null, project ?? null, JSON.stringify(revisionIds));
    return new Set(rows.map((r) => r.published_id as string));
  }
  reference(id: string, actor: string): SearchHit {
    const item = this.s.knowledge.item(id);
    const asset = this.s.assets.assetFor(item.assetId, actor);
    if (!item.publishedId) throw new Problem(404, '承認済みの知識が見つかりません。');
    return this.searchHit({ id, published_id: item.publishedId, asset_id: asset.id, project_id: asset.projectId });
  }
  suggestions(id: string, actor: string) {
    const item = this.s.knowledge.item(id);
    this.s.assets.assetFor(item.assetId, actor, 'editor');
    const body = item.draft.body;
    const text = normalized(body.title + ' ' + body.claims.map((claim) => claim.text).join(' ')).slice(0, 900);
    const terms = trigrams(text);
    const values = measurementValues(text);
    return this.searchable(actor, undefined, 250).flatMap((hit) => {
      if (hit.id === id) return [];
      const compare = normalized(hit.title + ' ' + hit.excerpt);
      const other = trigrams(compare);
      const shared = Array.from(terms).filter((part) => other.has(part)).length;
      const score = shared / Math.max(terms.size, other.size, 1);
      if (score < .28 || shared < 3) return [];
      const otherValues = measurementValues(compare);
      const conflict = values.some((a) => otherValues.some((b) => a.unit === b.unit && a.value !== b.value));
      return [{ ...hit, score, relation: conflict ? '矛盾候補' : '類似',
        reason: conflict ? '似た記述に同じ単位で異なる値があります。適用条件を比較してください。'
          : '題名や記述に共通する文字列があります。' }];
    }).sort((a, b) => b.score - a.score).slice(0, 12);
  }
  private searchHit(r: Row): SearchHit {
    const revision = this.s.knowledge.revision(r.published_id);
    const claim = revision.body.claims[0];
    const transcript = this.s.transcripts.transcript(r.asset_id, revision.transcriptId);
    const atUs = transcript?.segments.find((s) => claim?.segmentIds.includes(s.id))?.startUs
      ?? this.s.transcripts.evidence(r.asset_id).find((e) => claim?.evidenceIds.includes(e.id))?.startUs ?? null;
    return {
      id: r.id, revisionId: r.published_id, assetId: r.asset_id, projectId: r.project_id,
      title: revision.body.title, kind: revision.body.kind,
      excerpt: revision.body.claims.map((c) => c.text).join(' ').slice(0, 700), atUs,
    };
  }
}
