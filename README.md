# Knowledge Interview

日本語の動画や録音から、熟練者の作業手順や判断基準を資料にまとめるローカルアプリです。**何を見て、どう判断したのか**を、本人の発言やその場面の画像と一緒に残せます。

[手順書の例](docs/screenshots/sample/report.md) · [主な機能](#主な機能) · [導入](#導入) · [CLI](#cli) · [画面デザイン案](#画面デザイン案)

[![ポンプ点検の動画と文字起こし。圧力計を指す場面で、針の位置についての発言が強調されている](docs/screenshots/transcript.png)](docs/screenshots/transcript.png)

現行アプリの画面です。架空のポンプ点検を生成画像と合成音声で再現し、文字起こしは手作業で修正しました。[サンプルの作成方法](docs/screenshots/README.md)

## ポンプ点検を手順書にする

1. **発言から場面を探す。** 「針が緑の帯に入っているかを見ます」の時刻（00:06）を選ぶと、担当者が圧力計を指す場面に戻れます。どの処理モードでも、静止画の候補と抽出理由を確認できます。
2. **判断基準を確認する。** 続く「目盛りは正面から読みます」と合わせて、「圧力計を正面から見て、針が緑の帯に入っているかを確認する」とまとめます。「知識レビュー」で2つの発言と7秒地点の画像を添え、レビュー担当者が原本と照合して承認します。
3. **手順書を書き出す。** 「資料出力」で「公開用（承認済み）」と「作業手順書」を選ぶと、承認した版だけが資料に入ります。下書きを共有したいときは「レビュー用」を選びます。

<p align="center">
  <a href="docs/screenshots/review.png"><img src="docs/screenshots/review.png" width="420" alt="知識レビューで「圧力計の読み取り」の根拠となる発言2件と静止画を照合する画面"></a>
  <a href="docs/screenshots/documents.png"><img src="docs/screenshots/documents.png" width="420" alt="資料出力で承認済みの知識1件を作業手順書としてZIPに出力する画面"></a>
</p>

[この例で書き出した作業手順書を読む](docs/screenshots/sample/report.md)

**Knowledge Package（ZIP）** には、HTML、Markdown、JSON、文字起こし、根拠画像（WebP）が入ります。展開して `index.html` を開くとオフラインで読めます。印刷には **PDF**、追記や編集には **Word（DOCX）** も選べます。どの形式にも素材IDと時刻を記載し、原本や動画・音声のクリップは含めません。

## 主な機能

### [手順や判断基準を記録して検索する](docs/guide-knowledge.md)

記述ごとに発言、画像、動画・音声クリップを関連付けます。承認済みの知識はプロジェクトを横断して検索でき、検索結果から元の場面に戻れます。

### [会議を参加者ごとに振り返る](docs/guide-people.md)

Teamsの録画や文字起こしから、複数の会議にわたる発言を人物ごとに整理します。学習用のJSONLには、学習利用に同意した人の発言だけを収めます。

### [画面操作をテストにする](docs/guide-screen.md)

画面録画から操作手順を取り出し、許可した検証環境で確かめてPlaywright Testのプロジェクトに書き出します。広告や生成AIの回答など、毎回変わる表示の確認には使えません。

### [新人向けの解説動画を作る](docs/guide-presentation.md)

承認済みの知識から場面を組み、字幕やナレーションを付けます。構成の承認や顔・声の公開同意などの条件を満たすと、公開用のMP4を作れます。

## 導入

[Bun 1.4.4](https://bun.com/docs/installation)、FFmpeg、FFprobe、CMake、C/C++コンパイラを用意します。以下の手順はmacOS（arm64）で検証しています。

~~~sh
bun install --frozen-lockfile
bun run setup:whisper
~~~

`bun run setup:whisper` はwhisper.cpp v1.9.6をビルドし、多言語モデルのsmall q5_1を取得・検証します。保存先は `.ki/models` です。標準構成ではセットアップ後、オフラインで文字起こしができます。

既存のpnpm環境を切り替える場合は、アプリを停止し、`node_modules` と `web/node_modules` をプロジェクトの外に退避してから `bun install --frozen-lockfile` を実行します。`.ki` のデータと導入済みのWhisperはそのまま使えます。

PDFを出力するには、ChromeまたはPlaywrightのChromiumと日本語フォントが必要です。Linuxでは `bun run playwright install chromium` でChromiumを導入できます。

### 起動

プロジェクトのルートで次のコマンドを実行すると、Web画面をビルドし、APIとワーカーをまとめて起動します。BunがTypeScriptを直接実行します。

~~~sh
bun run dev
~~~

[http://127.0.0.1:4318](http://127.0.0.1:4318) を開き、「新規プロジェクト」から始めます。利用の同意を得た動画や音声を取り込むと解析が始まります。データの保存先は既定で `.ki` です。

Web画面をビルド済みなら `bun run start:all` ですぐに起動できます。APIとワーカーを別々に起動する場合は、同じフォルダーと環境変数を使い、2つのターミナルで `bun run start` と `bun run worker` を実行します。Dockerやバックアップについては[運用ガイド](docs/operations.md)を参照してください。

## CLI

APIを起動せずに、Web画面と同じデータを扱えます。CLIはインストール後、ビルドせずに使えます。`PROJECT_ID` は `new` が返す `id`、`ASSET_ID` は `import` が返す `assetId` に置き換えます。`--consent` は素材の利用に同意を得た場合に指定します。

~~~sh
bun run ki new "設備保全"
bun run ki import PROJECT_ID interview.mp4 --consent --mode Fast
bun run ki work
bun run ki export ASSET_ID zip review.zip --audience review
~~~

`bun run ki work` は待機中のジョブを1件処理します。上の例ではレビュー用のZIPを作ります。知識を承認した後は、`bun run ki search "圧力計"` で検索できます。

## 画面デザイン案

次の3画面は画像生成で作成した**未実装のデザイン案**です。各画像を選ぶと拡大できます。

<p align="center">
  <a href="docs/ui-concepts/screens/timeline.png"><img src="docs/screenshots/concept-timeline.jpg" width="278" alt="動画編集の案。映像、音声、字幕をタイムラインで編集"></a>
  <a href="docs/ui-concepts/screens/capture.png"><img src="docs/screenshots/concept-capture.jpg" width="278" alt="スクリーンショット専用画面の案。撮影範囲とタイマーを指定"></a>
  <a href="docs/ui-concepts/screens/context.png"><img src="docs/screenshots/concept-context.jpg" width="278" alt="Context抽出の案。発言と画像から判断基準を整理し、未確認の理由を追加質問にする"></a>
</p>

- **動画編集**では、映像・音声・字幕をタイムラインで編集し、カット後も原本の時刻をたどれるようにします。
- **スクリーンショット撮影**では、範囲とタイマーを指定し、伏せたい情報を保存前に確認します。
- **Context抽出**では、発言と画像から判断基準を整理し、理由が分からない点を本人への追加質問にします。

[全22画面の設計と操作の流れ](docs/ui-concepts/README.md)を7つの作業領域に分けて紹介しています。手元で [`docs/ui-concepts/index.html`](docs/ui-concepts/index.html) をブラウザで開くと、画面間の移動を試せます。

## ドキュメント

標準構成はTypeScript、React、Fastify、SQLite、FFmpeg、whisper.cppです。

- [運用](docs/operations.md) · [追加モデルと設定](docs/models.md) · [ライセンス台帳](docs/licenses.md)
- [開発とテスト](docs/development.md) · [設計とAPI](docs/architecture.md) · [開発計画](docs/plan.md) · [受け入れ記録](docs/acceptance.md)
- [画面操作の実装計画](docs/screen-operation-plan.md) · [画面操作のAPI](docs/screen-operation-api.md)
- [場面画像とマルチモーダル知識抽出の実装計画](docs/keyframe-vision-plan.md)
- [解説動画の実装計画](docs/video-presentation-plan.md) · [解説動画のAPI](docs/video-presentation-api.md) · [HyperFramesの導入検証](docs/research/hyperframes.md)

## ライセンス

[MIT License](LICENSE)。依存ライブラリとモデルのライセンスは[ライセンス台帳](docs/licenses.md)を参照してください。モデルの重みや評価用の素材はこのライセンスの対象外です。
