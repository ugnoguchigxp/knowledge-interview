import type Database from 'better-sqlite3';
import type { Config } from './config.js';
import type {
  CandidateGroup, CaptureKind, DocumentLayout, Job, JobScope, JobState, Keyframe, KeyframeExclusion, KnowledgeBody, KnowledgeInput, KnowledgeItem,
  KnowledgeRevision, LectureDraft, LectureReviewInput, MediaInfo, Mode, ProjectInput, ProviderKind, Role, ScenarioBody, ScenarioInput, ScenarioItem,
  TeachingNoteInput, VideoEditInput, VideoApprovalInput, NavigationEntry, ScenarioRevision, ScenarioRun, ScreenSettings, Segment, SecretInfo, SecretInfoInput, StageRun,
  StepRunResult, Transcript, TranscriptInput, VerifyTarget,
} from './contracts.js';
import type { PreparedMedia } from './media.js';
import type { Meeting, Participant, ParticipantInput, ProfileBody, ProfileRevision } from './people.js';
import type {
  CheckKind, ClaimedRender, PresentationBody, PresentationItem, PresentationRevision, PublishConsentInput, RenderAudience,
  RenderInput, RenderJob, RenderOutput, RenderStats,
} from './presentation/contracts.js';
import { createRegistry, type Registry } from './store/registry.js';
import type { Project, Asset, StoredEvidence, ClaimedJob, Term, SearchHit } from './store/types.js';
import type { ParsedTranscript } from './transcript-import.js';

export type { Asset, ClaimedJob, Project, SearchHit, StoredEvidence, Term } from './store/types.js';
export { groupKey } from './store/shared.js';
export { originOf } from './store/secrets.js';

export class Store {
  private readonly db: Database.Database;
  private readonly r: Registry;

  constructor(config: Config) {
    this.r = createRegistry(config);
    this.db = this.r.core.db;
  }

  close() { this.r.core.close(); }

  access(project: string, actor: string, required: Role = 'viewer'): Role { return this.r.core.access(project, actor, required); }

  listProjects(actor: string): Project[] { return this.r.projects.listProjects(actor); }
  createProject(actor: string, input: ProjectInput): Project { return this.r.projects.createProject(actor, input); }
  updateProject(id: string, actor: string, base: number, input: ProjectInput) {
    return this.r.projects.updateProject(id, actor, base, input);
  }
  teachingNotes(project: string, actor: string) { return this.r.projects.teachingNotes(project, actor); }
  saveNote(project: string, actor: string, input: TeachingNoteInput, id?: string) { return this.r.projects.saveNote(project, actor, input, id); }
  deleteNote(project: string, actor: string, id: string, revision: string) {
    this.r.projects.deleteNote(project, actor, id, revision);
  }
  grant(project: string, owner: string, actor: string, role: Role) { return this.r.projects.grant(project, owner, actor, role); }
  members(project: string, actor: string) { return this.r.projects.members(project, actor); }
  providerPermissions(project: string, actor: string) { return this.r.projects.providerPermissions(project, actor); }
  auditTrail(project: string, actor: string) { return this.r.projects.auditTrail(project, actor); }
  allowProvider(project: string, origin: string, kind: ProviderKind) { return this.r.projects.allowProvider(project, origin, kind); }
  providerAllowed(project: string, origin: string, kind: ProviderKind) { return this.r.projects.providerAllowed(project, origin, kind); }
  recordProviderSend(project: string, origin: string, kind: ProviderKind, count: number, jobId: string) {
    return this.r.projects.recordProviderSend(project, origin, kind, count, jobId);
  }
  projectContext(project: string) { return this.r.projects.projectContext(project); }
  setProviderPermission(project: string, actor: string, origin: string, kind: ProviderKind, allow: boolean) {
    return this.r.projects.setProviderPermission(project, actor, origin, kind, allow);
  }
  recordExport(project: string, actor: string, action: string, entity: string) {
    return this.r.projects.recordExport(project, actor, action, entity);
  }

  videoEdit(assetId: string, actor: string) { return this.r.videoEdits.videoEdit(assetId, actor); }
  saveVideoEdit(assetId: string, actor: string, input: VideoEditInput) { return this.r.videoEdits.saveVideoEdit(assetId, actor, input); }
  approveVideoEdit(assetId: string, actor: string, input: VideoApprovalInput) { return this.r.videoEdits.approveVideoEdit(assetId, actor, input); }
  videoForExport(assetId: string, actor: string, revision: string, audience: 'review' | 'approved') {
    return this.r.videoEdits.forExport(assetId, actor, revision, audience);
  }

