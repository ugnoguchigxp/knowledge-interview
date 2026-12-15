# オプションのモデル

任意のモデル、運用時の環境変数、検証コマンドをまとめます。運用の手順は [運用](operations.md) を参照してください。

## Macで日本語を認識する

`bun run setup:ja-asr` は同梱の `models/ASR-Mac.zip` と展開したファイルのSHA-256を照合し、配布元の `run.command --demo` を実行します。基盤モデルは Qwen3-ASR-1.7B のリビジョン `7278e1e70fe206f11671096ffdd38061171dd6e5` です。追加学習分は `ja-t3-160` です。実行環境と統合した重みは `.ki/models/ASR-Mac` に置きます。既定の保存先は `KI_DATA_DIR` に従います。

準備済みの日本語ASRは自動で選ばれます。配布元はApple SiliconのmacOS 14以降にMLX、それ以外の対応MacにCPU版を用意しています。アプリで実機確認したのはApple SiliconのMLX版です。別の設置場所は `KI_JA_ASR_DIR` に指定できます。`KI_JA_ASR_DIR=0` で検出を無効にできます。`KI_ASR_URL` があれば外部ASRの設定が優先されます。`KI_WHISPER_MODEL` だけを明示した場合も日本語ASRの自動検出は行いません。

### Apple Siliconで発話時刻と補正を追加する

すでに次のモデルが導入済みなら再取得は不要です。初回の取得にはインターネット接続が必要です。

~~~sh
uv venv --python 3.12 .ki/mlx-venv
uv pip install --python .ki/mlx-venv/bin/python 'mlx-vlm==0.8.4'
HF_HOME="$PWD/.ki/hf" .ki/mlx-venv/bin/python models/download.py align mlx
~~~

- 発話時刻には取得済みの Qwen3-ForcedAligner-0.6B を使います。複数の版がある場合は `KI_JA_ALIGNER` でローカルのスナップショットを指定します。`0` または未導入なら、静かな位置で音声を分割し、区間時刻を使います。
- 端末内の補正にはレクチャーと同じ Qwen3-VL-4B-Instruct-4bit を使います。`KI_LLM_URL` を設定していない場合、導入済みのMLXモデルを検出します。日本語ASRの直後に自動で補正し、既存の採用版がある場合は候補として保存します。`KI_TRANSCRIPT_CORRECTION=0` でLLM補正を無効化できます。辞書だけの名寄せはいつでも利用できます。
- 「文字起こし」の「名寄せ辞書・再補正」では、プロジェクトの承認済み別名や読みを正式表記にそろえます。組織共通の承認済み用語も使います。同じ別名に複数の正式表記がある場合、辞書だけでは置換しません。用語登録後の再補正は採用中の版を対象にします。元の版は履歴に残ります。
- 端末内のLLMには発話とプロジェクト情報、承認済み用語・読み・別名、レクチャーの見出し・注釈、対象時刻のOCRや画面の説明を渡します。長い素材は範囲を分け、各範囲の前後の発話も含めます。用語の読みが近い箇所は候補として示し、文脈に合うか判定します。
- 数値、単位、否定、質問、条件などが変わる補正は検査で除外します。すべての意味の違いを機械的に検出できるわけではありません。手動の再補正では「原音」で発話を聞き、必要な変更だけを選択してください。補正した発話は区間時刻を維持し、語句ごとの時刻を外します。確認済みのレクチャー、画像と注釈は同じ時間帯の発話に結び直します。

## その他のモデル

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

Python推論は取得済みの公開重みをオフラインで使います。PyTorch / torchvisionのロックはmacOS arm64用です。AMD GPUへの導入はROCm配布元のPyTorchを選び、追加のPython依存を `models/requirements.txt` に合わせて検証してください。TimeLens2のMac試験では約5 GBのストレージと、約6.6 GBの最大常駐メモリを使いました。TimeLens2とQwen3-VLの実測は[受け入れ記録](acceptance.md)にあります。

