# 画面操作の習得

画面共有の録画（ナレーション付き）から操作手順を「シナリオ」として取り出し、レビュー・承認したうえで、Playwright Testのプロジェクトとして出力します。取り込み時に「画面録画」を選ぶと、解析で画面の変化からステップ候補を作り、操作前後の画像、発話、推定の根拠を表示します。

## 仕組み

- **シナリオ。** 各ステップは操作、対象（ロールと名前、ラベルなど画面に見える手がかり）、値、期待状態、目的を持ちます。コードはシナリオからテンプレートで生成し、LLMには書かせません。
- **秘密情報。** パスワード等は名前で参照し、値はOSの資格情報ストア（`KI_VAULT=keyring`、既定）に保存します。画面からは書き込みだけで、値を表示・返却するAPIはありません。文字起こし、モデルへの入力、検証結果、出力物は登録済みの値を伏字にし、出力物に値が残れば出力を止めます。
- **人への依頼。** 多要素認証など自動化しない操作は「人に依頼」のステップにします。画面表示の実行では案内を重ねて表示して待ち、画面なしの実行では完了条件を満たしていなければ止まります。
- **検証。** 所有者が許可した接続先（検証環境）で、シナリオを実際に実行します。要素が見つからないときは修正候補を作り、採用は人が行います。削除・送信などの操作は確認を挟みます。
- **習得ループ。** ナレーションの条件、検証で現れた未知の状態、1つしか観測していない値から、追加質問を作ります。

> **注意：出力が安定しない画面には使えません。** 広告、推薦・ランキング、生成AIの回答やGenerative UIのように、表示の内容や配置が実行のたびに変わる画面では、録画した操作も期待状態も再現の根拠になりません。そうした領域の中の要素を操作・確認する手順は、検証で通っても再実行のたびに結果が変わります。画面の一部に広告などがあっても、操作と確認の対象が実行ごとに変わらない要素（固定の入力欄、ボタン、見出しなど）であれば使えます。

## 録画の取り込みと実行

**URLの記録。** 録画にはURLが写らないため、開くURLと接続先は録画とは別に渡します。画面録画の設定の「URLの記録」に、1行に「録画の時刻 URL」を書くか、ファイルを読み込みます。CLIでは取り込み時に `--navigation <ファイル>` か `--start-url <URL>` を指定します。記録がなければ、解析後の追加質問で最初に開くURLを尋ねます。クエリ（?以降）、フラグメント（#以降）、パスの中のトークンらしい部分は保存しません。時刻はおおよそで構いませんが、大きくずれると、URLの確認が前後の手順に付きます。記録から接続先が2件以上できたときは、操作を許してよいかを追加質問で確認します。

- **Teamsなどの録画。** アドレスバーが写らないか読めないことが多いため、最初に開いたURLを1行入れてください（`--start-url`）。途中の遷移は、クリックの再生で再現されます。
- **Playwrightの録画。** 主フレームの遷移を記録し、そのJSONを渡します。

~~~js
const t0 = Date.now(); // recordVideo を指定したコンテキストで newPage した直後
const navigation = [];
page.on('framenavigated', (frame) => {
  if (frame === page.mainFrame()) navigation.push({ atMs: Date.now() - t0, url: frame.url() });
});
// 録画の後: await writeFile('navigation.json', JSON.stringify(navigation));
~~~

~~~sh
bun run ki import PROJECT_ID screen.mp4 --consent --mode Balanced --capture screen --navigation navigation.json
bun run ki work
bun run ki secret set PROJECT_ID SALES_PASSWORD --origin https://staging.example.com --password-only
bun run ki verify-origins PROJECT_ID https://staging.example.com
bun run ki scenarios ASSET_ID
bun run ki verify SCENARIO_ID --param BASE_URL=https://staging.example.com --param SALES_USER=taro
bun run ki work
bun run ki scenario-export SCENARIO_ID scenario.zip --audience approved
~~~

出力したZIPは展開して `npm i` の後、`KI_PARAM_<NAME>` と `KI_SECRET_<NAME>`（またはOSの資格情報ストア）を設定して `npx playwright test` で実行します。`KI_HEADED=1` で画面を表示し、人への依頼に応じられます。設計は[画面操作の習得 実装計画](screen-operation-plan.md)と[API](screen-operation-api.md)を参照してください。

## 設定

| 設定 | 内容 |
| --- | --- |
| `KI_VAULT` | `keyring`（既定）、`file`（`KI_VAULT_KEY` にBase64で32バイトの鍵）、`env`（`KI_SECRET_<NAME>` の読み取りのみ）、`memory`（試験用） |
| `KI_HEADED`、`KI_ALLOW_DESTRUCTIVE` | 出力したプロジェクトの実行時に、画面表示と破壊的操作の許可を指定 |
