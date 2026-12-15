# 開発

## 開発時の起動

[導入手順](../README.md#導入)を終えたら、ルートで `bun run dev` を実行します。Web画面は起動時にViteでビルドし、API・ワーカー・CLIはBunがTypeScriptを直接実行します。ソースを変更したら再起動してください。`bun run build` はバックエンドとWeb画面の型検査を行い、画面を `web/dist` に出力します。

Bunの版は `package.json` の `packageManager` に指定します。更新時は `Dockerfile` の `BUN_VERSION` も合わせます。依存関係はルートと `web` で `bun.lock` を共有します。インストール時にPuppeteerとesbuildのスクリプトがブロックされたと表示されても、個別の許可は不要です。Chromiumは `bun run playwright install chromium` で導入します。

## 検査とテスト

整形（formatter）は使っていません。既存のコードは1行を長めに書く方針で、Biomeの整形をかけると行数が約1.5倍になり、変更履歴も追いにくくなるためです。lintの例外は `biome-ignore` に理由を書いて残します。

~~~sh
bun run lint          # Biome の lint（推奨ルール。CIで必須）
bun run typecheck
bun run test
bun run test:coverage # Bunでsrcとruntimeのカバレッジを集計
~~~

`bun run test` は `test/*.test.ts` を最大4プロセスで実行します。個別のファイルは `bun test ./test/schema.test.ts` のように指定できます。GitHub Actions（`.github/workflows/ci.yml`）は、main への push とプルリクエストで、Ubuntu 24.04 上で lint、型検査、Webのビルド、カバレッジ付きのテストを実行します。whisper.cpp のモデルは取得しないため、実ASRのテストはスキップされます。

画面録画の回帰試験（`test/screen-regression.test.ts`）は、`src/screen-tuning.ts` の閾値を変えて出力が変わると失敗します。意図した変更のときは `UPDATE_GOLDEN=1 bun test ./test/screen-regression.test.ts` で `test/screen-fixtures/golden/` を作り直し、差分をレビューします。合成映像の期待値（`synthetic-video.json`、`steps.json`）はFFmpegのエンコード結果に依存するため、作成時の版を `generatedWith.ffmpeg` に記録します（`UPDATE_GOLDEN=1` で書き込み）。実行中のFFmpeg（`KI_FFMPEG`）の主版が同じなら完全一致、違うとき（CIのapt版など）は、ステップ・遷移の数と順序、操作、対象の文字、値、出どころ、期待、注記は完全一致のまま、時刻（±1フレーム=250ms）、変化矩形（各辺±1ブロック=16px）、クリック位置（±24px）、共有範囲（±4px）、スクロール量（±2px）だけ許容幅つきで比べ、その旨を `t.diagnostic` に出します。手組みフレームの `segmentation.json` は常に完全一致です。版が違う場合の動作は `KI_GOLDEN_FFMPEG_MAJOR=6` で確かめられます。

## そのほかの検証

~~~sh
bun run typecheck
bun run test
bun run test:browser
bun run benchmark --visual
bun run benchmark --minutes 5
~~~

ベンチマークの出力では `bun` に実行したBunの版、`peakRssKiB` に最大RSSを記録します。移行前のキーはそれぞれ `node` と `nodePeakRssKiB` でした。実素材の評価では `run.json` の `environment.bun` で版を確認できます。

実ASRのテストには `bun run setup:whisper` が必要です。合成音声はmacOSのKyokoを使います。別環境では `KI_TEST_JAPANESE_AUDIO` に台本と同じ読み上げ音声を指定できます。実ブラウザテストはビルドした画面とFastifyのインメモリ経路を使います。ページ内の読みやすさの検査（`test/presentation-layout.test.ts`）は、既定ではヒラギノまたは Noto Sans CJK を使い、`KI_TEST_LAYOUT_FONT` に字体ファイルを指定すると別の字体で確かめられます（字体の高さが違っても、枠に収まる文字を誤って指摘しないことの確認用）。計測に利用する素材とライセンスは[受け入れ記録](acceptance.md)と[ライセンス台帳](licenses.md)を参照してください。

`bun run test:browser:live` は、専用の一時ディレクトリとループバックの空きポートを使い、APIとWorkerの起動・停止・再起動を含む試験を実行します。

## 実素材の評価

実際の動画で各機能が期待どおりに動くかを、同じ素材・同じ正解で繰り返し測ります。素材・正解・人の判定・結果はリポジトリの外（`KI_EVAL_DIR`、既定は `~/ki-eval`）に置き、リポジトリには形式と採点のコード（`test/eval/`）だけを置きます。リポジトリの中を指定すると実行を拒否します。

~~~text
~/ki-eval/
  corpus.json              素材の一覧（取得元、利用条件、SHA-256、長さ、tune/holdout）
  media/                   素材
  annotations/<id>.json    正解（人が書く）
  labels/<id>.json         生成された知識への人の判定（評価のたびに未判定の行が足される）
  profiles/<name>.env      モデル設定（docs/models.md の環境変数を KEY=VALUE で書く）
  runs/<run>/              実行ごとの結果（run.json、scores.json、report.md、シナリオごとの output.json・transcript.txt・knowledge.txt・corrections.txt、data/）
~~~

~~~sh
bun run eval prepare                       # ハッシュと長さを確かめ、正解の雛形を作り、正解の形式を検査する
bun run eval run --mode Fast               # tune のシナリオを実行・採点し、前回の同じモードと比べる
bun run eval run --only seatbelt,karibaraiki
bun run eval run --mode Balanced --profile local   # profiles/local.env のモデルを使う
bun run eval run --split holdout           # 調整に使わない検証用。調整が一段落したときだけ実行する
bun run eval score                         # 正解や判定を直したあと、実行し直さずに最新の実行を採点し直す
bun run eval summarize RUN_ID RUN_ID RUN_ID  # 同じ条件の複数回の実行から、シナリオと指標ごとの最悪の値を出す
~~~

文字起こしのLLM補正を測るときは、`KI_LLM_URL` と `KI_CORRECTION_MODEL` だけのモデル設定にすると、知識抽出は変えずに補正の効果だけを比べられます。評価ではその接続先への `transcript` の送信をプロジェクトに許可します。補正版を採用した実行では、補正前のCERと用語の再現率もレポートに載せ、変わった発話を `corrections.txt` に書き出します。

前回との比較は、同じモードと同じモデル設定の実行どうしで行います。モデル設定を指定しないと、知識は発話の引用（発話記録）だけになり、区間推定・語句時刻・意味検索も使われません。

1回の実行では、取り込み、解析ジョブ（指定モード）、全形式の出力（レビュー用）、生成された知識の承認、正解の検索語での横断検索を、実行ごとの専用データディレクトリで行います。結果は `KI_DATA_DIR=~/ki-eval/runs/<run>/data bun run start` で画面から確かめられます。

正解（`annotations/<id>.json`）の項目と採点は次のとおりです。時刻は秒の数値か `"m:ss"`・`"h:mm:ss.f"` で書きます。`status` が `done` になるまでは、指標は参考値として扱います。

| 項目 | 書くこと | 指標 |
| --- | --- | --- |
| `dictionary` | 実行前に承認済みとして登録する用語と読み | — |
| `terms` | 文字起こしに出るべき用語（`at` を書くとその前後15秒だけ見る） | 用語の再現率 |
| `references` | 発言どおりの書き起こしと区間。発話の切れ目に合わせ、1本につき2〜3分 | CER（句読点・空白を除く） |
| `speakers` | 話者の人数 | 検出した話者ラベルの数との差（話者分離のモデルを設定したときだけ意味がある） |
| `moments` | 根拠の静止画が欲しい場面と区間 | 場面の再現率、候補の上位3枚に入る割合 |
| `knowledge` | 取り出されるべき知識（種類、内容、区間、キーワード、任意で `visualOnly`） | 知識の再現率（キーワードの半分以上を含み、引用した発話か根拠の映像・音声の時刻が区間±10秒に重なるものと1対1で対応。根拠が場面画像なら再登場の時刻も使う。時刻のない知識は対応付けない）。`visualOnly: true` の知識は画面だけの知識の再現率にも数える |
| `mustNotClaim` | 素材にない主張とキーワード | 違反の件数（キーワードをすべて含む知識） |
| `searches` | 検索語と、見つかるべき `knowledge` の id | 対応する知識が結果（最大10件）に含まれる割合。横断検索は新しい順に並べるため順位は見ない。承認できなかった知識は出ないので、承認失敗と併せて読む |

`visualOnly` は、画面にしか現れず、ナレーションにない知識に付けます（既定は `false`）。付けるかどうかは、出力を見る前に素材とナレーションの文字起こしで決めます。

場面画像（`docs/keyframe-vision-plan.md`）に関する指標は次のとおりです。古い実行（場面画像や承認結果を記録する前）は、新しい指標が `—`（null）になり、前回との比較ではその指標を飛ばします。

| 指標 | 定義 |
| --- | --- |
| 画面だけの再現（`visualOnlyRecall`） | `visualOnly` の知識のうち、承認に成功し、出典が「映像」の記述を持つ知識と対応した割合。「推定」「未確認」に格下げされた記述や承認できない知識は、キーワードと時刻が合っても数えない |
| 映像の記述の場面適合率（`keyframeMomentPrecision`） | 出典が「映像」の記述が引用した画像のうち、正解の `moments` の区間（±許容）に撮影時刻か再登場の時刻が入る割合。引用がなければ null |
| 場面（`momentRecall`、`momentRecallAt3`） | 今までどおり、候補群が引用する画像だけを数える（過去の実行と比べられる）。場面画像だけの画像は含めない |
| 場面+KF（`momentRecallWithKeyframes`） | 候補群の画像に場面画像（再登場の時刻を含む）を加えた場面の再現率 |
| 場面画像の枚数（`keyframesPerMinute`） | 1分あたりの場面画像の枚数。参考値で、前回との差の良し悪しは判定しない |
| 画像を引用した記述（`visualClaims`、`visualClaimsDowngraded`） | 画像を引用した記述のうち出典が「映像」「推定」「未確認」のものの数と、そのうち「推定」「未確認」の数 |
| 工程の時間（`visualSeconds`、`knowledgeSeconds`） | ジョブの `visual`・`knowledge` 工程の処理時間（秒） |
| 送った画像・入力トークン（`imagesSent`、`inputTokens`） | ジョブの通知（「場面画像を外部に送信しました（frame×N）」「入力トークン N」）から読む。通知がなければ null |

モデル設定に `KI_LLM_VISION=1`（または `true`）がある実行では、`transcript` に加えて `frame`（実写の静止画）と `screen-image`（画面録画の画像）の送信も、LLMの接続先にプロジェクトとして許可します。`1` でない設定では画像は一枚も送られません。

`bun run eval summarize` は、指定した実行を `output.json` から今の正解と判定で採点し直し（実行や既存の結果は書き換えません）、シナリオと指標ごとに最悪の値を出します。大きいほど良い指標は最小値、小さいほど良い指標（CER、承認の失敗、処理時間、送った画像・入力トークンなど）は最大値です。場面画像の計画では、同じ条件（モード・モデル設定）の3回の実行について、この最悪の値で受け入れを判定します。条件がそろっていないと警告を出します。

生成された知識の正しさは自動では決められないため、`labels/<id>.json` の `label` に `correct`・`partial`・`wrong`・`duplicate` を人が付けます。判定は知識の内容のハッシュで引き継ぐため、出力が変わらなければ次の実行でも使われます。精度は（correct + 0.5 × partial）÷ 判定済みの件数です。このほか、発話を根拠にした記述のうち引用がないもの（引用なし）と、引用した発話と文字の重なりが少ないもの（弱い根拠）、出力と承認の失敗、処理時間を毎回記録します。前回との差は、前回の出力を今の正解と判定で採点し直して比べるので、正解や判定を直しただけでは差に出ません。処理時間は10%未満の揺れを差に数えません。

実行の前に、選んだ全シナリオの素材・ハッシュ・長さの上限・正解の形式をまとめて確かめます。実行中に1本が失敗しても残りは続け、失敗はレポートの先頭に載せます。

調整に使うのは `split: tune` の素材だけにします。`holdout` の素材で大きく悪いときは、tune の素材に合わせ込みすぎています。
