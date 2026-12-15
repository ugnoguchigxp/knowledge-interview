import { resolve } from 'node:path';
import { installedJapaneseAsr } from './japanese-asr.js';

export class Problem extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export type Config = ReturnType<typeof configuration>;

function positive(value: string | undefined, fallback: number, name: string) {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(name + ' には正の数を指定してください。');
  return parsed;
}

export function configuration(env: NodeJS.ProcessEnv = process.env) {
  const dataDir = resolve(env.KI_DATA_DIR || '.ki');
  const maxUploadBytes = Number(env.KI_MAX_UPLOAD_BYTES || 8 * 1024 ** 3);
  const maxDurationUs = Math.round(Number(env.KI_MAX_DURATION_SECONDS || 3600) * 1e6);
  const port = Number(env.KI_PORT || 4518);
  if (!Number.isSafeInteger(maxUploadBytes) || maxUploadBytes < 1 ||
      !Number.isSafeInteger(maxDurationUs) || maxDurationUs < 1 ||
      !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('KI_MAX_UPLOAD_BYTES、KI_MAX_DURATION_SECONDS、KI_PORT の値を確認してください。');
  }
  const tokens = new Map<string, string>();
  if (env.KI_ACCESS_TOKENS) {
    const supplied: unknown = JSON.parse(env.KI_ACCESS_TOKENS);
    if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) {
      throw new Error('KI_ACCESS_TOKENS にはアカウント名と鍵のJSONオブジェクトを指定してください。');
    }
    for (const [actor, token] of Object.entries(supplied)) {
      if (!/^[A-Za-z0-9_-]{1,50}$/.test(actor) || typeof token !== 'string' || token.length < 24 || tokens.has(token)) {
        throw new Error('アカウント名またはアクセス鍵の設定を確認してください。');
      }
      tokens.set(token, actor);
    }
  }
  const host = env.KI_HOST || '127.0.0.1';
  const permitted = new Set(
    (env.KI_ALLOWED_PROVIDER_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean)
      .map((s) => new URL(s).origin),
  );
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) && tokens.size === 0) {
    throw new Error('ループバック外での起動には KI_ACCESS_TOKENS が必要です。');
  }
  // LLMの鍵は KI_LLM_KEY。OpenAI本体に送るときだけ OPENAI_API_KEY（OPEN_AI_API_KEY）も使う。
  // 他の接続先へOpenAIの鍵を送らないよう、接続先の origin で判定する。
  const llmOrigin = env.KI_LLM_URL ? new URL(env.KI_LLM_URL).origin : '';
  const openai = llmOrigin === 'https://api.openai.com';
  const temperature = env.KI_LLM_TEMPERATURE;
  if (temperature !== undefined && temperature !== 'none' && !Number.isFinite(Number(temperature))) {
    throw new Error('KI_LLM_TEMPERATURE には数値か none を指定してください。');
  }
  const vault = env.KI_VAULT || 'keyring';
  if (!['keyring', 'file', 'env', 'memory'].includes(vault)) {
    throw new Error('KI_VAULT には keyring、file、env、memory のいずれかを指定してください。');
  }
  if (vault === 'file' && (!env.KI_VAULT_KEY || Buffer.from(env.KI_VAULT_KEY, 'base64').length !== 32)) {
    throw new Error('KI_VAULT=file には、Base64で32バイトの KI_VAULT_KEY が必要です。');
  }
  return {
    dataDir, host, port, maxUploadBytes, maxDurationUs, tokens, permitted,
    organizationAdmins: new Set(tokens.size ? (env.KI_ORGANIZATION_ADMINS || '').split(',').map((name) => name.trim()).filter(Boolean) : ['local']),
    asrUrl: env.KI_ASR_URL,
    japaneseAsr: installedJapaneseAsr(dataDir, env),
    localCorrection: env.KI_TRANSCRIPT_CORRECTION !== '0',
    asrModel: env.KI_ASR_MODEL || 'qwen3-asr-1.7b',
    whisperBin: env.KI_WHISPER_BIN || resolve(dataDir, 'models/whisper-cli'),
    whisperModel: env.KI_WHISPER_MODEL || resolve(dataDir, 'models/ggml-small-q5_1.bin'),
    secondWhisperModel: env.KI_WHISPER_SECOND_MODEL,
    python: env.KI_MODEL_PYTHON,
    mlxPython: env.KI_MLX_PYTHON,
    temporalModel: env.KI_TEMPORAL_MODEL || 'MCG-NJU/TimeLens2-2B',
    visionModel: env.KI_VISION_MODEL,
    alignmentModel: env.KI_ALIGNMENT_MODEL,
    vadModel: env.KI_VAD_MODEL,
    ocrModel: env.KI_OCR_MODEL,
    diarizationModel: env.KI_DIARIZATION_MODEL,
    embeddingModel: env.KI_EMBEDDING_MODEL,
    rerankerModel: env.KI_RERANKER_MODEL,
    visualEmbeddingModel: env.KI_VISUAL_EMBEDDING_MODEL,
    visualRerankerModel: env.KI_VISUAL_RERANKER_MODEL,
    llmUrl: env.KI_LLM_URL,
    llmModel: env.KI_LLM_MODEL,
    llmKey: env.KI_LLM_KEY || (openai ? env.OPENAI_API_KEY || env.OPEN_AI_API_KEY : undefined) || env.KI_PROVIDER_KEY,
    /** 既定は0。受け付けないモデル（推論モデル）では、送らずに1回だけ送り直す。none で常に送らない。 */
    llmTemperature: temperature === 'none' ? null : temperature !== undefined ? Number(temperature) : 0,
    /** 文字起こしの文脈補正に使うモデル。指定したときだけ補正する（KI_TRANSCRIPT_CORRECTION=0 で止める）。 */
    correctionModel: env.KI_TRANSCRIPT_CORRECTION === '0' || !env.KI_LLM_URL ? undefined : env.KI_CORRECTION_MODEL || undefined,
    /** KI_LLM_MODEL が画像入力に対応する（KI_LLM_VISION=1）。場面画像を知識抽出に直接渡す（docs/keyframe-vision-plan.md）。 */
    llmVision: env.KI_LLM_VISION === '1' || env.KI_LLM_VISION === 'true',
    /** 場面画像の上限。1分あたりの枚数×長さを、最小20枚・最大 KI_KEYFRAME_MAX（既定240）に収める。 */
    keyframePerMinute: positive(env.KI_KEYFRAME_PER_MINUTE, 4, 'KI_KEYFRAME_PER_MINUTE'),
    keyframeMax: positive(env.KI_KEYFRAME_MAX, 240, 'KI_KEYFRAME_MAX'),
    knowledgeModel: env.KI_KNOWLEDGE_MODEL,
    knowledgeMlx: env.KI_KNOWLEDGE_RUNTIME === 'mlx',
    /** 画面録画の KT と動画のレクチャー注釈に、セットアップ済みの端末内モデルを利用できる。 */
    ktLocal: env.KI_KT_LOCAL_MODEL !== '0',
    providerKey: env.KI_PROVIDER_KEY,
    /** 秘密情報の保管庫。keyring=OSの資格情報ストア、file=暗号化ファイル、env=KI_SECRET_<NAME>のみ、memory=試験用 */
    vault: vault as 'keyring' | 'file' | 'env' | 'memory',
    vaultKey: env.KI_VAULT_KEY,
    /** TLS終端のプロキシの背後で動かすとき、セッションCookieに常に Secure を付ける（KI_SECURE_COOKIE=1）。 */
    secureCookie: env.KI_SECURE_COOKIE === '1' || env.KI_SECURE_COOKIE === 'true',
    ffmpeg: env.KI_FFMPEG || 'ffmpeg',
    ffprobe: env.KI_FFPROBE || 'ffprobe',
    brave: env.KI_BRAVE_EXECUTABLE || (process.platform === 'darwin'
      ? '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser' : undefined),
    chromium: env.KI_CHROMIUM || (process.platform === 'darwin'
      ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : undefined),
    /** 解説動画の描画に使う chrome-headless-shell。未指定ならPlaywrightの導入済みのものを探す。 */
    renderBrowser: env.KI_RENDER_BROWSER,
    /** 解説動画の日本語フォントのファイル（TTF/OTF/TTC/WOFF2）。未指定ならOSの既定を探す。 */
    renderFont: env.KI_RENDER_FONT,
    /** 解説動画1本の尺の上限（秒）。 */
    renderMaxSeconds: Math.min(1800, Math.max(1, Number(env.KI_RENDER_MAX_SECONDS || 1800) || 1800)),
    /** 合成音声のProvider。openai=OpenAI互換の /audio/speech（KI_TTS_URL）、say=macOSのsay（試験・開発用）、未指定=なし。 */
    tts: (env.KI_TTS === 'openai' || env.KI_TTS === 'say' ? env.KI_TTS : env.KI_TTS_URL ? 'openai' : null) as 'openai' | 'say' | null,
    ttsUrl: env.KI_TTS_URL,
    ttsModel: env.KI_TTS_MODEL,
    ttsVoice: env.KI_TTS_VOICE,
  };
}

export function providerEndpoint(config: Config, address: string, route: string): URL {
  const url = new URL(address);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      (!local && !config.permitted.has(url.origin))) {
    throw new Problem(403, 'Providerの接続先が許可されていません。');
  }
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/$/, '') + route;
  return url;
}

export const now = () => new Date().toISOString();

export function messageOf(error: unknown): string {
  return error instanceof Problem ? error.message : '処理に失敗しました。入力と実行環境を確認してください。';
}
