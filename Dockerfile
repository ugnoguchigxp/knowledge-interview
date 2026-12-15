# syntax=docker/dockerfile:1
# Knowledge Interview: API サーバーと Worker を1つのコンテナーで動かす。
#   docker build -t knowledge-interview .
# 実行は compose.yaml を使う（KI_ACCESS_TOKENS が必須）。

ARG BUN_VERSION=1.4.4

# ---- ビルド: 依存、whisper.cpp、TypeScript、Web ----
FROM oven/bun:${BUN_VERSION} AS build
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential cmake python3 curl ca-certificates perl \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app

# 依存だけ先に入れ、ソースの変更でこの層を無効にしない。
COPY package.json bun.lock bunfig.toml ./
COPY web/package.json web/package.json
COPY vendor/interact vendor/interact
RUN bun install --frozen-lockfile

# whisper.cpp と small q5_1 を /opt/ki/models に置く（実行時のデータ用ボリュームに隠されない場所）。
COPY scripts/setup-whisper.sh scripts/setup-whisper.sh
RUN KI_DATA_DIR=/opt/ki bun run setup:whisper

COPY tsconfig.json ./
COPY src src
COPY test test
COPY runtime runtime
COPY models models
COPY web web
RUN bun run build \
 && bun prune --production

# ---- 実行 ----
FROM oven/bun:${BUN_VERSION} AS runtime
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    KI_DATA_DIR=/data \
    KI_WHISPER_BIN=/opt/ki/models/whisper-cli \
    KI_WHISPER_MODEL=/opt/ki/models/ggml-small-q5_1.bin \
    KI_HOST=0.0.0.0 \
    KI_PORT=4518
WORKDIR /app

# ffmpeg、日本語フォント（PDF・解説動画）、fontconfig。
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-noto-cjk fontconfig ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/node_modules node_modules
# Playwright の Chromium と chrome-headless-shell、その共有ライブラリ。
RUN bun node_modules/playwright/cli.js install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* \
 && chmod -R a+rX /opt/ms-playwright \
 && mkdir -p /data && chown bun:bun /data

COPY --from=build /app/package.json /app/bunfig.toml ./
COPY --from=build /app/src src
COPY --from=build /app/web/dist web/dist
COPY --from=build /app/models models
# シナリオZIPの書き出しが同梱する ki-runtime.ts。
COPY --from=build /app/runtime runtime
COPY --from=build /opt/ki/models /opt/ki/models

USER bun
VOLUME /data
EXPOSE 4518
# KI_HOST=0.0.0.0 のため、KI_ACCESS_TOKENS がなければ起動時に拒否される（src/config.ts）。
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:'+(process.env.KI_PORT||4518)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bun", "src/start-all.ts"]