  listAssets(project: string, actor: string): Asset[] { return this.r.assets.listAssets(project, actor); }
  asset(id: string): Asset { return this.r.assets.asset(id); }
  assetFor(id: string, actor: string, role: Role = 'viewer'): Asset { return this.r.assets.assetFor(id, actor, role); }
  registerAsset(
    project: string,
    actor: string,
    id: string,
    input: { name: string; path: string; size: number; sha256: string; info: MediaInfo },
    mode: Mode,
    capture: CaptureKind = 'camera',
    scope: JobScope = 'all',
    navigation?: NavigationEntry[],
  ) {
    return this.r.assets.registerAsset(project, actor, id, input, mode, capture, scope, navigation);
  }
  /** 画面録画の種別と共有範囲、URLの記録を保存する。navigationを省くと保存済みの記録を残す。 */
  setScreen(assetId: string, actor: string, capture: CaptureKind, settings: ScreenSettings): Asset {
    return this.r.assets.setScreen(assetId, actor, capture, settings);
  }
  deleteAsset(id: string, actor: string) { return this.r.assets.deleteAsset(id, actor); }
  pendingPurge(): string[] { return this.r.assets.pendingPurge(); }
  purged(id: string) { return this.r.assets.purged(id); }
  retention(project: string, actor: string): number | null { return this.r.assets.retention(project, actor); }
  retentionImpact(project: string, actor: string, days: number | null): number { return this.r.assets.retentionImpact(project, actor, days); }
  setRetention(project: string, actor: string, days: number | null) { return this.r.assets.setRetention(project, actor, days); }
  expireAssets() { return this.r.assets.expireAssets(); }
  prepare(asset: string, value: PreparedMedia) { return this.r.assets.prepare(asset, value); }
  setGroups(asset: string, value: CandidateGroup[]) { return this.r.assets.setGroups(asset, value); }
  setKeyframes(asset: string, value: Keyframe[]) { return this.r.assets.setKeyframes(asset, value); }
  setKeyframeExclusions(asset: string, value: KeyframeExclusion[]) { return this.r.assets.setKeyframeExclusions(asset, value); }

  job(id: string): Job { return this.r.jobs.job(id); }
  jobs(asset: string): Job[] { return this.r.jobs.jobs(asset); }
  jobSnapshot(asset: string): { id: number; jobs: Job[] } { return this.r.jobs.jobSnapshot(asset); }
  eventsAfter(asset: string, after: number): { id: number; value: string }[] { return this.r.jobs.eventsAfter(asset, after); }
  enqueue(asset: string, mode: Mode, scope: JobScope, section: Job['section'], target: VerifyTarget | null = null, startUrl?: string): Job {
    return this.r.jobs.enqueue(asset, mode, scope, section, target, startUrl);
  }
  cancel(id: string) { return this.r.jobs.cancel(id); }
  retry(id: string): Job { return this.r.jobs.retry(id); }
  claim(leaseMs = 30_000): ClaimedJob | null { return this.r.jobs.claim(leaseMs); }
  heartbeat(job: ClaimedJob, leaseMs = 30_000): boolean { return this.r.jobs.heartbeat(job, leaseMs); }
  progress(job: ClaimedJob, stage: string, progress: number) { return this.r.jobs.progress(job, stage, progress); }
  step<T>(jobId: string, stage: string): T | undefined { return this.r.jobs.step<T>(jobId, stage); }
  commitStep<T>(job: ClaimedJob, stage: string, apply: () => T, run?: StageRun): T { return this.r.jobs.commitStep<T>(job, stage, apply, run); }
  stageRuns(assetId: string): StageRun[] { return this.r.jobs.stageRuns(assetId); }
  finish(job: ClaimedJob, state: Exclude<JobState, 'queued' | 'running'>, error: string | null, notices: string[]) {
    return this.r.jobs.finish(job, state, error, notices);
  }

