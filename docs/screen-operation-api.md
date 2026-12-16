# 画面操作の習得 API

`docs/screen-operation-plan.md` の実装で追加するAPIです。型は `src/contracts.ts` にあります。認証、権限の判定、409（版の競合）、エラー形式は既存のAPIと同じです。

## 素材

| 操作 | パスと入出力 | 権限 |
| --- | --- | --- |
| 取り込み | `POST /api/projects/:project/assets?consent=yes&mode=Fast&capture=screen`。`capture` は `camera`（既定）か `screen` | editor |
| 素材の詳細 | `GET /api/assets/:asset` の応答の `asset` に `capture: CaptureKind` と `screen: ScreenSettings` を追加 | viewer |
| 画面録画の設定 | `PUT /api/assets/:asset/screen`。`{ capture: CaptureKind, settings: ScreenSettings }` を受け取り、更新した `asset` を返す。`settings.navigation`（URLの記録。`{ atUs, url }` の配列、500件まで）を省くと保存済みの記録を残し、`[]` で消す。URLは接続先とパスだけを保存する | editor |
| 共有範囲の推定 | `POST /api/assets/:asset/screen/detect`。`{ roi }` を返す（保存はしない） | editor |
| KT の抽出 | 取り込み時に `capture=screen&scope=kt` を付けるか、既存録画に `POST /api/assets/:asset/jobs` で `{ mode, scope: 'kt' }` を指定する。原本全編が対象。採用中の発話を再利用し、なければ音声認識を試みる。知識候補と、各ステップに質問を持つシナリオを保存する | editor |
| 画面解析 | `POST /api/assets/:asset/jobs` に `{ mode, scope: 'screen' }`。`capture: 'screen'` の素材では `scope: 'all'` でも、映像の根拠候補（visual）の代わりに画面解析（screen）を行う | editor |

## 画面録画だけからの Playwright 作成

`GET /api/capabilities` の `screen.playwright` が true の場合に利用できます。`GET /api/assets/:asset/playwright` の `recordingOcr` は macOS の Vision なら `macos`、設定済みの端末内 OCR なら `configured`、未設定なら `none` です。

| 操作 | パスと入出力 | 権限 |
| --- | --- | --- |
| 取り込み | `POST /api/projects/:project/assets?consent=yes&capture=screen&scope=playwright` で録画を送る。開始 URL を後から指定できる | editor |
| 既存の画面録画からの作成 | `POST /api/assets/:asset/jobs` に `{ mode: 'Fast', scope: 'playwright', startUrl?, section? }`。区間は `{ startUs, endUs }`。URL に認証情報やクエリを含めない。接続先の許可は変更しない | editor |

メディアの準備と画面解析のみ実行し、外部モデル、文字起こし、レクチャーの注釈、検証用ブラウザを使いません。完了時に `recordingRange.method` が `recording` の下書きを追加します。入力と選択を変数化し、同じ変数を使う照合を `value` と `selected` に記録します。`exactText` は `text` に対応する表示を完全一致で確認し、`target` を指定すると対象範囲を絞ります。要確認の手順がある間はテストをスキップします。

## 実画面からの自動作成

以下は editor 以上で利用できます。セッションは開始した利用者・素材・API プロセスに紐づきます。検証用の接続先の許可は所有者が別に設定します。

| 操作 | パスと動作 |
| --- | --- |
| 準備状況 | `GET /api/assets/:asset/playwright` でモデル種別・送信先・許可済みの接続先・目標・場面画像数を返す |
| 開始 | `POST /api/assets/:asset/playwright` に `{url, goal, fromUs?, toUs?, provider?}` を指定する。画像2枚以上が必要。外部モデルでは `provider` に送信先 origin を指定する。独立した Chromium を開いて `login` を返し、この段階では画像推論を行わない |
| 続行 | `POST /api/assets/:asset/playwright/:id/next` に直前の `turn` を送る。ログイン後は `login`、入力待ちは `value`、質問への補足は `hint` を添える。`running` は次の操作に進める。`finish: true` は照合済みの手順までで終了する。二重送信や処理中の再送は409 |
| 中止 | `DELETE /api/assets/:asset/playwright/:id` で推論を中断してブラウザを閉じる。作成途中の内容は保存しない |

応答の型は [DraftProgress](../src/playwright-draft/protocol.ts) を参照してください。`complete` は完了表示を確認済み、`stopped` は途中終了です。保存した場合は `saved` が別のシナリオを指します。作成元の時刻を `recordingRange` に残します。照合には表示条件のほか、入力値の一致（`value`）、選択肢の表示名（`selected`）、チェック状態（`checked`、`unchecked`）を使えます。通しでの検証と承認は別に行います。

外部モデルには `transcript`、`screen`、`screen-image`、`live-screen` の送信許可が必要です。録画と実画面の送信枚数は別々に監査へ記録します。ログイン情報やブラウザの保存状態は API の入出力に含めません。

## シナリオ

`GET /api/capabilities` の `screen.kt` が true の場合に KT を利用できます。質問は `step.review` に保存します。`kind` は start、operation、decision、finish のいずれかで、`prompt` が質問文、`state` が open、later、answered、excluded のいずれかです。回答はシナリオ保存 API で対象ステップと一緒に版管理します。open と later は承認・検証を止め、レビュー用コードを `test.skip` にします。excluded は実行処理を持たないステップとして保存します。

