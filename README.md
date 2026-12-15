# Knowledge Interview

熟練者が教えたいことを、実演や会話から動画や教材にまとめるローカルアプリです。接客で声をかけるタイミング、風景画の色の選び方、設備の点検など、**題材を一行書くだけで始められます。**

- メモから始めるときは「教えるポイント」に発言や判断の理由、本人への質問を分けて残します。[知識レビューの手順](docs/guide-knowledge.md)
- 動画を短くしたいときは「動画編集」で場面を分割し、順番、字幕、消音を設定してMP4を書き出します。[動画編集の手順](docs/guide-video-editing.md)
- 「教材」から、確認した内容を資料や[解説動画](docs/guide-presentation.md)にまとめられます。

[手順書の例](docs/screenshots/sample/report.md) · [主な機能](#主な機能) · [導入](#導入) · [CLI](#cli) · [画面デザイン案](#画面デザイン案)

[![ポンプ点検の動画と文字起こし。圧力計を指す場面で、針の位置についての発言が強調されている](docs/screenshots/transcript.png)](docs/screenshots/transcript.png)

現行アプリの画面です。架空のポンプ点検を生成画像と合成音声で再現し、文字起こしは手作業で修正しました。[サンプルの作成方法](docs/screenshots/README.md)

## 活用例　ポンプ点検を手順書にする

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

動画を開くと「レクチャー」で、教える内容ごとに複数の発話・画面と AI の注釈を確認できます。「合っている」または「修正して保存」で次の未確認ポイントへ進みます。[自動注釈と原本の見方](docs/guide-screen.md)に設定と再抽出の手順があります。

画面録画の「KT・Playwright」で検証用 URL を開き、必要なら Chromium でログインします。「この画面から自動作成」を押すと、画像対応の AI が録画と実画面を見比べて項目を選び、Playwright が操作結果を確かめながら下書きを作ります。手動で録画のメモから手順を編集することもできます。広告や生成AIの回答など、毎回変わる表示の確認には使えません。

保存済みの操作手順は、[ログイン済みの Brave の新規タブで検証](docs/guide-screen.md)できます。この再生では AI に画面や入力値を送りません。

### [学ぶ人に合わせた解説動画を作る](docs/guide-presentation.md)

承認済みの知識から場面を組み、字幕やナレーションを付けます。構成の承認や顔・声の公開同意などの条件を満たすと、公開用のMP4を作れます。

## 導入

[Bun 1.4.4](https://bun.com/docs/installation)、FFmpeg、FFprobeを用意します。以下はApple SiliconのMacで確認した手順です。

~~~sh
bun install --frozen-lockfile
bun run setup:ja-asr
~~~

初回は `models/ASR-Mac.zip` を検証し、Qwen3-ASR-1.7Bの公式重み（約4.7 GB）と日本語追加学習分 `ja-t3-160` を端末内で統合します。作業用に約15 GBの空き容量を見込んでください。準備後はオフラインで認識できます。[語句の時刻合わせと端末内LLMの追加手順](docs/models.md)も参照してください。

「文字起こし」→「名寄せ辞書・再補正」で、正式表記・別名・読みを登録し、録画を取り込み直さずに補正できます。補正案は原音と照らして必要な発話だけを採用できます。

Linuxなどでwhisper.cppを使う場合はCMakeとC/C++コンパイラを用意し、`bun run setup:whisper` を実行してください。

既存のpnpm環境を切り替える場合は、アプリを停止し、`node_modules` と `web/node_modules` をプロジェクトの外に退避してから `bun install --frozen-lockfile` を実行します。`.ki` のデータと導入済みのWhisperはそのまま使えます。

PDFを出力するには、ChromeまたはPlaywrightのChromiumと日本語フォントが必要です。Linuxでは `bun run playwright install chromium` でChromiumを導入できます。

### 起動

プロジェクトのルートで次のコマンドを実行すると、Web画面をビルドし、APIとワーカーをまとめて起動します。BunがTypeScriptを直接実行します。

~~~sh
bun run dev
~~~

[http://127.0.0.1:4518](http://127.0.0.1:4518) を開き、「新規プロジェクト」から始めます。動画を選んで「動画編集から始める」にチェックすると、文字起こしやAI解析を省いて再生の準備だけを行います。データの保存先は既定で `.ki` です。

4518番をほかのアプリが使用中の場合は、`KI_PORT=4519 bun run dev` のように空きポートを指定して、起動時に表示されるURLを開いてください。

Web画面をビルド済みなら `bun run start:all` ですぐに起動できます。APIとワーカーを別々に起動する場合は、同じフォルダーと環境変数を使い、2つのターミナルで `bun run start` と `bun run worker` を実行します。Dockerやバックアップについては[運用ガイド](docs/operations.md)を参照してください。

## CLI

APIを起動せずに、Web画面と同じデータを扱えます。CLIはインストール後、ビルドせずに使えます。`PROJECT_ID` は `new` が返す `id`、`ASSET_ID` は `import` が返す `assetId` に置き換えます。`--consent` は素材の利用に同意を得た場合に指定します。

~~~sh
bun run ki new "接客で声をかけるタイミング" --learners "販売を始めた人"
bun run ki import PROJECT_ID interview.mp4 --consent --mode Fast
bun run ki work
bun run ki export ASSET_ID zip review.zip --audience review
~~~

`bun run ki work` は待機中のジョブを1件処理します。上の例ではレビュー用のZIPを作ります。知識を承認した後は、`bun run ki search "声をかける"` で検索できます。

## 画面デザイン案

**[教える題材から始める設計案](docs/ui-concepts/teaching/README.md)** の作成画面と単一トラックの動画編集を本体に反映しました。[操作できる試作](docs/ui-concepts/teaching/index.html)では、風景画の実演を短く編集したり、接客の発言から教えるポイントを整理したりできます。試作の内容は本体に保存されません。

次の3画面は画像生成で作成した**将来のデザイン案**です。各画像を選ぶと拡大できます。

<p align="center">
  <a href="docs/ui-concepts/screens/timeline.png"><img src="docs/screenshots/concept-timeline.jpg" width="278" alt="動画編集の案。映像、音声、字幕をタイムラインで編集"></a>
  <a href="docs/ui-concepts/screens/capture.png"><img src="docs/screenshots/concept-capture.jpg" width="278" alt="スクリーンショット専用画面の案。撮影範囲とタイマーを指定"></a>
  <a href="docs/ui-concepts/screens/context.png"><img src="docs/screenshots/concept-context.jpg" width="278" alt="Context抽出の案。発言と画像から判断基準を整理し、未確認の理由を追加質問にする"></a>
</p>

- **複数トラックの動画編集**では、映像・音声・字幕を別々に配置する構成を検討しています。
- **スクリーンショット撮影**では、範囲とタイマーを指定し、伏せたい情報を保存前に確認します。
- **Context抽出**では、発言と画像から判断基準を整理し、理由が分からない点を本人への追加質問にします。

[設備保全を例にした22画面](docs/ui-concepts/README.md)を8つの作業領域に分けて紹介しています。手元で [`docs/ui-concepts/index.html`](docs/ui-concepts/index.html) をブラウザで開くと、画面間の移動を試せます。

## ドキュメント

標準構成はTypeScript、React、Fastify、SQLite、FFmpegです。Macの日本語音声認識にはQwen3-ASRを使います。

- [運用](docs/operations.md) · [追加モデルと設定](docs/models.md) · [ライセンス台帳](docs/licenses.md)
- [開発とテスト](docs/development.md) · [設計とAPI](docs/architecture.md) · [開発計画](docs/plan.md) · [受け入れ記録](docs/acceptance.md)
- [画面操作の実装計画](docs/screen-operation-plan.md) · [画面操作のAPI](docs/screen-operation-api.md)
- [場面画像とマルチモーダル知識抽出の実装計画](docs/keyframe-vision-plan.md)
- [解説動画の実装計画](docs/video-presentation-plan.md) · [解説動画のAPI](docs/video-presentation-api.md) · [HyperFramesの導入検証](docs/research/hyperframes.md)

## ライセンス

[MIT License](LICENSE)。依存ライブラリとモデルのライセンスは[ライセンス台帳](docs/licenses.md)を参照してください。モデルの重みや評価用の素材はこのライセンスの対象外です。
