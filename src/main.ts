import { createServer } from "node:http";
import { resolve } from "node:path";
import type { Server } from "node:http";
import { DingTalkChannel, FeishuChannel } from "./channels/index.ts";
import type { ChannelAdapter, DingTalkSubscription } from "./channels/index.ts";
import { startService } from "./service.ts";

const env = process.env;
const dataDir = resolve(env.CC_BOT_DATA_DIR ?? "data");
const adapters: ChannelAdapter[] = [];
const ding = env.CC_DINGTALK_SELF_ID ? new DingTalkChannel({
  selfSenderId: env.CC_DINGTALK_SELF_ID,
  binary: env.CC_DINGTALK_BINARY,
  profile: env.CC_DINGTALK_PROFILE
}) : undefined;
if (ding) adapters.push(ding);

const feishu = env.CC_FEISHU_APP_ID && env.CC_FEISHU_APP_SECRET && env.CC_FEISHU_VERIFICATION_TOKEN
  ? new FeishuChannel({
      appId: env.CC_FEISHU_APP_ID, appSecret: env.CC_FEISHU_APP_SECRET,
      verificationToken: env.CC_FEISHU_VERIFICATION_TOKEN,
      encryptKey: env.CC_FEISHU_ENCRYPT_KEY, botOpenId: env.CC_FEISHU_BOT_ID
    }) : undefined;
if (feishu) adapters.push(feishu);

const service = await startService({
  dataDir,
  workspace: resolve(env.CC_BOT_WORKSPACE ?? dataDir + "/workspace"),
  model: env.CC_BOT_MODEL,
  env,
  adapters,
  console: {
    host: env.CC_BOT_CONSOLE_HOST ?? "127.0.0.1",
    port: Number(env.CC_BOT_CONSOLE_PORT ?? 8040),
    token: env.CC_BOT_CONSOLE_TOKEN
  }
});

let callback: Server | undefined;
if (feishu && env.CC_FEISHU_WEBHOOK_PORT) {
  callback = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/feishu/events") {
      response.writeHead(404).end();
      return;
    }
    try {
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) {
        for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(key, v);
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 1024 * 1024) { response.writeHead(413).end(); return; }
        chunks.push(chunk);
      }
      const result = await feishu.webhook(Buffer.concat(chunks).toString("utf8"), headers,
        message => { service.channels.receive(message); });
      response.writeHead(result.status, Object.fromEntries(result.headers)).end(Buffer.from(await result.arrayBuffer()));
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  callback.listen(Number(env.CC_FEISHU_WEBHOOK_PORT), env.CC_FEISHU_WEBHOOK_HOST ?? "127.0.0.1");
}

const subscriptions = JSON.parse(env.CC_DINGTALK_SUBSCRIPTIONS ?? "[]") as DingTalkSubscription[];
if (ding) for (const subscription of subscriptions) {
  const since = Date.now();
  const recover = "conversationId" in subscription
    ? () => service.channels.catchUp(ding.id, subscription.conversationId, since) : undefined;
  void ding.listen(subscription, message => { service.channels.receive(message); }, {
    recover, signal: service.signal, onDisconnect: () => console.error("DingTalk stream disconnected")
  }).catch(() => { if (!service.signal.aborted) console.error("DingTalk stream stopped"); });
}

console.log("CC Bot running at", service.consoleUrl);
const close = async () => {
  if (callback) await new Promise<void>(resolveClose => callback!.close(() => resolveClose()));
  await service.close();
};
process.once("SIGINT", () => void close());
process.once("SIGTERM", () => void close());
