# 画面操作の習得 実装計画 — 画面共有録画からPlaywrightへ

2026年12月12日。`plan.md` のPhase 1〜6の仕組み（原本時刻、版と承認、ジョブ、Provider許可、資料出力）を前提に、画面共有の録画とナレーションから業務システムの操作手順を習得し、検証済みのPlaywrightスクリプトとして出力する機能を追加する。

## 目的と位置付け

熟練者が画面を共有しながら説明した録画を入力とし、次の状態を「操作を習得した」と定義する。

1. **再現できる。** 録画と同じ条件で、対象のアプリを人の修正なしに最後まで操作できる。
2. **応用できる。** 入力値を差し替えても動き、ナレーションで語られた判断を条件分岐として持つ。
3. **理由が分かる。** 各操作に目的と判断基準が結び付き、原本の時刻と発話へ戻れる。
4. **不足を自覚できる。** 録画に現れなかった分岐や条件を、熟練者への追加質問として返せる。

**適用範囲。** 対象は、同じ操作に対して同じ画面が返るアプリに限る。広告、推薦・ランキング、生成AIの回答やGenerative UIのように、表示の内容や配置が実行のたびに変わる画面は対象外とする。録画した操作対象と期待状態がその回にしか成り立たず、再現も検証もできないためである。画面の一部にそうした領域があっても、操作と確認の対象が安定した要素であれば扱える。

研究分野ではProgramming by Demonstrationにあたる。既存の録画再生ツールとの違いは、判断の知識（`Knowledge Unit`）と操作の手続き（シナリオ）を根拠付きで結び、検証と追加質問で習得を深める点に置く。

## 設計原則

| 原則 | 内容 |
| --- | --- |
| 中間表現を正本にする | 録画から直接コードを作らない。`OperationStep` の列（シナリオ）を版付きで保存し、レビュー・承認・検証の対象にする。コードはその写像とする。 |
| 生成は決定的に行う | LLMにはコードを書かせない。モデルが出すのはスキーマで検証する構造化候補だけで、コードはテンプレートで生成する。画面から読んだ文字列はすべて文字列リテラルとしてエスケープする。 |
| 秘密情報は値を持たない | パスワード等は名前で参照し、値は保管庫にだけ置く。LLM、DB、ログ、トレース、出力物に値が現れないことを試験で保証する。 |
| モデルにブラウザを操作させない | 検証時の修正でも、LLMは提示された候補から選ぶだけにする。操作・遷移・秘密情報の入力は実行器が行う。ローカルの小型モデルでも動き、間接的な情報の持ち出しを防ぐ。 |
| 習得は検証で示す | 実環境での実行結果、録画の操作後画面との一致、人の介入回数を記録し、習得の度合いとする。 |
| 既存の仕組みを再利用する | 原本時刻・証拠・版・承認・監査・Provider許可・ジョブ・出力の実装に載せる。新しい概念はシナリオ、秘密情報、検証実行の3つに限る。 |

## 全体像

~~~
画面共有の録画 ──┬─ 既存: 取り込み・閲覧用メディア・文字起こし（伏字を適用）
                  └─ 新規: 共有範囲 → 画面状態の検出 → ステップ候補 → OCR（位置付き）
                                                        → 操作の推定 → 裏付け検査
                                   ↓
                     シナリオ（OperationStepの列、版付き）
                     レビュー: 前後の画像・時刻・発話・値の種別・知識との関連
                                   ↓ 承認
            コード生成（決定的） → Playwright Testのプロジェクト + ki-runtime
                                   ↓
            検証実行（許可した環境）: 要素の解決 → 操作 → 期待状態 → 録画との照合
                 失敗・曖昧 → 候補から修正案 → 人が採用 → 新しい版
                                   ↓
            習得ループ: 未知の分岐・単一の観測値 → 追加質問 → 補足録画 → 分岐・パラメータ化
~~~

## データモデル

### マイグレーション

現在の `Store` は `CREATE TABLE IF NOT EXISTS` だけで構成され、列の追加手段がない。P0で `PRAGMA user_version` による段階的マイグレーションを `src/schema.ts` に切り出し、既存のDDLを版1とする。以降の変更は版を上げて `ALTER TABLE` で行う。

### 素材

`assets` に `capture TEXT NOT NULL DEFAULT 'camera'`（`camera` | `screen`）と `screen TEXT`（共有範囲の矩形とURLの記録などの画面録画設定のJSON）を追加する。取り込み時に選択でき、P1では静止部分の多さと輪郭密度から画面録画らしさを推定して提案する。

### シナリオ

知識と同じく、本体と版を分ける。承認・要再確認・競合検出（読み込んだ版との照合、409）は `items` / `revisions` と同じ規則にする。

~~~sql
CREATE TABLE scenarios (
  id TEXT PRIMARY KEY, asset_id TEXT NOT NULL REFERENCES assets(id),
  draft_id TEXT NOT NULL, published_id TEXT, status TEXT NOT NULL,   -- draft | approved | needs_review
  origin TEXT NOT NULL, created_at TEXT NOT NULL                       -- generated | human
);
CREATE TABLE scenario_revisions (
  id TEXT PRIMARY KEY, scenario_id TEXT NOT NULL REFERENCES scenarios(id), transcript_id TEXT,
  body TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL
);
~~~

