# HyperFrames 導入検証（V0）

2026年12月12日。`docs/video-presentation-plan.md` のV0として、解説動画の描画に HyperFrames を使えるかを、ソースの確認と実際の描画で検証した。

## 対象

| 項目 | 内容 |
| --- | --- |
| リポジトリ | [heygen-com/hyperframes](https://github.com/heygen-com/hyperframes) |
| 版 | `v0.10.36`（タグ `e10d4a3f0c79324c1d8a193bce9e3f42e17c9394`、2026-12-11） |
| 導入 | `pnpm add @hyperframes/producer@0.10.36 --save-exact`（依存として core、engine、lint、parsers、share、studio-server の同じ版と puppeteer 25.13 が入る） |
| 実行環境 | macOS arm64、Node.js 24.22.1、pnpm 10.24.0、Homebrew の FFmpeg、Playwright の `chromium_headless_shell-1255` |

## 結果

| 確認項目 | 結果 | 根拠 |
| --- | --- | --- |
| ライセンス | 配布物に Apache-2.0 の `LICENSE` が含まれる（npm の `package.json` には `license` 欄がない） | `node_modules/@hyperframes/producer/LICENSE` |
| Node 24 / pnpm 10 | 動作した。pnpm 10 は依存のビルドスクリプトを実行しないため、puppeteer のブラウザ自動取得は起きない | 導入ログ |
| ブラウザ | `PRODUCER_HEADLESS_SHELL_PATH` に Playwright の chrome-headless-shell を指定して描画できた。macOS ではスクリーンショット方式（`captureMode: screenshot`）になる | 描画ログ `capture_strategy` |
| API | `createRenderJob(config)` と `executeRenderJob(job, projectDir, outputPath, onProgress, abortSignal)`。`RenderConfig` に `fps`（整数または `{num, den}`）、`quality`、`format`、`range: {startSeconds, endSeconds}`、`workers`、`logger`、`producerConfig` などがある | `dist/services/renderOrchestrator.d.ts`、`@hyperframes/core/dist/fps.d.ts` |
| 描画 | 1920×1080・30 fps・3秒（動画1本、CSSアニメーション、文字）のMP4を約5.3秒で描画。maxRSS 約330MB（Nodeプロセス）。自動で3ワーカーに分割した | 描画ログ、`process.resourceUsage()` |
| 範囲描画とシーク順序 | `png-sequence` を範囲 1.5〜1.6秒で描画したフレーム（45〜47）は、全体描画の同じフレーム（`frame_000046〜48.png`、1始まり）とバイト単位で一致した | MD5の比較 |
| アニメーション | CSS の `@keyframes` は描画フレームの時刻どおりの位置になった（1.5秒で中間位置）。`<video>` は FFmpeg で事前抽出したフレームに差し替えられ、タイムコードが一致した | 描画結果の目視 |
| 後始末 | 描画後に chrome-headless-shell のプロセスは残らず、プロジェクトディレクトリにも作業ファイルは残らなかった | `pgrep`、`ls` |
| フォントと通信 | **要対策**。`@font-face` で宣言していないファミリーは、コンパイル時に Google Fonts から取得しようとする。汎用ファミリー（`sans-serif`）だけを指定すると Inter に置き換えて取得した。ローカルのフォントファイル（TTC可）を `@font-face` で宣言すれば、外部への通信は起きなかった | `@hyperframes/core/dist/fonts/deterministicFonts.js`（`injectDeterministicFontFaces`、`systemPrimaryReplacement`）、描画ログ `font_resolution` |
| テレメトリ | CLI は PostHog に送信する（`DO_NOT_TRACK` で無効化できる）。producer に送信処理は見当たらない。ランタイムの解析イベントは `postMessage` だけ | `packages/cli/src/telemetry/policy.ts`、`packages/core/src/runtime/analytics.ts` |

## 判断

採用する。決定的な描画（フレーム番号から時刻を決め、シーク順序によらず同じフレームを得る）、動画フレームの事前抽出、エンコードを再利用できる。

設計に反映すること:

1. 構成のHTMLでは、日本語フォントを必ずローカルファイルの `@font-face` で宣言し、すべての文字にそのファミリーを使う。生成したHTMLに `http(s)://` の参照がないことを試験で保証する。
2. ブラウザは `KI_RENDER_BROWSER`、未指定なら Playwright の chrome-headless-shell を使う。HyperFrames の CLI（`hyperframes browser ensure`）は、テレメトリがあるため使わない。
3. 音声はHyperFramesでミックスせず、FFmpegで行う（ダッキング、ラウドネス、同意のない声の置き換えを制御するため）。映像は無音で描画する。
4. 静止画の取得は `png-sequence` の範囲描画を使う。
5. HyperFrames は 0.x 系で `FrameAdapter` などが実験的なため、版を固定し、依存を `src/presentation/render.ts` に閉じ込める。
