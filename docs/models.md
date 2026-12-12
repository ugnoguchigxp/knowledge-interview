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
| ASR補助 | `KI_VAD_MODEL` にSileroのTorchScript、`KI_ALIGNMENT_MODEL` にQwen3 Forced Alignerのモデルを指定。話者分離は `KI_DIARIZATION_MODEL` にローカル構成。各アダプタのPython依存を用意します。 |
| 動画・OCR | `KI_TEMPORAL_MODEL` にTimeLens2等の動画モデル、`KI_VISION_MODEL` に画像確認用のQwen3-VL等。`KI_OCR_MODEL` はPaddleOCRの `detection/` と `recognition/` を含むローカルディレクトリ。`KI_VISUAL_EMBEDDING_MODEL`・`KI_VISUAL_RERANKER_MODEL` はQwen3-VL公式実装を `PYTHONPATH` に入れます。 |
| 知識抽出 | `KI_LLM_URL` と `KI_LLM_MODEL` はOpenAI互換のテキスト生成。`KI_KNOWLEDGE_MODEL` はTransformersのローカル生成。MacでMLX版を使う場合は別のPythonに `mlx-vlm==0.8.4` を導入し、`KI_MLX_PYTHON` と `KI_KNOWLEDGE_RUNTIME=mlx` を設定します。 |
| 意味検索 | `KI_EMBEDDING_MODEL` にRuri、`KI_RERANKER_MODEL` に対応するCrossEncoderを指定。 |
| 処理条件 | `KI_MODEL_DEVICE` は `cpu`、`mps`、`cuda` の明示指定。`KI_FFMPEG`、`KI_FFPROBE`、`KI_CHROMIUM` は実行ファイルの指定。 |

Qwen3 Forced Alignerを追加する場合は同じPythonに `uv pip install --python .ki/temporal-venv/bin/python --constraint models/requirements-macos-arm64.lock qwen-asr==0.0.6` で依存を入れます。`models/download.py align` が表示したパスを `KI_ALIGNMENT_MODEL` に設定すると、高精度モードまたは語句時刻照合で使えます。

運用の環境変数と方針は[運用](operations.md)、テストと検証は[開発](development.md)を参照してください。