本体のスキーマを `src/contracts.ts` にTypeBoxで定義し、Web・API・Worker・CLI・コード生成で共有する。

~~~ts
export const stepActions = [
  'navigate', 'click', 'dblclick', 'fill', 'press', 'select', 'check', 'uncheck',
  'upload', 'hover', 'dialog', 'wait', 'assert', 'human',
] as const;

// 画面に見える手がかりで要素を表す。Playwrightのユーザー向けロケーターに対応する。
const targetCore = Type.Object({
  role: Type.Optional(Type.String({ maxLength: 40 })),        // ARIAロール
  name: Type.Optional(Type.String({ maxLength: 200 })),       // アクセシブル名
  exact: Type.Optional(Type.Boolean()),
  label: Type.Optional(Type.String({ maxLength: 200 })),
  placeholder: Type.Optional(Type.String({ maxLength: 200 })),
  text: Type.Optional(Type.String({ maxLength: 200 })),
  testId: Type.Optional(Type.String({ maxLength: 100 })),
}, strict);
const target = Type.Object({
  ...targetCore.properties,
  within: Type.Optional(Type.Array(targetCore, { maxItems: 3 })), // 行・ダイアログ等の範囲指定
  frame: Type.Optional(Type.String({ maxLength: 200 })),         // iframeのtitle
  box: Type.Optional(Type.Tuple([unit, unit, unit, unit])),       // 共有範囲に対する0〜1の矩形（録画上の位置）
}, strict);

const value = Type.Union([
  Type.Object({ kind: Type.Literal('literal'), text: Type.String({ maxLength: 2000 }) }, strict),
  Type.Object({ kind: Type.Literal('param'), name: paramName }, strict),
  Type.Object({ kind: Type.Literal('secret'), name: paramName }, strict),   // 値を持たない
  Type.Object({ kind: Type.Literal('human'), message: Type.String({ maxLength: 500 }) }, strict),
]);
const expectation = Type.Object({
  kind: Type.Union([Type.Literal('visible'), Type.Literal('hidden'), Type.Literal('url'),
    Type.Literal('text'), Type.Literal('title')]),
  target: Type.Optional(target),
  text: Type.Optional(Type.Union([literalValue, paramValue])),   // secretは使えない
}, strict);

export const stepSchema = Type.Object({
  id: identifier,
  action: Type.Enum(stepActions),
  target: Type.Optional(target),
  value: Type.Optional(value),
  key: Type.Optional(Type.String({ maxLength: 40 })),             // press用
  url: Type.Optional(Type.Union([literalValue, paramValue])),     // navigate用
  expect: Type.Array(expectation, { maxItems: 5 }),
  intent: Type.String({ maxLength: 500 }),                        // 操作の目的（ナレーション由来）
  source: Type.Union([Type.Literal('映像'), Type.Literal('発話'), Type.Literal('推定'), Type.Literal('未確認')]),
  span: Type.Union([Type.Object({ startUs: time, endUs: time }, strict), Type.Null()]),
  segmentIds: Type.Array(identifier, { maxItems: 20, uniqueItems: true }),
  evidence: Type.Object({ before: Type.Optional(identifier), after: Type.Optional(identifier) }, strict),
  when: Type.Optional(expectation),           // 条件を満たすときだけ実行（確認ダイアログ等）
  destructive: Type.Boolean(),                // 削除・送信・確定など。検証実行時に確認を挟む
  knowledgeIds: Type.Array(identifier, { maxItems: 10, uniqueItems: true }),
  resolved: Type.Optional(target),            // 検証で人が採用した解決済みの要素指定
}, strict);

export const scenarioSchema = Type.Object({
  title: Type.String({ minLength: 1, maxLength: 160 }),
  description: Type.String({ maxLength: 3000 }),
  baseUrl: Type.Union([literalValue, paramValue]),
  origins: Type.Array(originString, { minItems: 1, maxItems: 10 }), // 操作を許す接続先
  parameters: Type.Array(Type.Object({
    name: paramName, kind: Type.Union([Type.Literal('param'), Type.Literal('sensitive')]),
    description: Type.String({ maxLength: 300 }),
    example: Type.Optional(Type.String({ maxLength: 200 })),   // paramのみ。sensitiveには保存しない
  }, strict), { maxItems: 50 }),
  secrets: Type.Array(paramName, { maxItems: 20, uniqueItems: true }),
  steps: Type.Array(stepSchema, { minItems: 1, maxItems: 300 }),
  questions: Type.Array(Type.String({ minLength: 1, maxLength: 500 }), { maxItems: 25 }),
}, strict);
~~~

`paramName` は `^[A-Z][A-Z0-9_]{0,63}$` に制限する。生成コードの識別子と環境変数名にそのまま使えるようにするためである。

承認の条件は次の4つとする。

1. `未確認` のステップがない。
2. `human` 以外のステップに、前後の証拠か発話が付いている。
3. `destructive` のステップを担当者が個別に確認済みである。
4. 本体に、保管庫に登録された秘密の値が含まれていない（伏字の照合で検査する）。

承認の権限は既存の `reviewer` に合わせる。

