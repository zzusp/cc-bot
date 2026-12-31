import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import type { Server } from "node:http";
import { configuredDingTalk, configuredFeishu } from "./channels/config.ts";
import type { ChannelAdapter } from "./channels/index.ts";
import type { DingTalkSubscription } from "./channels/dingtalk.ts";
import { openDingTalkSubscriptions } from "./channels/dingtalk-subscriptions.ts";
import { startService } from "./service.ts";
import { channelRecovery } from "./channels/recovery.ts";
import { loadChannelExtension } from "./channels/extension.ts";

const env = process.env;
const dataDir = resolve(env.CC_BOT_DATA_DIR ?? "data");
const adapters: ChannelAdapter[] = [];
const ding = configuredDingTalk(env);
if (ding) adapters.push(ding.adapter);
const dingConfig = ding ? await openDingTalkSubscriptions(dataDir, env.CC_DINGTALK_SELF_ID!, ding.adapter, ding.subscriptions)
  .catch(() => { console.error("Could not read web-managed DingTalk subscriptions; keeping deployment subscriptions."); return undefined; }) : undefined;
const subscriptions = () => [...(ding?.subscriptions ?? []), ...(dingConfig?.rows().map(row => row.subscription) ?? [])];
const feishuConfig = configuredFeishu(env);
const feishu = feishuConfig?.adapter;
let feishuStatus: (() => { connected: boolean; degraded: boolean }) | undefined;
if (feishu) adapters.push(feishu);
const channelExtension = await loadChannelExtension(env.CC_BOT_CHANNEL_EXTENSION, dataDir, env, ["web", ...adapters.map(adapter => adapter.id)])
  .catch(() => { console.error("Could not load configured channel extension."); return undefined; });
if (channelExtension) adapters.push(channelExtension.adapter);

const connection = new Map<object, boolean>();
const conversationNames = new Map<string, string>();
const loadingNames = new Set<string>();
const service = await startService({
  dataDir,
  workspace: resolve(env.CC_BOT_WORKSPACE ?? dataDir + "/workspace"),
  shadowRouterCompaction: env.CC_BOT_SHADOW_ROUTER_COMPACTION !== "0",
  model: env.CC_BOT_MODEL,
  env,
  adapters,
  dingtalkSubscriptions: dingConfig,
  channelStatus: channel => {
    if (feishu && channel === feishu.id) return feishuStatus?.();
    if (channelExtension && channel === channelExtension.adapter.id) return channelExtension.status();
    if (channel !== ding?.adapter.id || !subscriptions().length) return;
    // DWS only allows one event subscription stream for this account at a
    // time. A connected channel therefore means the current subscription
    // lease is connected; the other configured conversations are rotated in
    // one by one and are recovered when their turn begins.
    const connected = [...connection.values()].some(Boolean);
    return { connected, degraded: false };
  },
  conversationName: (channel, id) => channel === ding?.adapter.id ? conversationNames.get(id) : undefined,
  conversationConnected: (channel, id) => {
    const subscription = channel === ding?.adapter.id && subscriptions().find(s => "conversationId" in s && s.conversationId === id);
    return subscription ? connection.get(subscription) : undefined;
  },
  console: {
    host: env.CC_BOT_CONSOLE_HOST ?? "127.0.0.1",
    port: Number(env.CC_BOT_CONSOLE_PORT ?? 8040),
    token: env.CC_BOT_CONSOLE_TOKEN
  }
});

if (channelExtension) channelExtension.attach(service);

if (feishu && (feishuConfig?.websocket || env.CC_FEISHU_WEBHOOK_PORT)) {
  // A merge_forward can arrive without a push, or before its children are readable.
  const since = Date.now(), checked = new Map<string, number>();
  const poll = async () => {
    for (const id of feishu.roomIds) {
      if (service.signal.aborted) return;
      const through = Date.now();
      try {
        await service.channels.recoverForwarded(feishu.address(id),
          Math.max(since, (checked.get(id) ?? since) - 60_000), through, service.signal);
        checked.set(id, through);
      } catch {
        if (!service.signal.aborted) console.error("Feishu forwarded message recovery failed");
      }
    }
    if (!service.signal.aborted) setTimeout(poll, 30_000).unref();
  };
  setTimeout(poll, 30_000).unref();
}

