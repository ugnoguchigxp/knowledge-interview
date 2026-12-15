# 解説動画

プロジェクトの「教材」から、承認済みの知識を選び、学ぶ人に合わせた解説動画を作ります。題材が仮タイトルになり、学ぶ人と目標を説明欄で編集できます。実演を切り出して字幕を付けるだけなら、[動画編集](guide-video-editing.md)から始められます。

動画の元になるのは版で管理する「構成」（章・場面・字幕・注釈・語り）で、動画はそこから描画する派生物です。下書きは承認済みの知識から決まった手順で作り、LLMは使いません。描画には同梱の[HyperFrames](https://github.com/heygen-com/hyperframes)（Apache-2.0）とPlaywrightのヘッドレスChromiumを使い、音声はFFmpegで混ぜて音量を整えます。

## 仕組み

- **確認と承認。** 編集者が場面を直し、レビュー担当が人物・伏字の確認を記録して承認します。公開用の描画は、承認・出典の版・顔と声の公開同意・人物と伏字の確認・合成音声の文の確認・秘密情報・字幕の読みやすさの7条件を満たすときだけ行います。
- **レビュー用。** 未承認の構成は「レビュー用 — 未承認」の透かし入りで描画できます。
- **検査。** 字幕の表示速度や注釈の時間範囲を構成で検査し、描画したページで文字のはみ出し・重なりを測ります。画面録画を含む公開用は、出力した動画をOCRで調べ、登録済みの秘密情報が写っていれば止めます。`KI_VISION_MODEL` があれば代表コマの読みにくさを警告として残します。
- **失効。** 出典の知識の再承認、証拠の削除、話者の付け替え、公開同意の撤回などで、その構成は要再確認になり、公開用の動画は削除されます。

## 字幕

公開用とレビュー用のMP4には、画面下部に字幕を焼き込みます。外部字幕の `captions.vtt` も保存できます。アプリと配布用HTMLでは、同じ字幕が重ならないように外部字幕を初期表示にしていません。

下書きの字幕には承認済みの知識の本文や判断基準を使います。原音の場面も同じです。字幕の表示時間は文の長さに応じて場面内に割り振るため、発話とずれる場合は「場面の編集」で開始・終了時刻を調整してください。

- 合成音声の語りや場面の尺を変更すると、自動生成のままの字幕も更新します。字幕の文や表示時刻を手で直した場面は、その編集を残します。
- 合成音声と字幕の文が異なると、検査欄に警告が出ます。要約として意味が合っていればそのまま承認できます。「語りから字幕を作り直す」を選ぶと、その場面の字幕と表示時刻を保存済みの語りから再生成します。
- 語りがある場面には字幕が必要です。字幕の欠落や空白だけの字幕がある場合は、編集とレビュー用の描画はできますが、承認と公開用の描画はできません。

## CLI

~~~sh
bun run ki presentation new PROJECT_ID --title "設備点検の基本" --items ITEM_ID,ITEM_ID
bun run ki presentation lint PRESENTATION_ID
bun run ki presentation still PRESENTATION_ID --at 5 still.png
bun run ki render PRESENTATION_ID --audience review
bun run ki work
bun run ki render-status RENDER_ID
bun run ki presentation export RENDER_ID package.zip
~~~

## 設定

| 設定 | 内容 |
| --- | --- |
| `KI_RENDER_BROWSER` | 描画に使うChromium（headless shell）。未指定ならPlaywrightの取得済みブラウザを探します。 |
| `KI_RENDER_FONT` | 描画に使う日本語フォントのファイル。未指定ならOSのゴシック体。外部からフォントは取得しません。 |
| `KI_RENDER_MAX_SECONDS` | 1本の上限（秒、既定・最大1800）。 |
| `KI_TTS`、`KI_TTS_URL`、`KI_TTS_MODEL`、`KI_TTS_VOICE` | 合成音声。`openai` はOpenAI互換の `/audio/speech`、`say` はmacOSの読み上げ（開発用）。宛先は所有者が「語りの文（合成音声）」で許可したものだけです。未設定なら語りは字幕だけになります。 |

設計は[解説動画 実装計画](video-presentation-plan.md)と[API](video-presentation-api.md)を参照してください。