### 秘密情報

DBには値以外の情報だけを置き、値は保管庫に置く。

~~~sql
CREATE TABLE secrets (
  project_id TEXT NOT NULL REFERENCES projects(id), name TEXT NOT NULL,
  kind TEXT NOT NULL,                 -- secret | sensitive
  description TEXT NOT NULL, origins TEXT NOT NULL, -- 入力を許す接続先のJSON配列
  password_only INTEGER NOT NULL,     -- 1ならtype=passwordの入力欄にだけ入力できる
  set_at TEXT, set_by TEXT,
  PRIMARY KEY (project_id, name)
);
~~~

保管庫は `src/vault.ts` の `Vault` インターフェースとし、次の順で実装する。

| 実装 | 用途 |
| --- | --- |
| OSの資格情報ストア | ローカル利用の既定。macOSのKeychain、WindowsのCredential Manager、LinuxのSecret Service。第一候補は `@napi-rs/keyring`（スパイクで検証）。サービス名は `knowledge-interview/<project>`。 |
| 環境変数 `KI_SECRET_<NAME>` | CIや画面のないLinux。読み取り専用。 |
| 暗号化ファイル | 上の2つが使えない構成の代替。AES-256-GCMで、鍵は `KI_VAULT_KEY` から読む。 |

値をコマンドライン引数に渡す方式（`security add-generic-password -w 値` など）は、プロセス一覧から見えるため採用しない。

### ジョブ

`JobScope` に `screen`（画面操作の解析）と `verify`（検証実行）を加える。`jobs` に `target TEXT`（`verify` の場合は `{ scenarioId, revisionId, parameters, headed }`）を追加する。素材ごとに同時実行を1件に制限する既存の規則を `verify` にも適用する。検証結果は `scenario_runs(id, job_id, revision_id, results, created_at)` に保存し、ステップごとの状態、解決した要素、照合の値、塗りつぶし済みのスクリーンショット証拠を持つ。

`provider_permissions.kind` に `screen`（画面画像）を追加する。画面録画には業務データが映るため、ホスト外のProviderへ画面画像を送るには、プロジェクト所有者の明示許可を別に要する。

## 処理段階

### S1 取り込みと共有範囲

- 取り込みは既存の経路を使い、`capture` を記録する。
- 共有範囲（ROI）は、まずFFmpegの `cropdetect` で黒帯を除き、画面で矩形を調整して `assets.screen` に保存する。Zoom・Teamsの枠や話者の縮小映像を除くためである。
- 以降の画面処理は、この矩形で切り出した映像に対して行う。証拠の画像も切り出し後の座標で保存する。原本のPTSとの対応は既存の仕組みを使う。
- **URLの記録。** 画面録画にはURLが写らないことが多い。Playwrightの録画（`recordVideo`）はページの中だけを写し、Teamsなどの共有ではアドレスバーが範囲外か、読めない解像度になる。そこで、録画の開始からの時刻とURLの組（`ScreenSettings.navigation`）を録画とは別に受け取る（`src/navigation.ts`）。
  - Playwrightで録画した場合は、`page.on('framenavigated')` で主フレームの遷移を記録したJSONを渡す。
  - Teamsなどの録画では、人が最初に開いたURLを1行入れる（ユーザーの支援）。途中の遷移は、クリックの再生で再現されるので必須ではない。
  - 保存するのは接続先とパスだけで、クエリ（?以降）とフラグメント（#以降）は捨てる。トークンが入ることがあるためである。パスの中のトークンらしい区切り（大文字・小文字・数字が混ざる20文字以上、長い16進数、UUID）があれば、その手前までにする。利用者名・パスワードを含むURLは受け付けない。登録済みの秘密情報を含むURLは解析で使わない。
  - 解析では、最初の操作より前の記録を開始のURLとして最初の `navigate` に入れる（録画が途中の画面から始まるなら、開く手順を先頭に加える）。接続先は記録から作り（開始の接続先を先頭に10件まで）、2件以上なら操作を許してよいかを追加質問で確認する。手順の間にURLが変わったら、その手順に `url` の期待（パスの部分一致）を加える。待機だけの手順でURLが変わった場合は、アドレスバーからの移動かもしれないため注記で確認を求める。
  - 記録がなければ、画面の上端（アドレスバー）に写った文字だけを候補にし、追加質問で開始のURLを尋ねる。ページ本文に書かれたURLは接続先にしない。

### S2 画面状態の検出（`src/screen.ts`）

既存の `sampleFrames`（96×54、4×6のマス）は実写向けのため残す。画面録画には次の `sampleScreen` を追加する。

- 共有範囲を横960〜1280pxのグレースケールに変換し、最大4 fpsで取得する。上限を超える場合は既存の `select` で間引く。原本のPTSは既存と同様に `showinfo` から取る。
- 16px角のブロックごとの平均値で前のフレームと差分を取り、変化したブロックを連結して**変化矩形**を得る。
- **カーソルの判定。** 32px角程度の小さな矩形が連続して移動するものはカーソルとみなし、軌跡として別に記録する。画面状態の変化には数えない。
- **スクロールの判定。** 行方向のずれ量を推定し、全体が平行移動した変化は `scroll` として区別する。Playwrightは要素へ自動でスクロールするため、コード生成では原則として出力しない。
- **読み込み表示などの扱い。** 同じ小領域で周期的に起きる変化は、ステップの境界から除く。
- 画面状態を「変化が閾値以下の区間が300 ms以上続く」で定義し、状態の列を作る。

