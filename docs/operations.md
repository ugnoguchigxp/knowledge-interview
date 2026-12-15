# 運用

起動、Docker、Linuxへの導入、運用設定、バックアップをまとめます。基本の導入はREADMEを参照してください。

## 一括起動

開発時は `bun run dev` でWeb画面のビルドと一括起動を行います。`bun run build` で型検査とWeb画面のビルドを済ませた環境では、次のコマンドでAPIサーバーとWorkerを起動します。

~~~sh
bun run start:all          # bun src/start-all.ts と同じ
KI_WORKERS=2 bun run start:all
~~~

- Bunが `src/server.ts` と `src/worker.ts` を同じ環境変数で起動し、出力に `[server]`、`[worker]` を付けます。
- ローカル起動ではCompose用の `.env` を自動で読み込みません。設定はシェルの環境変数で渡します。
- Ctrl+C（SIGINT）とSIGTERMは両方へ転送し、両方の終了を待ちます。待ち時間は30秒で、超えると強制終了します。2回目の要求は即時に強制終了します。
- どちらかが予期せず終了すると、もう一方を止めて非0で終了します。起動設定の誤り（`KI_HOST` のみ変更して `KI_ACCESS_TOKENS` がない等）は、この経路で終了します。
- `KI_WORKERS` は1から16（既定1）。Workerは `[worker-1]`、`[worker-2]` になります。ジョブの取得は排他トランザクションとトークン付きのリースで行うため、複数でも同じジョブを重複して処理しません。ただしWhisperや描画はCPUとメモリを多く使うので、ホストの余力に合わせて増やしてください。期限切れメディアの掃除は各Workerが行い、重複しても結果は変わりません。
- 従来どおり `bun run start` と `bun run worker` を別々に起動することもできます。

## Docker

イメージはビルド時に `bun install --frozen-lockfile`、`bun run setup:whisper`、`bun run build`、`bun prune --production` を実行します。whisper.cppとsmall q5_1は `/opt/ki/models` に入り、オフラインで認識します。実行環境にはFFmpeg、日本語フォント（Noto CJK）、PlaywrightのChromiumを含みます。非rootの `bun` ユーザーで動き、データは `/data`（ボリューム）に保存します。

~~~sh
echo 'KI_ACCESS_TOKENS={"admin":"24文字以上のアクセス鍵にする"}' > .env
docker compose up -d --build
docker compose logs -f ki
~~~

- `KI_ACCESS_TOKENS` は必須です。イメージは `KI_HOST=0.0.0.0` で待ち受けるため、鍵がなければアプリが起動を拒否します（`compose.yaml` も未設定ならエラーにします）。`.env` では値全体を単一引用符で囲み、鍵に `$` を含めないでください。
- ホストの公開先は `127.0.0.1:4518` です。変更は `KI_BIND`、`KI_HOST_PORT`。他の端末から使う場合は、HTTPSのリバースプロキシを前に置き、`KI_SECURE_COOKIE=1` を設定します。`KI_BIND=0.0.0.0` で平文のまま公開しないでください。
- データは名前付きボリューム `ki-data`。ホストのディレクトリを使う場合は `compose.yaml` の `volumes` を `./data:/data` に変え、事前に `chown 1000:1000 ./data` します。
- 画面操作の秘密情報は、コンテナーにOSの資格情報ストアがないため、`KI_VAULT=file` と `KI_VAULT_KEY`（`openssl rand -base64 32`）を `.env` に追加します。鍵を失うと保存した値は復号できません。
- 任意のPythonモデル（TimeLens2、Ruri等）はイメージに含みません。コンテナーには `python3` もありません。追加する場合は、`FROM knowledge-interview` を継承するイメージでPythonとPyTorch（`models/requirements.txt`、Linux用のPyTorchを選ぶ）を入れ、仮想環境と重みを `/data`（例 `/data/temporal-venv`、`/data/hf`）に置きます。`compose.yaml` の `environment` に `KI_MODEL_PYTHON`、`KI_TEMPORAL_MODEL`、`KI_EMBEDDING_MODEL` 等を追加します。取得手順と変数は [models.md](models.md) を参照してください。
- 別のASRを使う場合は `KI_ASR_URL` を設定します（宛先は `KI_ALLOWED_PROVIDER_ORIGINS` の許可が必要です）。

