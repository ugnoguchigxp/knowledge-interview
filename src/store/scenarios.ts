import { randomUUID } from 'node:crypto';
import { Problem, now } from '../config.js';
import type { Role, ScenarioBody, ScenarioInput, ScenarioItem, ScenarioRevision, ScenarioRun, StepRunResult } from '../contracts.js';
import { ktBlocker, startAddress, startUrlOf } from '../kt.js';
import { Domain, type Row, encode, decode } from './shared.js';
import type { Asset } from './types.js';

function toScenarioRevision(r: Row): ScenarioRevision {
  return { id: r.id, scenarioId: r.scenario_id, transcriptId: r.transcript_id, createdAt: r.created_at, actor: r.actor, body: decode(r.body) };
}
function toScenarioRun(r: Row): ScenarioRun {
  return { id: r.id, jobId: r.job_id, scenarioId: r.scenario_id, revisionId: r.revision_id, createdAt: r.created_at,
    results: decode(r.results), questions: decode(r.questions) };
}

export class Scenarios extends Domain {
  private scenarioRevision(id: string): ScenarioRevision {
    const row = this.one('SELECT * FROM scenario_revisions WHERE id=?', id);
    if (!row) throw new Problem(404, '操作手順の版が見つかりません。');
    return toScenarioRevision(row);
  }
  scenario(id: string): ScenarioItem {
    const r = this.one('SELECT * FROM scenarios WHERE id=?', id);
    if (!r) throw new Problem(404, '操作手順が見つかりません。');
    return {
      id: r.id, assetId: r.asset_id, draftId: r.draft_id, publishedId: r.published_id,
      status: r.status, origin: r.origin, createdAt: r.created_at, draft: this.scenarioRevision(r.draft_id),
    };
  }
  scenarioFor(id: string, actor: string, role: Role = 'viewer'): { item: ScenarioItem; asset: Asset } {
    const item = this.scenario(id);
    return { item, asset: this.s.assets.assetFor(item.assetId, actor, role) };
  }
  scenarios(assetId: string): ScenarioItem[] {
    return this.all('SELECT id FROM scenarios WHERE asset_id=? ORDER BY created_at DESC,rowid DESC', assetId).map((r) => this.scenario(r.id));
  }
  scenarioRevisions(id: string): ScenarioRevision[] {
    return this.all('SELECT * FROM scenario_revisions WHERE scenario_id=? ORDER BY created_at DESC,rowid DESC', id).map(toScenarioRevision);
  }
  scenarioRevisionOf(scenarioId: string, revisionId: string): ScenarioRevision {
    const revision = this.scenarioRevision(revisionId);
    if (revision.scenarioId !== scenarioId) throw new Problem(404, '操作手順の版が見つかりません。');
    return revision;
  }
  publicScenarios(assetId: string): { id: string; revision: ScenarioRevision }[] {
    return this.all('SELECT id,published_id FROM scenarios WHERE asset_id=? AND published_id IS NOT NULL ORDER BY created_at DESC,rowid DESC', assetId)
      .map((r) => ({ id: r.id, revision: this.scenarioRevision(r.published_id) }));
  }
  publicScenarioItems(assetId: string): ScenarioItem[] {
    return this.all('SELECT * FROM scenarios WHERE asset_id=? AND published_id IS NOT NULL ORDER BY created_at DESC,rowid DESC', assetId)
      .map((r) => ({
        id: r.id, assetId: r.asset_id, draftId: r.published_id, publishedId: r.published_id, status: 'approved' as const,
        origin: r.origin, createdAt: r.created_at, draft: this.scenarioRevision(r.published_id),
      }));
  }
  invalidateScenario(id: string) {
    this.exec("UPDATE scenarios SET status='needs_review',published_id=NULL WHERE id=?", id);
  }
  private checkScenarioLinks(assetId: string, transcriptId: string | null, body: ScenarioBody, status: 400 | 422) {
    const transcript = this.s.transcripts.transcript(assetId, transcriptId);
    if (transcriptId && !transcript) throw new Problem(status, 'この素材の文字起こしの版を選択してください。');
    const segments = new Set(transcript?.segments.map((s) => s.id));
    const evidence = new Set(this.s.transcripts.evidence(assetId).map((e) => e.id));
    if (body.steps.some((step) => step.segmentIds.some((id) => !segments.has(id)) ||
        [step.evidence.before, step.evidence.after].some((id) => id && !evidence.has(id)))) {
      throw new Problem(status, 'この素材の発話と根拠画像を選択してください。');
    }
  }
  private checkScenarioBody(body: ScenarioBody) {
    for (const step of body.steps) {
      if (step.review?.state === 'excluded' && (step.action !== 'wait' || step.expect.length || step.destructive || step.when)) {
        throw new Problem(422, '除外済みの場面を操作に戻すには、KT の回答を変更してください。');
      }
      if (step.review?.kind === 'start' && step.action === 'navigate' && step.url?.kind === 'literal') {
        try { startAddress(startUrlOf(body, step)); } catch { throw new Problem(422, '認証情報などを含まない検証用 URL を入力してください。'); }
      }
    }
    const ids = body.steps.map((step) => step.id);
    if (new Set(ids).size !== ids.length) throw new Problem(400, 'ステップの識別子が重複しています。');
    if (body.parameters.some((parameter) => parameter.kind === 'sensitive' && parameter.example !== undefined)) {
      throw new Problem(422, '機微な値のパラメータには例を保存できません。例を取り除いてください。');
    }
    const names = body.parameters.map((parameter) => parameter.name);
    if (new Set(names).size !== names.length) throw new Problem(400, 'パラメータの名前が重複しています。');
    const secretUse = (value: { text?: { kind: string } } | undefined) => value?.text?.kind === 'secret';
    if (body.steps.some((step) => step.expect.some(secretUse) || secretUse(step.when)
        || (step.url as { kind: string } | undefined)?.kind === 'secret')) {
      throw new Problem(422, '期待状態・実行条件・遷移先には秘密情報を使えません。');
    }
  }
  private saveScenarioItem(assetId: string, actor: string, input: ScenarioInput, item: ScenarioItem | null, origin: 'human' | 'generated') {
    this.checkScenarioLinks(assetId, input.transcriptId, input.body, 400);
    const id = item?.id || randomUUID();
    const revision = randomUUID();
    if (item) this.exec("UPDATE scenarios SET draft_id=?,status='draft',origin='human' WHERE id=?", revision, id);
    else this.exec("INSERT INTO scenarios(id,asset_id,draft_id,status,origin,created_at) VALUES (?,?,?,'draft',?,?)",
      id, assetId, revision, origin, now());
    this.exec('INSERT INTO scenario_revisions VALUES (?,?,?,?,?,?)', revision, id, input.transcriptId, encode(input.body), actor, now());
    return this.scenario(id);
  }
  addScenarioCandidate(assetId: string, transcriptId: string | null, body: ScenarioBody) {
    const safe: ScenarioBody = { ...body, parameters: body.parameters.map((parameter) => {
      const { example: _example, ...rest } = parameter;
      return parameter.kind === 'sensitive' ? rest : parameter;
    }) };
    const same = this.one(`SELECT s.id FROM scenarios s JOIN scenario_revisions r ON r.id=s.draft_id
      WHERE s.asset_id=? AND r.transcript_id IS ? AND r.body=? LIMIT 1`, assetId, transcriptId, encode(safe));
    if (same) return this.scenario(same.id);
    return this.saveScenarioItem(assetId, '解析', { base: null, transcriptId, body: safe }, null, 'generated');
  }
  saveScenario(assetId: string, actor: string, input: ScenarioInput, id?: string) {
    return this.write(() => {
      const asset = this.s.assets.assetFor(assetId, actor, 'editor');
      const item = id ? this.scenario(id) : null;
      if (item && item.assetId !== assetId) throw new Problem(404, '操作手順が見つかりません。');
      if ((item?.draftId ?? null) !== input.base) throw new Problem(409, '操作手順が更新されています。差分を確認してください。');
      this.checkScenarioBody(input.body);
      const updated = this.saveScenarioItem(assetId, actor, input, item, 'human');
      this.audit(asset.projectId, actor, 'scenario.save', updated.id);
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), asset.projectId);
      return updated;
    });
  }
  deleteScenario(id: string, actor: string) {
    this.write(() => {
      const { item, asset } = this.scenarioFor(id, actor, 'editor');
      this.exec('DELETE FROM scenario_runs WHERE scenario_id=?', id);
      this.exec('DELETE FROM scenario_revisions WHERE scenario_id=?', id);
      this.exec('DELETE FROM scenarios WHERE id=?', id);
      this.audit(asset.projectId, actor, 'scenario.delete', item.id);
    });
  }
  approveScenario(id: string, actor: string, base: string, extra: readonly string[] = []) {
    return this.write(() => {
      const { item, asset } = this.scenarioFor(id, actor, 'reviewer');
      if (item.draftId !== base) throw new Problem(409, '承認対象が更新されています。');
      const draft = item.draft;
      this.checkScenarioLinks(asset.id, draft.transcriptId, draft.body, 422);
      const active = this.s.transcripts.transcript(asset.id, asset.transcriptId);
      const cited = this.s.transcripts.transcript(asset.id, draft.transcriptId);
      const segments = new Map(cited?.segments.map((s) => [s.id, s]) || []);
      const current = new Map(active?.segments.map((s) => [s.id, s]) || []);
      const body = draft.body;
      if (body.steps.some((step) => step.segmentIds.some((segment) => {
        const a = segments.get(segment);
        const b = current.get(segment);
        return !a || !b || a.text !== b.text || a.startUs !== b.startUs || a.endUs !== b.endUs;
      }))) throw new Problem(409, '採用済みの文字起こしから根拠を確認し直してください。');
      const problems: string[] = [];
      const blocked = ktBlocker(body);
      if (blocked) problems.push(blocked);
      if (!body.origins.length) problems.push('操作を許す接続先を1件以上指定してください。');
      const unconfirmed = body.steps.filter((step) => step.source === '未確認').map((step) => step.id);
      if (unconfirmed.length) problems.push('未確認のステップがあります（' + unconfirmed.join('、') + '）。');
      const unsupported = body.steps.filter((step) => step.action !== 'human' && !step.evidence.before && !step.evidence.after
        && !step.segmentIds.length).map((step) => step.id);
      if (unsupported.length) problems.push('前後の画像または発話の根拠がないステップがあります（' + unsupported.join('、') + '）。');
      const registered = new Set(this.s.secrets.secretInfos(asset.projectId).map((secret) => secret.name));
      const missing = [...new Set([...body.secrets, ...body.parameters.filter((parameter) => parameter.kind === 'sensitive')
        .map((parameter) => parameter.name)])].filter((name) => !registered.has(name));
      if (missing.length) problems.push('プロジェクトに登録されていない秘密情報があります（' + missing.join('、') + '）。');
      problems.push(...extra);
      if (problems.length) throw new Problem(422, '承認できません。' + problems.join(' '));
      this.exec("UPDATE scenarios SET published_id=?,status='approved' WHERE id=?", base, id);
      this.audit(asset.projectId, actor, 'scenario.approve', base);
      this.exec('UPDATE projects SET updated_at=? WHERE id=?', now(), asset.projectId);
      return this.scenario(id);
    });
  }
  addScenarioRun(jobId: string, scenarioId: string, revisionId: string, results: StepRunResult[], questions: string[]): ScenarioRun {
    const id = randomUUID();
    this.exec('INSERT INTO scenario_runs VALUES (?,?,?,?,?,?,?)', id, jobId, scenarioId, revisionId, encode(results), encode(questions), now());
    return toScenarioRun(this.one('SELECT * FROM scenario_runs WHERE id=?', id)!);
  }
  scenarioRuns(scenarioId: string): ScenarioRun[] {
    return this.all('SELECT * FROM scenario_runs WHERE scenario_id=? ORDER BY created_at DESC,rowid DESC LIMIT 50', scenarioId).map(toScenarioRun);
  }
}
