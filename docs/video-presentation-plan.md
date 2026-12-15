# 解説動画（プレゼンテーション）実装計画 — 承認済みの知識から非熟練者向けの動画へ

2026年12月12日。知識レビュー、証拠（静止画・クリップ・原音）、版と承認、ジョブ、Provider許可、資料出力の既存の仕組みを前提とする。そのうえで、熟練者の知識を非熟練者に見せる解説動画を、構成データから決定的に描画する機能を追加する。描画にはHyperFramesを使い、依存はアダプター1か所に閉じ込める。

## 目的と位置付け

受け手は、現場の新人や他部署の担当者など、専門知識のない多数の人である。次の状態を「伝わる動画」と定義する。

1. **熟練者が見ているところが分かる。** 証拠映像のズームと注釈で、どこを見て、何を基準に判断したかを、その瞬間に示す。
2. **専門知識なしで理解できる。** 1つの知識を1〜3分のチャプターにまとめる。安全・注意・判断基準を同じ見せ方で区別し、用語に注記を付け、字幕を必ず付ける。
3. **出典へ戻れる。** チャプターと場面は、知識の版、発話、証拠、原本の時刻を参照する。
4. **安全に配れる。** 公開できるのは承認済みの版だけとする。配布への同意、秘密情報、読みやすさの検査を通らない動画は出力しない。元の知識が要再確認になれば、動画も失効させる。

既存の資料出力（HTML、PDF、DOCX、Knowledge Package）と同じく、承認済みの知識を入力にした出力経路の1つとして位置付ける。動画編集アプリを作ることは目的にしない。

## 設計原則

| 原則 | 内容 |
| --- | --- |
| 構成データを正本にする | 動画ファイルは正本にしない。章・場面・注釈・音声の構成（`Presentation`）を版付きで保存し、レビュー・承認の対象にする。動画はこの構成を写したものとする。 |
| 下書きは自動、仕上げは人 | 承認済みの知識から、下書きを決定的に生成する。並べ方、強調、尺、語りは人が編集して新しい版にする。LLMは、言い換えの候補を出すところまでにとどめる。 |
| 描画は決定的に行う | 時刻はフレーム番号とFPSから求める。同じ構成、素材、描画設定からは、同じ環境で同じフレームを得る。指定した時刻の静止画が、シークの順序によらず一致する。 |
| 生成するHTMLは信頼済みのコードだけ | 構成データからテンプレートでHTMLとCSSを作る。利用者やモデルが書いたHTML、JavaScript、SVGは受け付けない。文字列はすべてエスケープする。 |
| HyperFramesへの依存は1ファイル | `@hyperframes/producer` を読み込むのは `src/presentation/render.ts` だけにする。上流の版を上げるときの影響範囲をここに限る。 |
| 既存の仕組みを再利用する | 証拠の切り出し、伏字処理、Providerの許可、版と承認、監査、ジョブのリース方式に載せる。新しい概念は、構成データ、描画ジョブ、配布同意の3つに限る。 |
| 公開の条件は機械で検査する | 承認、出典の版、同意、秘密情報、読みやすさを出力の直前に再確認する。人の確認が必要な項目は、確認記録がなければ通さない。 |

## HyperFramesの調査結果（V0で裏付けを取る前提）

