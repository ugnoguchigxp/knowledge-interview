/**
 * 解説動画（プレゼンテーション）の共有の取り決め。
 * 構成データのスキーマ、永続化した版・描画ジョブの型、各モジュールの入出力の型をここに置く。
 * 設計は docs/video-presentation-plan.md。
 */
import { Type, type Static } from 'typebox';
import { kinds } from '../contracts.js';

const strict = { additionalProperties: false };
const identifier = Type.String({ minLength: 1, maxLength: 100 });
/** 整数マイクロ秒。プロジェクト共通の時刻表現。 */
const time = Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER });
const unit = Type.Number({ minimum: 0, maximum: 1 });

/** 画面（または映像）に対する0〜1の矩形 [x, y, w, h]。 */
export const rectSchema = Type.Tuple([unit, unit, unit, unit]);
export type Rect = Static<typeof rectSchema>;
/** 場面の先頭からの時刻に置いた矩形。キーフレーム間は線形補間。atUsの昇順。 */
export const rectKeyframesSchema = Type.Array(Type.Object({ atUs: time, value: rectSchema }, strict), { minItems: 1, maxItems: 60 });
export type RectKeyframe = Static<typeof rectKeyframesSchema>[number];

/**
 * 場面の主映像。
 * - clip: 動画の証拠。inUs / outUs は素材（原本）の時刻で、証拠の区間内に収める。映像は無音で使い、音は語り・原音として別に扱う。
 * - still: 画像の証拠。
 * - view: 映像のどの範囲を画面いっぱいに見せるか（ズーム・パン）。省略時は全体。
 */
export const visualSchema = Type.Union([
  Type.Object({
    kind: Type.Literal('clip'), evidenceId: identifier, inUs: time, outUs: time,
    rate: Type.Number({ minimum: 0.25, maximum: 4 }), view: Type.Optional(rectKeyframesSchema),
  }, strict),
  Type.Object({ kind: Type.Literal('still'), evidenceId: identifier, view: Type.Optional(rectKeyframesSchema) }, strict),
  Type.Object({
    kind: Type.Literal('slide'), heading: Type.String({ minLength: 1, maxLength: 120 }),
    bullets: Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 6 }),
  }, strict),
  Type.Object({
    kind: Type.Literal('title'), title: Type.String({ minLength: 1, maxLength: 120 }),
    subtitle: Type.String({ maxLength: 200 }),
  }, strict),
]);
export type Visual = Static<typeof visualSchema>;

export const overlayKinds = ['box', 'arrow', 'callout', 'mask', 'blur'] as const;
/**
 * 映像に重ねる注釈。startUs / endUs は場面の先頭からの時刻。
 * mask（塗りつぶし）と blur（ぼかし）は隠すための注釈で、公開には人の確認（checks.kind='mask'）が要る。
 * area は画面（1920×1080等の出力フレーム）に対する矩形。
 */
export const overlaySchema = Type.Object({
  id: identifier,
  kind: Type.Enum(overlayKinds),
  startUs: time, endUs: time,
  area: rectKeyframesSchema,
  text: Type.Optional(Type.String({ maxLength: 80 })),
}, strict);
export type Overlay = Static<typeof overlaySchema>;

export const captionSchema = Type.Object({
  id: identifier, startUs: time, endUs: time, text: Type.String({ minLength: 1, maxLength: 120 }),
}, strict);
export type Caption = Static<typeof captionSchema>;

/**
 * 語り。
 * - original: 素材の原音（発話区間）。話者の声の配布同意を検査する。同意がなければレビュー用はTTSに置き換え、公開用は拒否。
 * - tts: 合成音声。origin は claim（記述の本文）、edited（人が編集）、model（モデルの言い換え候補。人が採用するまで公開不可）。
 */
export const narrationSchema = Type.Union([
  Type.Object({
    kind: Type.Literal('original'), assetId: identifier,
    segmentIds: Type.Array(identifier, { minItems: 1, maxItems: 20, uniqueItems: true }),
  }, strict),
  Type.Object({
    kind: Type.Literal('tts'), text: Type.String({ minLength: 1, maxLength: 1500 }),
    origin: Type.Union([Type.Literal('claim'), Type.Literal('edited'), Type.Literal('model')]),
  }, strict),
  Type.Null(),
]);
export type Narration = Static<typeof narrationSchema>;

/** 熟練者のワイプ。evidenceId は熟練者が映る動画の証拠、inUs は素材の時刻。顔の配布同意を検査する。 */
export const pipSchema = Type.Union([
  Type.Object({ participantId: identifier, evidenceId: identifier, inUs: time }, strict), Type.Null(),
]);

