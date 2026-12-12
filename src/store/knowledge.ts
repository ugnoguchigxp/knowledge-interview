import { randomUUID } from 'node:crypto';
import { Problem, now } from '../config.js';
import type { DocumentLayout, KnowledgeBody, KnowledgeInput, KnowledgeItem, KnowledgeRevision } from '../contracts.js';
import { Domain, type Row, encode, decode, normalized } from './shared.js';

function toRevision(r: Row): KnowledgeRevision {
  return { id: r.id, transcriptId: r.transcript_id, body: decode(r.body), actor: r.actor, createdAt: r.created_at };
}

export class Knowledge extends Domain {
  invalidate(itemId: string) {
    this.exec("UPDATE items SET status='needs_review',published_id=NULL WHERE id=?", itemId);
    this.exec('DELETE FROM knowledge_fts WHERE item_id=?', itemId);
    // この知識の版を出典にする解説動画も要再確認にする。
    this.s.cascade.invalidatePresentationsWhere(null, (revision) => revision.sources.items.some((source) => source.itemId === itemId));
  }
  revision(id: string): KnowledgeRevision {
    const row = this.one('SELECT * FROM revisions WHERE id=?', id);
    if (!row) throw new Problem(404, '知識の版が見つかりません。');
    return toRevision(row);
  }
  item(id: string): KnowledgeItem {
    const r = this.one('SELECT * FROM items WHERE id=?', id);
    if (!r) throw new Problem(404, '知識が見つかりません。');
    return {
      id: r.id, assetId: r.asset_id, draftId: r.draft_id, publishedId: r.published_id,
      status: r.status, origin: r.origin, draft: this.revision(r.draft_id),
    };
  }
  items(assetId: string): KnowledgeItem[] {
    return this.all('SELECT id FROM items WHERE asset_id=? ORDER BY created_at DESC', assetId).map((r) => this.item(r.id));
  }
  revisions(itemId: string): KnowledgeRevision[] {
    return this.all('SELECT * FROM revisions WHERE item_id=? ORDER BY created_at DESC', itemId).map(toRevision);
  }
  publicItems(assetId: string): { id: string; revision: KnowledgeRevision }[] {
    return this.all('SELECT id,published_id FROM items WHERE asset_id=? AND published_id IS NOT NULL', assetId)
      .map((r) => ({ id: r.id, revision: this.revision(r.published_id) }));
  }
  private checkLinks(assetId: string, transcriptId: string | null, body: KnowledgeBody) {
    const transcript = this.s.transcripts.transcript(assetId, transcriptId);
    if (transcriptId && !transcript) throw new Problem(400, 'この素材の文字起こしの版を選択してください。');
    const segments = new Set(transcript?.segments.map((s) => s.id));
    const evidence = new Set(this.s.transcripts.evidence(assetId).map((e) => e.id));
    if (body.claims.some((claim) => claim.segmentIds.some((id) => !segments.has(id)) ||
        claim.evidenceIds.some((id) => !evidence.has(id)))) {
      throw new Problem(400, 'この素材の発話と根拠メディアを選択してください。');
    }
  }
  private saveItem(assetId: string, actor: string, input: KnowledgeInput, item: KnowledgeItem | null, origin: 'human' | 'generated') {
    this.checkLinks(assetId, input.transcriptId, input.body);
    const id = item?.id || randomUUID();
    const revision = randomUUID();
    if (item) {
      this.exec("UPDATE items SET draft_id=?,status='draft',origin='human' WHERE id=?", revision, id);
    } else {
      this.exec("INSERT INTO items(id,asset_id,draft_id,status,origin,created_at) VALUES (?,?,?,'draft',?,?)",
        id, assetId, revision, origin, now());
    }
    this.exec('INSERT INTO revisions VALUES (?,?,?,?,?,?)', revision, id, input.transcriptId, encode(input.body), actor, now());
    return this.item(id);
  }
  addCandidate(assetId: string, transcriptId: string | null, body: KnowledgeBody) {
    const same = this.one(`SELECT i.id FROM items i JOIN revisions r ON r.id=i.draft_id
      WHERE i.asset_id=? AND r.transcript_id IS ? AND r.body=? LIMIT 1`, assetId, transcriptId, encode(body));
    if (same) return this.item(same.id);
    return this.saveItem(assetId, '解析', { base: null, transcriptId, body }, null, 'generated');
  }
  saveKnowledge(assetId: string, actor: string, input: KnowledgeInput, id?: string) {
    return this.write(() => {
      const asset = this.s.assets.assetFor(assetId, actor, 'editor');
      const item = id ? this.item(id) : null;
      if (item && item.assetId !== assetId) throw new Problem(404, '知識が見つかりません。');
      if ((item?.draftId ?? null) !== input.base) throw new Problem(409, '知識が更新されています。差分を確認してください。');
      for (const related of input.body.related) this.s.assets.assetFor(this.item(related).assetId, actor);
      const updated = this.saveItem(assetId, actor, input, item, 'human');
      this.audit(asset.projectId, actor, 'knowledge.save', updated.id);
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), asset.projectId);
      return updated;
    });
  }
  approve(id: string, actor: string, base: string) {
    return this.write(() => {
      const item = this.item(id);
      const asset = this.s.assets.assetFor(item.assetId, actor, 'reviewer');
      if (item.draftId !== base) throw new Problem(409, '承認対象が更新されています。');
      const draft = item.draft;
      this.checkLinks(asset.id, draft.transcriptId, draft.body);
      const active = this.s.transcripts.transcript(asset.id, asset.transcriptId);
      const cited = this.s.transcripts.transcript(asset.id, draft.transcriptId);
      const segments = new Map(cited?.segments.map((s) => [s.id, s]) || []);
      const current = new Map(active?.segments.map((s) => [s.id, s]) || []);
      for (const claim of draft.body.claims) {
        if (claim.source === '未確認' || claim.source === '推定' ||
            (claim.source === '発話' ? !claim.segmentIds.length : !claim.evidenceIds.length)) {
          throw new Problem(422, '承認には各記述を支える発話・映像・音声の根拠が必要です。');
        }
        if (claim.segmentIds.some((id) => {
          const a = segments.get(id);
          const b = current.get(id);
          return !a || !b || a.text !== b.text || a.startUs !== b.startUs || a.endUs !== b.endUs;
        })) throw new Problem(409, '採用済みの文字起こしから根拠を確認し直してください。');
        if (claim.source === '映像' && !claim.evidenceIds.some((id) => ['image', 'video'].includes(this.s.transcripts.evidenceById(id).kind))) {
          throw new Problem(422, '映像を出典とする記述には画像または動画が必要です。');
        }
        if (claim.source === '音声' && !claim.evidenceIds.some((id) => this.s.transcripts.evidenceById(id).kind === 'audio')) {
          throw new Problem(422, '音声を出典とする記述には音声クリップが必要です。');
        }
      }
      this.exec("UPDATE items SET published_id=?,status='approved' WHERE id=?", base, id);
      // 以前の版を出典にしていた解説動画は、新しい版で確認し直す。
      this.s.cascade.invalidatePresentationsWhere(asset.projectId, (revision) =>
        revision.sources.items.some((source) => source.itemId === id && source.revisionId !== base));
      this.exec('DELETE FROM knowledge_fts WHERE item_id=?', id);
      this.exec('INSERT INTO knowledge_fts VALUES (?,?)', id, normalized([
        draft.body.title, draft.body.kind, draft.body.conditions, ...draft.body.claims.map((c) => c.text),
      ].join(' ')));
      this.audit(asset.projectId, actor, 'knowledge.approve', base);
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), asset.projectId);
      return this.item(id);
    });
  }
  layout(asset: string): DocumentLayout {
    const newer = this.one('SELECT config FROM document_settings WHERE asset_id=?', asset);
    return newer ? decode(newer.config) : {
      title: this.one('SELECT title FROM layouts WHERE asset_id=?', asset)?.title || '', introduction: '', order: [],
    };
  }
  saveLayout(assetId: string, actor: string, layout: DocumentLayout) {
    return this.write(() => {
      const asset = this.s.assets.assetFor(assetId, actor, 'editor');
      const ids = new Set(this.items(assetId).map((item) => item.id));
      if (layout.order.some((id) => !ids.has(id))) throw new Problem(400, 'この素材に属する知識を指定してください。');
      this.exec('INSERT INTO document_settings VALUES (?,?) ON CONFLICT(asset_id) DO UPDATE SET config=excluded.config',
        assetId, encode(layout));
      this.audit(asset.projectId, actor, 'document.layout', assetId);
    });
  }
}