let callback: Server | undefined;
if (feishu && feishuConfig?.websocket) {
  const { listenFeishu } = await import("./channels/feishu-websocket.ts");
  feishuStatus = listenFeishu({ appId: env.CC_FEISHU_APP_ID!, appSecret: env.CC_FEISHU_APP_SECRET! },
    feishu, message => { service.channels.receive(message); }, service.signal, service.channels);
} else if (feishu && env.CC_FEISHU_WEBHOOK_PORT) {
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

function loadDingTalkName(id: string) {
  if (!ding || service.signal.aborted || conversationNames.has(id) || loadingNames.has(id)) return;
  loadingNames.add(id);
  void ding.adapter.conversationName(id, service.signal).then(name => {
    if (name) conversationNames.set(id, name);
  }).catch(() => {}).finally(() => loadingNames.delete(id));
}

// DingTalk's dws client serializes token/bus access. Do not open one stream per
// configured conversation: that makes the personal event bus evict streams
// (exit 5) and leaves every channel in recovering. Keep one short-lived stream
// lease and rotate the configured subscriptions one by one. Each turn catches
// up the conversation before receiving live events, so inactive conversations
// do not lose messages.
const recovery = channelRecovery(service.signal, { batch: 1, spacingMs: 0 });
const dingTalkStartupAt = Date.now();
const dingTalkSliceMs = Math.max(10_000, Number(env.CC_DINGTALK_SUBSCRIPTION_SLICE_MS ?? 30_000));

async function startDingTalkListener(subscription: DingTalkSubscription, recoverFrom?: string, receiveOnly = false,
  signal: AbortSignal = service.signal) {
  if (!ding) return;
  const since = recoverFrom === undefined ? dingTalkStartupAt : Date.parse(recoverFrom);
  if (!Number.isFinite(since)) throw new Error("DingTalk recoverFrom must be a timestamp, for example 2026-01-01T12:00:00Z.");
  const recover = "conversationId" in subscription
    ? () => recovery.recover(() => service.channels.catchUp(ding.adapter.id, subscription.conversationId, since)) : undefined;
  let streamConnected = false;
  const initialReady = Promise.withResolvers<void>();
  let reportedReady = false;
  const listener = ding.adapter.listen(subscription, message => { service.channels.receive(message); }, {
    recover, exactTarget: receiveOnly, signal,
    onConnection: connected => {
      streamConnected = connected;
      connection.set(subscription, connected);
      if (connected && !reportedReady) {
        reportedReady = true;
        initialReady.resolve();
      }
      if (connected && "conversationId" in subscription) loadDingTalkName(subscription.conversationId);
    },
    onDisconnect: error => {
      const detail = error instanceof Error && error.message.match(/^DingTalk event connection closed: (HTTP [45]\d\d|E[A-Z]+|spawn failed|exit (?:null|\d+))$/)?.[1];
      console.error("DingTalk stream disconnected" + (detail ? " (" + detail + ")" : ""));
    },
    onRecoveryError: () => console.error("DingTalk history recovery failed")
  });
  // Match dingwatch's ready gate: a failed or unavailable listener must not
  // hold startup forever, but healthy listeners are started one at a time.
  await Promise.race([initialReady.promise, delay(60_000, undefined, { signal }).catch(() => undefined)]);
  if ("conversationId" in subscription) {
    loadDingTalkName(subscription.conversationId);
    const adapter = ding.adapter;
    const target = { channel: adapter.id, conversationId: subscription.conversationId };
    const pollEvery = 15_000;
    const started = dingTalkStartupAt;
    let checkedThrough = started;
    let failed = false;
    // Independent of Router, and independent of pushes: a standalone card must also be received.
    // Stagger rooms and keep at most one history request in flight per subscription.
    const schedule = (delay: number) => {
      if (signal.aborted) return;
      setTimeout(() => {
        if (signal.aborted) return;
        // Let the subscription finish its initial stream connection before
        // competing with startup for the same DWS personal-stream bus.
        if (!streamConnected) {
          schedule(pollEvery);
          return;
        }
        void recovery.recover(async () => {
          const through = Date.now();
          const pollSignal = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
          await service.channels.recoverForwarded(target, Math.max(started, checkedThrough - 30_000), through, pollSignal);
          checkedThrough = through;
        }).then(() => { failed = false; })
          .catch(() => {
            if (!signal.aborted && !failed) console.error("DingTalk forwarded chat recovery failed");
            failed = true;
          }).finally(() => schedule(pollEvery));
      }, delay).unref();
    };
    schedule(3_000 + Math.floor(Math.random() * (pollEvery - 3_000)));
  }
  try {
    await listener;
  } catch {
    if (!signal.aborted && !service.signal.aborted) console.error("DingTalk stream stopped");
  }
}

type DingTalkRotationEntry = { subscription: DingTalkSubscription; recoverFrom?: string; receiveOnly: boolean };
const rotationEntries = new Map<string, DingTalkRotationEntry>();
const subscriptionKey = (subscription: DingTalkSubscription) => "conversationId" in subscription
  ? `${subscription.kind}:${subscription.conversationId}:${subscription.kind === "direct" ? subscription.peerId : ""}`
  : subscription.kind;
let rotation: Promise<void> | undefined;
let rotationIndex = 0;

const enqueueDingTalkSubscription = (entry: DingTalkRotationEntry) => {
  rotationEntries.set(subscriptionKey(entry.subscription), entry);
  if (!rotation) rotation = rotateDingTalkSubscriptions().finally(() => { rotation = undefined; });
};

async function rotateDingTalkSubscriptions() {
  while (!service.signal.aborted) {
    const entries = [...rotationEntries.values()];
    if (!entries.length) {
      await delay(1_000, undefined, { signal: service.signal }).catch(() => undefined);
      continue;
    }
    const entry = entries[rotationIndex++ % entries.length]!;
    const lease = new AbortController();
    const signal = AbortSignal.any([service.signal, lease.signal]);
    const timer = setTimeout(() => lease.abort(), dingTalkSliceMs);
    timer.unref();
    try {
      await startDingTalkListener(entry.subscription, entry.recoverFrom, entry.receiveOnly, signal);
    } finally {
      clearTimeout(timer);
      connection.set(entry.subscription, false);
      entry.recoverFrom = new Date().toISOString();
    }
  }
}

if (ding) for (const subscription of ding.subscriptions)
  enqueueDingTalkSubscription({ subscription, recoverFrom: "conversationId" in subscription ? subscription.recoverFrom : undefined, receiveOnly: false });
dingConfig?.start(row => {
  if (row.resolvedName) conversationNames.set(row.subscription.conversationId, row.resolvedName);
  enqueueDingTalkSubscription({ subscription: row.subscription, recoverFrom: row.savedAt, receiveOnly: true });
});

console.log("CC Bot running at", service.consoleUrl);
const close = async () => {
  if (callback) await new Promise<void>(resolveClose => callback!.close(() => resolveClose()));
  await service.close();
};
process.once("SIGINT", () => void close());
process.once("SIGTERM", () => void close());