| 操作 | パスと入出力 | 権限 |
| --- | --- | --- |
| 一覧 | `GET /api/assets/:asset/scenarios` で `ScenarioItem[]`。editor未満には承認済みだけを返し、`draft` には公開版を入れる | viewer |
| 作成 | `POST /api/assets/:asset/scenarios`。`ScenarioInput`（`base: null`）を受け取り `ScenarioItem` を返す。`origin: 'human'` | editor |
| 保存 | `PUT /api/assets/:asset/scenarios/:scenario`。`ScenarioInput` を受け取り `ScenarioItem` を返す。`base` が現在の下書きと異なれば409 | editor |
| 削除 | `DELETE /api/scenarios/:scenario` で204 | editor |
| 版の履歴 | `GET /api/scenarios/:scenario/revisions` で `ScenarioRevision[]`（新しい順） | editor |
| 承認 | `POST /api/scenarios/:scenario/approve`。`{ revision }` を受け取り `ScenarioItem` を返す。条件を満たさなければ422で理由を返す | reviewer |
| 生成コード | `GET /api/scenarios/:scenario/code?revision=ID` で `{ files: GeneratedFile[], problems: string[] }` | editor |
| 出力 | `GET /api/scenarios/:scenario/export?audience=review\|approved` でZIPを返す。`approved` は公開版から作る。`review` は下書きから作り、前後の証拠画像を `evidence/<連番>-<ステップID>-before|after.png` に同梱する（ステップIDは英数字・`_`・`-` に限る） | `review` は editor、`approved` は viewer |
| 検証 | `POST /api/scenarios/:scenario/verify`。`{ revision, parameters: Record<string,string>, headed: boolean, allowDestructive: boolean, browser?: 'brave' }` を受け取り `Job` を返す（`scope: 'verify'`）。`parameters` に秘密情報の名前を含めると422 | editor（破壊的操作の許可、Brave の実行と再実行は owner） |
| 検証結果 | `GET /api/scenarios/:scenario/runs` で `ScenarioRun[]`（新しい順） | editor |

### 実行時の変数と検索結果

`GET /api/scenarios/:scenario/export?audience=review&format=script` は、証拠画像とパラメータの例を外した実行用 ZIP を返します。取得権限は元の audience と同じです。直接値や許可先は残ります。ローカルの所有者が出力する対応手順では、Playwright Test のほかに Brave の再生コマンドも含みます。

期待状態の `kind` を `result` にすると、`result.mode` が指すパラメータで期待する表示を選べます。`match` は `target` 内で `text` と完全一致する表示、`empty` はページ内で `result.emptyText` と完全一致する表示を確認します。入力欄と照合で同じ変数を参照できます。

```json
{
  "kind": "result",
  "target": { "role": "table" },
  "text": { "kind": "param", "name": "TICKET_ID" },
  "result": { "mode": "EXPECTED_RESULT", "emptyText": "該当するデータはありません" }
}
```

### Brave での再生

`GET /api/capabilities` の `brave` が true のローカル構成で、`browser` に `"brave"`、`headed` と `allowDestructive` に false を指定します。省略時は従来の専用 Chromium を使います。接続先の許可と対応操作を実行前に検査し、不適合なら422、別の Brave 検証が進行中なら409を返します。拡張機能への接続失敗時に別のブラウザでやり直すことはありません。

ジョブの完了は検証処理が終わったことを示します。合否は `/runs` の該当 `jobId` の `results` で確認してください。不一致は `failed`、以降は `skipped` です。検証画面・一致度・修正候補は null、追加質問は空です。[Brave の操作手順と制限](guide-screen.md)を参照してください。

### 承認の条件（422）

- `origins` が1件以上ある。
- `未確認` のステップがない。
- `human` 以外のステップに、`evidence.before`・`evidence.after`・`segmentIds` のいずれかがある。
- `secrets` と `parameters` の `sensitive` が、プロジェクトに登録済みである。
- 本体に、登録済みの秘密の値が含まれない（伏字の照合で検査）。
- `lintScenario` の問題が0件である。

### 保存の検査（422）

- `parameters` の `kind: 'sensitive'` に `example` を入れられない。
- `expect` と `when` に `secret` 型の値を入れられない。
- 本体に登録済みの秘密の値が含まれる場合は拒否し、伏字にするよう求める。

## 秘密情報

値を返すAPIはありません。値の登録・削除は監査に記録し、値そのものは記録しません。

| 操作 | パスと入出力 | 権限 |
| --- | --- | --- |
| 一覧 | `GET /api/projects/:project/secrets` で `SecretInfo[]`（`setAt` で値が設定済みか判断） | editor |
| 方針の登録・更新 | `PUT /api/projects/:project/secrets/:name`。`SecretInfoInput` を受け取り `SecretInfo` を返す。`name` は `paramNamePattern` に合うこと | owner |
| 値の登録 | `PUT /api/projects/:project/secrets/:name/value`。`{ value }`（4文字以上）を受け取り204を返す。保管庫にだけ書く | owner |
| 削除 | `DELETE /api/projects/:project/secrets/:name` で204（保管庫の値も削除） | owner |
| 検証を許す接続先 | `GET`/`PUT /api/projects/:project/verify-origins`。`{ origins: string[] }` | 参照は editor、更新は owner |

## 能力

`GET /api/capabilities` に `screen: { ocr: boolean, vision: boolean, vault: 'keyring'|'file'|'env'|'memory', llm: boolean }` を追加します。
