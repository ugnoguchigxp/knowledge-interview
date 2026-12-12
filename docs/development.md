# 開発

## 検査とテスト

~~~sh
pnpm lint          # Biome の lint
pnpm format        # Biome で整形（format:check は確認だけ）
pnpm typecheck
pnpm test
pnpm test:coverage # Node のテストランナーでカバレッジを集計
~~~

GitHub Actions（`.github/workflows/ci.yml`）は、main への push とプルリクエストで、Ubuntu 24.04 上で lint、型検査、カバレッジ付きのテスト、Webのビルドを実行します。whisper.cpp のモデルは取得しないため、実ASRのテストはスキップされます。

画面録画の回帰試験（`test/screen-regression.test.ts`）は、`src/screen-tuning.ts` の閾値を変えて出力が変わると失敗します。意図した変更のときは `UPDATE_GOLDEN=1 node --test dist/test/screen-regression.test.js` で `test/screen-fixtures/golden/` を作り直し、差分をレビューします。合成映像の期待値はFFmpegのエンコード結果に依存します。

## そのほかの検証

~~~sh
pnpm typecheck
pnpm test
pnpm test:browser
pnpm benchmark --visual
pnpm benchmark --minutes 5
~~~

実ASRのテストには `pnpm setup:whisper` が必要です。合成音声はmacOSのKyokoを使います。別環境では `KI_TEST_JAPANESE_AUDIO` に台本と同じ読み上げ音声を指定できます。実ブラウザテストはビルドした画面とFastifyのインメモリ経路を使います。計測に利用する素材とライセンスは[受け入れ記録](acceptance.md)と[ライセンス台帳](licenses.md)を参照してください。

`pnpm test:browser:live` は、専用の一時ディレクトリとループバックの空きポートを使い、APIとWorkerの起動・停止・再起動を含む試験を実行します。