調査したのは [heygen-com/hyperframes](https://github.com/heygen-com/hyperframes) の `v0.10.36`（タグ `e10d4a3f0c79324c1d8a193bce9e3f42e17c9394`、2026-12-11公開）。npmの `@hyperframes/producer@0.10.36` も公開済みである。

| 項目 | 確認した内容 | 出典 |
| --- | --- | --- |
| ライセンス | リポジトリの `LICENSE` はApache-2.0。ただしnpmの `package.json` には `license` 欄がないため、配布物に `LICENSE` が含まれているかをV0で確認する。 | `LICENSE`、`npm view` |
| 実行環境 | Node.js 22.19以上、FFmpeg、固定版の `chrome-headless-shell` が必要。ブラウザの場所は `PRODUCER_HEADLESS_SHELL_PATH` で指定できる。リポジトリの開発はBunで行われているが、公開パッケージはNodeから使える。Node 24の本プロジェクトで動くかはV0で確認する。 | `packages/producer/README.md`、`package.json` の `engines` |
| API | `createRenderJob({ fps, quality, format })` と `executeRenderJob(job, projectDir, outPath, onProgress)`。出力形式は `mp4`、`webm`、`mov`、`gif`、`png-sequence`、`hls`。分散描画には `planV2`、`renderChunkV2`、`assembleV2` を使い、整数のFPSだけに対応する。 | `packages/producer/README.md` |
| Compositionの書き方 | HTMLの要素に `data-start`、`data-duration`、`data-track-index` を付け、ルートに `data-composition-id` を付ける。`<video>`、`<audio>`、`<img>`、入れ子のCompositionを使える。メディアには開始位置、再生速度、音量を指定できる。 | `docs/concepts/compositions.mdx`、`data-attributes.mdx` |
| 決定論 | 時刻は `floor(frame) / fps` で求め、壁時計を使わない。ページ側の仮想時計が `Date`、`performance.now()`、`requestAnimationFrame` を置き換え、`Math.random()` をシークのたびにシード付きで初期化する。動画のフレームはFFmpegで事前に抽出し、`<img>` に差し替える。macOSではスクリーンショット方式で撮る。シーク順序によらず同じフレームになることを、上流のテストで検証している。 | `docs/concepts/determinism.mdx` |
| アニメーション | GSAP、CSS、Anime.js、Lottie、Three.js、Web Animations、TypeGPUを、ランタイムがシークする。`FrameAdapter` は実験的なv0 APIである。 | `docs/concepts/frame-adapters.mdx` |
| テレメトリ | CLIはPostHogに送信し、`DO_NOT_TRACK` で無効にできる。ランタイムの解析イベントは `postMessage` だけで、送り先はホストが決める。producerに送信処理は見当たらなかった。本プロジェクトではCLIを使わない。 | `packages/cli/src/telemetry/policy.ts`、`packages/core/src/runtime/analytics.ts` |
| 依存 | producerは `puppeteer ~25.13`、`hono`、`linkedom`、`postcss` に依存する。pnpm 10は依存のビルドスクリプトを既定で実行しないため、Chromeの自動ダウンロードは起きない想定である。V0で確認する。 | `npm view @hyperframes/producer dependencies` |

**採用の判断。** 時刻からフレームを決める決定的な描画、動画フレームの事前抽出、音声のミックス、エンコードという、自前で作ると大きい部分を再利用できる。Apache-2.0であり、ローカルで完結し、Nodeから使える。致命的な問題は見つかっていないため採用する。V0のスパイクで動かない場合の代替は「リスクと既知の制約」に記す。

**採用しないもの。**
- **GSAP**：OSIライセンスではないため使わない。アニメーションはCSSとWeb Animationsで書く。
- **HyperFramesのCLI、Studio、クラウド描画（AWS Lambda、Cloud Run）**：原本を外部に出さない方針と、テレメトリがあるため使わない。
- **`@hyperframes/player`**：最初の段階では使わない。

## 全体像

~~~
承認済みの知識（items / revisions）＋証拠（静止画・クリップ・原音）＋用語辞書＋参加者の配布同意
          ↓ 下書きの生成（決定的、src/presentation/draft.ts）
Presentation（章 → 場面 → 映像・注釈・字幕・語り、版付き）
          ↓ 人の編集（Web / CLI / API の部分更新）、検査（読みやすさ・同意・秘密情報）、承認
描画ジョブ（renders、Worker）
  1. 解決   証拠・用語・同意を確定し、キャッシュキーを計算する
  2. 素材   FFmpegでクリップを切り出し、静止画を書き出し、TTSを合成する（キャッシュあり）
  3. 構成   HTML / CSS を生成する（src/presentation/compose.ts）
  4. 映像   HyperFramesで描画する（src/presentation/render.ts、音声なし）
  5. 音声   FFmpegで、原音・TTS・BGMのミックス、ダッキング、ラウドネス調整を行う（src/presentation/audio.ts）
  6. 結合   映像と音声を結合し、字幕VTTとチャプターJSONを書き出す
  7. 検査   ffprobe、代表フレームのOCR（秘密情報）、統計の記録
          ↓
MP4 ＋ 字幕VTT ＋ チャプター → Knowledge Package（オフラインのHTML）／ 単体ファイル
~~~

音声はHyperFramesでミックスせず、FFmpegで行う。ダッキング（`sidechaincompress`）、ラウドネスの2パス調整（`loudnorm`）、同意のない人物の声をTTSへ置き換える処理は、構成データから直接FFmpegのフィルタを組み立てる方が制御しやすく、検証もしやすいためである。HyperFramesのメディア音量を使えば足りるとV0で判明した場合は、この判断を見直す。

## データモデル

### マイグレーション（版3）

`src/schema.ts` の `migrations` に版3「解説動画」を追加する。

~~~sql
CREATE TABLE presentations (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id),
  draft_id TEXT NOT NULL, published_id TEXT, status TEXT NOT NULL,     -- draft | approved | needs_review
  origin TEXT NOT NULL, created_at TEXT NOT NULL                        -- generated | human
);
CREATE TABLE presentation_revisions (
  id TEXT PRIMARY KEY, presentation_id TEXT NOT NULL REFERENCES presentations(id),
  body TEXT NOT NULL,
  sources TEXT NOT NULL,   -- [{assetId,itemId,revisionId}] 参照した知識の版。失効判定と素材削除に使う
  checks TEXT NOT NULL,    -- 人の確認記録 [{sceneId,kind:'people'|'mask',actor,at}]
  actor TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE renders (
  id TEXT PRIMARY KEY, presentation_id TEXT NOT NULL REFERENCES presentations(id),
  revision_id TEXT NOT NULL, audience TEXT NOT NULL, settings TEXT NOT NULL,
  state TEXT NOT NULL, stage TEXT NOT NULL, progress INTEGER NOT NULL,
  cancel_requested INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
  token TEXT, lease_until INTEGER, error TEXT, cache_key TEXT,
  output TEXT, stats TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
-- participants に配布同意を追加（学習利用の同意 consent とは別）
ALTER TABLE participants ADD COLUMN publish_face INTEGER NOT NULL DEFAULT 0;
ALTER TABLE participants ADD COLUMN publish_voice INTEGER NOT NULL DEFAULT 0;
ALTER TABLE participants ADD COLUMN publish_note TEXT NOT NULL DEFAULT '';
ALTER TABLE participants ADD COLUMN publish_actor TEXT;
ALTER TABLE participants ADD COLUMN publish_at TEXT;
~~~

`presentations` は素材単位ではなく、**プロジェクト単位**にする。同じ設備について複数回行ったインタビューを、1本の解説動画にまとめるためである。そのため描画ジョブは、素材に結び付く既存の `jobs`（`asset_id NOT NULL`、素材ごとに同時1件）とは別の `renders` テーブルに置く。描画中も素材の解析を止めないためである。リース、キャンセル、試行回数、期限は `jobs` と同じ規則とし、共通部分は `store.ts` の関数にまとめて両方から使う。

### 構成データ（`src/contracts.ts`、TypeBox）

時刻はプロジェクト共通の整数マイクロ秒（`Us`）で持つ。場面の時刻は場面の先頭からの相対時刻とする。フレームへの変換は描画時にBigIntで行う。

~~~ts
const rect = Type.Tuple([unit, unit, unit, unit]);       // 画面に対する0〜1の x, y, w, h
const keyed = <T>(value: T) => Type.Array(Type.Object({ atUs: time, value }, strict), { minItems: 1, maxItems: 60 });

const visual = Type.Union([
  Type.Object({ kind: Type.Literal('clip'), evidenceId: identifier, inUs: time, outUs: time,
    rate: Type.Number({ minimum: 0.25, maximum: 4 }), view: Type.Optional(keyed(rect)) }, strict),   // view: ズーム・パン
  Type.Object({ kind: Type.Literal('still'), evidenceId: identifier, view: Type.Optional(keyed(rect)) }, strict),
  Type.Object({ kind: Type.Literal('slide'), heading: Type.String({ maxLength: 120 }),
    bullets: Type.Array(Type.String({ maxLength: 200 }), { maxItems: 6 }) }, strict),
  Type.Object({ kind: Type.Literal('title'), title: Type.String({ maxLength: 120 }),
    subtitle: Type.String({ maxLength: 200 }) }, strict),
]);

const overlay = Type.Object({
  id: identifier,
  kind: Type.Union([Type.Literal('box'), Type.Literal('arrow'), Type.Literal('callout'),
    Type.Literal('mask'), Type.Literal('blur')]),       // mask・blurは隠すための注釈で、人の確認対象
  startUs: time, endUs: time,
  area: keyed(rect),                                    // キーフレーム間は線形補間
  text: Type.Optional(Type.String({ maxLength: 80 })),
}, strict);

const narration = Type.Union([
  Type.Object({ kind: Type.Literal('original'), assetId: identifier,
    segmentIds: Type.Array(identifier, { minItems: 1, maxItems: 20 }) }, strict),   // 原音。配布同意を検査
  Type.Object({ kind: Type.Literal('tts'), text: Type.String({ minLength: 1, maxLength: 1500 }),
    origin: Type.Union([Type.Literal('claim'), Type.Literal('edited'), Type.Literal('model')]) }, strict),
  Type.Null(),
]);

export const sceneSchema = Type.Object({
  id: identifier,
  role: Type.Enum(kinds),                // 知識の種類。安全・注意・判断基準などの見せ方を決める
  durationUs: Type.Union([time, Type.Literal('auto')]),   // auto: 語りと字幕の長さから決める
  visual,
  overlays: Type.Array(overlay, { maxItems: 12 }),
  captions: Type.Array(Type.Object({ id: identifier, startUs: time, endUs: time,
    text: Type.String({ minLength: 1, maxLength: 120 }) }, strict), { maxItems: 40 }),
  narration,
  pip: Type.Union([Type.Object({ participantId: identifier, evidenceId: identifier, inUs: time }, strict), Type.Null()]),
  terms: Type.Array(identifier, { maxItems: 5, uniqueItems: true }),   // 注記を付ける用語（プロジェクト・組織辞書）
  transition: Type.Union([Type.Literal('cut'), Type.Literal('fade'), Type.Literal('slide')]),
  source: Type.Object({ itemId: Type.Union([identifier, Type.Null()]),
    claimIndex: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]) }, strict),
}, strict);

