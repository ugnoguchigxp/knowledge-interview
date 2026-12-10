# 設計とAPI

## 構成

| 担当 | 実装 |
| --- | --- |
| React画面 | プロジェクト、取り込み・再生、発話・証拠、知識レビュー、出力、横断検索 |
| Fastify | Web/API、ストリーム取り込み、Range、SSE、認証・プロジェクト権限 |
| Worker / CLI | SQLiteのジョブ取得、メディア準備、発話、語句時刻、根拠候補、知識下書き |
| 永続化 | SQLite WALにジョブ・版・承認・出典・辞書と監査、ディスクに原本と派生メディア |
| レポート | 現在の承認権限と版から組み立てるHTML、Markdown、PDF、DOCX、ZIP、機械向け形式 |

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

新たな認識候補と、現在の採用版は独立します。知識の下書きが更新されても、承認済みの版は参照できます。発話の採用、根拠の削除などで公表した記述の裏付けが変わる場合は、要再確認にして全文検索索引から外します。出力直前に現在の権限と版を再確認します。SSEは再接続時に保存済み状態または最終イベントの続きから返します。

## API

| 操作 | パス |
| --- | --- |
| セッション、モデル設定状態 | `/api/session`、`/api/capabilities` |
| プロジェクト、素材取り込み | `/api/projects`、`/api/projects/:project/assets?consent=yes&mode=Fast` |
| 素材と再生 | `/api/assets/:asset`、`/play`、`/waveform`、`/frame-position`、`/events` |
| 発話の編集と採用 | `PUT /api/assets/:asset/transcript`、`POST /api/assets/:asset/transcripts/:transcript/adopt` |
| 根拠作成と編集 | `POST /api/assets/:asset/evidence`、`PUT /api/assets/:asset/candidate-reviews`、`POST /api/evidence/:evidence/transform` |
| 知識、承認 | `/api/assets/:asset/knowledge`、`POST /api/knowledge/:item/approve` |
| 資料と検索 | `/api/assets/:asset/export/:format`、`/api/search` |
| 運用 | `/api/projects/:project/members`、`/terms`、`/organization-terms`、`/audit`、`/retention`、`/provider-permissions` |

素材取り込みは `multipart/form-data` の単一ファイルです。時刻は共通起点から整数マイクロ秒。発話や知識の更新には読み込んだ版を指定し、競合時は409を返します。公開する知識の参照にはプロジェクト閲覧権限が必要です。原本・未確認の発話・レビュー用出力は編集権限が必要です。外部Providerの許可、保存期間の設定、原本削除は所有者が行います。