| 用途 | 設定 |
| --- | --- |
| ASR | `KI_WHISPER_BIN` と `KI_WHISPER_MODEL` で置き換え。既存OpenAI互換の文字起こしは `KI_ASR_URL`（例 `http://127.0.0.1:44521/v1`）、`KI_ASR_MODEL`。部分再認識の別Whisper重みは `KI_WHISPER_SECOND_MODEL`。 |
| 非音声表記 | ASRが出す `[音楽]`・`(拍手)`・`♪` などの字幕の表記は発話ではないため、認識結果から取り除き、表記だけの発話は保存しません。保存済みの版や取り込んだ文字起こしに残る表記も、知識抽出には渡しません。 |
| ASR補助 | `KI_VAD_MODEL` にSileroのTorchScript、`KI_ALIGNMENT_MODEL` にQwen3 Forced Alignerのモデルを指定。話者分離は `KI_DIARIZATION_MODEL` にローカル構成。各アダプタのPython依存を用意します。 |
| 動画・OCR | `KI_TEMPORAL_MODEL` にTimeLens2等の動画モデル、`KI_VISION_MODEL` に画像確認用のQwen3-VL等。`KI_OCR_MODEL` はPaddleOCRの `detection/` と `recognition/` を含むローカルディレクトリ。PaddleOCR 3.8以降の既定は PP-OCRv6（`PP-OCRv6_medium_det` と `PP-OCRv6_medium_rec`）で、別のモデルを置くと名前の不一致で読み込めません。`KI_VISUAL_EMBEDDING_MODEL`・`KI_VISUAL_RERANKER_MODEL` はQwen3-VL公式実装を `PYTHONPATH` に入れます。 |
| 外部LLMでの補正 | `KI_LLM_URL` と `KI_CORRECTION_MODEL` を両方設定し、対象プロジェクトで `transcript` の送信を許可します。伏字処理後の発話、プロジェクトの説明、承認済みの用語と読み・別名を送ります。上記の画面の記録やレクチャーの注釈は外部補正には渡しません。自動補正では今回の認識結果が採用中の場合だけ送信します。`KI_TRANSCRIPT_CORRECTION=0` で停止します。 |
| 知識抽出 | `KI_LLM_URL` と `KI_LLM_MODEL` はOpenAI互換のテキスト生成。`KI_KNOWLEDGE_MODEL` はTransformersのローカル生成。MacでMLX版を使う場合は別のPythonに `mlx-vlm==0.8.4` を導入し、`KI_MLX_PYTHON` と `KI_KNOWLEDGE_RUNTIME=mlx` を設定します。 |
| レクチャー | 文字起こしの話題の変わり目や複数の画面を引用した既存 KT をもとに、発話・画像を時間順にまとめます。端末内の MLX 画像言語モデルには各ポイントの代表画像を最大4枚と該当する発話を渡します。それ以外の注釈モデルには発話だけを渡し、外部 API の場合はプロジェクトの送信権限を確認します。 |
| 時系列用の画像 | 冒頭と検出した画面変化を原本時刻で WebP にします。スクロールや入力後も対象です。下記の KT 用の枚数制限は適用されません。変化の検出には間引いた映像を使うため、瞬間的な表示や小さな変化は検出されないことがあります。 |
| KT 用の代表画像 | 実写は0.5秒ごとの96×54の差分から、カット・部分変化・緩やかな変化と、20秒以上空いたときの補完で場面画像を選びます。画面録画は画面の状態ごとに1枚です。上限は1分あたり `KI_KEYFRAME_PER_MINUTE`（既定4）枚で、最少20枚、最多 `KI_KEYFRAME_MAX`（既定240）枚です。Balanced以上ではOCRで、High Accuracyでは `KI_VISION_MODEL` でも場面画像を読みます。 |
| 画像付きの知識抽出 | `KI_LLM_VISION=1` で、`KI_LLM_URL` と `KI_LLM_MODEL` の画像入力対応モデルに場面画像を添えます。外部の接続先には、プロジェクトで `frame`（実写の静止画）または `screen-image`（画面録画の画像）の許可が要ります。送る直前に、秘密情報をOCRで照合します（画面録画は塗り直します）。実写は、素材の話者に結び付いた参加者全員の同意があるときだけ送ります。話者を参加者に結び付けていない素材は確かめる相手がいないので送ります。人が映る素材では、先に話者を参加者に結び付けてください。同意か `frame` の許可がないときは、ローカルVLMによる場面の説明も外部へ渡しません。送った枚数は監査記録に残ります。画像だけを根拠にした記述は出典「映像」になり、数値と否定は画像のOCRと照合します。OCRがなければ「推定」です。 |
| LLMの接続 | 鍵は `KI_LLM_KEY`（未指定なら `KI_PROVIDER_KEY`）。接続先が `https://api.openai.com` のときに限り `OPENAI_API_KEY`（または `OPEN_AI_API_KEY`）も使います。`KI_LLM_TEMPERATURE` は数値（既定0）か `none`。推論モデルが temperature を400で拒んだときは、指定なしで1回だけ送り直します。 |
| 意味検索 | `KI_EMBEDDING_MODEL` にRuri、`KI_RERANKER_MODEL` に対応するCrossEncoderを指定。順位付けの候補は、語句検索の一致（最大30件）と新しい資料の承認済み知識を合わせた最大80件です。語句が一致しない古い知識は候補に入りません。全件を対象にするには埋め込みの永続化とベクトル索引が必要です（未実装）。 |
| 処理条件 | `KI_MODEL_DEVICE` は `cpu`、`mps`、`cuda` の明示指定。`KI_FFMPEG`、`KI_FFPROBE`、`KI_CHROMIUM` は実行ファイルの指定。 |

Qwen3 Forced Alignerを追加する場合は同じPythonに `uv pip install --python .ki/temporal-venv/bin/python --constraint models/requirements-macos-arm64.lock qwen-asr==0.0.6` で依存を入れます。`models/download.py align` が表示したパスを `KI_ALIGNMENT_MODEL` に設定すると、高精度モードまたは語句時刻照合で使えます。

運用の環境変数と方針は[運用](operations.md)、テストと検証は[開発](development.md)を参照してください。
