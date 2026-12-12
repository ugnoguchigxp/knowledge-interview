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

## 起動

起動時は、同じフォルダーと環境変数を使い、利用者が2つのターミナルで `pnpm start` と `pnpm worker` をそれぞれ実行します。既定の待受は [127.0.0.1:4318](http://127.0.0.1:4318) です。永続データは `.ki` に保存します。

`pnpm start:all` で両方をまとめて起動できます。詳しくは [運用](docs/operations.md)。

## 主な機能

- **知識のレビューと資料出力。** 動画・音声を取り込むと、文字起こしと根拠の画像・クリップを作ります。記述を修正して承認し、HTML、Markdown、PDF、DOCX、Knowledge Packageなどで出力します。承認済みの知識は横断検索できます。詳しくは [知識のレビューと資料出力](docs/guide-knowledge.md)。
- **会議の参加者と学習データ。** 会議の録画や文字起こしから、参加者ごとの発言を集めます。人物単位の考察と、同意済みの人物だけを対象にした学習データ（JSONL）を作れます。詳しくは [会議の参加者と学習データ](docs/guide-people.md)。
- **画面操作の習得。** 画面共有の録画から操作手順をシナリオとして取り出し、検証したうえでPlaywright Testのプロジェクトとして出力します。広告や生成AIの回答のように出力が安定しない画面には使えません。詳しくは [画面操作の習得](docs/guide-screen.md)。
- **解説動画。** 承認済みの知識から、非熟練者向けの解説動画を作ります。構成を版で管理し、公開用は承認などの条件を満たすときだけ描画します。詳しくは [解説動画](docs/guide-presentation.md)。

## CLI

APIを起動せずに、Webと同じデータと処理を使えます。`new` と `import` の出力に含まれるIDを後続コマンドに指定します。

~~~sh
pnpm ki new "設備保全"
pnpm ki import PROJECT_ID interview.mp4 --consent --mode Fast
pnpm ki work
pnpm ki export ASSET_ID zip review.zip --audience review
pnpm ki search "点灯"
~~~

`ki work` は待機中のジョブを1件実行します。全コマンドと画面操作・解説動画のコマンドは各ガイドを参照してください。

## ドキュメント

| 文書 | 内容 |
| --- | --- |
| [知識のレビューと資料出力](docs/guide-knowledge.md) | 取り込み、解析、知識レビュー、資料出力、横断検索、CLIの詳細 |
| [会議の参加者と学習データ](docs/guide-people.md) | 話者の対応付け、人物単位の考察、学習データの出力 |
| [画面操作の習得](docs/guide-screen.md) | 録画からのシナリオ作成、URLの記録、秘密情報、Playwright Testの出力 |
| [解説動画](docs/guide-presentation.md) | 構成の作成・承認、描画、検査、設定 |
| [オプションのモデル](docs/models.md) | 区間推定・埋め込み・OCRなどの追加モデル |
| [運用](docs/operations.md) | 一括起動、Docker、Linuxへの導入、環境変数、バックアップ |
| [開発](docs/development.md) | lint・整形、テスト、カバレッジ、CI、回帰試験の期待値の更新 |
| [設計とAPI](docs/architecture.md) | 構成、時刻と静止画、版とジョブ、API |
| [開発計画](docs/plan.md) | 当初の開発計画（MVPの範囲、技術スタック、評価） |
| [受け入れ記録](docs/acceptance.md) | 検証環境、素材、結果 |
| [ライセンス台帳](docs/licenses.md) | 依存物、モデル、素材のライセンス |
| [画面操作の習得 実装計画](docs/screen-operation-plan.md) | 画面操作の設計と実装の進め方 |
| [画面操作の習得 API](docs/screen-operation-api.md) | 画面操作のAPI |
| [解説動画 実装計画](docs/video-presentation-plan.md) | 解説動画の設計と実装の進め方 |
| [解説動画 API](docs/video-presentation-api.md) | 解説動画のAPI |
| [HyperFrames 導入検証](docs/research/hyperframes.md) | 解説動画の描画ライブラリの検証 |
