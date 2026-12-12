# 開発

## 検査とテスト

整形（formatter）は使っていません。既存のコードは1行を長めに書く方針で、Biomeの整形をかけると行数が約1.5倍になり、変更履歴も追いにくくなるためです。lintの例外は `biome-ignore` に理由を書いて残します。

~~~sh
pnpm lint          # Biome の lint（推奨ルール。CIで必須）
pnpm typecheck
pnpm test
pnpm test:coverage # Node のテストランナーでカバレッジを集計
~~~

GitHub Actions（`.github/workflows/ci.yml`）は、main への push とプルリクエストで、Ubuntu 24.04 上で lint、型検査、カバレッジ付きのテスト、Webのビルドを実行します。whisper.cpp のモデルは取得しないため、実ASRのテストはスキップされます。

画面録画の回帰試験（`test/screen-regression.test.ts`）は、`src/screen-tuning.ts` の閾値を変えて出力が変わると失敗します。意図した変更のときは `UPDATE_GOLDEN=1 node --test dist/test/screen-regression.test.js` で `test/screen-fixtures/golden/` を作り直し、差分をレビューします。合成映像の期待値（`synthetic-video.json`、`steps.json`）はFFmpegのエンコード結果に依存するため、作成時の版を `generatedWith.ffmpeg` に記録します（`UPDATE_GOLDEN=1` で書き込み）。実行中のFFmpeg（`KI_FFMPEG`）の主版が同じなら完全一致、違うとき（CIのapt版など）は、ステップ・遷移の数と順序、操作、対象の文字、値、出どころ、期待、注記は完全一致のまま、時刻（±1フレーム=250ms）、変化矩形（各辺±1ブロック=16px）、クリック位置（±24px）、共有範囲（±4px）、スクロール量（±2px）だけ許容幅つきで比べ、その旨を `t.diagnostic` に出します。手組みフレームの `segmentation.json` は常に完全一致です。版が違う場合の動作は `KI_GOLDEN_FFMPEG_MAJOR=6` で確かめられます。

## そのほかの検証

~~~sh
pnpm typecheck
pnpm test
pnpm test:browser
pnpm benchmark --visual
pnpm benchmark --minutes 5
~~~

実ASRのテストには `pnpm setup:whisper` が必要です。合成音声はmacOSのKyokoを使います。別環境では `KI_TEST_JAPANESE_AUDIO` に台本と同じ読み上げ音声を指定できます。実ブラウザテストはビルドした画面とFastifyのインメモリ経路を使います。ページ内の読みやすさの検査（`test/presentation-layout.test.ts`）は、既定ではヒラギノまたは Noto Sans CJK を使い、`KI_TEST_LAYOUT_FONT` に字体ファイルを指定すると別の字体で確かめられます（字体の高さが違っても、枠に収まる文字を誤って指摘しないことの確認用）。計測に利用する素材とライセンスは[受け入れ記録](acceptance.md)と[ライセンス台帳](licenses.md)を参照してください。

`pnpm test:browser:live` は、専用の一時ディレクトリとループバックの空きポートを使い、APIとWorkerの起動・停止・再起動を含む試験を実行します。
