import { Type, type Static } from 'typebox';

export const modes = ['Fast', 'Balanced', 'High Accuracy'] as const;
export type Mode = (typeof modes)[number];

export const roles = ['viewer', 'editor', 'reviewer', 'owner'] as const;
export type Role = (typeof roles)[number];

export const kinds = [
  '手順', '判断基準', 'トラブルシューティング', '注意', '例外', '設定値',
  '構成部品', '経験', '品質', '感覚知', '安全', '未解決質問', '発話記録',
] as const;

const identifier = Type.String({ minLength: 1, maxLength: 100 });
const time = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const strict = { additionalProperties: false };

export const projectInput = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 150, pattern: '\\S' }),
  learners: Type.Optional(Type.String({ maxLength: 200 })),
  goal: Type.Optional(Type.String({ maxLength: 300 })),
  about: Type.Optional(Type.String({ maxLength: 1000 })),
  equipment: Type.Optional(Type.String({ maxLength: 200 })),
  site: Type.Optional(Type.String({ maxLength: 200 })),
  process: Type.Optional(Type.String({ maxLength: 200 })),
  tags: Type.Optional(Type.Array(Type.String({ maxLength: 50 }), { maxItems: 20 })),
}, strict);
export type ProjectInput = Static<typeof projectInput>;
export type ProjectContext = Omit<ProjectInput, 'tags'>;
export const updateProjectInput = Type.Object({
  base: Type.Integer({ minimum: 1 }), project: projectInput,
}, strict);
export const teachingNoteInput = Type.Object({
  base: Type.Union([identifier, Type.Null()]),
  quote: Type.String({ maxLength: 2000 }), point: Type.String({ maxLength: 4000 }),
  reason: Type.String({ maxLength: 2000 }), question: Type.String({ maxLength: 500 }),
}, strict);
export type TeachingNoteInput = Static<typeof teachingNoteInput>;
export type TeachingNote = Omit<TeachingNoteInput, 'base'> & { id: string; revision: string };

export const videoEditInput = Type.Object({
  base: Type.Union([identifier, Type.Null()]),
  clips: Type.Array(Type.Object({
    id: identifier, startUs: time, endUs: time, muted: Type.Boolean(),
    caption: Type.String({ maxLength: 48, pattern: '^[^\\x00-\\x1f]*$' }),
  }, strict), { minItems: 1, maxItems: 200 }),
}, strict);
export type VideoEditInput = Static<typeof videoEditInput>;
export type VideoClip = VideoEditInput['clips'][number];
export type VideoEdit = { id: string; assetId: string; clips: VideoClip[]; createdAt: string; approved: boolean };
export const videoApprovalInput = Type.Object({
  revision: identifier, peopleChecked: Type.Literal(true), privacyChecked: Type.Literal(true),
  faces: Type.Array(identifier, { uniqueItems: true, maxItems: 200 }),
}, strict);
export type VideoApprovalInput = Static<typeof videoApprovalInput>;

export const wordSchema = Type.Object({
  text: Type.String({ maxLength: 500 }),
  startUs: time,
  endUs: time,
}, strict);
export const segmentSchema = Type.Object({
  id: identifier,
  startUs: time,
  endUs: time,
  text: Type.String({ maxLength: 6000 }),
  speaker: Type.Optional(Type.String({ maxLength: 100 })),
  score: Type.Optional(Type.Number()),
  words: Type.Optional(Type.Array(wordSchema, { maxItems: 500 })),
}, strict);
export type Segment = Static<typeof segmentSchema>;

export const transcriptInput = Type.Object({
  base: Type.Union([identifier, Type.Null()]),
  segments: Type.Array(segmentSchema, { maxItems: 3000 }),
}, strict);
export type TranscriptInput = Static<typeof transcriptInput>;

export const isCorrection = (provider: string) => provider === 'LLM補正' || provider === '辞書補正';
export type Transcript = {
  id: string;
  assetId: string;
  createdAt: string;
  provider: string;
  timeSource: string;
  segments: Segment[];
  parent: string | null;
};

export const claimSchema = Type.Object({
  text: Type.String({ minLength: 1, maxLength: 4000 }),
  source: Type.Union([
    Type.Literal('発話'), Type.Literal('映像'), Type.Literal('音声'), Type.Literal('推定'), Type.Literal('未確認'),
  ]),
  segmentIds: Type.Array(identifier, { maxItems: 30, uniqueItems: true }),
  evidenceIds: Type.Array(identifier, { maxItems: 30, uniqueItems: true }),
}, strict);
export const knowledgeSchema = Type.Object({
  kind: Type.Enum(kinds),
  title: Type.String({ minLength: 1, maxLength: 160 }),
  claims: Type.Array(claimSchema, { minItems: 1, maxItems: 40 }),
  conditions: Type.String({ maxLength: 3000 }),
  questions: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 25 }),
  related: Type.Array(identifier, { maxItems: 30, uniqueItems: true }),
}, strict);
export type KnowledgeBody = Static<typeof knowledgeSchema>;