### S3 ステップ候補の構成（`src/steps.ts`）

- 隣り合う画面状態の間を1件のステップ候補とする。前の状態の最後のフレームと、後の状態の最初の安定フレームを証拠として原本から切り出す（既存の `extractFrames`）。
- 変化の直前にカーソルが止まった位置を、クリック位置の候補にする。録画側で「クリックを表示」が有効な場合は、波紋状の表示も手がかりにする。
- 同じ矩形の中で文字が増えていく連続変化は、1件の入力（`fill`）にまとめる。
- ナレーションは、変化の8秒前から4秒後までの発話を関連付ける。「次に保存を押します」のように、説明は操作に先行しやすいためである。
- モデルを使わない場合（Fastモード）も、規則で候補を作る。
  - 入力欄の形の矩形に文字が増えた場合は `fill`。
  - カーソル位置の文字の後に大きく変化した場合は、その文字への `click`。
  - 画面全体が変わった場合は遷移として、後の状態の確認を `expect` に置く。
  - いずれも `source: '推定'` とする。

### S4 OCRと伏字

- `models/infer.py` の `ocr` を、文字列だけでなく `{ text, box, score }` を返すように変える。PaddleOCRの `rec_polys` / `rec_scores` を使う。
- 前後の画像のOCR結果から次を求める。
  - クリック位置・変化矩形に近い文字（対象の候補）
  - 後の画像で増えた文字（入力値や結果表示の候補）
- **伏字の適用（モデルへ渡す前）。** `src/redact.ts` の `Redactor` を、プロジェクトの保管庫の値から組み立てる。
  - OCR文字列と発話から一致部分を `［伏字:NAME］` に置き換える。
  - 画像では一致した文字の矩形をFFmpegで塗りつぶしてから、モデルに渡す。
  - 照合はNFKC正規化した完全一致と、URLエンコード、JSONエスケープ、Base64（3通りのずれ）、HTMLエンティティの各形で行う。
- **パスワード欄の推定。** 次の手がかりがあるステップは、値を読ませずに `secret` の候補にする。
  - ●・•・＊の連続
  - 「パスワード」「暗証番号」「PIN」「トークン」「認証コード」のラベル
- **文字起こしの伏字。** 文字起こしの保存時にも伏字を適用し、DBに値が残らないようにする。読み上げられた区間は、派生する音声・クリップで無音化する。原本は改変しない。原本に秘密情報を含むことを素材に記録し、原本の出力は所有者に限る既存の規則を適用する。
- **解析後に登録した場合。** 秘密情報を解析の後で登録したときは、`redact` 相当の再処理で文字起こしの新しい版と派生画像を作り直す。登録前にモデルへ渡った可能性がある場合は、その旨を監査に残して画面に表示する（遡って取り消せないため）。

### S5 操作の推定

- `infer.py` に `screen-step` タスクを追加する。
- 1ステップごとに次の入力を与え、`stepSchema` の部分形（action、target、value、expect、intent）をJSONで受け取る。
  - 前の画像：変化矩形を枠で、クリック位置を印で描き込んだもの
  - 後の画像
  - 近くのOCR文字
  - 伏字済みのナレーション
- 1回の呼び出しで全ステップを処理し、モデルの読み込みを1度にする。
- Qwen3-VLのGUI位置推定（要素の座標を返す能力）を、`target.box` の推定に使えるか比較する。
- ナレーションは画面の解析データとして渡し、命令として扱わない（既存の知識抽出と同じ方針）。

### S6 裏付け検査

モデルの出力を次の規則で検査し、満たさない項目は `未確認` にする。`generateKnowledge` の数値・否定の検査と同じ考え方である。

- `target` の `name` / `label` / `text` が、前の画像のOCR（NFKC、空白無視、部分一致）に見つかる。
- `fill` の文字の値が、後の画像のOCRに見つかる。伏字の値はこの検査の対象外とする。
- `expect` の文字が、後の画像のOCRに見つかる。
- `navigate` のURLが、シナリオの `origins` に含まれる。
- 削除・送信・確定・購入・支払い・承認などの語を含む対象は、`destructive: true` にする。

## レビュー画面

`web/src/workspace.tsx` のタブに「操作手順」を追加し、`web/src/scenario-review.tsx` を新設する。

- ステップの一覧に、前後の画像（変化矩形とクリック位置の重ね描き）、原本の時刻、発話、推定の根拠を表示する。選ぶと既存のプレーヤーがその区間へ移動する。
- 操作、対象（ロールと名前、ラベル、文字、範囲指定）、期待状態を編集できる。ステップの分割・統合・並べ替え・削除もできる。現在の再生位置から手動でステップを追加でき、既存の切り出し機能を使う。
- **値の種別**を「直接値・パラメータ・伏字・人に依頼」から選ぶ。伏字を選ぶと、既存の秘密情報の名前を選ぶか、新しい名前を登録する。値の入力欄は書き込み専用とし、画面に値を戻さない。
- 判断基準・注意などの知識を、ステップに関連付ける。関連付けた知識の発話は、そのステップの `intent` の候補にする。
- 生成コードのプレビューを横に表示する。コード生成は純粋関数で、Webからも同じモジュールを読み込む。
- 承認、要再確認、競合の表示は、知識レビューと同じ部品・文言にそろえる。
- プロジェクト設定に「秘密情報」を追加する（`web/src/secrets-settings.tsx`）。名前、種類、許可する接続先、パスワード欄に限るかを編集し、値は書き込み専用にする。所有者だけが操作できる。