/** 用語の注記。下書きの時点の辞書から写す（描画を版の本文だけで決めるため）。 */
export const glossarySchema = Type.Array(Type.Object({
  term: Type.String({ minLength: 1, maxLength: 150 }), note: Type.String({ minLength: 1, maxLength: 200 }),
}, strict), { maxItems: 5 });

export const transitions = ['cut', 'fade', 'slide'] as const;

export const minSceneUs = 1_000_000;
export const maxSceneUs = 300_000_000;
export const maxCaptions = 40;

export const sceneSchema = Type.Object({
  id: identifier,
  /** 知識の種類。安全・注意・判断基準などの見せ方（色・アイコン）を決める。 */
  role: Type.Enum(kinds),
  durationUs: Type.Integer({ minimum: minSceneUs, maximum: maxSceneUs }),
  visual: visualSchema,
  overlays: Type.Array(overlaySchema, { maxItems: 12 }),
  captions: Type.Array(captionSchema, { maxItems: maxCaptions }),
  narration: narrationSchema,
  pip: pipSchema,
  glossary: glossarySchema,
  /** 場面の始まり方。fade / slide は場面の先頭0.5秒で入る（場面同士は重ならない）。 */
  transition: Type.Enum(transitions),
  /** 出典の知識と記述。手で足した場面は null。 */
  source: Type.Object({
    itemId: Type.Union([identifier, Type.Null()]),
    claimIndex: Type.Union([Type.Integer({ minimum: 0, maximum: 39 }), Type.Null()]),
  }, strict),
}, strict);
export type Scene = Static<typeof sceneSchema>;

export const chapterSchema = Type.Object({
  id: identifier, title: Type.String({ minLength: 1, maxLength: 120 }),
  scenes: Type.Array(sceneSchema, { minItems: 1, maxItems: 40 }),
}, strict);
export type Chapter = Static<typeof chapterSchema>;

export const settingsSchema = Type.Object({
  width: Type.Union([Type.Literal(1280), Type.Literal(1920)]),
  height: Type.Union([Type.Literal(720), Type.Literal(1080)]),
  fps: Type.Union([Type.Literal(24), Type.Literal(25), Type.Literal(30), Type.Literal(60)]),
  /** 統合ラウドネスの目標（LUFS）。 */
  loudness: Type.Number({ minimum: -24, maximum: -14 }),
  /** BGM。素材の原音を使う。null なら無し。 */
  bgm: Type.Union([Type.Object({ assetId: identifier }, strict), Type.Null()]),
}, strict);
export type PresentationSettings = Static<typeof settingsSchema>;
export const defaultSettings: PresentationSettings = { width: 1920, height: 1080, fps: 30, loudness: -16, bgm: null };

export const presentationSchema = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 160 }),
  description: Type.String({ maxLength: 2000 }),
  settings: settingsSchema,
  chapters: Type.Array(chapterSchema, { minItems: 1, maxItems: 60 }),
}, strict);
export type PresentationBody = Static<typeof presentationSchema>;

/** 1本あたりの尺の上限（KI_RENDER_MAX_SECONDSで下げられる）。 */
export const maxPresentationUs = 30 * 60 * 1_000_000;

// ---------------------------------------------------------------------------
// 部分更新（AIエージェント・CLI・画面が同じ操作で編集する）
// ---------------------------------------------------------------------------

