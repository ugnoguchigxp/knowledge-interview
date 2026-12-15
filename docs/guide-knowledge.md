# 知識のレビューと資料出力

動画・音声の取り込みから、解析結果の確認、知識レビュー、資料出力、横断検索までの手順です。WebとCLIは同じデータと処理を使います。

## 教える題材とメモ

「新規プロジェクト」で「何を教えますか？」に一行入力すると、その題材がプロジェクト名になります。学ぶ人や目標、タグ、補足は任意です。プロジェクトの「題材を編集」で後から変更できます。一覧の絞り込みには従来の設備・拠点・工程の情報も使えます。入力した情報はプロジェクトのメンバーに表示されます。AIを有効にした場合、題材や目標などは文字起こし補正と知識候補の参考情報にも使われます。

「教えるポイント」では、素材を取り込む前からメモを保存できます。たとえば接客の「同じ二足を何度も履き替えていたら声をかける」という発言と、「声をかけずに待つのはどんなときか」という本人への質問を別の欄に残せます。

素材を選んで「出典を付けて下書きにする」を押すと、知識レビューが開きます。メモの記述と理由は未確認の状態です。原本の発話やクリップと照合し、記述ごとに出典の種別と根拠を指定します。メモ自体はプロジェクト内の編集者向けに残ります。不要になれば個別に削除できます。

実演を短くまとめる場合は、[動画編集](guide-video-editing.md)からも原本の区間を引用できます。

## 取り込みから資料出力まで

1. プロジェクトを作り、撮影・録音の利用に同意を得た動画や音声を取り込みます。動画はMP4、MOV、WebM、MKV、音声はWAV、MP3、M4A、FLAC、OGG、Opusに対応します。FFmpegでデコードできるコーデックが対象です。既定上限は8 GiB、60分、映像は2,000万画素です。
2. 解析が進むと、文字起こしと閲覧用動画が開きます。時刻リンクでシークし、根拠候補の上位画像を比較します。現在のコマからの再切り出し、動画・原音の区間指定、画像のクロップ・注釈・マスキングもできます。
3. 知識レビューで記述を修正し、出典を選びます。発話や画像・クリップを各記述に関連付け、承認権限のある担当者が原本で確認した版を承認します。発話の採用版を変えて根拠が変わったときは、該当する知識が要再確認になります。
4. 資料出力でレビュー用か公開用を選び、種類とファイル形式（Knowledge Package（ZIP）、PDF、Word（DOCX））を指定します。ZIPには `index.html`・`report.md`・`knowledge.json`・`manifest.json`・文字起こし（`transcript.json`・`transcript.vtt`）と根拠画像（`frames/*.webp`、品質85）が入り、展開して `index.html` を開くとオフラインで参照できます。PDF・DOCXは根拠画像をJPEG（品質75）で埋め込みます。どの形式も画像の解像度は保ち、動画・音声・原本は含めず、素材IDと時刻を記載します。横断検索は承認済みの知識を検索します。

プロジェクトの「教材」から素材を選ぶと「教育教材」が選択された状態で開きます。未解決質問と各記述の追加質問は教育教材に入れません。「追加質問票」で別に確認できます。レビュー用の教育教材は、タイトルや前書きが空なら題材と学ぶ人・目標を使います。公開用には、この自動補完した情報やレビュー用の前書きは入りません。

## 素材を削除する

プロジェクトの所有者は「素材」タブの「素材一覧」で、対象の右にある「削除」を押します。同名の素材がある場合は取り込み日時も確認してください。削除を確定すると元に戻せません。

処理中の解析は中止され、取り込んだ原本、編集版、文字起こし、場面画像、レクチャー、根拠、承認済みを含む知識、KT・操作手順、検証結果が削除されます。この素材を出典にした人物の考察や解説動画も該当する版とその出力が削除されます。ファイルが削除待ちの場合はWorkerが再試行します。

ほかの素材、プロジェクトのメモ、取り込み元のファイル、ダウンロード済みの資料は残ります。

## CLI

動画の再生だけを準備する場合は、取り込み時に `--scope media` を指定します。

APIを起動せずに、Webと同じデータと処理を使えます。`new` と `import` の出力に含まれるIDを後続コマンドに指定します。

~~~sh
bun run ki new "発酵の見極め方" --learners "初めてパンを焼く人" --goal "生地の膨らみで判断できる"
bun run ki import PROJECT_ID interview.mp4 --consent --mode Fast
bun run ki work
bun run ki assets PROJECT_ID
bun run ki analyze ASSET_ID --mode Balanced --scope visual --start 20 --end 60
bun run ki work
bun run ki status JOB_ID
bun run ki export ASSET_ID zip review.zip --audience review
bun run ki search "生地"
bun run ki import PROJECT_ID meeting.vtt --consent
bun run ki transcript ASSET_ID teams-transcript.docx
bun run ki speakers ASSET_ID
bun run ki participants PROJECT_ID
bun run ki learning PROJECT_ID dialogue dialogue.jsonl --participant PARTICIPANT_ID
~~~

`ki work` は待機中のジョブを1件実行します。CLIだけでバッチ処理を進めるときに使います。取り込み時の `--scope` は `all`、`media` です。再解析時には `audio`、`visual`、`knowledge`、`alignment`、`screen` も選べます。`retry JOB_ID` で中断箇所から再試行し、`cancel JOB_ID` でキャンセルできます。

関連: [会議の参加者と学習データ](guide-people.md) · [画面操作の習得](guide-screen.md) · [解説動画](guide-presentation.md) · [設計とAPI](architecture.md)