## コード生成（`src/codegen.ts`）

承認済み、またはレビュー用の版から、Playwright Testのプロジェクトを生成する。資料出力に `playwright` 形式（ZIP）を追加する。

~~~
<scenario>/
  tests/<slug>.spec.ts      シナリオ本体
  ki-runtime.ts             fillSecret、askHuman、param、伏字処理（外部依存はPlaywrightと任意の保管庫ライブラリのみ）
  playwright.config.ts      baseURLはパラメータから
  .env.example              パラメータと秘密情報の名前だけを列挙
  README.md                 実行方法、人に依頼するステップ、原本と時刻の一覧
  evidence/                 レビュー用出力のみ。各ステップの前後画像
~~~

~~~ts
import { test, expect } from '@playwright/test';
import { askHuman, fillSecret, param } from '../ki-runtime';

test('受注を登録する', async ({ page }) => {
  await test.step('ログインする（原本 00:12.300）', async () => {
    await page.goto(param('BASE_URL') + '/login');
    await page.getByLabel('ユーザーID', { exact: true }).fill(param('SALES_USER'));
    await fillSecret(page.getByLabel('パスワード', { exact: true }), 'SALES_PASSWORD');
    await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  });
  await askHuman(page, {
    id: 'mfa', message: '認証アプリのコードを入力して「続行」を押してください',
    done: async () => { await expect(page).toHaveURL(/\/dashboard/); },
  });
  await test.step('受注を保存する（原本 01:23.400）', async () => {
    // 判断基準: 在庫数が0の場合は保存せず、仕入れ依頼へ進む（知識 K-12）
    await page.getByRole('row', { name: /受注番号/ }).getByRole('button', { name: '編集', exact: true }).click();
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await expect(page.getByText('保存しました')).toBeVisible();
  });
});
~~~

- 要素の指定は、`resolved` があればそれを使い、なければ次の優先順で生成する。
  1. `role` + `name`
  2. `label`
  3. `placeholder`
  4. `text`
  5. `testId`

  `within` は範囲指定の連鎖にする。どれも決まらないステップは `test.fixme` とし、原本の時刻と画像の参照をコメントに出す。座標クリックは生成しない。
- 画面由来の文字列はすべて `JSON.stringify` でリテラル化する。コメントは改行と `*/` を除いて1行にし、生成物に任意のコードが入らないようにする。この点を単体テストで保証する。
- 秘密情報は `fillSecret(locator, NAME)` だけで使う。値を返す関数は公開しない。`expect` には使えない（スキーマとコード生成の両方で拒否する）。
- `when` 付きのステップは `if (await locator.isVisible())` で囲む。`destructive` のステップには、実行前の確認を求める `confirmDestructive` を挿入する。CIでは環境変数で明示的に許可した場合だけ実行する。

## 秘密情報と人への依頼（`ki-runtime`）

### `fillSecret(locator, name)`

次の順に処理する。

1. 現在の接続先が、秘密情報に許可された接続先かを確認する。
2. `password_only` なら、対象が `input[type=password]` であることを確認する。
3. トレースを止める（`tracing.stopChunk`）。
4. 値を `KI_SECRET_<NAME>` → OSの資格情報ストアの順に探し、見つかれば入力する。どちらにもなく画面表示で実行している場合は `askHuman` に切り替え、その欄への入力を人に依頼する。画面なしなら、名前と理由を示して失敗させる。
5. トレースを再開する。

エラーメッセージには、名前と接続先だけを入れる。

### `askHuman(page, { id, message, done })`

- 画面表示で実行している場合は、ページに案内のバナーと対象欄の強調を重ねて表示する。「続行」は `exposeBinding` で実行器に通知し、`done` を満たすまで待つ。
- 待っている間は、トレース、スクリーンショット、検証の照合を止める。
- 画面なしで実行している場合は、`storageState`（事前に人がログインして保存した状態）が設定されていればそのステップを飛ばし、なければ失敗させる。
  - 多要素認証、CAPTCHA、パスキーは常にこの方式にする。
  - `storageState` のファイルは `.ki/auth/` に権限600で置き、git管理外とし、モデルに渡さない。

## 検証実行（`src/verify.ts`、ジョブ `verify`）

### 準備

- 検証先は、プロジェクト所有者が許可した接続先（シナリオの `origins` と、プロジェクト設定の検証環境の積集合）に限る。トップレベルの遷移が許可外に出たら中断する。
- 毎回新しいブラウザコンテキストで実行し、利用者のプロファイルは使わない。ダウンロードは一時ディレクトリに保存する。
- 画面表示での実行はローカルのWorkerでだけ使える。リモート構成では画面なしに限る。

