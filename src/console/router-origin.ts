import type { SourceRef } from "../ledger/types.ts";

export type RouterOrigin =
  | {kind:"channel"; source: SourceRef}
  | {kind:"schedule" | "follow-up" | "interruption"; noticeId: string; scheduleId?: string; taskId?: string};

export const channelOrigin = (value: unknown): RouterOrigin | undefined => {
  if (!value || typeof value !== "object") return;
  const v = value as Partial<SourceRef>;
  if (typeof v.channel !== "string" || typeof v.conversationId !== "string" || typeof v.messageId !== "string" ||
      !v.channel || !v.conversationId || !v.messageId) return;
  return {kind:"channel",source:{channel:v.channel,conversationId:v.conversationId,messageId:v.messageId}};
};

export function noticeOrigin(objective: string, payload: string, event = false): RouterOrigin | undefined {
  const legacy = /^(Act on this due item\.|Consider this due item\.|Keep this task and its verified results\.)/.test(objective);
  try {
    const v = JSON.parse(payload);
    if (!v || typeof v.id !== "string" || typeof v.dueAt !== "string" ||
        !["schedule","follow-up","interruption"].includes(v.kind)) return;
    if (!legacy && !event && !(v.id.startsWith(v.kind + ":") && (v.kind === "schedule" ? objective === v.instruction : objective === "Continue the original task."))) return;
    return {kind:v.kind,noticeId:v.id,...(typeof v.scheduleId==="string" && {scheduleId:v.scheduleId}),
      ...(typeof v.taskId==="string" && {taskId:v.taskId})};
  } catch { return; }
}

type Names = {
  conversation(source: SourceRef): {kind?: "chat" | "chat-room"; name?: string};
  task(id: string): string | undefined;
  schedule(id: string): string | undefined;
};
export function routerOriginLabel(origin: RouterOrigin, names: Names): string {
  const format = (type: string, value?: string) => {
    const name = value?.replace(/[\r\n\t]/g," ").trim();
    return name ? type + " · " + name.slice(0,100) : type;
  };
  if (origin.kind === "channel") {
    const {source} = origin;
    if (source.channel === "web") return "Web";
    const {kind,name} = names.conversation(source);
    const channel = source.channel === "dingtalk" ? "钉钉" : source.channel === "feishu" ? "飞书" : "渠道";
    return format(channel + (kind === "chat-room" ? "群聊" : kind === "chat" ? "私聊" : ""), name);
  }
  const task = origin.taskId && names.task(origin.taskId);
  if (origin.kind === "schedule") return format("定时任务", (origin.scheduleId && names.schedule(origin.scheduleId)) || task || undefined);
  return format(origin.kind === "interruption" ? "账本断点提醒" : "账本跟进提醒",task || undefined);
}
