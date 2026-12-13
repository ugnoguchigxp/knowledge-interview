# Knowledge Interview の画面設計案

[動画編集から見る](index.html#timeline)　[全22画面を一覧で見る](index.html#all)　[生成プロンプト](prompts.md)

デスクトップでの映像編集、根拠の確認、知識の再利用を7つの作業領域に分けました。画面の例には架空のポンプ点検と設備台帳を使い、同じ発話や画像を別の作業でどう使うか追えるようにしています。

**閲覧方法**　このフォルダーの `index.html` をブラウザで開きます。サーバーやネット接続は不要です。「リンクを表示」で画像のクリック可能な箇所が青い枠で示されます。左右キーで前後の画面に移動し、Escで一覧へ戻れます。右上の矢印付きの四角から元のPNGを開けます。

画像と画面間の移動を確認するためのモックです。画像内の入力・再生・撮影・保存・承認・出力は実行されません。各画面は作業中の一場面を示します。移動してもデータや編集内容は変わりません。

## まず試す3つの流れ

### 1　動画の一場面から知識を残す

[動画編集](index.html#timeline) → [抽出対象の選択](index.html#scope) → [Context抽出](index.html#context) → [追加インタビュー](index.html#interview) → [知識レビュー](index.html#review) → [資料出力](index.html#documents)

編集版の30秒地点で圧力計が映ります。インスペクタの「原本の位置」には元動画の2分14秒を表示し、カットの順番を変えても出典をたどれるようにします。映像・音声・字幕は時間軸で編集し、解説動画の構成と公開前の検査は専用画面で行います。

Context抽出では「何を見て、どう判断したか」を、選んだ区間と画像から整理します。針の位置は画像と発話で確認できますが、正面から読む理由はこの区間では語られていません。「質問に追加」から理由を聞き、本人の回答を独立した出典として残します。承認者は記述ごとの番号を手掛かりに、原本と追加回答を照合します。

### 2　画面操作を撮影して手順を確かめる

[スクリーンショット](index.html#capture) → [マスクと保存確認](index.html#mask) → [操作手順](index.html#scenario) → [検証結果](index.html#verify)

撮影範囲とタイマーを決めてから、保存される画像で設置場所を伏せ、「詳細」ボタンを囲みます。保存後もマスクを維持します。台帳の操作では、期待した「給水ポンプ」と実際の「給水ポンプ P-101」を並べ、設備番号も照合するか担当者が決めます。

録画を使う場合は[コマ選択と根拠候補](index.html#evidence)で全景・指差し・拡大を比較します。元の動画を保持し、選んだコマと注釈を派生画像として扱う案です。

### 3　記録を取り込み、話者と利用範囲を確かめる

[プロジェクト](index.html#projects) → [素材一覧](index.html#library) → [取り込み設定](index.html#import) → [解析状況](index.html#analysis) → [文字起こし](index.html#transcript) → [話者の対応付け](index.html#speakers) → [参加者と利用同意](index.html#people)

中断した工程と完了済みの結果を分け、処理を待たずに発言を確認できる構成です。素材をプロジェクトで使う同意、学習利用、解説動画への顔・声の配布はそれぞれ区別します。

## ドメイン別の画像

| 作業領域 | 画面案のPNG |
| --- | --- |
| プロジェクトと素材 | [プロジェクト](screens/projects.png) ・ [素材一覧](screens/library.png) ・ [取り込み設定](screens/import.png) ・ [解析状況と再試行](screens/analysis.png) |
| 映像編集と撮影 | [動画編集](screens/timeline.png) ・ [スクリーンショット](screens/capture.png) ・ [マスクと保存確認](screens/mask.png) ・ [コマ選択と根拠候補](screens/evidence.png) |
| 発話と参加者 | [文字起こし](screens/transcript.png) ・ [話者の対応付け](screens/speakers.png) ・ [参加者と利用同意](screens/people.png) |
| Context抽出と知識化 | [抽出対象の選択](screens/scope.png) ・ [Context抽出](screens/context.png) ・ [追加インタビュー](screens/interview.png) ・ [知識レビュー](screens/review.png) |
| 画面操作の習得 | [操作手順](screens/scenario.png) ・ [検証結果](screens/verify.png) |
| 教材と知識の活用 | [解説動画](screens/presentation.png) ・ [資料出力](screens/documents.png) ・ [横断検索](screens/search.png) |
| 運用管理 | [用語辞書](screens/dictionary.png) ・ [権限と設定](screens/settings.png) |

## 現行機能との関係

- **新規提案**　タイムラインでの動画編集、ウィンドウの撮影と保存前確認、素材を組み合わせるContext抽出、回答の収録と出典への追加です。
- **再設計**　既存機能を起点にした案です。関連する作業をまとめ、資料の紙面プレビューや横断検索の映像プレビューなどを加えています。画面内の細かな操作や表示には未実装のものがあります。
- **見た目のルール**　映像の編集は暗い背景にし、読み書きが中心の画面は白を基調とします。選択や主操作は青緑、未確認は琥珀色と文言、再生位置はオレンジ色の線で示します。判断に使った発話と画像には原本の時刻を付けます。

現行仕様は[知識と資料出力](../guide-knowledge.md)、[参加者と学習データ](../guide-people.md)、[画面操作](../guide-screen.md)、[解説動画](../guide-presentation.md)を参照してください。画像は組み込みの画像生成ツールで作成しました。画像内の時刻や数値は表示例です。
