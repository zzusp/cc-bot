FROM node:24-bookworm-slim AS web
WORKDIR /opt/web
COPY packages/web-console/package.json packages/web-console/pnpm-lock.yaml packages/web-console/pnpm-workspace.yaml ./
RUN npx --yes pnpm@11.25.0 install --frozen-lockfile
COPY packages/web-console/index.html packages/web-console/tsconfig.json packages/web-console/vite.config.ts ./
COPY packages/web-console/src ./src
RUN npx --yes pnpm@11.25.0 build

FROM node:24-bookworm-slim
RUN mkdir -p /etc/ssl/certs \
    && node -p 'require("node:tls").getCACertificates("bundled").join("\n")' > /etc/ssl/certs/ca-certificates.crt
WORKDIR /opt/cc-bot
COPY package.json package-lock.json ./
ARG NPM_REGISTRY=https://registry.npmjs.org
RUN npm ci --omit=dev --include=optional --registry="$NPM_REGISTRY" --replace-registry-host=always \
    && ./node_modules/@anthropic-ai/claude-agent-sdk-linux-$(node -p process.arch)/claude --version \
    && npm cache clean --force
ARG DEBIAN_MIRROR=https://mirrors.tencent.com
RUN sed -i "s|https\?://deb.debian.org|${DEBIAN_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends git gh python3 tini \
    && ln -sf /usr/bin/python3 /usr/local/bin/python \
    && git --version && gh --version && python3 --version && python --version \
    && rm -rf /var/lib/apt/lists/*
# Keep the default headless Chromium and its system libraries in the image.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN ./node_modules/.bin/playwright install --with-deps --only-shell chromium \
    && chmod -R a+rX "$PLAYWRIGHT_BROWSERS_PATH" \
    && ln -s /opt/cc-bot/node_modules/playwright/cli.js /usr/local/bin/playwright \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/* \
    && rm -rf /usr/share/doc/* /usr/share/man/* /usr/share/info/* /usr/share/locale/*
COPY src ./src
COPY --from=web /opt/web/dist ./packages/web-console/dist
COPY packages/web-console/licenses ./packages/web-console/licenses
RUN mkdir -p data && chown node:node data
RUN test -f /usr/share/zoneinfo/Asia/Shanghai && ln -snf /usr/share/zoneinfo/Asia/Shanghai /etc/localtime
ENV CC_BOT_DATA_DIR=/opt/cc-bot/data TZ=Asia/Shanghai
USER node
# Exercise the browser as the actual runtime user, without network access.
COPY scripts/check-runtime-browser.mjs scripts/check-runtime-init.py ./scripts/
RUN git --version && gh --version && python3 --version && python --version && playwright --version && node scripts/check-runtime-browser.mjs
EXPOSE 8040
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "src/main.ts"]