const scenePatch = Type.Partial(Type.Omit(sceneSchema, ['id']));
export const presentationOpSchema = Type.Union([
  Type.Object({ op: Type.Literal('setTitle'), title: Type.String({ minLength: 1, maxLength: 160 }),
    description: Type.Optional(Type.String({ maxLength: 2000 })) }, strict),
  Type.Object({ op: Type.Literal('setSettings'), settings: settingsSchema }, strict),
  Type.Object({ op: Type.Literal('insertChapter'), index: Type.Integer({ minimum: 0 }), chapter: chapterSchema }, strict),
  Type.Object({ op: Type.Literal('setChapter'), chapterId: identifier, title: Type.String({ minLength: 1, maxLength: 120 }) }, strict),
  Type.Object({ op: Type.Literal('removeChapter'), chapterId: identifier }, strict),
  Type.Object({ op: Type.Literal('moveChapter'), chapterId: identifier, index: Type.Integer({ minimum: 0 }) }, strict),
  Type.Object({ op: Type.Literal('insertScene'), chapterId: identifier, index: Type.Integer({ minimum: 0 }), scene: sceneSchema }, strict),
  Type.Object({ op: Type.Literal('setScene'), scene: sceneSchema }, strict),
  Type.Object({ op: Type.Literal('patchScene'), sceneId: identifier, patch: scenePatch }, strict),
  Type.Object({ op: Type.Literal('removeScene'), sceneId: identifier }, strict),
  Type.Object({ op: Type.Literal('moveScene'), sceneId: identifier, chapterId: identifier, index: Type.Integer({ minimum: 0 }) }, strict),
  Type.Object({ op: Type.Literal('setOverlay'), sceneId: identifier, overlay: overlaySchema }, strict),
  Type.Object({ op: Type.Literal('removeOverlay'), sceneId: identifier, overlayId: identifier }, strict),
  Type.Object({ op: Type.Literal('setCaption'), sceneId: identifier, caption: captionSchema }, strict),
  Type.Object({ op: Type.Literal('removeCaption'), sceneId: identifier, captionId: identifier }, strict),
  Type.Object({ op: Type.Literal('syncCaptions'), sceneId: identifier }, strict),
  Type.Object({ op: Type.Literal('setNarration'), sceneId: identifier, narration: narrationSchema }, strict),
]);
export type PresentationOp = Static<typeof presentationOpSchema>;
export const presentationOpsInput = Type.Object({
  base: identifier, ops: Type.Array(presentationOpSchema, { minItems: 1, maxItems: 100 }),
}, strict);
export const presentationSaveInput = Type.Object({ base: identifier, body: presentationSchema }, strict);
export const presentationCreateInput = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 160 }),
  description: Type.Optional(Type.String({ maxLength: 2000 })),
  itemIds: Type.Array(identifier, { minItems: 1, maxItems: 60, uniqueItems: true }),
  settings: Type.Optional(settingsSchema),
}, strict);
export type PresentationCreateInput = Static<typeof presentationCreateInput>;
export const checkKinds = ['people', 'mask'] as const;
export type CheckKind = (typeof checkKinds)[number];
export const presentationCheckInput = Type.Object({
  base: identifier, sceneId: identifier, kind: Type.Enum(checkKinds),
}, strict);
export const renderAudiences = ['review', 'approved'] as const;
export type RenderAudience = (typeof renderAudiences)[number];
export const renderQualities = ['draft', 'standard', 'high'] as const;
export type RenderQuality = (typeof renderQualities)[number];
export const renderInput = Type.Object({
  audience: Type.Enum(renderAudiences),
  quality: Type.Optional(Type.Enum(renderQualities)),
  /** レビュー用で、版を指定して描画する（省略時は下書き、公開用は常に承認済みの版）。 */
  revisionId: Type.Optional(identifier),
}, strict);
export type RenderInput = Static<typeof renderInput>;
export const publishConsentInput = Type.Object({
  face: Type.Boolean(), voice: Type.Boolean(), note: Type.String({ maxLength: 500 }),
}, strict);
export type PublishConsentInput = Static<typeof publishConsentInput>;

// ---------------------------------------------------------------------------
// 永続化した版・描画ジョブ
// ---------------------------------------------------------------------------

/** 版が参照する知識の版と素材。失効判定と素材削除に使う。Storeが保存時に本文から計算する。 */
export type PresentationSources = {
  items: { assetId: string; itemId: string; revisionId: string }[];
  /** 本文が参照する素材（証拠・語り・ワイプ・BGM）。 */
  assets: string[];
};
export type PresentationCheck = { sceneId: string; kind: CheckKind; actor: string; at: string };
export type PresentationRevision = {
  id: string; presentationId: string; body: PresentationBody; sources: PresentationSources;
  checks: PresentationCheck[]; actor: string; createdAt: string;
};
export type PresentationItem = {
  id: string; projectId: string; draftId: string; publishedId: string | null;
  status: 'draft' | 'approved' | 'needs_review'; origin: 'generated' | 'human'; createdAt: string;
  draft: PresentationRevision;
};

export type RenderState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
/** 成果物は .ki/renders/<renderId>/ に置き、パスはそこからの相対パス。 */
export type RenderOutput = { video: string; captions: string; chapters: string; bytes: number };
export type RenderStats = {
  /** 段階ごとの経過ミリ秒（resolve, media, compose, video, audio, mux, inspect）。 */
  stagesMs: Record<string, number>;
  frames: number;
  /** フレーム数 ÷ video段階の秒数。 */
  effectiveFps: number;
  /** Workerプロセスの最大常駐メモリ（MB）。 */
  maxRssMb: number;
  bytes: number;
  cached: boolean;
  /** 描画方式（HyperFramesのcaptureMode）や警告など。 */
  notes: string[];
};
export type RenderJob = {
  id: string; presentationId: string; revisionId: string; audience: RenderAudience; quality: RenderQuality;
  state: RenderState; stage: string; progress: number; cancelRequested: boolean; attempts: number;
  error: string | null; cacheKey: string | null; output: RenderOutput | null; stats: RenderStats | null;
  createdAt: string; updatedAt: string;
};
export type ClaimedRender = RenderJob & { token: string };

