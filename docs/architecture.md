# 設計とAPI

## 構成

| 担当 | 実装 |
| --- | --- |
| React画面 | プロジェクト、取り込み・再生、発話・証拠、知識レビュー、出力、横断検索 |
| Fastify | Web/API、ストリーム取り込み、Range、SSE、認証・プロジェクト権限 |
| Worker / CLI | SQLiteのジョブ取得、メディア準備、発話、語句時刻、根拠候補、知識下書き |
| 永続化 | SQLite WALにジョブ・版・承認・出典・辞書と監査、ディスクに原本と派生メディア |
| レポート | 現在の承認権限と版から組み立てるHTML、Markdown、PDF、DOCX、ZIP、機械向け形式 |
| 動画編集 | `src/video-edit.ts` で区間と時刻を計算し、`src/store/video-edits.ts` で版と配布条件を管理。MP4は `src/video-export.ts` で作成 |
| 解説動画 | `src/presentation/`。構成の版と承認、HyperFramesでの映像描画、FFmpegでの音声の混合、検査、Knowledge Package |

TypeScriptで共有する知識・入力スキーマは `src/contracts.ts` にあります。Pythonはモデルのロードと推論、FFmpegはメディアのデコード・エンコードを受け持ちます。WebはReact/Viteの通常のフォームとCSSを採用し、波形描画にWaveSurfer、資料の前書きの編集にTiptapを使います。Tiptapからは文書の前書きとしてプレーンテキストを保存します。

## 時刻と静止画

原本はハッシュ付きで保持します。映像・音声の開始PTSをタイムベースで換算し、早い方を素材時刻の起点とします。整数PTSを文字列のまま読み取り、BigIntでマイクロ秒へ変換します。音声の作業用WAVには先行する無音を保持し、ASRへ渡す区間は実音声の開始位置から切って原本時刻を加算します。閲覧用MP4には映像・音声の開始差を反映します。

候補は原本をおおむね0.5秒間隔でサンプリングし、明るさ・輪郭と局所変化を発話の前後で評価します。同じ画素の候補や近すぎる候補を減らします。選択したPTSの元フレームをPNGに復元します。手動切り出しとコマ送りは対象時刻付近の実フレームPTSを読んで選びます。映像の状態変化を挟むクリップと、発話区間外の音量変化から原音のクリップも作れます。

| モード | 追加する処理 |
| --- | --- |
| Fast | Whisper等の一次ASR、発話時刻と映像変化による静止画・クリップの提案 |
| Balanced | 疑わしい音声区間の再認識、動画モデルの区間推定、設定した埋め込み・OCRによる補助 |
| High Accuracy | 再認識候補の拡大、設定したForced AlignerやVLMによる読み取り・根拠の確認 |

モデル区間は境界を検証して素材時刻へ戻します。映像変化と重なる区間は順位に少量反映します。モデルが空配列を返した場合は候補なしとして表示し、人が任意位置から切り出せます。取得エラーは処理結果に表示し、時刻と変化による候補を使います。時間が長い素材ではモデルにかける発話・画像の数に上限があります。長時間の意味探索、露出や遮蔽の判定、実機での閾値調整は受け入れ時に検証します。

## 版とジョブ

素材ごとに同時実行を1件に制限します。Workerは期限付きの試行IDでジョブを取得し、段階の確定前にキャンセル、試行、期限、素材の存続を同じトランザクション内で検査します。確定済み工程は同一ジョブの再試行で再利用します。別ジョブ間では閲覧用メディアと同一PTSの証拠を再利用します。工程横断の汎用ハッシュキャッシュは今後の評価項目です。

永続化は `src/store.ts` の `Store` が窓口です。中身は `src/store/` の領域ごとのモジュール（projects、assets、jobs、transcripts、knowledge、search、terms、scenarios、secrets、people、meetings、presentations、presentation-cascade、renders、sessions）に分かれ、共通の接続・`write()`（`BEGIN IMMEDIATE` のトランザクション）・権限確認・監査は `src/store/shared.ts` にあります。領域をまたぐ処理は呼び出し元の `write()` の中で同じ接続を使うため、原子性は1つのトランザクションのまま保たれます。

Workerは複数動かせます（`start:all` の `KI_WORKERS`）。ジョブと描画の取得は `BEGIN IMMEDIATE` の中で試行IDと期限を書くため、同じジョブを2つのWorkerが処理することはありません。ログインのセッションはCookie値のSHA-256をキーにSQLiteの `sessions` に保存し、APIの再起動後も有効です。アクセス鍵の照合は全件を定数時間で比較します。

新たな認識候補と、現在の採用版は独立します。知識の下書きが更新されても、承認済みの版は参照できます。発話の採用、根拠の削除などで公表した記述の裏付けが変わる場合は、要再確認にして全文検索索引から外します。出力直前に現在の権限と版を再確認します。SSEは再接続時に保存済み状態または最終イベントの続きから返します。

