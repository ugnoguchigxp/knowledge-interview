# 解説動画 API

`docs/video-presentation-plan.md` の実装で追加するAPIです。型は `src/presentation/contracts.ts` にあります。認証、権限の判定、409（版の競合）、エラー形式（`{ message }` と状態コード）は既存のAPIと同じです。

## 構成

| 操作 | パスと入出力 | 権限 |
| --- | --- | --- |
| 一覧 | `GET /api/projects/:project/presentations` で `PresentationItem[]`。editor未満には承認済みだけを返し、`draft` に公開版を入れる | viewer |
| 作成 | `POST /api/projects/:project/presentations`。`PresentationCreateInput`（`{ title, description?, itemIds, settings? }`）から下書きを生成し、`PresentationItem` を返す（201）。未承認の知識を含めば422 | editor |
| 詳細 | `GET /api/presentations/:id` で `{ item: PresentationItem, revisions: PresentationRevision[]（新しい順、最大20）, renders: RenderJob[], lint: LintIssue[], gate: GateReport }`。`lint` と `gate` は下書きの版を検査した結果（gate の秘密情報は文字の照合だけ。OCRは描画時） | viewer（editor未満は公開版） |
| 保存 | `PUT /api/presentations/:id`。`{ base, body: PresentationBody }` を受け取り `PresentationItem` を返す。`base` が現在の下書きと異なれば409 | editor |
| 部分更新 | `POST /api/presentations/:id/ops`。`{ base, ops: PresentationOp[] }` を受け取り、1つの新しい版にして `PresentationItem` を返す | editor |
| 版の取得 | `GET /api/presentations/:id/revisions/:revision` で `PresentationRevision` | editor |
| 人の確認 | `POST /api/presentations/:id/checks`。`{ base, sceneId, kind: 'people' \| 'mask' }` で確認記録を加えた版を作り `PresentationItem` を返す | reviewer |
| 承認 | `POST /api/presentations/:id/approve`。`{ base }`。公開の条件（`evaluateGate`）を満たさなければ422で理由を返す | reviewer |
| 削除 | `DELETE /api/presentations/:id` で204 | editor |
| 静止画 | `GET /api/presentations/:id/still?at=<マイクロ秒>&revision=<ID>` でPNG。プレビュー品質、レビュー用の透かしと同意のない人物の置き換えを適用。`revision` 省略時は下書き | editor |
| 言い換え候補 | `POST /api/presentations/:id/rewrite`。`{ sceneId }` で `{ text, problems: string[] }`（保存しない。採用は `setNarration` で `origin: 'model'`、人が編集すれば `edited`）。テキスト生成モデルがなければ503 | editor |
| 下書きの再生成 | `POST /api/presentations/:id/redraft`。`{ base }` で、出典の知識の現在の公開版から下書きを作り直した版を保存する | editor |

### 字幕の部分更新

`setNarration` で合成音声の語りを保存すると、字幕がない場合は字幕を作成します。変更前の語りから生成した字幕とID・文・表示時刻が一致する場合も、新しい語りに合わせて更新します。`patchScene` で語りや尺を変えた場合も自動生成の字幕を更新します。`captions` を明示した更新や本文全体の保存では、指定された字幕を優先します。

`{ "op": "syncCaptions", "sceneId": "対象の場面ID" }` は、その場面の字幕を合成音声の文から作り直し、現在の尺に割り振ります。手編集した字幕も置き換わります。原音または語りのない場面では400を返します。

検査では、語りがある場面の字幕欠落（`captions-missing`）と表示する文字のない字幕（`caption-empty`）をエラーにします。合成音声と字幕の文の違い（`captions-narration-mismatch`）は警告です。比較には表示順に連結した字幕を使い、空白や改行を無視します。

## 描画

| 操作 | パスと入出力 | 権限 |
| --- | --- | --- |
| 描画の登録 | `POST /api/presentations/:id/renders`。`RenderInput`（`{ audience, quality?, revisionId? }`）で `RenderJob` を返す（202）。`approved` は承認済みの版だけ | `review` は editor、`approved` は reviewer |
| 描画の状態 | `GET /api/renders/:render` で `RenderJob` | `review` は editor、`approved` は viewer |
| キャンセル / 再実行 | `POST /api/renders/:render/cancel`、`POST /api/renders/:render/retry` で `RenderJob` | editor（公開用の再実行は reviewer） |
| 動画 | `GET /api/renders/:render/video` でMP4（Range対応）。`?download=1` で添付 | 描画の状態と同じ |
| 字幕・チャプター | `GET /api/renders/:render/captions.vtt`、`GET /api/renders/:render/chapters.json` | 描画の状態と同じ |
| 出力 | `GET /api/renders/:render/package` で Knowledge Package（ZIP）。公開用は出力の直前に公開の条件を再検査する | 描画の状態と同じ |

## 配布同意

| 操作 | パスと入出力 | 権限 |
| --- | --- | --- |
| 記録 | `PUT /api/participants/:participant/publish-consent`。`{ face, voice, note }` で `Participant` を返す。同意を外すと、その人物を使う公開中の解説動画は要再確認になる | reviewer |

`Participant` には `publishFace`、`publishVoice`、`publishNote`、`publishActor`、`publishAt` が加わります。

## CLI

~~~sh
bun run ki presentation new PROJECT_ID --title "設備点検の基本" --items ITEM_ID,ITEM_ID
bun run ki presentation list PROJECT_ID
bun run ki presentation show PRESENTATION_ID            # JSON（item・lint・gate）
bun run ki presentation edit PRESENTATION_ID ops.json   # { base, ops } または ops の配列（base は現在の下書き）
bun run ki presentation save PRESENTATION_ID body.json
bun run ki presentation lint PRESENTATION_ID
bun run ki presentation still PRESENTATION_ID --at 12.5 still.png
bun run ki presentation check PRESENTATION_ID SCENE_ID people|mask
bun run ki presentation approve PRESENTATION_ID
bun run ki presentation rewrite PRESENTATION_ID SCENE_ID
bun run ki render PRESENTATION_ID --audience review|approved [--quality draft|standard|high]
bun run ki render-status RENDER_ID
bun run ki work                                          # 待機中のジョブまたは描画を1件実行
bun run ki presentation export RENDER_ID package.zip
bun run ki publish-consent PARTICIPANT_ID [--face] [--voice] --note "2026-12 書面で同意"
~~~
