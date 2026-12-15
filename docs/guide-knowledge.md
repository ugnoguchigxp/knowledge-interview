# 知識のレビューと資料出力

動画・音声の取り込みから、解析結果の確認、知識レビュー、資料出力、横断検索までの手順です。WebとCLIは同じデータと処理を使います。

## 取り込みから資料出力まで

1. プロジェクトを作り、撮影・録音の利用に同意を得た動画や音声を取り込みます。動画はMP4、MOV、WebM、MKV、音声はWAV、MP3、M4A、FLAC、OGG、Opusに対応します。FFmpegでデコードできるコーデックが対象です。既定上限は8 GiB、60分、映像は2,000万画素です。
2. 解析が進むと、文字起こしと閲覧用動画が開きます。時刻リンクでシークし、根拠候補の上位画像を比較します。現在のコマからの再切り出し、動画・原音の区間指定、画像のクロップ・注釈・マスキングもできます。
3. 知識レビューで記述を修正し、出典を選びます。発話や画像・クリップを各記述に関連付け、承認権限のある担当者が原本で確認した版を承認します。発話の採用版を変えて根拠が変わったときは、該当する知識が要再確認になります。
4. 資料出力でレビュー用か公開用を選び、種類とファイル形式（Knowledge Package（ZIP）、PDF、Word（DOCX））を指定します。ZIPには `index.html`・`report.md`・`knowledge.json`・`manifest.json`・文字起こし（`transcript.json`・`transcript.vtt`）と根拠画像（`frames/*.webp`、品質85）が入り、展開して `index.html` を開くとオフラインで参照できます。PDF・DOCXは根拠画像をJPEG（品質75）で埋め込みます。どの形式も画像の解像度は保ち、動画・音声・原本は含めず、素材IDと時刻を記載します。横断検索は承認済みの知識を検索します。

## CLI

APIを起動せずに、Webと同じデータと処理を使えます。`new` と `import` の出力に含まれるIDを後続コマンドに指定します。

~~~sh
bun run ki new "設備保全"
bun run ki import PROJECT_ID interview.mp4 --consent --mode Fast
bun run ki work
bun run ki assets PROJECT_ID
bun run ki analyze ASSET_ID --mode Balanced --scope visual --start 20 --end 60
bun run ki work
bun run ki status JOB_ID
bun run ki export ASSET_ID zip review.zip --audience review
bun run ki search "点灯"
bun run ki import PROJECT_ID meeting.vtt --consent
bun run ki transcript ASSET_ID teams-transcript.docx
bun run ki speakers ASSET_ID
bun run ki participants PROJECT_ID
bun run ki learning PROJECT_ID dialogue dialogue.jsonl --participant PARTICIPANT_ID
~~~

`ki work` は待機中のジョブを1件実行します。CLIだけでバッチ処理を進めるときに使います。`--scope` は `all`、`audio`、`visual`、`knowledge`、`alignment`。`retry JOB_ID` で中断箇所から再試行し、`cancel JOB_ID` でキャンセルできます。

関連: [会議の参加者と学習データ](guide-people.md) · [画面操作の習得](guide-screen.md) · [解説動画](guide-presentation.md) · [設計とAPI](architecture.md)