export const presentationSchema = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 160 }),
  description: Type.String({ maxLength: 2000 }),
  settings: Type.Object({
    width: Type.Union([Type.Literal(1280), Type.Literal(1920)]),
    height: Type.Union([Type.Literal(720), Type.Literal(1080)]),
    fps: Type.Union([Type.Literal(24), Type.Literal(25), Type.Literal(30), Type.Literal(60)]),
    loudness: Type.Number({ minimum: -24, maximum: -14 }),   // LUFS。既定 -16
    bgm: Type.Union([identifier, Type.Null()]),
  }, strict),
  chapters: Type.Array(Type.Object({
    id: identifier, title: Type.String({ minLength: 1, maxLength: 120 }),
    scenes: Type.Array(sceneSchema, { minItems: 1, maxItems: 40 }),
  }, strict), { minItems: 1, maxItems: 60 }),
}, strict);
~~~

- **FPS**：最初は整数のFPSだけにする。29.97のような分数のFPSは、HyperFramesの単体描画が対応しているかをV0で確認してから追加する。
- **見た目**：テーマは本アプリに組み込んだ1種類だけにする。色やフォントの自由な指定は受け付けない。コントラストと文字サイズを設計の段階で保証するためである。
- **ID**：章・場面・注釈・字幕に安定したIDを付ける。CLI、API、AIエージェントは、このIDで対象を指定して部分的に更新する。