  selections(asset: string): Record<string, string | null> { return this.r.transcripts.selections(asset); }
  selectEvidence(assetId: string, actor: string, key: string, id: string | null) {
    return this.r.transcripts.selectEvidence(assetId, actor, key, id);
  }
  transcripts(assetId: string): Transcript[] { return this.r.transcripts.transcripts(assetId); }
  transcript(assetId: string, id: string | null): Transcript | null { return this.r.transcripts.transcript(assetId, id); }
  addTranscript(assetId: string, segments: Segment[], provider: string, timeSource: string, parent: string | null, adoptInitial = true) {
    return this.r.transcripts.addTranscript(assetId, segments, provider, timeSource, parent, adoptInitial);
  }
  saveTranscript(assetId: string, actor: string, input: TranscriptInput) { return this.r.transcripts.saveTranscript(assetId, actor, input); }
  adoptTranscript(assetId: string, actor: string, id: string, base: string | null, selected?: string[]) {
    return this.r.transcripts.adoptTranscript(assetId, actor, id, base, selected);
  }
  adoptGenerated(assetId: string, id: string, base: string) { return this.r.transcripts.adoptGenerated(assetId, id, base); }
  evidence(assetId: string): StoredEvidence[] { return this.r.transcripts.evidence(assetId); }
  evidenceById(id: string): StoredEvidence { return this.r.transcripts.evidenceById(id); }
  saveScenes(asset: string, scenes: StoredEvidence[], section: Job['section']) {
    return this.r.transcripts.saveScenes(asset, scenes, section);
  }
  lectureSource(id: string) { return this.r.lectures.source(id); }
  lectures(id: string) { return this.r.lectures.list(id); }
  saveLectures(id: string, source: string, drafts: LectureDraft[]) { return this.r.lectures.save(id, source, drafts); }
  reviewLecture(id: string, actor: string, point: string, input: LectureReviewInput) {
    return this.r.lectures.review(id, actor, point, input);
  }
  addEvidence(item: StoredEvidence) { return this.r.transcripts.addEvidence(item); }
  detachEvidence(assetId: string, id: string, actor: string) { return this.r.transcripts.detachEvidence(assetId, id, actor); }

  item(id: string): KnowledgeItem { return this.r.knowledge.item(id); }
  items(assetId: string): KnowledgeItem[] { return this.r.knowledge.items(assetId); }
  revisions(itemId: string): KnowledgeRevision[] { return this.r.knowledge.revisions(itemId); }
  publicItems(assetId: string): { id: string; revision: KnowledgeRevision }[] { return this.r.knowledge.publicItems(assetId); }
  addCandidate(assetId: string, transcriptId: string | null, body: KnowledgeBody) {
    return this.r.knowledge.addCandidate(assetId, transcriptId, body);
  }
  saveKnowledge(assetId: string, actor: string, input: KnowledgeInput, id?: string) {
    return this.r.knowledge.saveKnowledge(assetId, actor, input, id);
  }
  approve(id: string, actor: string, base: string) { return this.r.knowledge.approve(id, actor, base); }
  layout(asset: string): DocumentLayout { return this.r.knowledge.layout(asset); }
  saveLayout(assetId: string, actor: string, layout: DocumentLayout) { return this.r.knowledge.saveLayout(assetId, actor, layout); }

  search(actor: string, query: string, project?: string, limit = 30): SearchHit[] { return this.r.search.search(actor, query, project, limit); }
  searchable(actor: string, project?: string, limit = 150): SearchHit[] { return this.r.search.searchable(actor, project, limit); }
  published(actor: string, revisionIds: string[], project?: string): Set<string> {
    return this.r.search.published(actor, revisionIds, project);
  }
  reference(id: string, actor: string): SearchHit { return this.r.search.reference(id, actor); }
  suggestions(id: string, actor: string) { return this.r.search.suggestions(id, actor); }

  terms(project: string) { return this.r.terms.terms(project); }
  organizationTerms() { return this.r.terms.organizationTerms(); }
  approvedTerms(project: string) { return this.r.terms.approvedTerms(project); }
  proposeTerms(project: string, terms: { spelling: string; alias: string }[]) { return this.r.terms.proposeTerms(project, terms); }
  setTerms(project: string, actor: string, terms: Omit<Term, 'id'>[]) { return this.r.terms.setTerms(project, actor, terms); }
  setOrganizationTerms(project: string, actor: string, terms: Omit<Term, 'id'>[]) { return this.r.terms.setOrganizationTerms(project, actor, terms); }

