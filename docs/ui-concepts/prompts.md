# 画面案の生成プロンプト

[画面案を見る](index.html)　[設計の概要](README.md)

組み込みの画像生成ツール image_gen を使用しました。すべて不透明な背景のPNGです。以下は各画像に使ったプロンプトの原文です。追加修正がある場合は、最初の出力を入力画像として順に適用しました。

最初に文字起こし画面を作り、その初稿をデザインの参照画像にしました。初稿では4番目のタブが「操作手順」です。カメラ映像の画面では「Context抽出」に差し替えました。参照画像のリンクは閲覧用の最終版を指しています。

## 01　[プロジェクト](screens/projects.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: The gorgeous start page of a Japanese field interview database. This is the project library, beautifully art-directed editorial overview, photographic, rich but quiet. White page with generous outer gutters. Below the brand bar a large bold heading "プロジェクト" and a deep teal "+ 新規プロジェクト" button at top right. Next line broad search with magnifier "設備名・工程・タグで絞り込み" on left, right subtle sorting dropdown "更新順" and grid/list toggle.
A single immaculate 3-column x 2-row media gallery, 6 projects total, all thumbnails wide panorama 2.6:1 with slight corner radii. Each has different rich photographic content, no text overlays. Under each thumbnail is bold title, then quiet metadata and a tiny amber review count beside it ONLY when needed.
Top left "設備保全" : vivid cinematic blue pump and round white pressure dial from reference, smaller text "第一工場   素材 12   承認済み 8", amber "要確認 3". Top center "外観検査" beautiful photo of neatly aligned machined metal parts on a workbench under warm light with white gloved hand, "第二工場   素材 8   承認済み 5". Top right "新人研修" photographic yellow safety helmets in a row in a training room with workshop softly blurred, "技術部   素材 6   承認済み 4", amber "要確認 2".
Bottom row "設備台帳の使い方" neat screen of inventory app on a laptop, "業務部   素材 4   承認済み 3", "組立工程" macro photo of mechanical assembly on bench, "第一工場   素材 9   承認済み 6", "引き継ぎ会議" cinematic tabletop conference microphone and notebook, "保全課   素材 7   承認済み 5". Stylish and practical. No playback UI, no footer, no charts, no sidebar or dense dashboard stats.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 02　[素材一覧](screens/library.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: Navigation hub and media manager of one project. Row below global header bold "設備保全" small gray "第一工場", far right outline button camera icon "撮影" and deep teal "+ 素材を取り込む". Clean white vertical left nav (18% width) with outline icons and subtle gray group labels and separators: "素材" highlighted mint, "動画編集", "スクリーンショット", "Context抽出", "知識レビュー" with amber count 3, "操作手順", then "解説動画", "参加者", "用語辞書", "権限と設定".
Remaining 82% width has clean file list. Heading "素材一覧" with small search field to right. Thin gray columns "素材名" "長さ" "状態" "操作". 5 generous media rows divided by hairlines, real small wide rectangular thumbnails at left, file name bold, type details muted. First a closeup of the round gauge and blue pump, "ポンプ点検.mp4" "08:36" green check "解析完了" and outline button "文字起こし" and ellipsis. Second a clean equipment register UI screenshot thumbnail "台帳操作.mp4", "04:20" green "解析完了" and "操作手順". Third an audio waveform "引き継ぎ.m4a", "12:08" and "解析中  64%" accompanied by a partially filled teal progress bar. Fourth a document VTT icon "週次会議.vtt" "19:35" and green "取り込み済み" and "話者". Fifth a photo of silver piping "配管確認.mov" "03:12", amber "中断" and outlined "再試行".
Bottom subtle drag and drop zone with upload icon "動画・音声・文字起こしをドロップ". No large video or transcript panel, no dashboard widgets.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 03　[取り込み設定](screens/import.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: Dedicated import setup after dropping a local video file. Full-width title "設備保全   /   素材を取り込む". Content is a focused two-column inspection form. Left 54% a large 16:9 still photograph, blue industrial pump with the same round analog gauge and factory background, shot from farther away than reference. Centered playback triangle in a small translucent dark circle. Beneath it: small film icon and file name "ポンプ点検.mp4" bold, muted "08:36   ·   624 MB   ·   1920 × 1080", secondary "変更". Below a thin divider followed by a help section "対応ファイル" and "動画・音声・VTT・DOCX・SRT・テキスト".
Right 46%, heading "解析の設定". Label "録画の種類", two large horizontal choices with thin line icons: camera "カメラ映像" active teal outline and monitor "画面録画". Label "処理モード", three uncluttered horizontal radio list rows with short descriptions: "Fast" selected, "文字起こしと画像候補", "Balanced" and "場面の推定を追加", "High Accuracy" and "精度を優先". Below a divider a checked consent box "撮影・録音した内容の利用同意を得ています。" Primary full-width teal button with upload icon "取り込んで解析". Clean baseline alignment, crisp readable labels. No other tabs or controls.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 04　[解析状況と再試行](screens/analysis.png)

参照画像は[素材一覧](screens/library.png)です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: Processing queue with a recoverable failure and partial results, a genuinely useful media management tool. Breadcrumb row "設備保全   /   解析状況" and a small quiet link "素材一覧に戻る". Two-column layout.
Left 43% simple vertical queue labeled "素材", three rows with small rounded thumbnails. Row 1 "ポンプ点検.mp4" a blue gauge thumbnail, "Fast" green "完了" and text action "文字起こしへ". Row 2 "引き継ぎ.m4a" waveform thumbnail, "解析中 64%" with a precise partially filled thin teal line. Row 3 is selected on pale warm neutral ground with amber left edge, "配管確認.mov", photograph of shiny silver piping, "中断" and amber alert triangle.
Right 57%: heading "配管確認.mov", metadata "03:12   ·   Balanced". A vertical sequence of 4 pipeline stages, one continuous vertical line, "メディア準備" green check, "文字起こし" green check and outlined text link "結果を開く", "根拠候補" amber exclamation, "知識候補" hollow grey circle "待機中". Under the third stage show a compact pale amber recovery message "画像の抽出中に処理が中断しました。" and a short calm line "完了した工程の結果は残っています。" At bottom primary rich teal refresh icon button "続きから再試行", and collapsed "区間を指定して再解析" below. No technical logs, no unrelated menus or overall dashboard metrics.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 05　[動画編集](screens/timeline.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Primary request: An exceptional professional nonlinear video editing workstation for Japanese field interviews, a dark immersive precision editing workspace with magnetic timeline and connected clips in the spirit of a professional Final Cut editing workflow. Original brand, no Apple branding. This is for editing an interview while preserving source evidence. Replace all reference navigation except brand with one low graphite application bar, left back-chevron and brand in white, center "設備保全  /  ポンプ点検・編集版" with tiny down chevron, right undo redo, save status "保存済み", teal button "書き出し" with share icon. Make it look like a real beloved desktop editing tool. Beautiful dark textured charcoal surfaces #181A1D, one-pixel dividers, subtle tone-on-tone controls, white text, turquoise selection, orange playhead.
Upper workspace from 6% to 59% of height, three docks. Left 22% source browser: tabs "素材" (active), "根拠", "音声", search field, tidy 2 by 3 grid of DISTINCT cinematic 16:9 media thumbnails with small durations and labels "ポンプ点検", "圧力計", "配管", "点検表", "全景", "作業音". Center 56% large 16:9 video viewer showing the same closeup of the round dial on the blue pump with white glove, completely free of UI overlays, photoreal. Slim centered transport bar, jump, play, TC "00:00:18:12", fullscreen below it. Right 22% inspector tabs "映像" "音声" "情報", adjustable transform sliders "拡大率  100%" "位置 X 0  Y 0", collapsible "クロップ" and "色補正". A distinct linked note with link icon "原本の位置" and "ポンプ点検.mp4  02:14" and small action "Context抽出".
Lower 41% is a spectacular full-bleed magnetic timeline going across the ENTIRE width, compact left toolbar pointer / trim / blade / snapping / marker, teal outline "範囲を抽出" and zoom control to right. Precise ruler with seconds. A thin vertical orange playhead topped by orange wedge near 00:18. Tracks show staggered attached violet Japanese subtitle clips "圧力計の確認" and "緑の帯を確認", a connected picture cutaway, primary gapless sequence of 5 thumbnail filmstrip clips of real shots with detailed embedded cyan-blue audio waveforms. ONE middle clip selected with bright gold trim outline and handles. Below connected clean green audio waveform strips for original sounds. Restrained, exactly aligned, editorial, no other tabs or side panels.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

### 追加修正

~~~text
Use case: precise-object-edit
Image 1 is the edit target: a finished Japanese software screenshot. Return the same full-resolution landscape 16:10 screenshot with this single targeted local correction. Keep the entire composition, layout, type weight, whitespace, brand and every unrelated Japanese label pixel-accurate. No new UI or margins.
Synchronize the orange playhead to the highlighted gauge clip in the timeline. Move the thin vertical orange playhead and its orange triangular head rightward as one, so the orange line goes through the middle of the yellow-outlined gauge shot on V1, exactly at ruler mark "00:30". The only playhead is the one at 00:30. Replace the timecode below the big preview with "00:00:30:00". The source link at right remains "ポンプ点検.mp4   02:14" and the "Context抽出" action. Maintain the same dark UI and all other details.
~~~

## 06　[スクリーンショット](screens/capture.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Primary request: Dedicated live SCREENSHOT capture tool for a selected window. This workspace takes a new screenshot of a desktop window; no video, no industrial photograph, no transcript. Cool white, light gray, teal. Reproduce the thin reference top bar exactly, with brand, プロジェクト, 横断検索 and green dot ローカル. Second row "設備保全   /   スクリーンショット" in bold and segmented mode switch "画面を撮影" (selected teal), "動画から切り出す". No other navigation rows.
Left canvas 71%, right white inspector 29%. On a soft gray canvas is a realistic, flat preview of an application window being captured. It is a fictional Japanese equipment register web app with dark navy very slim vertical icon bar and white content, title "設備台帳", search, a clear compact table listing pumps P-101, P-102, P-103 and maintenance dates, blue action "詳細" on each row. Impressively precise capture UI: translucent charcoal scrim only OUTSIDE a large landscape rectangular selected area enclosing the heading and three table rows. Inside selection is bright and crisp, framed by a thin saturated teal line, 8 small white drag handles, and small dark floating measurement label "960 × 540 px" on its upper edge. Below canvas a small centered floating white tool strip with clean icons for select area (active), pointer, arrow, rectangle, text, solid mask and undo. A bottom tray with heading "撮影履歴" and 3 small landscape thumbnails of different already captured screens with timestamps.
Right inspector title "撮影設定". Arrange with ample whitespace and thin rules: "撮影元" shows monitor icon "設備台帳" and button "変更". "撮影範囲" segmented control "全体" "範囲指定" active. "タイマー" choice "3 秒", "カーソルを含める" small toggle off. "保存先" dropdown folder "設備保全 / 根拠候補". Visible privacy check text "保存前にマスクを確認" switch on. Prominent full-width rich teal button with white camera icon "撮影する". Underneath concise muted "撮影後に保存範囲を確認できます。" No transcript tabs.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 07　[マスクと保存確認](screens/mask.png)

参照画像は[スクリーンショット](screens/capture.png)です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: Show the immediate next step after taking the screenshot from image 1. Privacy review and annotation of this SINGLE saved capture just before adding to evidence. Keep the same Japanese equipment-app table as the capture, retain its original dark navy left icon bar and P-101, P-102, P-103 rows. Remove timer, capture controls, screen crop AND history DO NOT reuse those. New title bar "設備保全   /   保存前の確認", right secondary button "撮り直す".
Left 70% white canvas with toolbar line icons "矢印" "枠" "テキスト" "マスク" (active, dark teal background) and undo / redo, zoom. Below it ONE crisp, wide screenshot showing the white equipment table "設備台帳" in full. The three entries of column "設置場所" and ONLY those entries are fully covered with separate opaque black redaction rectangles; keep column heading intact. A neat orange outline annotation rectangle precisely around first row blue "詳細" button. Beneath canvas segmented control "元画像" (inactive) "保存時の表示" (active teal).
Right 30% inspector, white calm whitespace, header "根拠の保存". Input "タイトル" and value "設備台帳の詳細ボタン"; field "関連する操作" selected "設備の詳細を開く"; minimal checklist "マスク  3か所" with black swatch, "注釈  1件" with orange swatch. Below softly tinted lock note "マスク後の画像だけを保存します。" then checked checkbox "保存範囲を確認しました". Prominent teal button "根拠として保存". Emphasize redaction review, no photographs or video timeline.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 08　[コマ選択と根拠候補](screens/evidence.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: Full screen dedicated screenshot and evidence still selector for an original video. Second bar "設備保全   /   スクリーンショット" in bold and mode switch on right "画面を撮影" inactive, "動画から切り出す" active teal.
Left two thirds of body, huge sharp 16:9 full-color source photograph of this exact white-gloved finger pointing to a gauge on a cyan industrial pump, a thin yellow oval markup precisely around the green arc. Above image a simple row of line-icon tools "切り抜き", "注釈" active, "マスク", undo, "100%". Under image, centered pair of buttons for single frame forward/back, large timecode "00:02:14.000". Then a professional horizontal strip showing 7 consecutive frames of the same shot with slight differences in hand position and focus, only the center frame visibly selected, bright teal outline.
Right third inspector header "根拠候補", elegant subtitle "ポンプ点検.mp4", small quote "針が緑の帯に入っているかを見ます。" Three candidate rows of gauge shot thumbnails with different times and viewpoints and selection reasons: "02:11.400  全景", selected mint row "02:14.000  指差し", "02:16.200  目盛りの拡大". Footer "元の画像を保持" check and full-width rich teal button "根拠として保存". Usable screenshot, no transcript list, no waveform.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 09　[文字起こし](screens/transcript.png)

参照画像なしで生成しました。

~~~text
Use case: ui-mockup
Asset type: full-bleed high-fidelity desktop screenshot, landscape 16:10, 1600x1000.
Primary request: Design the actual Japanese transcript review workspace for a professional local video archive app called "Knowledge Interview". A truly polished, quiet, precision-crafted Japanese editorial tool. Screen fills every pixel, straight-on, no surrounding canvas, browser chrome, laptop, shadows around the screen or design annotations.
Visual language: Cool white, whisper gray dividers, almost black blue ink, rich petrol-teal #00685C for primary and active, pale mint selection, a single persimmon orange playhead. Excellent large legible Japanese Noto Sans JP with compact bold headings, monospaced tabular timecodes. Featherweight outline icons, 8px corner radii, meticulous alignment and whitespace. Flat workspace, no pile of cards.
Header is a lean white horizontal bar, left small logo of three ascending teal strokes alongside bold "Knowledge Interview", thin divider, folder icon "プロジェクト" and magnifier "横断検索", far right tiny green dot "ローカル". Beneath, a single compact breadcrumb line "設備保全   /   ポンプ点検.mp4" with filename larger bold. On far right check "解析完了" and ellipsis menu. Next a single full-width tab row with small line icons: "文字起こし" (active teal underline), "話者", "根拠候補", "操作手順", "知識レビュー", "資料出力".
Body directly below is beautifully balanced two columns, 54/46, separated with breathing room. LEFT prominent 16:9 paused documentary video frame, crisp photoreal industrial cinematography of ONE round analog pressure gauge with black rim white dial and a green arc on a turquoise-blue pump, a white fabric gloved finger pointing from the right to the green arc. Textured blue metal, warm light and blurred factory in background. No large overlay. Under video: white transport strip with back, play triangle, forward, "02:14 / 08:36", "1.0×", volume and expand. Beneath it a finely detailed horizontal audio waveform in teal on pale gray with a thin vivid vertical orange cursor at 26 percent and fine time ticks. One unobtrusive line of two outlined actions with camera icon "現在のコマを保存" and scissors "区間を切り出す".
RIGHT is a clean text transcript, title "文字起こし" and small toggle "再生に追従" on. Generously spaced rows with readable Japanese sentences, smaller timecode at left, speaker names in small bold type. Render this content accurately:
"01:56   田中   まず、ここがポンプの圧力計です。"
"02:05   佐藤   どこを見ればいいですか？"
"02:14   田中   針が緑の帯に入っているかを見ます。"
"02:22   田中   目盛りは正面から読みます。"
"02:31   佐藤   記録も残しますか？"
Only row 02:14 is active, pale mint area with a teal left rule, teal emphasis on 緑の帯. Within that active row include a small tidy action strip with repeat icon, pencil "編集", picture "画像候補", and teal button "＋ 知識に追加". Inactive rows are plain, no repetitive controls. Collapsed footer "版を比較".
Constraints: one convincing production screenshot only. Prioritize precise Japanese glyphs and legibility. No extraneous text or controls, no sidebar, no gradients, no decorative illustrations, no people portraits or stock avatars, no watermark.
~~~

### 追加修正

~~~text
Use case: precise-object-edit
Image 1 is a finished software screenshot. Change ONLY the fourth tab in the row below ポンプ点検.mp4. For this camera footage, replace the tab "操作手順" and its list icon between "根拠候補" and "知識レビュー" with a stacked layers outline icon and the verbatim label "Context抽出". Keep it black and inactive. Retain all other pixels and content exactly as in image 1, including the active 文字起こし tab, Japanese text, timecodes, vivid cyan pump, gloved hand and the button 知識に追加. Same proportions, one edge-to-edge landscape screenshot, no frame.
~~~

## 10　[話者の対応付け](screens/speakers.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: Speaker identification for a Japanese meeting, using aligned audio lanes to sample and map voices to participants. Breadcrumb row "設備保全  /  ポンプ点検.mp4  /  話者", right outline "文字起こしを追加". Upper body: wide precise two-track professional audio timeline, real varying speech waveforms, alternating areas of speech and silence, no photograph. Teal "SPEAKER_00" and slate blue "SPEAKER_01" as separate lanes with synchronized minute ticks above and a single orange cursor near 02:14. Small white transport bar play button "02:14  /  08:36", toggle "選択区間を繰り返す".
Lower body title "参加者との対応" with right teal text-link "参加者を管理". A spacious 2-row table, columns "話者" "発話のサンプル" "参加者" "学習利用". First row small teal circle "SPEAKER_00" and "発話 64%" then a play icon "02:14  針が緑の帯に入っているかを見ます。" connected to a dropdown "田中" and pale green "同意あり". Second row small blue circle "SPEAKER_01" and "発話 36%" then play "02:05  どこを見ればいいですか？" dropdown "佐藤" and warm beige "同意未記録". Bottom bar light note "同名の別人に注意してください。" and single prominent action "対応を保存". Keep hierarchy very clear. No video preview, no faces, no other tabs.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 11　[参加者と利用同意](screens/people.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: A calm participants and expert findings directory for a project. Title row "設備保全    /    参加者", right button "+ 参加者を登録". Three panes, fine dividers, no stock photos, no video.
Left 23% white directory, search "参加者を検索", three people in airy rows with pastel circular single-kanji monograms, small muted roles. Selected highlighted mint "田中" "保全課・班長" others "佐藤" "教育担当", "鈴木" "製造課".
Center 46%: bold name "田中" smaller "保全課・班長" and summary "会議 4件     発言 86件". Tabs "考察" (active) "発言一覧" "参加した会議". Heading "判断基準" and small "承認済み" check. Text "ポンプの点検では、針の位置と緑の帯を照合する。" with a mint rule quote and timecode play chip "ポンプ点検.mp4   02:14", "針が緑の帯に入っているかを見ます。" Then "よく使う用語" with clear little horizontal frequency bars in teal for "圧力計", "ポンプ", "点検表".
Right 31% soft neutral panel: "利用同意" with small pencil "記録". Three independent labeled status rows "学習データ" green checked "同意あり", "顔の配布" amber "同意なし", "声の配布" green check "同意あり". Below divider "学習データの出力" and a single selection field "発言コーパス" and text "同意のない人の発言は伏せます。" Button "JSONLを出力" with download icon. No fake personal details.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 12　[抽出対象の選択](screens/scope.png)

参照画像は[Context抽出](screens/context.png)です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: Scope selection BEFORE context extraction, a multi-source tray and an explicit customizable extraction focus, designed for Japanese field workers. Title row "設備保全  /  Context抽出" and compact step marker "1   対象を選ぶ    ────    2   結果を確認" with first step active teal. Two balanced sections, no other tabs.
Left 56%, heading "参照する素材" and a small "+ 素材を追加". A beautifully aligned list of three sources to include, first two checked teal square checkboxes. First row wide filmstrip of the original pressure gauge, temperature of the blue pump shot and white glove matching the reference, bold filename "ポンプ点検.mp4", mini white range fields "02:05" to "02:31" between teal in and out handles on delicate horizontal waveform. Second row checked, a vivid still thumbnail of the same dial, "指差しの画像" and source "原本 02:14". Third row unchecked, muted teal audio waveform and "引き継ぎ.m4a" and small "12:08". A quiet source count "2件を選択中".
Right 44% heading "知りたいこと". Neatly bordered free-text input "圧力計をどこから見て、何を判断するか。" Next heading "抽出する項目". A two-column grid of 6 plain checkbox labels checked "対象" "手順" "判断基準" "理由", unchecked "例外" "注意点". Thin rule, toggle on "根拠のない項目を質問にする". Primary full-width button "Contextを抽出" with right arrow. Calm editorial design with clear separation of sources, selection and action. No results, no repetitive controls.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 13　[Context抽出](screens/context.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Primary request: A thoughtfully designed source-linked "Context抽出" workbench for extracting tacit expert knowledge from transcript and image evidence. Reuse the white top brand bar, プロジェクト / 横断検索 / ローカル exactly. Second row breadcrumb "設備保全   /   ポンプ点検.mp4   /   Context抽出" and right a small "下書き" status. No other navigation. The workspace is an elegant side-by-side reasoning view making it immediately obvious which facts came from which moment and which details need questions. Meticulously crafted, light white and subtle blue-gray, generous whitespace.
LEFT 47% source panel, title "抽出範囲", fine outlined range control "02:05  –  02:31" and small button with refresh icon "再抽出". Wide shallow video frame of the same pressure gauge, white-gloved hand and blue pump, with a tiny play triangle and "02:14" in a small black chip. Under it a precise teal waveform with a mint selected interval and two dark teal trim handles. Below it clean transcript lines with speaker and timecodes. "02:05   佐藤   どこを見ればいいですか？" and the selected mint-highlighted "02:14   田中   針が緑の帯に入っているかを見ます。" and "02:22   田中   目盛りは正面から読みます。"
RIGHT 53%: a single white structured inspector, bold heading "抽出結果" and small outline pencil "編集". Clear small teal rectangular tags for direct evidence and amber for uncertain missing details, slim dividers. First large title "圧力計の読み取り". Show distinct key-value rows. "対象" → "ポンプの圧力計" with small image source chip "画像 02:14". "判断基準" → "針が緑の帯に入っているか" with mint linked timecode "発話 02:14" visually matching selected passage left. "手順" → "目盛りを正面から読む" with "発話 02:22". "理由" → amber "未確認". Under the rows an elegant pale warm yellow callout, question bubble icon "追加質問" and large clear text "なぜ正面から読むのですか？" with outline button "質問に追加". Bottom aligned primary teal action "知識の下書きに追加" with arrow. No auto-approve, no abstract graphs or glittering AI decoration. No additional navigation.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 14　[追加インタビュー](screens/interview.png)

参照画像は[Context抽出](screens/context.png)です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: A follow-up interview workspace. Breeze of whitespace, focused on ONE specific unresolved question and the expert's response. Breadcrumb row "設備保全  /  追加インタビュー" with slim quiet button "質問票を出力" on far right. Under that a three-pane workspace with flat thin separators.
Left pane (25%): heading "確認すること", small teal progress "1 / 3 回答済み" and line showing one-third progress, a plain list of three compact rows with circle status icons. Selected mint row "なぜ正面から読むのですか？" and amber "回答待ち". Second "どこに記録しますか？" and "未回答". Third "点検の対象は？" with teal "回答済み". Bottom plus "質問を追加".
Middle 47%: small muted label "判断の理由", large bold black question on two lines "なぜ正面から読むのですか？". Answer block "回答者" small outlined dropdown "田中". A text area headed "回答メモ" with "斜めからだと、針と目盛りがずれて見えるからです。" Underneath, an attached audio recording with a play button, crisp teal waveform, duration "00:12" and small mic icon "録り直す". Bottom main teal button "回答を下書きに反映" with right arrow.
Right 28% tinted pale gray reference column: "質問の出典" with a 16:9 photograph thumbnail of the same pressure dial, then "ポンプ点検.mp4", a timecode link "02:22" and quote "目盛りは正面から読みます。" and a thin outline back-link "Context抽出に戻る". Distinguish new testimony from original observation quite clearly. No duplicate questions or extra navigation.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 15　[知識レビュー](screens/review.png)

参照画像は[Context抽出](screens/context.png)です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: Japanese knowledge approval desk. Breadcrumb "設備保全    /    知識レビュー", top right "+ 知識を追加". Three panes with fine vertical rules.
Left 24%: "要確認  3 " filter, flat list of short knowledge titles with colored text status. Active row mint with narrow teal rule "圧力計の読み取り" small amber "レビュー待ち". Other white rows "点検表の記入" amber "要再確認", "ポンプの外観" amber "レビュー待ち".
Central 42%: beautiful readable article, overline "判断基準   第3版", bold title "圧力計の読み取り", small edit pencil "編集". Below: "適用条件" and plain "ポンプの日常点検". "手順" and "目盛りを正面から読む。" with small source number 1. "判断基準" and mint selected passage "針が緑の帯に入っているかを確認する。" with small source number 2. "理由" and "斜めからだと針と目盛りがずれて見える。" source number 3. Tiny "前の版と比較".
Right 34% light fog paper: title "出典を確認" then 16:9 film still of the same pump gauge with glove at top, then numbered citations in order. "1   発話 02:22" plus quote "目盛りは正面から読みます。" Selected second citation mint "2   映像と発話 02:14" and "針が緑の帯に入っているかを見ます。" Third "3   追加インタビュー" with an audio play triangle and small waveform.
White bottom bar, separate from editor. Checkbox checked "記述ごとに原本を確認しました" and primary teal "この版を承認". No other panels or nav tabs.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 16　[操作手順](screens/scenario.png)

参照画像は[スクリーンショット](screens/capture.png)です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: "操作手順" editor turning screen recordings into testable step-by-step scenarios. Preserve the equipment management UI INSIDE the reference screenshot as the subject of the workflow. No capture controls or camera settings. Title bar "設備保全   /   操作手順   /   設備情報の確認" with right outline "コード" and teal "検証する" play button.
Left 24% nav heading "ステップ" and 4 rows numbered on a vertical guide line "01 台帳を開く", "02 設備を検索", "03 詳細を開く" (selected mint background) "04 設備名を確認". Bottom "+ ステップを追加".
Main 76% workspace title "03   詳細を開く" followed by TWO side by side thumbnail screenshots with little arrow between: "操作前   00:18" white table from reference with first row "P-101" and blue "詳細" button highlighted with orange ring, and "操作後   00:20" detail page "給水ポンプ" and equipment ID "P-101", same navy icon rail. Under the screenshots one aligned quote line with play icon "00:18   一覧の詳細を開きます。". Below a form with labels "操作" dropdown "クリック", "対象" text "詳細 ボタン", "期待する表示" text "給水ポンプ", small pencil "編集". Last thin row "検証環境" and "テスト用" and amber status "未検証". Quiet link "Playwright Test 出力" disabled gray. No editor code or primary media player.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

### 追加修正

~~~text
Use case: precise-object-edit
Image 1 is the edit target: a finished Japanese software screenshot. Return the same full-resolution landscape 16:10 screenshot with this single targeted local correction. Keep the entire composition, layout, type weight, whitespace, brand and every unrelated Japanese label pixel-accurate. No new UI or margins.
Apply privacy redaction to the location values in the two SMALL embedded screenshots labelled 操作前 and 操作後 only. In the left table screenshot, cover all 3 entries of the 設置場所 column with three solid opaque pure black rectangular bars. In the right detail screenshot, cover just the value of 設置場所 in the bottom data row with a black rectangular bar. No black marks anywhere else. Keep 設置場所 column headers, other columns, original equipment names and IDs, orange detail outline and all surrounding software UI exactly as in image 1.
~~~

## 17　[検証結果](screens/verify.png)

参照画像は[スクリーンショット](screens/capture.png)です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: Review the result of a Playwright UI scenario run in a controlled test environment. Keep reference equipment table as small evidence images ONLY, remove screen-capture controls. Breadcrumb "設備保全   /   操作手順   /   検証結果" then "設備情報の確認" and gray small "第2版  ·  テスト環境". Below a simple two-pane structured run report with clear actionable discrepancy.
Left 26% heading "ステップ   3 / 4 成功", numbered vertical list green checks "01 台帳を開く" "02 設備を検索" "03 詳細を開く", selected pale amber row amber triangle "04 設備名を確認". Below small "実行履歴" and muted "承認用の出力は保留中".
Right 74%: heading "04   設備名を確認" with amber "不一致". Two equally sized flat screenshots from the equipment-management app with navy icon rail and white detail content, before and after comparison, labels "期待した画面" and "実行結果". Left heading inside screenshot "給水ポンプ" highlighted by neat teal rectangle, right identical screenshot but heading "給水ポンプ P-101" outlined amber. Beneath, large accurately printed comparison rows "期待値    給水ポンプ" "実際の表示    給水ポンプ P-101" with pale amber inline emphasis ONLY on the suffix P-101. Lower divider, single concise proposed decision "設備番号も確認対象にしますか？" then secondary outline "追加質問にする" and primary teal button "手順を見直す". No auto-repairs, no source code, no user credentials.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 18　[解説動画](screens/presentation.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: Instructor video storyboard and verification for creating a reviewed, narrated teaching video from approved knowledge, completely different from a timeline video editor. Title bar "設備保全   /   解説動画   /   ポンプ点検の基本" with small amber "下書き  第3版" and "版の履歴" on right.
Left 23% column "構成", chapter "第1章  日常点検", three compact reorderable storyboard scenes with grip dots, gorgeous still thumbnails, duration. "01   全景" (a blue pump seen from afar), "02   圧力計の読み取り" active teal on mint, "03   記録" (clipboard closeup). "+ 場面を追加".
Center 49% teaching preview shows the same blue pump and white round gauge, orange hand-drawn emphasis ring around the GREEN ARC, tasteful white Japanese subtitle on a translucent charcoal band "目盛りを正面から読みます". Playback strip "00:18 / 01:10". Under that editor tabs "字幕" active, "語り" "注釈". Row fields "開始 00:16" "終了 00:21" then same editable subtitle. A link icon "出典   圧力計の読み取り   第3版".
Right 28% inspection pane heading "公開前の確認". Spaced rows with green checkmarks "出典の版" "配布同意" "字幕の読みやすさ" and one amber alert "人物・伏字の確認" beneath it direct text link "該当する場面へ". Below, one unchecked checkbox "原本と照合しました". A disabled gray lock button "承認して公開用に出力". A visually primary deep teal button "レビュー用に出力", muted note "未承認の透かし入り". White daylight editorial workspace. No timeline or transcript.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 19　[資料出力](screens/documents.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: An elegant Japanese manual designer with a real print preview of an illustrated field procedure document. Title bar "設備保全   /   資料出力", far right thin outline "構成を保存".
Left 22% white index labeled "資料の構成", neat draggable outline using six-dot grips: "表紙と前書き", "01   ポンプの外観", "02   圧力計の読み取り" highlighted pale mint, "03   点検表の記入".
Center 50% soft cool gray artboard, one luminous portrait white PDF page with fine shadow, fully visible. Exceptional professional Japanese print layout: small running header "日常点検手順書" over a teal hairline, large teal chapter number "02" beside black bold "圧力計の読み取り". Wide single photograph of same gauge and white glove. Below, clear text "目盛りを正面から読む。" then a pale mint rectangular note "判断基準   針が緑の帯に入っているかを確認する。" fine source caption "出典   ポンプ点検.mp4   02:14". Page number at bottom. Thin canvas zoom control "−   80%   ＋".
Right 28% white settings, heading "出力設定". Audience segmented "レビュー用" and active teal "公開用", dropdown "資料の種類" = "作業手順書", "ファイル形式" = "PDF". Well-spaced inclusion summary "承認済み  3件", "根拠  5件", "原本は含みません". Primary teal download icon "PDFをダウンロード". Usable, no other navigation, no video player.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 20　[横断検索](screens/search.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: Cross-project search for approved knowledge and its cited footage. Make header "横断検索" active with a thin teal underline. Main area large title "横断検索" next to a small green check "承認済みのみ". Beneath, a clear broad search field with magnifier and query "圧力計" and clear X, a compact dropdown "すべてのプロジェクト", toggle "意味検索" and teal "検索" button.
Split results underneath: left 51% with "3件" and three large flat rows separated by delicate hairlines. 1. selected pale mint, muted meta "設備保全   /   02:14", bold "圧力計の読み取り" with the query highlighted in soft yellow and short text "針が緑の帯に入っているかを確認する。". 2. "新人研修   /   04:36", "圧力計の位置", "ポンプの上部にあります。" 3. "設備保全   /   06:25", "点検表への転記", "圧力計の値を記録する。". Right 49% elegant selected result preview: heading "圧力計の読み取り" followed by "第3版" and green "承認済み". Wide cinematic photograph matching the same white gauge on cyan pump and glove with small black play chip "02:14". Under it "ポンプ点検.mp4" and a source quote line "田中   針が緑の帯に入っているかを見ます。" Small primary "根拠を開く" with arrow. Keep spatial clarity and negative space. No transcript list or other nav.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

## 21　[用語辞書](screens/dictionary.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: A polished professional Japanese glossary table to improve transcription. White clean content under breadcrumb "設備保全   /   用語辞書", right secondary icon button "CSV・JSONを読み込む" and "+ 用語を追加". Next row scope segmented "プロジェクト" active, "組織共通", then a search field "用語を検索" and filter dropdown "すべての状態".
Main area 67% left, editorial flat table with headings "表記", "別表記", "読み", "状態". Active mint highlighted row 1 "圧力計" "圧力系" "あつりょくけい" amber "承認待ち", row 2 "給水ポンプ" "給水ポンプ" "きゅうすいぽんぷ" green "承認済み", row 3 "流量計" "流量系" "りゅうりょうけい" green "承認済み", row 4 "点検表" "点検票" "てんけんひょう" green "承認済み". Clean small line icons. Quiet info line "承認済みの表記を文字起こしに使います。"
Right 33% elegant inspector with heading "候補の確認". Show a pair of stacked short quote sentences in Japanese, original with strikethrough muted red "圧力系", and a proposed correction to green "圧力計". Source play chip "ポンプ点検.mp4    01:56" with short teal waveform and small play triangle. Below compact input labelled "読み" prefilled "あつりょくけい". Secondary button "見送る" next to main teal "承認して保存". No video or photos. Accurate Japanese typography is essential.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~

### 追加修正

~~~text
Use case: precise-object-edit
Image 1 is the edit target: a finished Japanese software screenshot. Return the same full-resolution landscape 16:10 screenshot with this single targeted local correction. Keep the entire composition, layout, type weight, whitespace, brand and every unrelated Japanese label pixel-accurate. No new UI or margins.
Correct the two example sentences in the upper right inspector to match what is said at 01:56. The red "原文" sentence must read exactly "「まず、ここがポンプの圧力系です。」" and highlight only 圧力系 red with strikethrough. The green "修正案" sentence must read exactly "「まず、ここがポンプの圧力計です。」" with 圧力計 green. All other UI and the 01:56 timecode stay intact.
~~~

## 22　[権限と設定](screens/settings.png)

参照画像は[文字起こし](screens/transcript.png)の初稿です。

~~~text
Use case: ui-mockup
Asset type: one production-quality desktop UI screenshot, landscape 16:10 (1600x1000).
Image 1: visual reference from the same application. Keep its three rising teal strokes, wordmark "Knowledge Interview", line icons, professional legible Japanese Noto Sans JP and precise proportions. Match the gauge footage whenever used. Design a DIFFERENT workspace, replacing the reference page contents with the layout below.
Retain exactly the thin white global header, left teal brand Knowledge Interview, folder "プロジェクト", magnifier "横断検索", green dot "ローカル" at far right. Replace everything below it, including any tab bar. Restrained precision screenshot, contemporary Japanese product design, flat clear layout, calm whites and fog gray, dark ink typography and a single deep teal primary action, one-pixel subtle dividers, generous line spacing, no stacked cards. Primary request: Project settings for project owners, calm and transparent. Title "設備保全   /   権限と設定", muted shield and "所有者". No media photos, only quiet ink text and meaningful thin line icons.
Below a well-spaced split view. Left 25% vertical anchor navigation with light gray group labels. Mint active people icon "メンバーと権限", unselected cloud "外部送信", key "秘密情報", globe "検証の接続先", box "素材の保存期間", clock "操作履歴".
Main pane top heading "メンバーと権限" and a secondary "+ メンバーを追加". Clean flat three-row table with headings "アカウント" "権限" and "できること". First row muted round circle with initial L, "local" (自分), shield "所有者" locked, "プロジェクトの管理". Next circle T, "tanaka", dropdown "承認", "編集・原本確認・承認". Then S, "sato", dropdown "閲覧", "承認済みの知識を閲覧". Below thin divider a soft neutral informational strip with lock icon and short copy "学習や配布への同意は、参加者ごとに管理します。" and text link "参加者を開く". Lower right clean secondary "キャンセル" and deep teal button "権限を保存". No charts, no permissions toggles beyond specified, no additional panels.
Edge-to-edge straight-on screenshot only, no outer frame, no browser or OS chrome, no perspective, no poster copy, no watermarks. Keep Japanese accurate, unclipped and highly readable. No decorative illustrations, no invented controls, no stock portraits.
~~~