export const editKnowledgeSchema = Type.Object({
  base: Type.Union([identifier, Type.Null()]),
  transcriptId: Type.Union([identifier, Type.Null()]),
  body: knowledgeSchema,
}, strict);
export type KnowledgeInput = Static<typeof editKnowledgeSchema>;

export type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export const jobScopes = ['all', 'media', 'kt', 'scenes', 'lectures', 'audio', 'correction', 'dictionary', 'visual', 'knowledge', 'alignment', 'screen', 'playwright', 'verify'] as const;
export type JobScope = (typeof jobScopes)[number];
/** 検証ジョブの対象。parametersにはsecretの値を入れない。 */
export type VerifyTarget = {
  scenarioId: string; revisionId: string; parameters: Record<string, string>;
  headed: boolean; allowDestructive: boolean; browser?: 'brave';
};
export type Job = {
  id: string;
  assetId: string;
  mode: Mode;
  scope: JobScope;
  section: { startUs: number; endUs: number } | null;
  target: VerifyTarget | null;
  state: JobState;
  stage: string;
  progress: number;
  cancelRequested: boolean;
  attempts: number;
  error: string | null;
  notices: string[];
  createdAt: string;
  updatedAt: string;
};

export type StageRun = {
  jobId: string;
  stage: string;
  elapsedMs: number;
  providers: string[];
  sourceSha256: string;
  version: string;
};

export type VideoStream = {
  index: number;
  startUs: number;
  timeBase: string;
  width: number;
  height: number;
  codec: string;
  frameRate: string;
  vfr: boolean | null;
  rotation: number;
};
export type AudioStream = {
  index: number;
  startUs: number;
  timeBase: string;
  rate: number;
  channels: number;
  codec: string;
};
export type MediaInfo = {
  originUs: number;
  durationUs: number;
  format: string;
  video: VideoStream | null;
  audio: AudioStream | null;
};

/** 原本の画面変化。代表画像の選定と無関係に、各出現を時刻付きで保存する。 */
export type SceneKind = 'start' | 'cut' | 'state' | 'typing' | 'scroll' | 'overlay' | 'gradual';
export type Scene = { kind: SceneKind; capture: CaptureKind; roi: ScreenSettings['roi'] };
export type Evidence = {
  /** 設定のある画像は時系列用の WebP。 */
  scene?: Scene;
  id: string;
  assetId: string;
  kind: 'image' | 'video' | 'audio';
  startUs: number;
  endUs: number | null;
  pts: string | null;
  timeBase: string | null;
  streamIndex?: number;
  reason: string;
  parentId: string | null;
};

/** ひとつの教えるポイント。発話と画面は原本の開始時刻で一度だけ所属する。 */
export type LectureDraft = {
  startUs: number; endUs: number; title: string; note: string; basis: 'multimodal' | 'visual' | 'transcript';
  segmentIds: string[]; imageIds: string[]; highlights: string[];
};
export type Lecture = LectureDraft & {
  id: string; revision: string; status: 'pending' | 'accepted' | 'edited';
  suggestion: { title: string; note: string };
};
export const lectureReviewInput = Type.Object({
  base: identifier,
  correction: Type.Optional(Type.Object({
    title: Type.String({ minLength: 1, maxLength: 150, pattern: '\\S' }),
    note: Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' }),
  }, { additionalProperties: false })),
}, { additionalProperties: false });
export type LectureReviewInput = Static<typeof lectureReviewInput>;

export type CandidateGroup = {
  label: string;
  segmentId: string | null;
  startUs: number;
  endUs: number;
  evidenceIds: string[];
  reason: string;
  observations?: string[];
};

/** 場面画像を選んだ理由（docs/keyframe-vision-plan.md「場面画像の選定」）。 */
export const keyframeCauses = ['cut', 'overlay', 'gradual', 'fallback', 'state'] as const;
export type KeyframeCause = (typeof keyframeCauses)[number];

/**
 * 場面画像。evidenceId は原本から切り出した image 証拠（塗りつぶし前）。
 * timeUs・appearances は Evidence.startUs と同じ素材の時刻（originUs 基準、マイクロ秒）。
 */
