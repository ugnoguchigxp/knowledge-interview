# Knowledge Interview

日本語の動画・音声から文字起こしと根拠の画像・クリップを作り、熟練者の手順や判断を確認・承認して資料にまとめるローカルアプリです。標準構成はTypeScript、React、Fastify、SQLite、FFmpeg、whisper.cppです。動画を解析すると、どの処理モードでも原本の静止画候補と抽出理由を確認できます。

## 導入

Node.js 24、pnpm 10、FFmpeg / FFprobe、CMake、C/C++コンパイラを用意してください。PDFにはChromeまたはPlaywrightのChromiumと日本語フォントが必要です。macOS arm64で下記を検証しました。

~~~sh
pnpm install --frozen-lockfile
pnpm setup:whisper
pnpm build
~~~

`pnpm setup:whisper` は公開されている多言語small q5_1とwhisper.cpp v1.9.6を取得・検証し、`.ki/models` に置きます。セットアップ後はオフラインで認識します。LinuxでPDFを使う場合は `pnpm exec playwright install chromium` でブラウザを用意できます。

起動時は、同じフォルダーと環境変数を使い、利用者が2つのターミナルで `pnpm start` と `pnpm worker` をそれぞれ実行します。既定の待受は [127.0.0.1:4318](http://127.0.0.1:4318) です。永続データは `.ki` に保存します。

## 使い方

1. プロジェクトを作り、撮影・録音の利用に同意を得た動画や音声を取り込みます。動画はMP4、MOV、WebM、MKV、音声はWAV、MP3、M4A、FLAC、OGG、Opusに対応します。FFmpegでデコードできるコーデックが対象です。既定上限は8 GiB、60分、映像は2,000万画素です。
2. 解析が進むと、文字起こしと閲覧用動画が開きます。時刻リンクでシークし、根拠候補の上位画像を比較します。現在のコマからの再切り出し、動画・原音の区間指定、画像のクロップ・注釈・マスキングもできます。
3. 知識レビューで記述を修正し、出典を選びます。発話や画像・クリップを各記述に関連付け、承認権限のある担当者が原本で確認した版を承認します。発話の採用版を変えて根拠が変わったときは、該当する知識が要再確認になります。
4. 資料出力でレビュー用か公開用を選び、種類とファイル形式を指定します。Knowledge Packageを展開すると、`index.html` から同梱の画像、動画、音声をオフラインで参照できます。横断検索は承認済みの知識を検索します。

### 会議の参加者と人物単位の学習データ

会議の録画や文字起こしから、参加者ごとの発言を集め、人物単位の考察と学習データを作れます。

1. Teams の会議録画（MP4）を取り込み、素材の「話者」タブで Teams の文字起こし（VTT または DOCX）を追加します。録画がない場合は、素材の取り込みで文字起こしファイルだけを選べます。SRT、`名前: 発言` 形式や Teams のコピー形式のテキストも読み取れます。時刻のないテキストは録画には追加できず、録画なしの会議として取り込みます。
2. 文字起こしの話者名は、同じ名前の参加者に自動で対応付けます。該当がなければ参加者として登録します。同名の別人が混ざらないよう、学習利用の同意を記録済みの参加者には自動で対応付けません。同意済みの参加者への対応付けはレビュー担当者以上が行います。`名前: 発言` 形式の名前は、ファイル内で2回以上現れる場合だけ話者として扱います。`SPEAKER_00` のような話者分離のラベル（Balanced 以上と `KI_DIARIZATION_MODEL`）は「話者」タブで参加者に割り当てます。参加者はプロジェクト内で共通なので、複数の会議の発言が同じ人物にまとまります。
3. プロジェクトの「参加者」タブから人物ページを開くと、参加した会議、発言量、よく触れた用語、発言の一覧を確認できます。「考察を作成」は、専門領域、主張・意見、判断基準、経験、懸念・課題、役割・話し方に分けて、出典の発言付きで下書きを作ります。テキスト生成モデル（`KI_LLM_URL` または `KI_KNOWLEDGE_MODEL`）がない場合は、発言の引用と集計で下書きを作ります。編集すると新しい版になり、レビュー担当者が承認します。性格の断定や機微な推測はさせません。
4. 話者の対応を変更・解除すると、その会議に基づく考察の版は失効します。レビュー担当者または所有者が、本人から得た学習利用の同意を人物ページに記録します。学習データは同意を記録した人物だけを出力し、同意のない参加者の発言は文脈でも伏字にします。直前の発言者に同意がない対話ペアは出力から除きます。

| 種類 | 内容 |
| --- | --- |
| 発言コーパス `corpus` | 1行1発話。人物、会議、文字起こしの由来、時刻、直前の他者発言（文脈）を含むJSONL |
| 対話形式 `dialogue` | 直前の数ターンを `user`、その人物の発言を `assistant` にした `messages` 形式のJSONL |
| 人物プロファイル `profiles` | 発言量・用語の集計と、承認済みの考察を出典の発言付きで出すJSONL。未承認の考察は出さず `profile_status: unapproved` にします |

素材を削除すると、その発言を出典に含む考察の版も削除します。

### CLI

APIを起動せずに、Webと同じデータと処理を使えます。`new` と `import` の出力に含まれるIDを後続コマンドに指定します。

~~~sh
pnpm ki new "設備保全"
pnpm ki import PROJECT_ID interview.mp4 --consent --mode Fast
pnpm ki work
pnpm ki assets PROJECT_ID
pnpm ki analyze ASSET_ID --mode Balanced --scope visual --start 20 --end 60
pnpm ki work
pnpm ki status JOB_ID
pnpm ki export ASSET_ID zip review.zip --audience review
pnpm ki search "点灯"
pnpm ki import PROJECT_ID meeting.vtt --consent
pnpm ki transcript ASSET_ID teams-transcript.docx
pnpm ki speakers ASSET_ID
pnpm ki participants PROJECT_ID
pnpm ki learning PROJECT_ID dialogue dialogue.jsonl --participant PARTICIPANT_ID
~~~

`ki work` は待機中のジョブを1件実行します。CLIだけでバッチ処理を進めるときに使います。`--scope` は `all`、`audio`、`visual`、`knowledge`、`alignment`。`retry JOB_ID` で中断箇所から再試行し、`cancel JOB_ID` でキャンセルできます。

## 画面操作の習得

画面共有の録画（ナレーション付き）から操作手順を「シナリオ」として取り出し、レビュー・承認したうえで、Playwright Testのプロジェクトとして出力します。取り込み時に「画面録画」を選ぶと、解析で画面の変化からステップ候補を作り、操作前後の画像、発話、推定の根拠を表示します。

- **シナリオ。** 各ステップは操作、対象（ロールと名前、ラベルなど画面に見える手がかり）、値、期待状態、目的を持ちます。コードはシナリオからテンプレートで生成し、LLMには書かせません。
- **秘密情報。** パスワード等は名前で参照し、値はOSの資格情報ストア（`KI_VAULT=keyring`、既定）に保存します。画面からは書き込みだけで、値を表示・返却するAPIはありません。文字起こし、モデルへの入力、検証結果、出力物は登録済みの値を伏字にし、出力物に値が残れば出力を止めます。
- **人への依頼。** 多要素認証など自動化しない操作は「人に依頼」のステップにします。画面表示の実行では案内を重ねて表示して待ち、画面なしの実行では完了条件を満たしていなければ止まります。
- **検証。** 所有者が許可した接続先（検証環境）で、シナリオを実際に実行します。要素が見つからないときは修正候補を作り、採用は人が行います。削除・送信などの操作は確認を挟みます。
- **習得ループ。** ナレーションの条件、検証で現れた未知の状態、1つしか観測していない値から、追加質問を作ります。

> **注意：出力が安定しない画面には使えません。** 広告、推薦・ランキング、生成AIの回答やGenerative UIのように、表示の内容や配置が実行のたびに変わる画面では、録画した操作も期待状態も再現の根拠になりません。そうした領域の中の要素を操作・確認する手順は、検証で通っても再実行のたびに結果が変わります。画面の一部に広告などがあっても、操作と確認の対象が実行ごとに変わらない要素（固定の入力欄、ボタン、見出しなど）であれば使えます。

**URLの記録。** 録画にはURLが写らないため、開くURLと接続先は録画とは別に渡します。画面録画の設定の「URLの記録」に、1行に「録画の時刻 URL」を書くか、ファイルを読み込みます。CLIでは取り込み時に `--navigation <ファイル>` か `--start-url <URL>` を指定します。記録がなければ、解析後の追加質問で最初に開くURLを尋ねます。クエリ（?以降）、フラグメント（#以降）、パスの中のトークンらしい部分は保存しません。時刻はおおよそで構いませんが、大きくずれると、URLの確認が前後の手順に付きます。記録から接続先が2件以上できたときは、操作を許してよいかを追加質問で確認します。

- **Teamsなどの録画。** アドレスバーが写らないか読めないことが多いため、最初に開いたURLを1行入れてください（`--start-url`）。途中の遷移は、クリックの再生で再現されます。
- **Playwrightの録画。** 主フレームの遷移を記録し、そのJSONを渡します。

~~~js
const t0 = Date.now(); // recordVideo を指定したコンテキストで newPage した直後
const navigation = [];
page.on('framenavigated', (frame) => {
  if (frame === page.mainFrame()) navigation.push({ atMs: Date.now() - t0, url: frame.url() });
});
// 録画の後: await writeFile('navigation.json', JSON.stringify(navigation));
~~~

~~~sh
pnpm ki import PROJECT_ID screen.mp4 --consent --mode Balanced --capture screen --navigation navigation.json
pnpm ki work
pnpm ki secret set PROJECT_ID SALES_PASSWORD --origin https://staging.example.com --password-only
pnpm ki verify-origins PROJECT_ID https://staging.example.com
pnpm ki scenarios ASSET_ID
pnpm ki verify SCENARIO_ID --param BASE_URL=https://staging.example.com --param SALES_USER=taro
pnpm ki work
pnpm ki scenario-export SCENARIO_ID scenario.zip --audience approved
~~~

出力したZIPは展開して `npm i` の後、`KI_PARAM_<NAME>` と `KI_SECRET_<NAME>`（またはOSの資格情報ストア）を設定して `npx playwright test` で実行します。`KI_HEADED=1` で画面を表示し、人への依頼に応じられます。設計は[画面操作の習得 実装計画](docs/screen-operation-plan.md)と[API](docs/screen-operation-api.md)を参照してください。

| 設定 | 内容 |
| --- | --- |
| `KI_VAULT` | `keyring`（既定）、`file`（`KI_VAULT_KEY` にBase64で32バイトの鍵）、`env`（`KI_SECRET_<NAME>` の読み取りのみ）、`memory`（試験用） |
| `KI_HEADED`、`KI_ALLOW_DESTRUCTIVE` | 出力したプロジェクトの実行時に、画面表示と破壊的操作の許可を指定 |

## 解説動画

承認済みの知識から、熟練者のナレッジを非熟練者向けに見せる解説動画を作ります。動画の元になるのは版で管理する「構成」（章・場面・字幕・注釈・語り）で、動画はそこから描画する派生物です。下書きは承認済みの知識から決まった手順で作り、LLMは使いません。描画には同梱の[HyperFrames](https://github.com/heygen-com/hyperframes)（Apache-2.0）とPlaywrightのヘッドレスChromiumを使い、音声はFFmpegで混ぜて音量を整えます。

- **確認と承認。** 編集者が場面を直し、レビュー担当が人物・伏字の確認を記録して承認します。公開用の描画は、承認・出典の版・顔と声の公開同意・人物と伏字の確認・合成音声の文の確認・秘密情報・字幕の読みやすさの7条件を満たすときだけ行います。
- **レビュー用。** 未承認の構成は「レビュー用 — 未承認」の透かし入りで描画できます。
- **検査。** 字幕の表示速度や注釈の時間範囲を構成で検査し、描画したページで文字のはみ出し・重なりを測ります。画面録画を含む公開用は、出力した動画をOCRで調べ、登録済みの秘密情報が写っていれば止めます。`KI_VISION_MODEL` があれば代表コマの読みにくさを警告として残します。
- **失効。** 出典の知識の再承認、証拠の削除、話者の付け替え、公開同意の撤回などで、その構成は要再確認になり、公開用の動画は削除されます。

~~~sh
pnpm ki presentation new PROJECT_ID --title "設備点検の基本" --items ITEM_ID,ITEM_ID
pnpm ki presentation lint PRESENTATION_ID
pnpm ki presentation still PRESENTATION_ID --at 5 still.png
pnpm ki render PRESENTATION_ID --audience review
pnpm ki work
pnpm ki render-status RENDER_ID
pnpm ki presentation export RENDER_ID package.zip
~~~

| 設定 | 内容 |
| --- | --- |
| `KI_RENDER_BROWSER` | 描画に使うChromium（headless shell）。未指定ならPlaywrightの取得済みブラウザを探します。 |
| `KI_RENDER_FONT` | 描画に使う日本語フォントのファイル。未指定ならOSのゴシック体。外部からフォントは取得しません。 |
| `KI_RENDER_MAX_SECONDS` | 1本の上限（秒、既定・最大1800）。 |
| `KI_TTS`、`KI_TTS_URL`、`KI_TTS_MODEL`、`KI_TTS_VOICE` | 合成音声。`openai` はOpenAI互換の `/audio/speech`、`say` はmacOSの読み上げ（開発用）。宛先は所有者が「語りの文（合成音声）」で許可したものだけです。未設定なら語りは字幕だけになります。 |

設計は[解説動画 実装計画](docs/video-presentation-plan.md)と[API](docs/video-presentation-api.md)を参照してください。

## オプションのモデル

基本のASRと静止画候補は標準構成で動きます。モデルの区間推定は追加の手がかりとして扱い、採用はレビューで行います。

~~~sh
uv venv --python 3.12 .ki/temporal-venv
uv pip sync --python .ki/temporal-venv/bin/python models/requirements-macos-arm64.lock
export HF_HOME="$PWD/.ki/hf"
.ki/temporal-venv/bin/python models/download.py temporal search
export KI_MODEL_PYTHON="$PWD/.ki/temporal-venv/bin/python"
export KI_TEMPORAL_MODEL="$HF_HOME/hub/models--MCG-NJU--TimeLens2-2B/snapshots/10a779b6ef6fc8ad41367db2d1eb6779ca84995a"
export KI_EMBEDDING_MODEL="$HF_HOME/hub/models--cl-nagoya--ruri-v3-310m/snapshots/18b60fb8c2b9df296fb4212bb7d23ef94e579cd3"
~~~

Python推論は取得済みの公開重みをオフラインで使います。PyTorch / torchvisionのロックはmacOS arm64用です。AMD GPUへの導入はROCm配布元のPyTorchを選び、追加のPython依存を `models/requirements.txt` に合わせて検証してください。TimeLens2のMac試験では約5 GBのストレージと、約6.6 GBの最大常駐メモリを使いました。TimeLens2とQwen3-VLの実測は[受け入れ記録](docs/acceptance.md)にあります。

| 用途 | 設定 |
| --- | --- |
| ASR | `KI_WHISPER_BIN` と `KI_WHISPER_MODEL` で置き換え。既存OpenAI互換の文字起こしは `KI_ASR_URL`（例 `http://127.0.0.1:44521/v1`）、`KI_ASR_MODEL`。部分再認識の別Whisper重みは `KI_WHISPER_SECOND_MODEL`。 |
| ASR補助 | `KI_VAD_MODEL` にSileroのTorchScript、`KI_ALIGNMENT_MODEL` にQwen3 Forced Alignerのモデルを指定。話者分離は `KI_DIARIZATION_MODEL` にローカル構成。各アダプタのPython依存を用意します。 |
| 動画・OCR | `KI_TEMPORAL_MODEL` にTimeLens2等の動画モデル、`KI_VISION_MODEL` に画像確認用のQwen3-VL等。`KI_OCR_MODEL` はPaddleOCRの `detection/` と `recognition/` を含むローカルディレクトリ。`KI_VISUAL_EMBEDDING_MODEL`・`KI_VISUAL_RERANKER_MODEL` はQwen3-VL公式実装を `PYTHONPATH` に入れます。 |
| 知識抽出 | `KI_LLM_URL` と `KI_LLM_MODEL` はOpenAI互換のテキスト生成。`KI_KNOWLEDGE_MODEL` はTransformersのローカル生成。MacでMLX版を使う場合は別のPythonに `mlx-vlm==0.8.4` を導入し、`KI_MLX_PYTHON` と `KI_KNOWLEDGE_RUNTIME=mlx` を設定します。 |
| 意味検索 | `KI_EMBEDDING_MODEL` にRuri、`KI_RERANKER_MODEL` に対応するCrossEncoderを指定。 |
| 処理条件 | `KI_MODEL_DEVICE` は `cpu`、`mps`、`cuda` の明示指定。`KI_FFMPEG`、`KI_FFPROBE`、`KI_CHROMIUM` は実行ファイルの指定。 |

Qwen3 Forced Alignerを追加する場合は同じPythonに `uv pip install --python .ki/temporal-venv/bin/python --constraint models/requirements-macos-arm64.lock qwen-asr==0.0.6` で依存を入れます。`models/download.py align` が表示したパスを `KI_ALIGNMENT_MODEL` に設定すると、高精度モードまたは語句時刻照合で使えます。

## 運用

- `KI_DATA_DIR` はAPIとWorkerで共通にし、同じホストのローカルディスクに置きます。`KI_MAX_UPLOAD_BYTES` と `KI_MAX_DURATION_SECONDS` で素材上限を変更できます。
- `KI_ACCESS_TOKENS` はアカウントと24文字以上のアクセス鍵のJSONです。ループバック外に公開する場合は設定が必要です。スマートフォンから接続する構成ではHTTPS経由で接続し、プロジェクトの権限を個別に設定します。組織共通辞書の管理者は `KI_ORGANIZATION_ADMINS` にカンマ区切りで指定します。
- ホスト外のProviderは管理側の `KI_ALLOWED_PROVIDER_ORIGINS` と、プロジェクト所有者が承認したデータ種別・宛先の両方で制御します。原本や画像はアプリから外部Providerへ直接は渡しません。認証が必要なProviderには `KI_PROVIDER_KEY` を使います。
- 原本の削除は、その素材の知識の公開解除と関連するローカルデータの削除を伴います。保存期間の期限切れはWorkerが処理します。配布先の資料や外部バックアップはそれぞれの保管先で管理します。

## 検証

~~~sh
pnpm typecheck
pnpm test
pnpm test:browser
pnpm benchmark --visual
pnpm benchmark --minutes 5
~~~

実ASRのテストには `pnpm setup:whisper` が必要です。合成音声はmacOSのKyokoを使います。別環境では `KI_TEST_JAPANESE_AUDIO` に台本と同じ読み上げ音声を指定できます。実ブラウザテストはビルドした画面とFastifyのインメモリ経路を使います。計測に利用する素材とライセンスは[受け入れ記録](docs/acceptance.md)と[ライセンス台帳](docs/licenses.md)を参照してください。

`pnpm test:browser:live` は、専用の一時ディレクトリとループバックの空きポートを使い、APIとWorkerの起動・停止・再起動を含む試験を実行します。

[設計とAPI](docs/architecture.md) · [画面操作の習得](docs/screen-operation-plan.md) · [解説動画](docs/video-presentation-plan.md) · [受け入れ記録](docs/acceptance.md) · [ライセンス台帳](docs/licenses.md)
