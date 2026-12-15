import type { Config } from './config.js';
import type { Keyframe, Observation } from './contracts.js';
import { localModel } from './providers.js';
import type { Redactor } from './redact.js';

/** OCRを1回の呼び出しで読む画像の枚数。 */
export const ocrChunkSize = 20;
/** VLMを1回の呼び出しで読む画像の枚数。 */
export const visionBatchSize = 10;

/** OCRの結果の最大文字数（これまでの画像の読み取りと同じ）。 */
const ocrLimit = 500;
/** VLMの説明の最大文字数（これまでと同じ）。 */
const descriptionLimit = 650;

/** `localModel` が既定で使う1回の上限（12分）。これを超える打ち切り時間は指定しない。 */
export const localModelLimitMs = 12 * 60_000;

export const ocrPrefix = '画像の読み取り候補: ';

const defaultQuery = () => 'この場面に写るもの、動き、状態の変化、画面上の文字や図、注意の表示を説明してください。理由や意図は推測しないでください。';

/**
 * VLMの打ち切り時間。起動と読み込みの固定分に、1枚ごとの生成時間を足す。
 * 記録（docs/acceptance.md）は Qwen3-VL-4B（MLX）で1照会5.6〜10.4秒（起動込み）。
 * 1枚あたりは最悪の記録の約3倍の30秒とし（PyTorch/MPSなど遅い経路や初回のディスク読み込みの余裕）、
 * 固定分は90秒とする。10枚で390秒（6.5分）になり、localModel の12分に収まる。
 */
export const visionTimeoutMs = (count: number) => Math.min(localModelLimitMs, 90_000 + 30_000 * count);

/**
 * OCRの打ち切り時間。固定分に、1枚ごとの認識時間を足す。
 * 固定分はPaddleOCRの起動に120秒、1枚あたり10秒とし、20枚で320秒になる。
 * 実機評価は未実施（acceptance.md）のため、K5の計測で改める。
 */
export const ocrTimeoutMs = (count: number) => Math.min(localModelLimitMs, 120_000 + 10_000 * count);

type Image = { evidenceId: string; path: string; timeUs: number };
export type KeyframeReading = { ocr?: string; description?: string };

export type ReadOptions = {
  ocr: boolean;
  vision: boolean;
  redactor: Redactor;
  signal: AbortSignal;
  notices: string[];
  /** VLMへの質問。 */
  query?: (image: { evidenceId: string; timeUs: number }) => string;
  /** テスト用に差し替えられるローカルモデルの呼び出し。 */
  run?: (task: string, model: string, input: object, timeoutMs: number) => Promise<unknown>;
};

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** 伏字を通してから切り詰める。切り詰めを先にすると、途中で切れた秘密情報の断片が残る。 */
const limited = (redactor: Redactor, text: string, limit: number) => [...redactor.text(text)].slice(0, limit).join('');

/** 場面画像をローカルのOCRとVLMで読む。失敗した塊は通知にして、残りは続ける。中断は呼び出し元へ伝える。 */
export async function readKeyframes(config: Config, images: readonly Image[], options: ReadOptions): Promise<Map<string, KeyframeReading>> {
  const result = new Map<string, KeyframeReading>();
  const { signal, notices, redactor } = options;
  const call = options.run ?? ((task, model, input, timeoutMs) => localModel(config, task, model, input, signal, timeoutMs));
  const entry = (id: string) => {
    const existing = result.get(id);
    if (existing) return existing;
    const created: KeyframeReading = {};
    result.set(id, created);
    return created;
  };
  const guarded = async (label: string, work: () => Promise<void>) => {
    signal.throwIfAborted();
    try { await work(); } catch (error) {
      signal.throwIfAborted();
      notices.push(label + 'を取得できませんでした。' + (error instanceof Error && error.message ? '（' + error.message + '）' : ''));
    }
  };
  const invalid = (label: string) => new Error(label + 'の応答の形式が一致しません。');

  if (options.ocr && config.python && config.ocrModel) {
    const model = config.ocrModel;
    for (const [index, batch] of chunks(images, ocrChunkSize).entries()) {
      await guarded('画面内文字の読み取り（' + (index + 1) + '回目）', async () => {
        const reply = await call('ocr', model, { paths: batch.map((image) => image.path) }, ocrTimeoutMs(batch.length));
        if (!Array.isArray(reply) || reply.length !== batch.length) throw invalid('文字の読み取り');
        reply.forEach((values, slot) => {
          if (!Array.isArray(values)) return;
          // 文字がなかった画像も空文字で記録し、再解析のたびに読み直さない
          entry(batch[slot].evidenceId).ocr = limited(redactor, values.filter((value): value is string => typeof value === 'string').join(' '), ocrLimit);
        });
      });
    }
  }

  if (options.vision && config.python && config.visionModel) {
    const model = config.visionModel;
    const query = options.query ?? defaultQuery;
    for (const [index, batch] of chunks(images, visionBatchSize).entries()) {
      await guarded('画像の確認（' + (index + 1) + '回目）', async () => {
        const requests = batch.map((image) => ({ path: image.path, query: query({ evidenceId: image.evidenceId, timeUs: image.timeUs }) }));
        const reply = await call('vision', model, { requests }, visionTimeoutMs(batch.length));
        if (!Array.isArray(reply) || reply.length !== batch.length) throw invalid('画像の確認');
        reply.forEach((value, slot) => {
          if (typeof value !== 'string') return;
          const text = limited(redactor, value.trim(), descriptionLimit);
          if (text) entry(batch[slot].evidenceId).description = text;
        });
      });
    }
  }
  return result;
}

/** 保存済みのOCRと説明を、知識抽出へ渡す観測にする。発話には結び付けない。 */
export function keyframeObservations(keyframes: readonly Keyframe[]): Observation[] {
  return keyframes.flatMap((keyframe): Observation[] => [
    ...(keyframe.ocr ? [{ segmentId: null, evidenceId: keyframe.evidenceId, timeUs: keyframe.timeUs, text: ocrPrefix + keyframe.ocr }] : []),
    ...(keyframe.description ? [{ segmentId: null, evidenceId: keyframe.evidenceId, timeUs: keyframe.timeUs, text: keyframe.description }] : []),
  ]);
}