## 下書きの生成（`src/presentation/draft.ts`、純粋関数）

入力は、プロジェクトの承認済みの知識（`items.published_id` の版）のうち選んだものと、証拠、用語辞書、参加者の配布同意である。モデルは使わず、同じ入力からは同じ下書きを作る。

1. **章を作る。** 知識1件を1章にする。章の先頭に、タイトル場面（知識の種類とタイトル）を置く。
2. **記述ごとに場面を作る。** 記述（`claims`）1つを1場面にする。
   - 記述の `evidenceIds` のうち、クリップがあれば `clip`、なければ静止画を `still` にする。
   - 注釈やクロップから作った派生の静止画（`parentId` のあるもの）は、その範囲へズームする `view` を作る。
   - 証拠がない記述は `slide` にする。
3. **字幕を作る。** 記述の本文を、句読点と1行の文字数の上限で区切り、字幕にする。
4. **語りを選ぶ。** 記述の `segmentIds` の話者が配布への声の同意をしていれば `original`（原音）にする。それ以外は `tts` にし、`origin: 'claim'` として記述の本文を読み上げる。
5. **条件と判断基準を足す。** 知識の `conditions` は「判断基準」の `slide` として、章の最後に置く。
6. **用語に注記を付ける。** 本文に含まれる承認済みの用語（`terms.approved`）を、場面ごとに最大5件まで付ける。
7. **ワイプは入れない。** 熟練者のワイプ（`pip`）は下書きには入れず、人が追加する。顔の配布同意を確認する場面を最小限にするためである。

`sources` には、参照した知識の版を記録する。オプションとして、`KI_LLM_URL` または `KI_KNOWLEDGE_MODEL` があれば、語りの「やさしい言い換え」の候補を作れるようにする。これは `origin: 'model'` として保存し、人が採用するまで公開の条件を満たさない。言い換えの検証には、人物考察と同じく、数値と否定を元の記述と照合する仕組みを使う。

## 描画（ジョブ `renders`）

### 段階