  scenario(id: string): ScenarioItem { return this.r.scenarios.scenario(id); }
  scenarioFor(id: string, actor: string, role: Role = 'viewer'): { item: ScenarioItem; asset: Asset } {
    return this.r.scenarios.scenarioFor(id, actor, role);
  }
  scenarios(assetId: string): ScenarioItem[] { return this.r.scenarios.scenarios(assetId); }
  scenarioRevisions(id: string): ScenarioRevision[] { return this.r.scenarios.scenarioRevisions(id); }
  /** 版を指定して取り出す。別の操作手順の版は404。 */
  scenarioRevisionOf(scenarioId: string, revisionId: string): ScenarioRevision { return this.r.scenarios.scenarioRevisionOf(scenarioId, revisionId); }
  publicScenarios(assetId: string): { id: string; revision: ScenarioRevision }[] { return this.r.scenarios.publicScenarios(assetId); }
  /** 承認済みの版だけを、下書きの位置に入れた一覧（editor未満向け）。 */
  publicScenarioItems(assetId: string): ScenarioItem[] { return this.r.scenarios.publicScenarioItems(assetId); }
  /** 解析が作る下書き。同じ文字起こし・本体なら既存を返す。機微なパラメータの例は保存しない。 */
  addScenarioCandidate(assetId: string, transcriptId: string | null, body: ScenarioBody) {
    return this.r.scenarios.addScenarioCandidate(assetId, transcriptId, body);
  }
  saveScenario(assetId: string, actor: string, input: ScenarioInput, id?: string) { return this.r.scenarios.saveScenario(assetId, actor, input, id); }
  deleteScenario(id: string, actor: string) { return this.r.scenarios.deleteScenario(id, actor); }
  /**
   * 承認する。lintやヴォールトの値の照合など、保管庫が要る検査は呼び出し側が行い、問題をextraで渡す。
   */
  approveScenario(id: string, actor: string, base: string, extra: readonly string[] = []) {
    return this.r.scenarios.approveScenario(id, actor, base, extra);
  }
  addScenarioRun(jobId: string, scenarioId: string, revisionId: string, results: StepRunResult[], questions: string[]): ScenarioRun {
    return this.r.scenarios.addScenarioRun(jobId, scenarioId, revisionId, results, questions);
  }
  scenarioRuns(scenarioId: string): ScenarioRun[] { return this.r.scenarios.scenarioRuns(scenarioId); }

  /** 秘密情報の情報。値は持たない。 */
  secrets(project: string, actor: string): SecretInfo[] { return this.r.secrets.secrets(project, actor); }
  secretInfos(project: string): SecretInfo[] { return this.r.secrets.secretInfos(project); }
  /** 値の登録・削除の前に、権限と登録の有無を確かめる。 */
  secretFor(project: string, actor: string, name: string): SecretInfo { return this.r.secrets.secretFor(project, actor, name); }
  putSecret(project: string, actor: string, name: string, input: SecretInfoInput): SecretInfo {
    return this.r.secrets.putSecret(project, actor, name, input);
  }
  markSecretSet(project: string, actor: string, name: string) { return this.r.secrets.markSecretSet(project, actor, name); }
  deleteSecret(project: string, actor: string, name: string) { return this.r.secrets.deleteSecret(project, actor, name); }
  verifyOrigins(project: string, actor: string): string[] { return this.r.secrets.verifyOrigins(project, actor); }
  verifyOriginList(project: string): string[] { return this.r.secrets.verifyOriginList(project); }
  setVerifyOrigins(project: string, actor: string, origins: string[]): string[] { return this.r.secrets.setVerifyOrigins(project, actor, origins); }
  /** 検証で操作してよい接続先: プロジェクトの許可とシナリオのoriginsの積集合。 */
  allowedVerifyOrigins(project: string, body: Pick<ScenarioBody, 'origins'>): string[] { return this.r.secrets.allowedVerifyOrigins(project, body); }

