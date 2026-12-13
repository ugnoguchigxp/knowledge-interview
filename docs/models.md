# オプションのモデル

任意のモデル、運用時の環境変数、検証コマンドをまとめます。運用の手順は [運用](operations.md) を参照してください。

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

Python推論は取得済みの公開重みをオフラインで使います。PyTorch / torchvisionのロックはmacOS arm64用です。AMD GPUへの導入はROCm配布元のPyTorchを選び、追加のPython依存を `models/requirements.txt` に合わせて検証してください。TimeLens2のMac試験では約5 GBのストレージと、約6.6 GBの最大常駐メモリを使いました。TimeLens2とQwen3-VLの実測は[受け入れ記録](acceptance.md)にあります。

| 用途 | 設定 |
| --- | --- |
| ASR | `KI_WHISPER_BIN` と `KI_WHISPER_MODEL` で置き換え。既存OpenAI互換の文字起こしは `KI_ASR_URL`（例 `http://127.0.0.1:44521/v1`）、`KI_ASR_MODEL`。部分再認識の別Whisper重みは `KI_WHISPER_SECOND_MODEL`。 |
| 非音声表記 | ASRが出す `[音楽]`・`(拍手)`・`♪` などの字幕の表記は発話ではないため、認識結果から取り除き、表記だけの発話は保存しません。保存済みの版や取り込んだ文字起こしに残る表記も、知識抽出には渡しません。 |
| ASR補助 | `KI_VAD_MODEL` にSileroのTorchScript、`KI_ALIGNMENT_MODEL` にQwen3 Forced Alignerのモデルを指定。話者分離は `KI_DIARIZATION_MODEL` にローカル構成。各アダプタのPython依存を用意します。 |
| 動画・OCR | `KI_TEMPORAL_MODEL` にTimeLens2等の動画モデル、`KI_VISION_MODEL` に画像確認用のQwen3-VL等。`KI_OCR_MODEL` はPaddleOCRの `detection/` と `recognition/` を含むローカルディレクトリ。PaddleOCR 3.8以降の既定は PP-OCRv6（`PP-OCRv6_medium_det` と `PP-OCRv6_medium_rec`）で、別のモデルを置くと名前の不一致で読み込めません。`KI_VISUAL_EMBEDDING_MODEL`・`KI_VISUAL_RERANKER_MODEL` はQwen3-VL公式実装を `PYTHONPATH` に入れます。 |
| 文字起こしの補正 | `KI_LLM_URL` と `KI_CORRECTION_MODEL` を指定すると、音声認識の直後に、全文の文脈とプロジェクトの説明・承認済み用語を手がかりにLLMが誤変換を直し、「LLM補正」の版を作ります（`KI_TRANSCRIPT_CORRECTION=0` で止めます）。発話・説明・用語は伏字を通してから送ります。数値やその隣（単位）の変更、否定・非音声表記の増減、反対の意味の語への置き換え（開/閉、高/低、以上/以下など）、1か所10文字を超える差し込み、大きすぎる書き換え、1000文字を超える発話の修正は採りません。今回の音声認識の版が採用中のときだけ補正して採用し、人が採用した版があれば補正を省きます。同じ置き換えが2回以上あれば未承認の用語候補（誤認識を別名）に加えます。直した発話の語句時刻は外します。プロジェクトで `transcript` の外部送信の許可が必要です。 |
| 知識抽出 | `KI_LLM_URL` と `KI_LLM_MODEL` はOpenAI互換のテキスト生成。`KI_KNOWLEDGE_MODEL` はTransformersのローカル生成。MacでMLX版を使う場合は別のPythonに `mlx-vlm==0.8.4` を導入し、`KI_MLX_PYTHON` と `KI_KNOWLEDGE_RUNTIME=mlx` を設定します。 |
| 場面画像 | 実写は0.5秒ごとの96×54の差分から、カット・部分変化・緩やかな変化と、20秒以上空いたときの補完で場面画像を選びます。画面録画は画面の状態ごとに1枚です。上限は1分あたり `KI_KEYFRAME_PER_MINUTE`（既定4）枚で、最少20枚、最多 `KI_KEYFRAME_MAX`（既定240）枚です。Balanced以上ではOCRで、High Accuracyでは `KI_VISION_MODEL` でも場面画像を読みます。 |
| 画像付きの知識抽出 | `KI_LLM_VISION=1` で、`KI_LLM_URL` と `KI_LLM_MODEL` の画像入力対応モデルに場面画像を添えます。外部の接続先には、プロジェクトで `frame`（実写の静止画）または `screen-image`（画面録画の画像）の許可が要ります。送る直前に、秘密情報をOCRで照合します（画面録画は塗り直します）。実写は、素材の話者に結び付いた参加者全員の同意があるときだけ送ります。話者を参加者に結び付けていない素材は確かめる相手がいないので送ります。人が映る素材では、先に話者を参加者に結び付けてください。同意か `frame` の許可がないときは、ローカルVLMによる場面の説明も外部へ渡しません。送った枚数は監査記録に残ります。画像だけを根拠にした記述は出典「映像」になり、数値と否定は画像のOCRと照合します。OCRがなければ「推定」です。 |
| LLMの接続 | 鍵は `KI_LLM_KEY`（未指定なら `KI_PROVIDER_KEY`）。接続先が `https://api.openai.com` のときに限り `OPENAI_API_KEY`（または `OPEN_AI_API_KEY`）も使います。`KI_LLM_TEMPERATURE` は数値（既定0）か `none`。推論モデルが temperature を400で拒んだときは、指定なしで1回だけ送り直します。 |
| 意味検索 | `KI_EMBEDDING_MODEL` にRuri、`KI_RERANKER_MODEL` に対応するCrossEncoderを指定。順位付けの候補は、語句検索の一致（最大30件）と新しい資料の承認済み知識を合わせた最大80件です。語句が一致しない古い知識は候補に入りません。全件を対象にするには埋め込みの永続化とベクトル索引が必要です（未実装）。 |
| 処理条件 | `KI_MODEL_DEVICE` は `cpu`、`mps`、`cuda` の明示指定。`KI_FFMPEG`、`KI_FFPROBE`、`KI_CHROMIUM` は実行ファイルの指定。 |

Qwen3 Forced Alignerを追加する場合は同じPythonに `uv pip install --python .ki/temporal-venv/bin/python --constraint models/requirements-macos-arm64.lock qwen-asr==0.0.6` で依存を入れます。`models/download.py align` が表示したパスを `KI_ALIGNMENT_MODEL` に設定すると、高精度モードまたは語句時刻照合で使えます。

運用の環境変数と方針は[運用](operations.md)、テストと検証は[開発](development.md)を参照してください。