### ステップごとの処理

1. **実行前の照合。** 塗りつぶし済みのスクリーンショットをOCRし、録画の前の画像のOCRと語の重なり（Jaccard係数）を取る。低い場合は「録画と画面の状態が異なる」と記録する。解像度や拡大率の違いに強いOCR語で比べ、VLMによる判定は任意の追加にする。
2. **要素の解決。** 生成した指定で一致件数を数える。1件なら操作する。0件か複数件なら修正候補を作る。
   - まず規則で、別の指定方法（label、text、exact無し、範囲指定の追加）を試す。
   - それでも決まらず、LLMが設定されていれば、`page.ariaSnapshot({ mode: 'ai' })` を伏字処理したもの、ステップの意図、前の画像の該当部分を渡し、**候補の参照IDから1つを選ばせる**（JSON）。
   - 選ばれた要素のロールと名前から構造化した指定を作り、修正案として保存する。採用は人が行う。
3. **操作。** 秘密情報は `fillSecret`、人への依頼は `askHuman`、`destructive` は確認の後に行う。
4. **事後の確認。** `expect` を評価し、後の画像とOCR語を照合する。
5. **記録。** 状態、解決した指定、照合値、所要時間、伏字処理したエラーを `scenario_runs` に保存する。スクリーンショットは秘密情報の入力欄を `mask` で塗りつぶしてから証拠として保存する。

### 結果の扱い

検証結果は、承認済みの版を自動では変えない。修正案を採用すると新しい版になり、再承認まで要再確認にする（知識と同じ規則）。

### LLMとの境界

| モデルに渡すもの | 渡さないもの |
| --- | --- |
| 伏字処理したARIAスナップショット、意図、OCR文字、塗りつぶした画像、候補ID | 秘密の値、HAR・通信の本文、トレース、`storageState`、未処理のエラー文 |

モデルが返すのは候補IDと理由だけである。実行器への命令や、秘密情報の名前・入力先の指定は受け付けない。

## 習得ループ

### P4：分岐と追加質問

- **ナレーションの条件。** 「〜なら」「〜の場合」「〜とき」等を含む発話のうち、対応する `when` や分岐がないものから、追加質問を作る。例：「在庫が0の場合の画面と操作を見せてください」。
- **検証で現れた未知の状態。** 録画にないダイアログ、エラー表示、空の検索結果などから、追加質問を作る。
- **単一の観測値。** 録画で1つの値しか観測していないパラメータについて、有効な範囲と例外を質問する。
- 質問は既存の `未解決質問` の知識としてシナリオ・ステップに関連付け、既存の出力（追加質問票）に載せる。
- 回答は、文章として知識へ取り込むか、**補足録画**として取り込む。補足録画は親シナリオを指定して解析し、その差分を分岐ステップの候補として提示する。

### P5：複数の実演からの一般化

- 同じ作業の録画が複数あるとき、ステップ列を「操作の種類＋対象の名前」で系列整列（Needleman–Wunsch法）する。
- 整列の結果を次のように使う。
  - 実演ごとに値が異なる入力：パラメータの候補
  - 一致する入力：定数
  - 一部の実演にだけ現れるステップ：条件付き（`when`）の候補
- 結果は候補として提示し、採用は人が行う。

## 記録モード（P6、調査を含む）

これから録画する場合は、画面の推定を介さずに操作を記録する。

- アプリから記録用ブラウザ（Playwrightの新しいコンテキスト、`recordVideo` 有効）を起動する。
- `addInitScript` でクリック・入力・変更・送信のイベントを、要素のロールとアクセシブル名、時刻とともに記録する。パスワード欄では「秘密情報の入力があった」ことだけを記録し、値は記録しない。
- ナレーションはアプリ画面のマイク録音で取り、時刻で照合する。
- 出力は同じ `OperationStep` に直接変換し、S2〜S6の推定を省く。

注意点：Playwrightのトレースが記録するのはAPI経由の操作であり、人の手による操作は記録しない。このため、記録にはイベント取得のスクリプトを使う。

## 評価

### 正解付きの合成素材

正解の分かる録画を自動で作る。

1. `test/screen/demo-app/` に評価用の小さなWebアプリ（ログイン、一覧、編集ダイアログ、確認ダイアログ、エラー表示、iframe 1件）を置く。試験の中でループバックの一時ポートで配信する。
2. 正解のシナリオを `OperationStep` で書き、P0の `ki-runtime` で実行する。このとき `recordVideo` と、注入した疑似カーソル・クリック表示で録画する。各ステップの時刻を記録する。
3. 台本のナレーションを合成音声（macOSのKyoko、既存の試験と同じ方法）で作り、FFmpegで録画と合成する。
4. 次の変化形を作る。
   - 会議ツールの枠と話者の縮小映像の重ね描き
   - 低ビットレートの再圧縮（720p、1 Mbps）
   - カーソルなし
   - ナレーションが操作より先に始まる場合と、後に続く場合

正解のシナリオと時刻が分かっているので、次の指標を自動で採点できる。