  participants(project: string): Participant[] { return this.r.people.participants(project); }
  assetParticipantsConsented(asset: string) { return this.r.meetings.assetParticipantsConsented(asset); }
  participant(id: string): Participant { return this.r.people.participant(id); }
  participantFor(id: string, actor: string, role: Role = 'editor'): Participant { return this.r.people.participantFor(id, actor, role); }
  createParticipant(project: string, actor: string, input: ParticipantInput): Participant {
    return this.r.people.createParticipant(project, actor, input);
  }
  updateParticipant(id: string, actor: string, input: ParticipantInput): Participant { return this.r.people.updateParticipant(id, actor, input); }
  setConsent(id: string, actor: string, consent: boolean, note: string): Participant { return this.r.people.setConsent(id, actor, consent, note); }
  deleteParticipant(id: string, actor: string) { return this.r.people.deleteParticipant(id, actor); }
  profiles(participantId: string): ProfileRevision[] { return this.r.people.profiles(participantId); }
  profile(id: string): ProfileRevision | null { return this.r.people.profile(id); }
  addProfile(
    participantId: string,
    actor: string,
    base: string | null,
    body: ProfileBody,
    origin: ProfileRevision['origin'],
    provider: string,
    sources: string[],
  ): ProfileRevision {
    return this.r.people.addProfile(participantId, actor, base, body, origin, provider, sources);
  }
  approveProfile(participantId: string, actor: string, profileId: string): Participant {
    return this.r.people.approveProfile(participantId, actor, profileId);
  }
  setPublishConsent(id: string, actor: string, input: PublishConsentInput): Participant { return this.r.people.setPublishConsent(id, actor, input); }

  /** 素材ごとの採用中の文字起こしと話者対応。文字起こしのない素材も含める。 */
  meetings(project: string): Meeting[] { return this.r.meetings.meetings(project); }
  meeting(assetId: string): Meeting { return this.r.meetings.meeting(assetId); }
  linkSpeaker(assetId: string, actor: string, label: string, participantId: string | null) {
    return this.r.meetings.linkSpeaker(assetId, actor, label, participantId);
  }
  linkSpeakerByName(assetId: string, actor: string, label: string, name: string) {
    return this.r.meetings.linkSpeakerByName(assetId, actor, label, name);
  }
  /** 録画・録音に、Teams等の文字起こしを話者付きの版として追加し採用する。 */
  importTranscript(assetId: string, actor: string, parsed: ParsedTranscript, base: string | null) {
    return this.r.meetings.importTranscript(assetId, actor, parsed, base);
  }
  /** 録画のない会議の文字起こしを素材として登録し、知識候補の工程を待機させる。 */
  registerTranscriptAsset(
    project: string,
    actor: string,
    id: string,
    input: { name: string; path: string; size: number; sha256: string },
    parsed: ParsedTranscript,
  ) {
    return this.r.meetings.registerTranscriptAsset(project, actor, id, input, parsed);
  }

  presentation(id: string): PresentationItem { return this.r.presentations.presentation(id); }
  presentationFor(id: string, actor: string, role: Role = 'viewer'): PresentationItem {
    return this.r.presentations.presentationFor(id, actor, role);
  }
  presentations(project: string, actor: string): PresentationItem[] { return this.r.presentations.presentations(project, actor); }
  presentationRevisions(id: string, limit = 50): PresentationRevision[] { return this.r.presentations.presentationRevisions(id, limit); }
  /** 版を指定して取り出す。別の解説動画の版は404。 */
  presentationRevisionOf(presentationId: string, revisionId: string): PresentationRevision {
    return this.r.presentations.presentationRevisionOf(presentationId, revisionId);
  }
  /** 下書きの生成に使う、プロジェクト内の承認済みの知識。未承認・別プロジェクトの知識は422。 */
  publishedKnowledge(project: string, itemIds: readonly string[]): { item: KnowledgeItem; revision: KnowledgeRevision }[] {
    return this.r.presentations.publishedKnowledge(project, itemIds);
  }
  createPresentation(project: string, actor: string, body: PresentationBody, origin: 'generated' | 'human' = 'generated') {
    return this.r.presentations.createPresentation(project, actor, body, origin);
  }
  /** 新しい版を保存する。内容の変わらない場面の確認記録は引き継ぐ。 */
  /** repin: 出典の知識を現在の公開版に固定し直す（下書きの再生成）。 */
  savePresentation(id: string, actor: string, base: string, body: PresentationBody, options: { repin?: boolean } = {}) {
    return this.r.presentations.savePresentation(id, actor, base, body, options);
  }
  /** 人の確認（人物の映り込み・マスク）を記録した版を作る。 */
  recordPresentationCheck(id: string, actor: string, base: string, sceneId: string, kind: CheckKind) {
    return this.r.presentations.recordPresentationCheck(id, actor, base, sceneId, kind);
  }
  /** 承認する。公開の条件（evaluateGate）は呼び出し側が検査し、問題をproblemsで渡す。 */
  approvePresentation(id: string, actor: string, base: string, problems: readonly string[] = []) {
    return this.r.presentations.approvePresentation(id, actor, base, problems);
  }
  deletePresentation(id: string, actor: string) { return this.r.presentations.deletePresentation(id, actor); }
  /**
   * 公開の条件の検査に要る事実のうち、Storeから分かるもの。
   * 秘密情報・OCR・lintは呼び出し側が加えて GateInput にする。
   */
  presentationFacts(revision: PresentationRevision) { return this.r.presentations.presentationFacts(revision); }
  /** 公開中（承認済み）の解説動画の版。秘密情報の登録後の再検査に使う。 */
  publishedPresentationRevisions(projectId: string): PresentationRevision[] { return this.r.presentations.publishedPresentationRevisions(projectId); }
  /** 指定した版を公開している解説動画を要再確認にし、公開用の動画を消す。 */
  invalidatePresentationRevisions(projectId: string, revisionIds: readonly string[]) {
    return this.r.presentations.invalidatePresentationRevisions(projectId, revisionIds);
  }