export type Keyframe = {
  evidenceId: string;
  pts: string;
  timeUs: number;
  /** 同じとみなした再登場の時刻（timeUs を含まない、昇順）。 */
  appearances: number[];
  cause: KeyframeCause;
  /** 文字の多さ（0〜1）。 */
  textness: number;
  /** 実写の知覚ハッシュ（64ビットの16進16文字）。画面録画では持たない。 */
  dhash?: string;
  /** OCRの文字列（保存前に伏字を通す）。 */
  ocr?: string;
  /** VLMの説明（保存前に伏字を通す）。 */
  description?: string;
};

/** 人が外した場面画像。再解析では pts の±0.5秒を場面画像にしない。 */
export type KeyframeExclusion = { pts: string; timeUs: number };

/** 知識抽出へ渡す観測。発話に結び付かない画像の観測は segmentId が null。 */
export type Observation = { segmentId: string | null; evidenceId: string | null; timeUs: number; text: string };

/** マルチモーダルの知識抽出へ渡す画像（送信前の判定と塗りつぶしを済ませたもの）。 */
export type KnowledgeImage = {
  /** image 証拠のID。記述の evidenceIds にはこの値が入る。 */
  evidenceId: string;
  /** data:image/jpeg;base64,… */
  dataUrl: string;
  timeUs: number;
  appearances: number[];
  /** 送信直前に読んだOCRの文字列（伏字済み）。OCRを実行できなかった場合は null。 */
  ocr: string | null;
};

export type KnowledgeItem = {
  id: string;
  assetId: string;
  draftId: string | null;
  publishedId: string | null;
  status: 'draft' | 'approved' | 'needs_review';
  origin: 'generated' | 'human';
  draft: KnowledgeRevision;
};
export type KnowledgeRevision = {
  id: string;
  transcriptId: string | null;
  createdAt: string;
  actor: string;
  body: KnowledgeBody;
};

export type DocumentLayout = { title: string; introduction: string; order: string[] };

// ---------------------------------------------------------------------------
// 画面操作の習得（docs/screen-operation-plan.md）
// ---------------------------------------------------------------------------

export const captureKinds = ['camera', 'screen'] as const;
export type CaptureKind = (typeof captureKinds)[number];

/** URLの記録の1件。録画の開始からの時刻と、その時点から表示していたURL（クエリとフラグメントは持たない）。 */
export type NavigationEntry = { atUs: number; url: string };
/**
 * 画面録画の設定。roiは原本の表示座標（回転適用後）での共有範囲。nullなら全体。
 * navigationは録画とは別に受け取るURLの記録（録画にはURLが写らないため）。Teamsの録画などでは、人が開始URLだけを入れる。
 */
export type ScreenSettings = {
  roi: { x: number; y: number; width: number; height: number } | null;
  navigation?: NavigationEntry[];
};
export const screenSettingsSchema = Type.Object({
  roi: Type.Union([Type.Object({
    x: Type.Integer({ minimum: 0, maximum: 20000 }), y: Type.Integer({ minimum: 0, maximum: 20000 }),
    width: Type.Integer({ minimum: 16, maximum: 20000 }), height: Type.Integer({ minimum: 16, maximum: 20000 }),
  }, strict), Type.Null()]),
  navigation: Type.Optional(Type.Array(Type.Object({
    atUs: Type.Integer({ minimum: 0, maximum: 24 * 3600 * 1_000_000 }),
    url: Type.String({ pattern: '^https?://[^/\\s?#@]+(/[^\\s?#]*)?$', maxLength: 2000 }),
  }, strict), { maxItems: 500 })),
}, strict);

/**
 * 外部Providerへ送るデータ種別。screen は検証時のARIAスナップショット（テキスト）、
 * frame は実写の静止画、screen-image は画面録画の画像、live-screen はログイン後の検証用ブラウザ画像。
 */
export const providerKinds = ['audio', 'transcript', 'screen', 'narration', 'frame', 'screen-image', 'live-screen'] as const;
export type ProviderKind = (typeof providerKinds)[number];

/** 生成コードの識別子と環境変数名に使う名前。 */
export const paramNamePattern = '^[A-Z][A-Z0-9_]{0,63}$';
const paramName = Type.String({ pattern: paramNamePattern });
const unit = Type.Number({ minimum: 0, maximum: 1 });
/** 接続先（scheme://host[:port]）。https://good.com@evil.com のような紛らわしい表記を避けるため @ を許さない。 */
const originString = Type.String({ pattern: '^https?://[^/\\s?#@]+$', maxLength: 200 });

