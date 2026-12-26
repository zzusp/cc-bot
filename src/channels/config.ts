import { DingTalkChannel } from "./dingtalk.ts";
import { feishuRooms } from "./feishu-subscriptions.ts";
import { FeishuChannel } from "./feishu.ts";
import type { DingTalkSubscription } from "./dingtalk.ts";

export function configuredDingTalk(env: NodeJS.ProcessEnv) {
  if (!env.CC_DINGTALK_SELF_ID) return undefined;
  const subscriptions = JSON.parse(env.CC_DINGTALK_SUBSCRIPTIONS ?? "[]") as (DingTalkSubscription & { recoverFrom?: string })[];
  const directPeers = Object.fromEntries(subscriptions.flatMap(sub => sub.kind === "direct"
    ? [[sub.conversationId, sub.peerId]] : []));
  const adapter = new DingTalkChannel({
    selfSenderId: env.CC_DINGTALK_SELF_ID, binary: env.CC_DINGTALK_BINARY,
    profile: env.CC_DINGTALK_PROFILE, directPeers,
    groups: subscriptions.flatMap(sub => sub.kind === "group" ? [sub.conversationId] : [])
  });
  const rooms = subscriptions.flatMap(sub => "conversationId" in sub ? [sub.conversationId] : []);
  return { adapter, subscriptions, rooms };
}

export function configuredFeishu(env: NodeJS.ProcessEnv) {
  const mode = env.CC_FEISHU_MODE ?? "webhook";
  if (mode !== "webhook" && mode !== "websocket") throw new Error("Invalid CC_FEISHU_MODE");
  if (mode === "websocket" && env.CC_FEISHU_WEBHOOK_PORT)
    throw new Error("Unset CC_FEISHU_WEBHOOK_PORT when using Feishu WebSocket");
  if (!env.CC_FEISHU_APP_ID || !env.CC_FEISHU_APP_SECRET) {
    if (mode === "websocket") throw new Error("Feishu WebSocket requires app ID and secret");
    return undefined;
  }
  // WSClient.start logs the raw invalid ID and returns without connecting.
  if (mode === "websocket" && !/^cli_[0-9a-fA-F]{16}$/.test(env.CC_FEISHU_APP_ID))
    throw new Error("Invalid CC_FEISHU_APP_ID");
  if (mode === "webhook" && !env.CC_FEISHU_VERIFICATION_TOKEN) return undefined;
  const rooms = (env.CC_FEISHU_RECOVERY_ROOMS ?? "").split(",").map(room => room.trim()).filter(Boolean);
  const saved = feishuRooms(env.CC_BOT_DATA_DIR ?? "data", env.CC_FEISHU_APP_ID);
  const adapter = new FeishuChannel({
    rooms: saved, deployedRooms: rooms,
    appId: env.CC_FEISHU_APP_ID, appSecret: env.CC_FEISHU_APP_SECRET,
    verificationToken: env.CC_FEISHU_VERIFICATION_TOKEN,
    encryptKey: env.CC_FEISHU_ENCRYPT_KEY, botOpenId: env.CC_FEISHU_BOT_ID
  });
  return { adapter, get rooms() { return adapter.roomIds; }, websocket: mode === "websocket" };
}