| 段階 | 処理 | 実装 |
| --- | --- | --- |
| resolve | 版、証拠、用語、同意、テーマを確定する。キャッシュキーを計算する。公開用の場合は公開の条件を検査する | `src/presentation/gate.ts` |
| media | クリップを `cutClip` で切り出す（原本から、構成の範囲で）。静止画を書き出す。TTSを合成する | `src/media.ts` の再利用、`src/presentation/tts.ts` |
| compose | 場面ごとの `<div data-start data-duration data-track-index>` を生成する。ズーム、パン、注釈、字幕、トランジションはCSSとWeb Animationsで書く。素材は描画用ディレクトリ内の相対パスだけで参照する | `src/presentation/compose.ts` |
| video | HyperFramesで、音声なしのMP4を描画する。進捗をジョブに反映し、キャンセルで中断する | `src/presentation/render.ts` |
| audio | 原音、TTS、BGMを並べる。BGMは語りに合わせてダッキングし、全体を `loudnorm` の2パスで調整してWAVを作る | `src/presentation/audio.ts` |
| mux | 映像と音声を結合する。字幕VTTとチャプターJSONを書き出す | `src/presentation/audio.ts` |
| inspect | ffprobeで解像度、FPS、尺、音声を確認する。公開用は代表フレームのOCRで秘密情報を検査する。統計を保存する | `src/presentation/inspect.ts` |

作業ディレクトリは `.ki/renders/<renderId>/` とする。`finally` で、成果物以外の一時ファイルを消す。ブラウザプロセスはproducerが終了させるが、ジョブの終了後に子プロセスが残っていないことを試験で確認する。

### キャッシュ

キャッシュキーには、次のSHA-256をまとめて使う。

- 構成の版の本文
- 解決した証拠の原本のSHA-256と範囲
- TTSのProviderと声
- テーマの版
- HyperFramesの版
- 描画の設定
- フォントの指紋（`fc-list` の該当行のハッシュ）

同じキーの成果物があれば再利用する。素材の段階（クリップ、TTS）は、個別にキャッシュする。場面単位の差分描画はこの計画では作らないが、場面の境界とキーを分けて持ち、後から足せるようにしておく。

### 資源の制限

| 制限 | 内容 |
| --- | --- |
| 同時実行 | `KI_RENDER_CONCURRENCY`（既定1）。Workerは、解析ジョブと描画ジョブを交互に取得する |
| 尺 | 1本あたり最大30分（`KI_RENDER_MAX_SECONDS`） |
| 規模 | 章は最大60、場面は1章あたり最大40（スキーマで制限） |
| 時間 | 段階ごとにタイムアウトを設け、超えたら中断して失敗にする |
| 描画中の通信 | 構成のHTMLが外部へ通信しないことをV0で確認する |

### 統計

`renders.stats` に、段階ごとの経過ミリ秒、フレーム数、実効FPS（フレーム数 ÷ video段階の秒数）、WorkerのmaxRSS、出力サイズを保存する。実測の結果は `docs/acceptance.md` に追記する。最適化は、この実測に基づいて行う。

## 公開の条件と失効（`src/presentation/gate.ts`）

`audience: 'approved'` の描画と出力は、次をすべて満たす場合だけ通す。どれかを満たさなければ409を返し、理由の一覧を付ける。

1. **承認**：構成の版が承認済み（`published_id`）である。
2. **出典の版**：`sources` のすべての知識の版が、現在も公開中（`items.published_id` が一致し、要再確認でない）である。
3. **声の同意**：`original` の語りに使った発話の話者が、`speaker_links` で参加者に対応付けられ、`publish_voice` が真である。対応付けのない話者は、同意なしとして扱う。
4. **顔の同意**：ワイプの参加者の `publish_face` が真である。人物が映るクリップには、場面ごとに人の確認記録（`checks.kind: 'people'`）がある。
5. **マスクの確認**：`mask` と `blur` を含む場面には、人の確認記録（`checks.kind: 'mask'`）がある。確認画面では、キーフレームと、その間の時刻のフレームを並べて見せる。
6. **秘密情報**：字幕、スライド、語り、用語の注記の文字に、登録済みの秘密情報の値がない（`projectRedactor` を使う）。画面録画（`capture: 'screen'`）の素材を含む場合は、OCRモデル（`KI_OCR_MODEL`）が必須で、代表フレームのOCR結果にも値がないこと。
7. **読みやすさ**：読みやすさの検査で、エラーが0件である。

失効は、既存の処理と同じトランザクションで行う。

- **知識が要再確認になったとき**（`store.ts` の `status='needs_review'` への更新）：その版を `sources` に含む構成を、要再確認にする。
- **配布同意を取り消したとき**：その参加者を語りやワイプに使う構成を、要再確認にする。
- **失効した構成の成果物**：公開用の描画成果物とキャッシュを削除する。
- **素材を削除したとき**：その素材を `sources` に含む版を削除する。版が残らなくなった構成は、構成そのものを削除する。

配布先にあるコピーは、既存の資料と同じく、それぞれの保管先で管理する。