export const stepActions = [
  'navigate', 'click', 'dblclick', 'fill', 'press', 'select', 'check', 'uncheck',
  'upload', 'hover', 'dialog', 'wait', 'assert', 'human',
] as const;
export type StepAction = (typeof stepActions)[number];

const targetCoreProperties = {
  role: Type.Optional(Type.String({ minLength: 1, maxLength: 40, pattern: '^[a-z]+$' })),
  name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  exact: Type.Optional(Type.Boolean()),
  label: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  placeholder: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  text: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  testId: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
};
export const targetCoreSchema = Type.Object(targetCoreProperties, strict);
export type TargetCore = Static<typeof targetCoreSchema>;
export const targetSchema = Type.Object({
  ...targetCoreProperties,
  within: Type.Optional(Type.Array(targetCoreSchema, { maxItems: 3 })),
  frame: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  /** 共有範囲に対する0〜1の矩形 [x, y, width, height]（録画上の位置。コード生成には使わない） */
  box: Type.Optional(Type.Tuple([unit, unit, unit, unit])),
}, strict);
export type Target = Static<typeof targetSchema>;

const literalValue = Type.Object({ kind: Type.Literal('literal'), text: Type.String({ maxLength: 2000 }) }, strict);
const paramValue = Type.Object({ kind: Type.Literal('param'), name: paramName }, strict);
export const stepValueSchema = Type.Union([
  literalValue,
  paramValue,
  Type.Object({ kind: Type.Literal('secret'), name: paramName }, strict),
  Type.Object({ kind: Type.Literal('human'), message: Type.String({ minLength: 1, maxLength: 500 }) }, strict),
]);
export type StepValue = Static<typeof stepValueSchema>;
export const textValueSchema = Type.Union([literalValue, paramValue]);
export type TextValue = Static<typeof textValueSchema>;

/** 録画だけから推定できる条件と、実際のコントロールが必要な条件を区別する。 */
export const recordingExpectations = ['visible', 'hidden', 'url', 'text', 'title'] as const;
export const expectationKinds = [...recordingExpectations, 'value', 'selected', 'checked', 'unchecked', 'result', 'exactText'] as const;
export const expectationSchema = Type.Object({
  kind: Type.Enum(expectationKinds),
  target: Type.Optional(targetSchema),
  /** url/titleは部分一致、textはtarget内（なければページ内）の部分一致。secretは使えない。 */
  text: Type.Optional(textValueSchema),
  /** result の場合だけ使用。match は対象内で text と完全一致、empty はページ内の空表示と完全一致。 */
  result: Type.Optional(Type.Object({
    mode: paramName, emptyText: Type.String({ minLength: 1, maxLength: 200 }),
  }, strict)),
}, strict);
export type Expectation = Static<typeof expectationSchema>;

export const stepSources = ['映像', '発話', '推定', '未確認'] as const;
/** ステップID。ファイル名・ZIPの項目名・生成コードの注記に使うため、英数字・_・- に限る。 */
const stepIdentifier = Type.String({ minLength: 1, maxLength: 100, pattern: '^[A-Za-z0-9_-]+$' });
/** 引き継ぎ時の確認は対象の操作と一緒に版管理する。保留しても他の操作を編集できる。 */
export const stepReviewSchema = Type.Object({
  kind: Type.Enum(['start', 'operation', 'decision', 'finish']),
  prompt: Type.String({ minLength: 1, maxLength: 500 }),
  state: Type.Enum(['open', 'later', 'answered', 'excluded']),
}, strict);
export type StepReview = Static<typeof stepReviewSchema>;

export const stepSchema = Type.Object({
  review: Type.Optional(stepReviewSchema),
  id: stepIdentifier,
  action: Type.Enum(stepActions),
  target: Type.Optional(targetSchema),
  /** fill/select/uploadの値、humanの依頼文（kind: human） */
  value: Type.Optional(stepValueSchema),
  /** pressのキー（Playwrightのキー名。例 Enter, Control+S） */
  key: Type.Optional(Type.String({ minLength: 1, maxLength: 40, pattern: '^[A-Za-z0-9+_ ]+$' })),
  /** navigateの遷移先。baseUrlからの相対パスか絶対URL */
  url: Type.Optional(textValueSchema),
  expect: Type.Array(expectationSchema, { maxItems: 5 }),
  intent: Type.String({ maxLength: 500 }),
  source: Type.Enum(stepSources),
  span: Type.Union([Type.Object({ startUs: time, endUs: time }, strict), Type.Null()]),
  segmentIds: Type.Array(identifier, { maxItems: 20, uniqueItems: true }),
  evidence: Type.Object({ before: Type.Optional(identifier), after: Type.Optional(identifier) }, strict),
  /** 条件を満たすときだけ実行する */
  when: Type.Optional(expectationSchema),
  /** 削除・送信・確定など。検証・実行時に確認を挟む */
  destructive: Type.Boolean(),
  knowledgeIds: Type.Array(identifier, { maxItems: 10, uniqueItems: true }),
  /** 検証で人が採用した解決済みの要素指定。コード生成ではtargetより優先する */
  resolved: Type.Optional(targetSchema),
  /** 推定の根拠や注意（レビュー表示用） */
  note: Type.Optional(Type.String({ maxLength: 1000 })),
}, strict);
export type Step = Static<typeof stepSchema>;

