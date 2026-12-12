# syntax=docker/dockerfile:1
# Knowledge Interview: API サーバーと Worker を1つのコンテナーで動かす。
#   docker build -t knowledge-interview .
# 実行は compose.yaml を使う（KI_ACCESS_TOKENS が必須）。

ARG NODE_VERSION=24
ARG PNPM_VERSION=10.24.0

# ---- ビルド: 依存、whisper.cpp、TypeScript、Web ----
FROM node:${NODE_VERSION}-bookworm AS build
ARG PNPM_VERSION
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential cmake python3 curl ca-certificates perl \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g pnpm@${PNPM_VERSION}
WORKDIR /app

# 依存だけ先に入れ、ソースの変更でこの層を無効にしない。
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json web/package.json
RUN pnpm install --frozen-lockfile

# whisper.cpp と small q5_1 を /opt/ki/models に置く（実行時のデータ用ボリュームに隠されない場所）。
COPY scripts/setup-whisper.sh scripts/setup-whisper.sh
RUN KI_DATA_DIR=/opt/ki pnpm setup:whisper

COPY tsconfig.json ./
COPY src src
COPY test test
COPY runtime runtime
COPY models models
COPY web web
RUN pnpm build \
 && pnpm prune --prod

# ---- 実行 ----
FROM node:${NODE_VERSION}-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright \
    KI_DATA_DIR=/data \
    KI_WHISPER_BIN=/opt/ki/models/whisper-cli \
    KI_WHISPER_MODEL=/opt/ki/models/ggml-small-q5_1.bin \
    KI_HOST=0.0.0.0 \
    KI_PORT=4318
WORKDIR /app

# ffmpeg、日本語フォント（PDF・解説動画）、fontconfig。
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg fonts-noto-cjk fontconfig ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json package.json
COPY --from=build /app/dist dist
COPY --from=build /app/web/dist web/dist
COPY --from=build /app/models models
# シナリオZIPの書き出しが同梱する ki-runtime.ts（dist/src/export.js から ../../runtime/ で読む）。
COPY --from=build /app/runtime runtime
COPY --from=build /opt/ki/models /opt/ki/models

# Playwright の Chromium と chrome-headless-shell、その共有ライブラリ。
RUN node node_modules/playwright/cli.js install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* \
 && chmod -R a+rX /opt/ms-playwright \
 && mkdir -p /data && chown node:node /data

USER node
VOLUME /data
EXPOSE 4318
# KI_HOST=0.0.0.0 のため、KI_ACCESS_TOKENS がなければ起動時に拒否される（src/config.ts）。
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.KI_PORT||4318)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/src/start-all.js"]