レビュー用（`audience: 'review'`）の描画は、未承認の版でも作れる。この場合は、全フレームに「レビュー用」の透かしを入れる。同意のない人物の声はTTSに、顔はぼかしに、自動で置き換える。

## 読みやすさの検査（`src/presentation/lint.ts`）

ブラウザを使わない純粋な検査と、描画したページでの検査の2段にする。

| 検査 | 基準 | 段 |
| --- | --- | --- |
| 字幕の表示速度 | 1秒あたり5文字以下（警告は4文字超）。表示時間は1.5秒以上 | 純粋 |
| 字幕の行数 | 2行以内、1行あたり全角24文字以内 | 純粋 |
| 語りと場面の尺 | 語りが場面に収まる（`auto` の場合は語りに合わせる） | 純粋 |
| 注釈 | 時間範囲が場面内にある。キーフレームが範囲内にある | 純粋 |
| 用語の注記 | 1場面あたり5件以内 | 純粋 |
| はみ出し | 字幕、注釈の文字、スライドの要素が枠に収まる | ページ |
| 重なり | 注釈同士が重ならない。注釈と字幕の帯が重ならない | ページ |
| セーフエリア | 文字が画面の端から5%以内に入らない | ページ |

ページでの検査は、`compose` の出力をPlaywrightで開き、ランタイムで各字幕の中央の時刻にシークして、DOMの矩形を集める。代表フレームのVLMによる評価（Qwen3-VLなど、`KI_VISION_MODEL`）は、警告としてだけ表示する。

## CLIとAPI

画面でしかできない操作は作らない。AIエージェントもCLIとAPIから操作する。MCPサーバーはこの計画では作らない。必要になったら、このCLIとAPIの上に薄く載せる。

~~~sh
bun run ki presentation new PROJECT_ID --title "設備点検の基本" --items ITEM_ID,ITEM_ID   # 下書きを生成
bun run ki presentation show PRESENTATION_ID --json
bun run ki presentation edit PRESENTATION_ID ops.json            # IDを指定した部分更新（下記）
bun run ki presentation lint PRESENTATION_ID
bun run ki presentation still PRESENTATION_ID --at 12.5 still.png
bun run ki presentation check PRESENTATION_ID SCENE_ID people   # 人の確認記録
bun run ki presentation approve PRESENTATION_ID
bun run ki render PRESENTATION_ID --audience approved --format mp4
bun run ki work
bun run ki presentation export PRESENTATION_ID package.zip
bun run ki publish-consent PARTICIPANT_ID --face --voice --note "2026-12 書面で同意"
~~~

**部分更新。** `ops.json` は、次の操作の配列で、`base`（読み込んだ版のID）を付ける。

- `setScene`、`insertScene`、`removeScene`、`moveScene`
- `setOverlay`、`removeOverlay`
- `setCaption`
- `setNarration`
- `setChapter`、`moveChapter`

1回の適用で1つの新しい版を作る。版が古ければ409を返す。Undoは過去の版を基にして版を作り直すことで行い、版の一覧がそのまま変更の履歴になる。

**API。** `/api/projects/:project/presentations` と `/api/presentations/:id/...` に、CLIと同じ操作を置く。描画の進捗は、既存のSSEと同じ方式で返す。静止画の取得はジョブにしない。プレビュー品質で同期的に返し、1件あたりの時間に上限を設ける。

## レビュー画面（`web/src/presentation-review.tsx`）

最初は、マルチトラックのタイムラインを作らない。

| 機能 | 内容 |
| --- | --- |
| 章・場面の一覧 | 並べ替え、追加、削除 |
| 場面の編集 | 映像の種類と範囲、字幕の文、語り（原音とTTSの切り替え、TTSの文の編集）、用語の注記、トランジション |
| 注釈 | 静止画の上で枠を描く。時刻を選んでキーフレームを追加する。証拠画像の既存の注釈UIを再利用する |
| プレビュー | 指定時刻の静止画。場面単位の低品質描画（レビュー用、透かし付き） |
| 検査パネル | 読みやすさ、同意、秘密情報、出典の版の状態。人の確認（人物・マスク）の記録ボタン |
| 承認 | レビュー担当者以上 |

人物ページ（`web/src/people.tsx`）に、配布同意（顔・声）の記録欄を追加する。記録できるのは、学習利用の同意と同じく、レビュー担当者または所有者とする。

## 出力（Knowledge Package）

`src/export.ts` に、構成を単位とする出力を追加する。素材を単位とする既存の `exportAsset` とは分ける。