## 会議の参加者

文字起こしの `speaker` は素材ごとの話者ラベルです。プロジェクト共通の参加者台帳（`participants`）と、素材・ラベルから参加者への対応（`speaker_links`）を分けて持ち、集計は採用中の文字起こしから毎回組み立てます。話者名を編集すると対応は外れ、「話者」タブで付け直します。会議の文字起こしファイルは `src/transcript-import.ts` で発話区間に変換し、通常の文字起こしの版として保存・採用します。同じ話者の1秒以内の細切れのキューは1つの発話にまとめます。録画のない文字起こしは `format: transcript` の素材になり、知識候補の工程だけを実行します。

人物の考察（`participant_profiles`）は版で保存し、出典を素材と発話IDで持ちます。モデル出力は数値と否定を出典の発言と照合し、裏付けのない記述は「未確認」にします。版には生成に使った素材を記録し、素材の削除時にその版を削除します。学習データ（`src/people.ts`）は出力時の同意状態から組み立て、出力を監査に記録します。

## 題材と動画編集

DBの版6は `projects` に学ぶ人、目標、補足、更新用の版番号を追加します。題材には既存の `name` を使い、設備・拠点・工程は別の列のまま保持します。プロジェクト更新の本文は `{base, project}` で、`base` は読み込んだ `version` です。編集者向けのメモは `teaching_notes` に保存し、知識にする際は選んだ素材で未確認の下書きを開きます。

動画は素材単位で `video_edits` に版を追加し、承認は `video_approvals` に記録します。保存の本文は `{base, clips}` で初回の `base` は `null`、以後は最新版のIDです。各場面は `id, startUs, endUs, muted, caption` を持ち、原本の開始を含み終了を含まない区間を配列順に再生します。出典は既存の根拠クリップとして原本時刻で固定します。

`/export` は `{revision, audience}` を受け取り、確認用（`review`）または共有用（`approved`）をFFmpegで都度作ります。APIプロセスごとに同時1件で、送信後に一時ファイルを削除します。共有用は承認時と書き出し時に人物・字幕を検査し、ダウンロード開始前に権限・最新版・承認記録を照合します。文字起こしの採用、話者・画面設定の変更、対象の配布同意撤回、秘密情報の登録などで承認を破棄します。[操作と制限](guide-video-editing.md)

## 解説動画

構成（`presentations`、`presentation_revisions`）はプロジェクト単位で、知識と同じく下書きと公開版の組を持ちます。版には本文と、出典にした知識の版・素材、人物と伏字の確認の記録を保存します。描画（`renders`）は別のジョブ表で、期限付きの試行IDで取得します。Workerは解析ジョブと描画ジョブを交互に取得します。

描画は resolve → media → compose → layout → video → audio → mux → inspect の段階で進みます。HyperFramesを呼ぶのは `src/presentation/render.ts` だけで、構成を `data-start`・`data-duration` 付きのHTMLにして無音の映像を描画します。アニメーションはCSSだけで、GSAPは使いません。フォントはローカルの `@font-face` だけを宣言し、外部への通信はありません。音声は場面ごとの原音・合成音声をFFmpegの `adelay` と `amix` で並べ、BGMを語りに合わせて下げ、2パスの `loudnorm` で整えてから映像と結合します。

キャッシュは本文、証拠のハッシュと範囲、同意、テーマ・HyperFrames・フォントの版を含むキーで引きます。素材の派生物は `render-cache/assets/<素材ID>/` に分け、素材の削除時に消します。公開用の描画は承認中の版に限り、承認が変わると実行中の試行も失効します。出典や人物に関わる変更で構成を要再確認にし、公開用の動画を削除対象に入れ、Workerが削除します。

## 画面操作の習得

画面録画（`assets.capture = 'screen'`）は、解析の `screen` 段階で操作手順（シナリオ）にします。`src/screen.ts` が共有範囲（ROI）の中を最大4 fps・幅960のグレースケールで標本化し、16 pxブロックの差分から変化矩形、カーソル（絵柄の追跡）、スクロール、入力の連続を求め、安定状態の間の遷移に区切ります。`src/steps.ts` は遷移ごとに前後のフレームを原本から切り出し、OCR（`ocr-lines`）の後に伏字を決めてから保存し、規則またはVLM（`screen-step`、Fast以外）で操作を推定します。推定したステップは前後のOCRに対象・値・期待の文字が見つかるかで裏付け、見つからなければ「未確認」にします。シナリオは版と承認を持ち（`scenarios`、`scenario_revisions`）、知識と同じく409で競合を検出し、証拠や文字起こしの変更で要再確認になります。

