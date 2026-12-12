# 画面操作の習得 API

`docs/screen-operation-plan.md` の実装で追加するAPIです。型は `src/contracts.ts` にあります。認証、権限の判定、409（版の競合）、エラー形式は既存のAPIと同じです。

## 素材

| 操作 | パスと入出力 | 権限 |
| --- | --- | --- |
| 取り込み | `POST /api/projects/:project/assets?consent=yes&mode=Fast&capture=screen`。`capture` は `camera`（既定）か `screen` | editor |
| 素材の詳細 | `GET /api/assets/:asset` の応答の `asset` に `capture: CaptureKind` と `screen: ScreenSettings` を追加 | viewer |
| 画面録画の設定 | `PUT /api/assets/:asset/screen`。`{ capture: CaptureKind, settings: ScreenSettings }` を受け取り、更新した `asset` を返す。`settings.navigation`（URLの記録。`{ atUs, url }` の配列、500件まで）を省くと保存済みの記録を残し、`[]` で消す。URLは接続先とパスだけを保存する | editor |
| 共有範囲の推定 | `POST /api/assets/:asset/screen/detect`。`{ roi }` を返す（保存はしない） | editor |
| 画面解析 | `POST /api/assets/:asset/jobs` に `{ mode, scope: 'screen' }`。`capture: 'screen'` の素材では `scope: 'all'` でも、映像の根拠候補（visual）の代わりに画面解析（screen）を行う | editor |

## シナリオ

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
| 検証 | `POST /api/scenarios/:scenario/verify`。`{ revision, parameters: Record<string,string>, headed: boolean, allowDestructive: boolean }` を受け取り `Job` を返す（`scope: 'verify'`）。`parameters` に秘密情報の名前を含めると422 | editor（`allowDestructive` は owner） |
| 検証結果 | `GET /api/scenarios/:scenario/runs` で `ScenarioRun[]`（新しい順） | editor |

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