~~~
package.zip
  index.html            チャプター一覧と <video>＋<track>。各チャプターから知識の本文と出典（発話・証拠・原本時刻）へリンク
  presentation.mp4
  captions.vtt
  chapters.json         [{chapterId,title,startUs,itemId,revisionId}]
  knowledge/…           既存のKnowledge Packageと同じ本文・証拠
  manifest.json         構成の版、描画設定、HyperFramesの版、キャッシュキー
~~~

出力の直前に、公開の条件を再検査する。横断検索の結果に、その知識を含む公開済みのチャプターへのリンクを足す処理は、V5で行う。

## 評価

### 試験素材

`test/fixtures.ts` と同じく、FFmpegの図形と合成音声（macOSのKyoko、または `KI_TEST_JAPANESE_AUDIO`）で生成し、リポジトリには置かない。正解を持つ構成を3種類用意する。

- 静止画とスライドだけのもの
- クリップ、ズーム、注釈を含むもの
- 秘密情報を描いたスライドを含むもの（漏えい試験用）

### 試験

| 種類 | 内容 |
| --- | --- |
| 単体 | フレームと時刻の変換（BigInt、境界）、下書きの生成、部分更新と409、composeの出力構造、音声フィルタの組み立て、lint、公開の条件、失効の連鎖、素材削除の連鎖 |
| 結合（FFmpegとブラウザがある環境のみ。既存の実ASR試験と同じく、ない場合は飛ばす） | 10秒の構成を描画し、ffprobeで1920×1080、30 FPS、尺が±1フレーム、音声トラックがあることを確認する。指定した時刻の静止画を、前から・後ろから・飛び飛びの順で取得し、ハッシュが一致することを確認する。終了後に一時ディレクトリと子プロセスが残っていないことを確認する |
| 漏えい（合格条件は0件） | 秘密情報の値を含む字幕、スライド、TTSの文、ファイル名の構成は、公開用の描画が拒否される。画面録画の素材でOCRがない場合も拒否される |
| 同意 | 同意のない話者の原音は、レビュー用ではTTSに置き換わり、公開用では拒否される。同意の取り消しで構成が要再確認になる |

新規のコアのモジュール（`draft`、`compose`、`audio`、`gate`、`lint`、`time`）は、行カバレッジ80%以上を目標にする。

## 実装順と受け入れ条件

**V4が終わるまで、公開用（`approved`）の出力は無効にする。**

### V0 — HyperFramesの導入検証（スパイク、小）

- `@hyperframes/producer@0.10.36` をNode 24とpnpm 10で導入し、10秒の固定HTMLを描画する。
- ブラウザの扱いを決める。PlaywrightのChromium（headless shell）を `PRODUCER_HEADLESS_SHELL_PATH` に指定して動くかを確認し、動かなければ固定版の取得手順を `scripts/` に用意する。
- 確認すること：
  - 配布物に `LICENSE` があるか
  - 推移的な依存のライセンス
  - 描画中に外部へ通信しないか
  - 分数FPSに対応しているか
  - フレーム範囲を指定した静止画を取れるか
  - Web Animationsのシーク結果
  - キャンセルとリソースの解放
- **受け入れ条件**：結果を `docs/research/hyperframes.md` に記録する（版、ファイルパス、計測値、判断）。

### V1 — 構成データと描画の中核（大）

- マイグレーション版3、`presentationSchema`、下書きの生成、部分更新、`compose`、`render.ts`、`renders` ジョブ、CLI、レビュー用のMP4（透かし付き）を作る。
- 語りはTTSなし（字幕だけ）、原音はクリップの音声を使う。
- **受け入れ条件**：承認済みの手順知識1件から、CLIだけで1〜2分のMP4を生成できる。ffprobeでの確認、静止画のシーク順序非依存、一時ファイルとプロセスの解放、統計の保存を試験で確認する。

### V2 — 見せ方（中）

- ズームとパン、注釈のキーフレーム、ワイプ、用語の注記、知識の種類ごとの見せ方、トランジション、タイトルと判断基準のスライドを作る。
- **受け入れ条件**：正解付きの構成で、注釈の矩形が指定した時刻に期待した位置にある。描画したページのDOMで、許容誤差1px以内で確認する。

### V3 — 音声（中）

- TTSのProviderを追加する（`KI_TTS_URL`。OpenAI互換の音声合成、ローカルのモデル）。`providers.ts` の許可に、データ種別 `narration` を追加する。
- 原音とTTSの並べ方、BGM、ダッキング、ラウドネス、字幕VTTを作る。
- **受け入れ条件**：出力の統合ラウドネスが目標の±1 LUFS以内である。語りの開始が場面の時刻と±1フレーム以内で一致する。

### V4 — 配布の安全（中）