export const scenarioParameterSchema = Type.Object({
  name: paramName,
  kind: Type.Union([Type.Literal('param'), Type.Literal('sensitive')]),
  description: Type.String({ maxLength: 300 }),
  /** paramのみ。sensitiveには保存しない（ストアが拒否する） */
  example: Type.Optional(Type.String({ maxLength: 200 })),
}, strict);
export type ScenarioParameter = Static<typeof scenarioParameterSchema>;

export const scenarioSchema = Type.Object({
  /** 自動作成した下書きの元区間。録画だけを使用したときは method を指定する。 */
  recordingRange: Type.Optional(Type.Object({ startUs: time, endUs: time, method: Type.Optional(Type.Literal('recording')) }, strict)),
  title: Type.String({ minLength: 1, maxLength: 160 }),
  description: Type.String({ maxLength: 3000 }),
  baseUrl: textValueSchema,
  /** 操作を許す接続先。下書きでは空でもよく、承認には1件以上が必要 */
  origins: Type.Array(originString, { maxItems: 10, uniqueItems: true }),
  parameters: Type.Array(scenarioParameterSchema, { maxItems: 50 }),
  secrets: Type.Array(paramName, { maxItems: 20, uniqueItems: true }),
  steps: Type.Array(stepSchema, { minItems: 1, maxItems: 300 }),
  questions: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 25 }),
}, strict);
export type ScenarioBody = Static<typeof scenarioSchema>;

export const editScenarioSchema = Type.Object({
  base: Type.Union([identifier, Type.Null()]),
  transcriptId: Type.Union([identifier, Type.Null()]),
  body: scenarioSchema,
}, strict);
export type ScenarioInput = Static<typeof editScenarioSchema>;

export type ScenarioRevision = {
  id: string;
  scenarioId: string;
  transcriptId: string | null;
  createdAt: string;
  actor: string;
  body: ScenarioBody;
};
export type ScenarioItem = {
  id: string;
  assetId: string;
  draftId: string;
  publishedId: string | null;
  status: 'draft' | 'approved' | 'needs_review';
  origin: 'generated' | 'human';
  createdAt: string;
  draft: ScenarioRevision;
};

/** 秘密情報の情報（値は持たない）。 */
export const secretKinds = ['secret', 'sensitive'] as const;
export const secretInfoInput = Type.Object({
  kind: Type.Enum(secretKinds),
  description: Type.String({ maxLength: 300 }),
  origins: Type.Array(originString, { maxItems: 10, uniqueItems: true }),
  passwordOnly: Type.Boolean(),
}, strict);
export type SecretInfoInput = Static<typeof secretInfoInput>;
export type SecretInfo = SecretInfoInput & { name: string; setAt: string | null; setBy: string | null };
/** 値の登録。APIは書き込みのみで、値を返さない。 */
export const secretValueInput = Type.Object({ value: Type.String({ minLength: 4, maxLength: 4096 }) }, strict);

export const stepRunStates = ['passed', 'failed', 'skipped', 'human', 'repair'] as const;
export type StepRunResult = {
  stepId: string;
  state: (typeof stepRunStates)[number];
  /** 録画の前後画像とのOCR語の重なり（0〜1）。照合できない場合はnull */
  beforeMatch: number | null;
  afterMatch: number | null;
  /** 解決に使った指定と、修正候補（採用は人が行う） */
  used: Target | null;
  repair: { target: Target; reason: string } | null;
  /** 伏字処理済みのメッセージ */
  message: string | null;
  /** 塗りつぶし済みのスクリーンショット（証拠ID） */
  evidenceId: string | null;
  elapsedMs: number;
};
export type ScenarioRun = {
  id: string;
  jobId: string;
  scenarioId: string;
  revisionId: string;
  createdAt: string;
  results: StepRunResult[];
  /** 未知の状態などから生じた追加質問の候補 */
  questions: string[];
};