  render(id: string): RenderJob { return this.r.renders.render(id); }
  /** 描画ジョブと解説動画。公開用の成果物は閲覧者も、レビュー用は編集者以上が参照できる。 */
  renderFor(id: string, actor: string, role: Role = 'viewer'): { render: RenderJob; item: PresentationItem } {
    return this.r.renders.renderFor(id, actor, role);
  }
  renders(presentationId: string, actor: string, limit = 20): RenderJob[] { return this.r.renders.renders(presentationId, actor, limit); }
  /** 失敗・キャンセルで確定した描画（成果物ディレクトリの掃除に使う）。 */
  settledRenderIds(): string[] { return this.r.renders.settledRenderIds(); }
  removeSettledRender(id: string, remove: () => void): boolean { return this.r.renders.removeSettledRender(id, remove); }
  enqueueRender(presentationId: string, actor: string, input: RenderInput): RenderJob {
    return this.r.renders.enqueueRender(presentationId, actor, input);
  }
  cancelRender(id: string, actor: string): RenderJob { return this.r.renders.cancelRender(id, actor); }
  retryRender(id: string, actor: string): RenderJob { return this.r.renders.retryRender(id, actor); }
  claimRender(leaseMs = 60_000): ClaimedRender | null { return this.r.renders.claimRender(leaseMs); }
  heartbeatRender(job: ClaimedRender, leaseMs = 60_000): boolean { return this.r.renders.heartbeatRender(job, leaseMs); }
  /** 試行が失効していれば AbortError を投げる。 */
  assertRender(job: ClaimedRender) { return this.r.renders.assertRender(job); }
  progressRender(job: ClaimedRender, stage: string, progress: number) { return this.r.renders.progressRender(job, stage, progress); }
  finishRender(
    job: ClaimedRender,
    state: 'succeeded' | 'failed' | 'cancelled',
    result: { error?: string | null; output?: RenderOutput | null; stats?: RenderStats | null; cacheKey?: string | null; } = {},
  ): boolean {
    return this.r.renders.finishRender(job, state, result);
  }
  /** 同じキャッシュキーで成功した描画（同じ対象者向け）。 */
  cachedRender(cacheKey: string, audience: RenderAudience): RenderJob | null { return this.r.renders.cachedRender(cacheKey, audience); }
  pendingRenderPurge(): string[] { return this.r.renders.pendingRenderPurge(); }
  renderPurged(id: string) { return this.r.renders.renderPurged(id); }

  saveSession(id: string, actor: string, expiresMs: number): void { this.r.sessions.saveSession(id, actor, expiresMs); }
  sessionActor(id: string, nowMs: number): string | null { return this.r.sessions.sessionActor(id, nowMs); }
  deleteSession(id: string): void { this.r.sessions.deleteSession(id); }
  pruneSessions(nowMs: number): void { this.r.sessions.pruneSessions(nowMs); }
  pruneSessionsExcept(actors: string[]): void { this.r.sessions.pruneSessionsExcept(actors); }
}