正本はステップの列（`src/contracts.ts` の `scenarioSchema`）で、Playwrightのコードは `src/codegen.ts` がテンプレートから決まった形で生成します。画面由来の文字はすべて `JSON.stringify` を通し、LLMにコードは書かせません。生成物は `runtime/ki-runtime.ts`（アプリに依存しない）を同梱し、秘密情報は `fillSecret(locator, 'NAME')` で名前だけを参照します。値は実行時に環境変数、OSのキーチェーン、または人の入力（`askHuman`）から取り、`evaluate` の引数で入力するため、操作名やトレースに出ません。

検証（`verify` ジョブ、`src/verify.ts`）は、所有者が登録した検証用接続先とシナリオの `origins` の積集合だけを開き、それ以外のトップレベル遷移を中止します。破壊的なステップは所有者の明示的な許可がなければ止めます。要素が見つからないときは、決定的な代替指定、次にLLMによる候補選択（伏字済みのARIAスナップショットと上位15候補。候補にない参照は不採用）で修正案を作り、結果を `scenario_runs` に保存します。

秘密情報の値は保管庫（`src/vault.ts`：keyring、env、AES-256-GCMのファイル、memory）にだけ置き、DBには方針（接続先、パスワード欄限定）だけを保存します。`src/redact.ts` の `Redactor` は値そのものと、URL・JSON・Base64・HTMLのエンコード形とNFKC正規化形を照合し、文字起こし、OCR、通知、ジョブのエラー、モデルへの入力、ARIAスナップショット、全形式の出力の直前で使います。DBのスキーマは `src/schema.ts` の `PRAGMA user_version` で移行します。

## API

| 操作 | パス |
| --- | --- |
| セッション、モデル設定状態 | `/api/session`、`/api/capabilities` |
| 題材・メモ | `PUT /api/projects/:project`、`GET/POST /api/projects/:project/notes`、`PUT/DELETE /api/projects/:project/notes/:note`（削除時は `?revision=…`） |
| 動画編集 | `GET/PUT /api/assets/:asset/video-edit`、その下の `POST /approve` と `POST /export`。再生準備のみの取り込みは `scope=media` |
| プロジェクト、素材取り込み | `/api/projects`、`/api/projects/:project/assets?consent=yes&mode=Fast` |
| 素材と再生 | `/api/assets/:asset`、`/play`、`/waveform`、`/frame-position`、`/events` |
| 発話の編集と採用 | `PUT /api/assets/:asset/transcript`、`POST /api/assets/:asset/transcripts/:transcript/adopt` |
| 根拠作成と編集 | `POST /api/assets/:asset/evidence`、`PUT /api/assets/:asset/candidate-reviews`、`POST /api/evidence/:evidence/transform` |
| 知識、承認 | `/api/assets/:asset/knowledge`、`POST /api/knowledge/:item/approve` |
| 資料と検索 | `/api/assets/:asset/export/:format`、`/api/search` |
| 会議の文字起こし、話者 | `POST /api/projects/:project/transcripts?consent=yes`、`POST /api/assets/:asset/transcripts/import`、`GET/PUT /api/assets/:asset/speakers` |
| 参加者、考察、同意 | `/api/projects/:project/participants`、`/api/participants/:participant`、`/profile`、`/profile/approve`、`/consent` |
| 学習データ | `GET /api/projects/:project/learning-data`、`/learning-data/:kind?participant=` （`corpus`、`dialogue`、`profiles`） |
| 解説動画 | `/api/projects/:project/presentations`、`/api/presentations/:id`（`/ops`、`/checks`、`/approve`、`/still`、`/redraft`、`/renders`）、`/api/renders/:render`（`/video`、`/captions.vtt`、`/package`）、`PUT /api/participants/:participant/publish-consent` |
| 画面操作、シナリオ | `PUT /api/assets/:asset/screen`、`/screen/detect`、`/api/assets/:asset/scenarios`、`/api/scenarios/:scenario`（`/revisions`、`/approve`、`/code`、`/export`、`/verify`、`/runs`） |
| 秘密情報、検証用接続先 | `/api/projects/:project/secrets/:name`（値は `PUT …/value` のみ、書き込み専用）、`/api/projects/:project/verify-origins` |
| 運用 | `/api/projects/:project/members`、`/terms`、`/organization-terms`、`/audit`、`/retention`、`/provider-permissions` |

素材取り込みは `multipart/form-data` の単一ファイルです。時刻は共通起点から整数マイクロ秒。発話や知識の更新には読み込んだ版を指定し、競合時は409を返します。公開する知識の参照にはプロジェクト閲覧権限が必要です。原本・未確認の発話・レビュー用出力は編集権限が必要です。外部Providerの許可、保存期間の設定、原本削除は所有者が行います。