// ---------------------------------------------------------------------------
// 検査（lint）と公開の条件（gate）
// ---------------------------------------------------------------------------

export type IssueLevel = 'error' | 'warning';
export type LintIssue = {
  level: IssueLevel; code: string; message: string;
  chapterId?: string; sceneId?: string; captionId?: string; overlayId?: string;
};
export type GateProblem = { code: string; message: string; sceneId?: string };
export type GateReport = { ok: boolean; problems: GateProblem[]; warnings: LintIssue[] };

/**
 * 公開の条件の検査に要る事実。呼び出し側（API・描画ジョブ）がStore・保管庫・OCRから集める。
 * evaluateGate（src/presentation/gate.ts）は、これだけを見る純粋関数。
 */
export type GateInput = {
  /** 検査する版。 */
  revision: PresentationRevision;
  /** 構成の承認状態（published_id がこの版か）。 */
  approved: boolean;
  /** 出典の知識の現在の公開版。itemId → published revision id（公開されていなければ null）。 */
  publishedItems: ReadonlyMap<string, string | null>;
  /** 原音の語りに使う発話の話者に対応する参加者。`${assetId}:${segmentId}` → participantId（対応なしは null）。 */
  segmentSpeakers: ReadonlyMap<string, string | null>;
  /** 参加者の配布同意。 */
  consent: ReadonlyMap<string, { face: boolean; voice: boolean }>;
  /** 場面が参照する証拠の種類（人物の映り込みの確認対象を決める）。evidenceId → kind。 */
  evidenceKinds: ReadonlyMap<string, 'image' | 'video' | 'audio'>;
  /** 本文の文字（字幕・スライド・語り・注記・タイトル）に現れた秘密情報の名前。 */
  secretHits: string[];
  /** 画面録画の素材を含むか。含むなら OCR の結果が必須。 */
  usesScreenCapture: boolean;
  /** 代表フレームのOCRで見つかった秘密情報の名前。OCRを実行していなければ null。 */
  ocrSecretHits: string[] | null;
  /** lintPresentation の結果。 */
  lint: LintIssue[];
};

// ---------------------------------------------------------------------------
// 描画の段階をつなぐ型（assets → compose → render → audio → inspect）
// ---------------------------------------------------------------------------

/** 場面の配置。時刻は動画の先頭からのマイクロ秒で、フレーム境界に揃える。場面は重ならない。 */
export type Timeline = {
  fps: number;
  totalUs: number;
  frames: number;
  chapters: { id: string; title: string; startUs: number; endUs: number }[];
  scenes: { sceneId: string; chapterId: string; startUs: number; endUs: number }[];
};

/**
 * 描画用に用意した素材。visual / pip のファイルは Composition のディレクトリからの相対パス（media/…）。
 * 音声は作業ディレクトリ内の絶対パス。
 */
export type ResolvedMedia = {
  scenes: Record<string, {
    visual?: { file: string; kind: 'video' | 'image'; width: number; height: number; durationUs?: number };
    pip?: { file: string; blur: boolean };
  }>;
  narration: Record<string, {
    file: string; durationUs: number; kind: 'original' | 'tts';
    /** 同意がないため原音をTTSに置き換えた（レビュー用のみ）。 */
    replaced: boolean;
  }>;
  bgm: { file: string; durationUs: number } | null;
  /** 日本語フォント。family を @font-face で宣言する（HyperFramesの外部フォント取得を避けるため必須）。 */
  font: { file: string; family: string } | null;
};

export type ComposeInput = {
  body: PresentationBody;
  timeline: Timeline;
  media: ResolvedMedia;
  /** レビュー用の透かしの文字。公開用は null。 */
  watermark: string | null;
};
export type ComposeResult = { entry: 'index.html'; frames: number; durationUs: number };

export type RenderProgress = (percent: number, message: string) => void;
export type VideoRenderOptions = {
  fps: number; quality: RenderQuality;
  /** 範囲（動画の先頭からのマイクロ秒）。省略時は全体。 */
  range?: { startUs: number; endUs: number };
};
export type VideoRenderResult = { frames: number; elapsedMs: number; captureMode: string | null; notes: string[] };

export type ProbeResult = {
  width: number; height: number; fps: string; durationUs: number;
  hasAudio: boolean; audioCodec: string | null; videoCodec: string | null;
};
