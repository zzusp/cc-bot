import { DingTalkChannel } from "./dingtalk.ts";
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
  if (!env.CC_FEISHU_APP_ID || !env.CC_FEISHU_APP_SECRET || !env.CC_FEISHU_VERIFICATION_TOKEN) return undefined;
  const adapter = new FeishuChannel({
    appId: env.CC_FEISHU_APP_ID, appSecret: env.CC_FEISHU_APP_SECRET,
    verificationToken: env.CC_FEISHU_VERIFICATION_TOKEN,
    encryptKey: env.CC_FEISHU_ENCRYPT_KEY, botOpenId: env.CC_FEISHU_BOT_ID
  });
  const rooms = (env.CC_FEISHU_RECOVERY_ROOMS ?? "").split(",").map(room => room.trim()).filter(Boolean);
  return { adapter, rooms };
}
