FROM node:24-bookworm-slim
RUN mkdir -p /etc/ssl/certs \
    && node -p 'require("node:tls").getCACertificates("bundled").join("\n")' > /etc/ssl/certs/ca-certificates.crt
WORKDIR /opt/cc-bot
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --include=optional \
    && ./node_modules/@anthropic-ai/claude-agent-sdk-linux-$(node -p process.arch)/claude --version
COPY src ./src
RUN mkdir -p data && chown node:node data
ENV CC_BOT_DATA_DIR=/opt/cc-bot/data
USER node
EXPOSE 8040
CMD ["node", "src/main.ts"]