## Linux（Debian / Ubuntu）への導入

[Bunのインストール手順](https://bun.com/docs/installation)に従い、`package.json` の `packageManager` で指定した版を用意します。

~~~sh
sudo apt-get update
sudo apt-get install -y --no-install-recommends \
  ffmpeg fonts-noto-cjk fontconfig build-essential cmake python3 curl ca-certificates perl git procps unzip
bun --version

bun install --frozen-lockfile
bun run setup:ja-asr                               # Macの日本語認識
# bun run setup:whisper                            # whisper.cpp を使う環境
bun run playwright install --with-deps chromium   # PDF・解説動画・画面検証用（sudoを要求します）
bun run build
bun run start:all
~~~

- `setup-whisper.sh` は `shasum`（perl）、`curl`、`cmake` を使います。
- `KI_CHROMIUM` はLinuxでは未指定で構いません（Playwrightのブラウザを使います）。解説動画の描画は、`playwright install chromium` が入れる `chrome-headless-shell` を自動で探します。
- 常駐させる場合は、systemdの `ExecStart` にBunの絶対パスと `src/start-all.ts` を指定します。`WorkingDirectory` はプロジェクトのルート、`Environment` または `EnvironmentFile` にKI_*を書き、`KillSignal=SIGTERM`、`TimeoutStopSec=60` を指定します。

## 運用の環境変数

| 変数 | 内容 |
| --- | --- |
| `KI_DATA_DIR` | データの置き場所（既定 `.ki`）。APIとWorkerで共通にし、同じホストのローカルディスクにする。 |
| `KI_HOST`、`KI_PORT` | 待受（既定 `127.0.0.1:4518`）。ループバック以外は `KI_ACCESS_TOKENS` が必須。 |
| `KI_ACCESS_TOKENS` | アカウント名と24文字以上の鍵のJSON。 |
| `KI_ORGANIZATION_ADMINS` | 組織共通辞書の管理者（カンマ区切り）。 |
| `KI_SECURE_COOKIE` | `1` でセッションCookieに常に `Secure` を付ける（TLS終端のプロキシの背後）。 |
| `KI_WORKERS` | `start:all` が起動するWorker数（1から16、既定1）。 |
| `KI_MAX_UPLOAD_BYTES`、`KI_MAX_DURATION_SECONDS` | 素材の上限（既定8 GiB、3600秒）。 |
| `KI_ALLOWED_PROVIDER_ORIGINS`、`KI_PROVIDER_KEY` | ホスト外のProviderの許可先と認証鍵。 |
| `KI_LLM_URL`、`KI_LLM_KEY`、`KI_CORRECTION_MODEL`、`KI_TRANSCRIPT_CORRECTION` | テキスト生成の接続先と鍵、文字起こし補正のモデルと停止（`0`）。詳細は[モデル](models.md)。 |
| `KI_LLM_VISION`、`KI_KEYFRAME_PER_MINUTE`、`KI_KEYFRAME_MAX` | 画像付きの知識抽出（`1` で有効）と、KT 用の代表画像の枚数の上限。時系列の WebP には適用されません。詳細は[モデル](models.md)。 |
| `KI_VAULT`、`KI_VAULT_KEY` | 秘密情報の保管庫（`keyring`、`file`、`env`）とBase64の32バイト鍵。 |
| `KI_WHISPER_BIN`、`KI_WHISPER_MODEL` | 既定は `$KI_DATA_DIR/models/`。Dockerでは `/opt/ki/models/`。 |
| `KI_FFMPEG`、`KI_FFPROBE`、`KI_CHROMIUM` | 実行ファイルの指定。 |
| `KI_RENDER_BROWSER`、`KI_RENDER_FONT`、`KI_RENDER_MAX_SECONDS` | 解説動画の描画（headless shell、日本語フォント、上限秒）。 |
| `PLAYWRIGHT_BROWSERS_PATH` | Playwrightのブラウザの場所。Dockerでは `/opt/ms-playwright`。 |

## 運用の方針

- `KI_DATA_DIR` はAPIとWorkerで共通にし、同じホストのローカルディスクに置きます。`KI_MAX_UPLOAD_BYTES` と `KI_MAX_DURATION_SECONDS` で素材上限を変更できます。
- `KI_ACCESS_TOKENS` はアカウントと24文字以上のアクセス鍵のJSONです。ループバック外に公開する場合は設定が必要です。スマートフォンから接続する構成ではHTTPS経由で接続し、プロジェクトの権限を個別に設定します。組織共通辞書の管理者は `KI_ORGANIZATION_ADMINS` にカンマ区切りで指定します。
- ホスト外のProviderは管理側の `KI_ALLOWED_PROVIDER_ORIGINS` と、プロジェクト所有者が承認したデータ種別・宛先の両方で制御します。原本や画像はアプリから外部Providerへ直接は渡しません。認証が必要なProviderには `KI_PROVIDER_KEY` を使います。
- 原本の削除は、その素材の知識の公開解除と関連するローカルデータの削除を伴います。保存期間の期限切れはWorkerが処理します。配布先の資料や外部バックアップはそれぞれの保管先で管理します。

## データとバックアップ

`KI_DATA_DIR` の主な内容です。

| パス | 内容 |
| --- | --- |
| `knowledge.sqlite`（`-wal`、`-shm`） | 知識、版、ジョブ、権限などのデータベース（WAL） |
| `media/` | 原本と派生メディア |
| `renders/`、`render-cache/` | 解説動画の成果物とキャッシュ（再生成できる） |
| `review/` | レビュー用の作業ファイル |
| `vault.json.enc` | `KI_VAULT=file` の暗号化した秘密情報 |
| `models/` | Macの日本語ASRと専用の実行環境（`setup:ja-asr`）、またはwhisper.cppとモデル（`setup:whisper`） |

- バックアップは、アプリを止めて `KI_DATA_DIR` 全体をコピーするのが確実です（`docker compose stop` の後でボリュームをtarする等）。
- 稼働中に取る場合は、データベースは `sqlite3 knowledge.sqlite ".backup 'copy.sqlite'"` で整合した複製を作り、`media/` は別にコピーします。`knowledge.sqlite` だけを単純にコピーすると `-wal` の内容が欠けます。
- `KI_VAULT_KEY` は `vault.json.enc` と別の場所に保管してください。
- Dockerのボリュームの例:

  ~~~sh
  docker compose stop
  docker run --rm -v knowledge_interview_ki-data:/data -v "$PWD":/backup debian:bookworm-slim tar czf /backup/ki-data.tgz -C /data .
  docker compose start
  ~~~

  ボリューム名は `docker volume ls` で確認します。

## 検証状況

| 項目 | 状況 |
| --- | --- |
| 一括起動と停止 | macOS arm64、Bun 1.4.4で `bun run dev` と `bun run start:all` を確認。APIとWorker 2つが起動し、SIGINT・SIGTERMで子プロセスも終了しました。異常終了や強制終了は `test/start-all.test.ts` で確認しています。 |
| `KI_WORKERS=2` | Linux arm64のコンテナで合成動画を2件同時に取り込み、両方の文字起こしと動画の範囲取得を確認しました。 |
| `compose.yaml` | 専用のボリュームで起動し、アクセス鍵の検査、ヘルスチェック、再起動後のデータ保持を確認しました。 |
| `Dockerfile` | Linux arm64でビルドし、開発用依存の削除後に非rootでアプリとChromiumが動作しました。 |
| Linux（arm64） | Debian 13の本番用イメージで起動と解析を確認しました。Ubuntu 24.04のコンテナーではNode.jsを入れずに依存の導入、型検査、Webビルド、テストを実行しました。ホストに直接導入する手順とsystemdでの常駐は未検証です。 |
| 対象のAMD Linux機 | 未評価（[受け入れ記録](acceptance.md)参照）。 |
