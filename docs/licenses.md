# ライセンス台帳

Knowledge Interview 本体のソースコードは [MIT License](../LICENSE) です。以下の依存物・モデルはそれぞれのライセンスに従います。

利用した配布元と、配布物に同梱するかどうかを記録します。依存ライブラリの解決結果と版は `bun.lock`、macOS向けPythonの解決結果は `models/requirements-macos-arm64.lock` にあります。

## アプリと推論ランタイム

| 対象 | ライセンスと扱い |
| --- | --- |
| Bun | 依存管理、アプリの実行、テストに使い、Dockerイメージにも含めます。再配布時はJavaScriptCoreを含む同梱ライブラリごとの条件を[Bunのライセンス一覧](https://github.com/oven-sh/bun/blob/main/LICENSE.md)で確認します。 |
| Node.js、TypeScript、React、Vite | Node.jsはMITを中心とする構成、TypeScriptはApache-2.0、React・ViteはMIT。成果物を配布する場合は配布元のNOTICEや同梱依存を確認します。[Node.js](https://github.com/nodejs/node/blob/main/LICENSE) [TypeScript](https://github.com/microsoft/TypeScript/blob/main/LICENSE.txt) [React](https://github.com/facebook/react/blob/main/LICENSE) [Vite](https://github.com/vitejs/vite/blob/main/LICENSE) |
| Fastify、multipart、static、TypeBox | インストール済みパッケージの宣言はMIT。版はロックファイルに記録します。[Fastify](https://github.com/fastify/fastify/blob/main/LICENSE) [TypeBox](https://github.com/sinclairzx81/typebox) |
| better-sqlite3、SQLite | better-sqlite3はMIT、SQLite本体はパブリックドメインとして公開されています。[better-sqlite3](https://github.com/WiseLibs/better-sqlite3) [SQLite](https://www.sqlite.org/copyright.html) |
| WaveSurfer、Tiptap、docx、Archiver | MIT。TiptapはオープンソースのEditorのみを使用します。[WaveSurfer](https://github.com/katspaugh/wavesurfer.js) [Tiptap](https://github.com/ueberdosis/tiptap) [docx](https://github.com/dolanmiu/docx) [Archiver](https://github.com/archiverjs/node-archiver) |
| sharp、libvips | 出力時の画像の変換に使います。sharpはApache-2.0、同梱のlibvipsはLGPL-3.0-or-later。[sharp](https://github.com/lovell/sharp/blob/main/LICENSE) [libvips](https://github.com/libvips/libvips/blob/master/LICENSE) |
| FFmpeg、FFprobe | OSに導入した実行ファイルを利用します。検証したHomebrewビルドはlibx264を有効にしていました。別途配布する場合は各ビルドでLGPL/GPLの構成、外部ライブラリとコーデックを確認します。[FFmpegのライセンス情報](https://ffmpeg.org/legal.html) |
| Playwright、Chrome / Chromium、フォント | PlaywrightはApache-2.0。ブラウザは利用者の環境にあるものを起動します。ソースにフォントは同梱せず、OSの日本語フォントで表示します。生成PDFの配布時は、使用したフォントの埋め込み条件を確認します。[Playwright](https://github.com/microsoft/playwright/blob/main/LICENSE) [Chromium](https://chromium.googlesource.com/chromium/src/+/main/LICENSE) |
| HyperFrames（`@hyperframes/producer` ほか） | v0.10.36。Apache-2.0（配布物の `LICENSE`）。解説動画の描画に使います。CLI・Studio・クラウド描画は使いません。依存の puppeteer 25 は Apache-2.0、hono・linkedom・postcss は MIT。ブラウザは Playwright の chrome-headless-shell を使い、puppeteer によるブラウザの自動取得は行いません。GSAP は使いません。[HyperFrames](https://github.com/heygen-com/hyperframes) [検証記録](research/hyperframes.md) |
| 解説動画の音声・フォント | 合成音声は、Providerごとに生成した音声の配布条件を確認してから公開用に使います。macOSの `say` は試験・開発用です。日本語フォントはOSのもの（または `KI_RENDER_FONT`）を描画時に使い、動画には画像として焼き込みます。フォントファイルを配布物に同梱しません。 |
| whisper.cpp | v1.9.6。MIT。セットアップで公開ソースからCPU用をビルドします。[whisper.cpp](https://github.com/ggml-org/whisper.cpp/blob/v1.9.6/LICENSE) |
| PyTorch、Transformers、MLX-VLM | PyTorchはBSD-3-Clause系、TransformersはApache-2.0。MLX-VLMは配布元のライセンスに従います。任意のモデル実行環境として別に導入します。[PyTorch](https://github.com/pytorch/pytorch/blob/main/LICENSE) [Transformers](https://github.com/huggingface/transformers/blob/main/LICENSE) [MLX-VLM](https://github.com/Neywa-Labs/mlx-vlm) |

## モデルと評価素材

| 成果物 | 版、ライセンスと扱い |
| --- | --- |
| Whisper small多言語、GGML q5_1 | 元のWhisperの重みはMITとして公開。ggml変換物は `scripts/setup-whisper.sh` に取得元とSHA-256を記録し、利用時に取得します。[Whisper](https://github.com/openai/whisper/blob/main/LICENSE) [ggml配布元](https://huggingface.co/ggerganov/whisper.cpp) |
| TimeLens2-2B | Apache-2.0、revision `10a779b6ef6fc8ad41367db2d1eb6779ca84995a`。公開モデルから取得してローカルで推論します。[TimeLens2-2B](https://huggingface.co/MCG-NJU/TimeLens2-2B) |
| Qwen3-VL-4B-Instruct / MLX 4-bit | 基本モデルはApache-2.0。Mac比較はMLX量子化物のrevision `2fd8dacbdb8f1e54b8c005f081ec5bf79c56376b` を使用。[Qwenのモデルカード](https://huggingface.co/Qwen/Qwen3-VL-4B-Instruct) [MLX量子化物](https://huggingface.co/mlx-community/Qwen3-VL-4B-Instruct-4bit) |
| Ruri v3 | 310m埋め込みはApache-2.0、revision `18b60fb8c2b9df296fb4212bb7d23ef94e579cd3`。[Ruri v3](https://huggingface.co/cl-nagoya/ruri-v3-310m) |
| LARM 日本語追加学習版 ja-t3-160 | 提供された `models/ASR-Mac.zip` にアダプター、設定、実行スクリプトを同梱。ZIP内の `licenses/LARM-MIT.txt`、`licenses/Qwen3-ASR-Apache-2.0.txt`、`provenance.json` を参照。基盤重みはセットアップ時に取得します。 |
| Qwen3-ASR、Forced Aligner、Qwen3-VLの検索モデル | それぞれの公式配布元から利用環境に導入します。[Qwen3-ASR](https://github.com/QwenLM/Qwen3-ASR) [Forced Aligner](https://huggingface.co/Qwen/Qwen3-ForcedAligner-0.6B) [画像検索モデル](https://github.com/QwenLM/Qwen3-VL-Embedding) |
| VAD、OCR、話者分離 | Silero・PaddleOCR・pyannoteのコードと、個々のモデルの配布条件を分けて確認します。特に話者分離モデルは利用する版と重みのアクセス条件を記録します。[Silero VAD](https://github.com/snakers4/silero-vad) [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR) [pyannote](https://github.com/pyannote/pyannote-audio) |
| 合成評価素材 | `test/fixtures.ts` の台本とFFmpegの図形で生成します。Kyokoの音声はmacOS上で試験時に生成し、生成音声や実写をリポジトリに置きません。実写を追加する場合は利用範囲と同意を素材ごとに記録します。 |