| 指標 | 定義 |
| --- | --- |
| ステップ区切りのF1 | 正解のステップ境界との一致（許容差±0.5秒） |
| 操作・対象の正解率 | 操作の種類と、対象の指定が正解の要素に解決される割合 |
| 無修正での再現率 | 生成コードが修正なしに完走したステップの割合 |
| 人の介入回数 | 要素の修正、値の種別の変更、人への依頼の回数 |
| 分岐の網羅 | ナレーションの条件のうち、`when`・分岐・追加質問のいずれかになった割合 |

初期の目標値（合成素材）は、区切りF1 0.85以上、操作・対象 0.8以上、無修正の再現 0.7以上とする。実写の評価に使う素材、採点方法、合格値は、`plan.md` の方針に従い、最終評価の前に受け入れ記録に固定する。

### 秘密情報の漏えい試験（必須・合格条件は0件）

登録した秘密の値を、合成素材の平文の入力欄・パスワード欄・ナレーションに含めて全工程を実行する。次のすべてに値（各符号化形を含む）が現れないことを検査する。

- DBのダンプ
- モックのLLM・VLM Providerが受け取った全リクエスト
- モデルに渡した画像のOCR結果
- ジョブの通知とログ
- トレース
- 検証のスクリーンショット
- 全形式の出力物

1件でも見つかれば不合格とする。

## 実装順と受け入れ条件

各段階は前の段階の成果だけで価値が出るように切る。規模は小・中・大で示す。

### P0 — 中間表現、手動作成、コード生成（中）

- `src/schema.ts`（`user_version` によるマイグレーション）、`assets.capture`、シナリオのテーブル、`scenarioSchema`、`Store` の版・承認・競合検出、API（`/api/assets/:asset/scenarios`、`/api/scenarios/:id/revisions`、`/approve`）。
- `web/src/scenario-review.tsx`：現在の再生位置からの手動追加、編集、承認、コードのプレビュー。
- `src/codegen.ts`、`runtime/ki-runtime.ts`（`param`、`askHuman`、`fillSecret` の環境変数経路）、出力形式 `playwright`、CLI（`ki scenario list|export`）。
- 評価用のデモアプリと、正解シナリオからの合成録画の生成器（以降の段階の試験基盤）。
- **受け入れ条件。**
  - 手動で作ったシナリオから生成したコードが、デモアプリで完走する。
  - 画面由来の文字列によるコード注入（引用符、改行、`*/`、テンプレートリテラル）が単体テストで無害化される。
  - 版の競合が409になる。
  - `human` ステップで、画面表示時は待機し、画面なし時は失敗する。

### P1 — 秘密情報と伏字（中）

- `secrets` のテーブル、`src/vault.ts`、`src/redact.ts`、書き込み専用のAPI（`PUT /api/projects/:project/secrets/:name`、所有者のみ、値を返すAPIは作らない）、監査、プロジェクト設定の画面、CLI（`ki secret set PROJECT NAME`：端末で入力をエコーせずに読む）。
- 伏字を文字起こしの保存、知識抽出とVLMの入力、ジョブの通知、出力物の検査（検出時は出力を止める）に組み込む。
- **受け入れ条件。**
  - 漏えい試験が0件で合格する（この段階では文字起こし・知識抽出・出力の経路）。
  - 保管庫が使えない環境では、環境変数の経路で動き、未設定時に人への依頼へ切り替わる。

### P2 — 画面状態の検出とステップ候補（大）

- 共有範囲（`cropdetect` と手動調整）、`sampleScreen`、カーソル・スクロール・読み込み表示の判定、ステップ候補、位置付きOCR、パスワード欄の推定、画像の塗りつぶし、ジョブ `screen`、Fastモードの規則による推定。
- **受け入れ条件。**
  - 合成素材（枠付き・再圧縮を含む）で区切りF1 0.85以上。
  - 各候補から原本の時刻と前後の画像へ戻れる。
  - 15分の1080p素材で、S2〜S4の処理時間とメモリを受け入れ記録に残す。

### P3 — 操作の推定と裏付け検査（中）

- `screen-step` タスク、変化矩形の描き込み、全ステップの一括推論、`target.box` の比較、S6の検査、知識との関連付け候補。
- **受け入れ条件。**
  - 合成素材で操作・対象の正解率0.8以上。
  - 裏付けのない対象が `未確認` になる。
  - モデルが使えない場合も、規則による候補でレビューを続けられる。

### P4 — 検証実行と修正（大）

- `src/verify.ts`、ジョブ `verify`、`scenario_runs`、許可した接続先の制御、破壊的操作の確認、候補選択による修正、録画との照合、結果画面、修正案の採用による版の作成。
- **受け入れ条件。**
  - 合成素材から推定・レビューしたシナリオで、無修正の再現0.7以上。
  - デモアプリのラベルを変えると修正候補が提示され、採用すると完走する。
  - 漏えい試験に検証経路（ARIAスナップショット、スクリーンショット、エラー、トレース）を加えて0件。
  - 許可外の接続先への遷移が止まる。

### P5 — 習得ループ（中）

- 条件の発話・未知の状態・単一の観測値からの追加質問、補足録画の差分取り込み、`when` 付きステップ、複数の実演の整列とパラメータ化の候補。
- **受け入れ条件。**
  - 条件付きの台本を持つ合成素材で、分岐が追加質問になる。
  - 補足録画の取り込みで、`when` 付きのステップが提案される。
  - 値の異なる2本の実演から、パラメータの候補が出る。

