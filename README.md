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
~~~

`ki work` は待機中のジョブを1件実行します。CLIだけでバッチ処理を進めるときに使います。`--scope` は `all`、`audio`、`visual`、`knowledge`、`alignment`。`retry JOB_ID` で中断箇所から再試行し、`cancel JOB_ID` でキャンセルできます。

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

[設計とAPI](docs/architecture.md) · [受け入れ記録](docs/acceptance.md) · [ライセンス台帳](docs/licenses.md)