- 配布同意、公開の条件、失効、透かし、同意のない人物のTTS置き換えとぼかし、人の確認記録、文字と代表フレームの秘密情報検査を作る。
- **受け入れ条件**：漏えい試験が0件。同意と失効の試験に合格する。公開用の出力が有効になる。

### V5 — レビュー画面と配布（中）

- `presentation-review.tsx`、人物ページの配布同意、Knowledge Packageへの同梱、検索からチャプターへのリンクを作る。
- **受け入れ条件**：実ブラウザの試験（`test:browser`）で、下書きの作成、編集、確認記録、承認、出力が通る。

### V6 — 品質検査とAIの補助（小〜中）

- 読みやすさの検査（ページ段）、代表フレームのVLMによる警告、やさしい言い換えの候補を作る。
- **受け入れ条件**：はみ出しと重なりを仕込んだ構成で、すべて検出される。

### この計画で作らないもの

- 理解度を確かめる問題
- 動く物体の自動追従（オプティカルフロー）
- 顔の自動検出
- 3D（Three.js）
- 場面単位の差分描画
- 分散描画
- マルチトラックのタイムラインGUI
- MCPサーバー

必要になった時点で、別の計画にする。

## 先に検証する技術的論点（スパイク）

1. Node 24とpnpm 10で、producerが動作するか。依存のビルドスクリプトが必要か。
2. PlaywrightのChromiumを流用できるか。固定版の `chrome-headless-shell` が必須か。
3. macOS（スクリーンショット方式）での実効FPSとメモリ。1080p・30 FPS・1分の描画時間の目安。
4. Web Animationsとトランジションの、シーク時の状態の一致。
5. 描画中にネットワークを遮断する方法（engineの `network-policy` を使うか、ローカルのファイルだけで構成するか）。
6. 指定時刻の静止画をproducerで取る方法（フレーム範囲の指定、またはengineを直接使う方法）。

## リスクと既知の制約

| リスク | 対応 |
| --- | --- |
| HyperFramesは0.x系で、APIが変わる可能性がある（`FrameAdapter` は実験的なv0） | 版を固定し、依存を `render.ts` に閉じ込める。版を上げるときは結合試験で確認する |
| V0でNode 24やmacOSで動かない | 代替は、PlaywrightでWeb Animationsを `currentTime` でシークしてスクリーンショットを撮り、FFmpegでエンコードする自前の描画（`render.ts` の差し替え）。構成データとcompose以降の設計は変えない |
| マスクの補間が、動く対象からずれる | 公開には、キーフレーム間のフレームを見た人の確認を必須にする。自動追従は後の計画にする |
| 環境によってフォントと描画結果が異なる | 再現性は同じ環境に限って保証する。フォントの指紋をキャッシュキーに含める。完全な一致が必要な場合のコンテナ描画は、後の検討事項にする |
| TTSの声の配布条件 | Providerごとに、生成した音声の配布条件を `docs/licenses.md` に記録する。macOSの声は試験用にだけ使う |
| 描画が重く、解析ジョブを遅らせる | 既定は同時1件で、解析と交互に取得する。実測に基づいて `KI_RENDER_CONCURRENCY` を調整する |
| 映像に映り込んだ第三者 | 人物が映る場面には、人の確認を公開の条件にする。顔の自動検出は後の計画にする |

## 既存の実装への変更点（まとめ）

| ファイル | 変更 |
| --- | --- |
| `src/schema.ts` | 版3（`presentations`、`presentation_revisions`、`renders`、`participants` の配布同意） |
| `src/contracts.ts` | `presentationSchema`、`sceneSchema`、部分更新の操作 |
| `src/store.ts` | 構成と版、描画ジョブのリース（`jobs` と共通化）、失効の連鎖、配布同意 |
| `src/providers.ts` | TTS Provider、データ種別 `narration` |
| `src/media.ts` | 変更なし（`cutClip`、`frameAt` などを再利用） |
| `src/export.ts` | 構成単位のKnowledge Package |
| `src/api.ts`、`src/cli.ts`、`src/worker.ts` | 構成・描画・配布同意の操作。Workerが `renders` を取得する |
| `src/presentation/*` | 新規：`draft`、`ops`、`compose`、`render`（HyperFramesのアダプター）、`audio`、`tts`、`gate`、`lint`、`inspect`、`time` |
| `web/src/presentation-review.tsx`、`web/src/people.tsx` | レビュー画面と配布同意 |
| `package.json` | `@hyperframes/producer`（版を固定） |
| `docs/` | `research/hyperframes.md`（V0）、`licenses.md`、`acceptance.md`、`architecture.md` への追記 |