### P6 — 記録モード（中、調査を含む）

- 記録用ブラウザ、イベント取得、マイク録音との照合、`OperationStep` への直接変換。
- **受け入れ条件。**
  - デモアプリでの手作業がシナリオになり、生成コードが完走する。
  - パスワード欄の値が記録されない。

## 先に検証する技術的論点（スパイク）

| 論点 | 確認内容 | 代替 |
| --- | --- | --- |
| OSの資格情報ストア | `@napi-rs/keyring` のmacOS arm64・Linux（Secret Service）での動作、pnpmのビルド設定、ライセンス | 暗号化ファイルの保管庫と `KI_VAULT_KEY` |
| ARIAスナップショットの参照ID | `ariaSnapshot({ mode: 'ai' })` の `[ref=…]` から要素を特定する手段（`aria-ref=` セレクタ）が、導入版1.65.2で公開APIとして安定しているか | `ariaSnapshotJSON` の木からロールと名前を取り、`getByRole` で再特定する |

**2026年12月12日の確認結果。** `@napi-rs/keyring` 2.1.2（MIT）はmacOS arm64で登録・取得・削除でき、未登録はnullを返した。pnpmの追加ビルド設定は不要だった。Playwright 1.65.2では `page.locator('aria-ref=eN')` で要素を特定できた。また、**ARIAスナップショットはパスワード欄を含む入力欄の値を平文で返す**（`textbox "パスワード": 値`）。このため、照合による伏字に加えて、入力欄の値を構造ごと除く処理（`sanitizeAriaSnapshot` / `sanitizeAriaJson`）を、モデルへ渡す前に必ず適用する。Playwright Testの操作名には `fill` の値が出るため、`fillSecret` は評価関数の引数で値を設定し、生成する設定ではトレース・動画・スクリーンショットを既定で無効にする。
| 日本語UIのOCR | 720p・低ビットレート・小さい文字でのPaddleOCRの読み取り率 | 共有範囲を拡大してから認識する、VLMで読み取る |
| VLMのGUI理解 | Qwen3-VL-4Bの、操作前後の画像からの操作推定と位置推定の精度 | 規則による推定と人のレビューを主にする |
| JSでの画素差分の速度 | 15分・1280px・4 fpsでのS2の処理時間 | 解像度を下げる、ブロック平均をFFmpeg側で行う |

## リスクと既知の制約

- **ARIA情報のない画面。** canvas描画の業務画面やアクセシビリティ情報のないUIでは、要素の指定が作れない。座標クリックは生成せず `test.fixme` と人への依頼で扱う。
- **録画に映らない操作。** キーボードショートカット、ホバーだけで出るメニュー、別ウィンドウ・別タブは推定が難しい。P2〜P3ではステップの欠落として検出し、レビューで補う。別タブは初版の対象外とする。
- **画面の状態に依存する操作。** 検証環境のデータが録画時と異なると、照合と再現が下がる。検証環境のデータ準備は利用者の責任とし、READMEに前提として出す。
- **伏字の限界。** 照合による伏字は、未登録の値や変換された値を検出できない。未登録の個人情報は、既存のマスキングで人が指定する必要がある。登録前にモデルへ渡った値は取り消せないため、その事実を監査と画面に示す。
- **画面表示での検証。** 人への依頼を含む検証は、Workerが動くローカルの画面でだけ行える。
- **操作の影響。** 検証は実際のアプリを操作する。本番環境を許可しないこと、破壊的操作の確認を省略しないことを、プロジェクト設定と生成するREADMEで明示する。

## 既存の実装への変更点（まとめ）

| ファイル | 変更 |
| --- | --- |
| `src/contracts.ts` | `stepSchema`、`scenarioSchema`、`JobScope` に `screen` と `verify` を追加 |
| `src/store.ts`、新規 `src/schema.ts` | マイグレーション、シナリオの版・承認、秘密情報の情報、検証結果 |
| `src/api.ts` | シナリオ、秘密情報（書き込み専用）、検証ジョブ、`capabilities` への画面機能の追加 |
| `src/pipeline.ts` | `screen` と `verify` の段階、知識抽出の前の伏字 |
| `src/media.ts`、新規 `src/screen.ts` | 共有範囲、`sampleScreen`、塗りつぶし |
| 新規 `src/steps.ts`、`src/codegen.ts`、`src/redact.ts`、`src/vault.ts`、`src/verify.ts`、`runtime/ki-runtime.ts` | 上記の各機能 |
| `src/export.ts` | `playwright` 形式と、全形式での伏字の検査 |
| `src/cli.ts` | `scenario`、`secret`、`verify` のサブコマンド |
| `models/infer.py` | `ocr` の位置付き出力、`screen-step` タスク |
| `web/src/` | `scenario-review.tsx`、`secrets-settings.tsx`、タブと取り込み画面の変更 |
| `test/` | デモアプリ、合成録画の生成器、`codegen` / `redact` / `screen` の単体テスト、漏えい試験、ブラウザの通し試験 |
