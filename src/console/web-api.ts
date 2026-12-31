import { scheduleSummary } from "../ledger/schedule-recurrence.ts";
import { projectContextWindow } from "./context-window.ts";
import { nativeToolResultId } from "./failures.ts";

import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { CCApplication } from "../application.ts";
import type { ChannelGateway } from "../channels/gateway.ts";
import type { ChannelStore } from "../channels/store.ts";
import { FeishuChannel } from "../channels/feishu.ts";
import { configureFeishu, feishuVersion } from "./feishu-rooms.ts";
import { DingTalkConfigError } from "../channels/dingtalk.ts";
import type { DingTalkSubscriptionConfig } from "../channels/dingtalk-subscriptions.ts";
import type { ChannelAdapter, InboxEntry } from "../channels/types.ts";
import type { Knowledge } from "../knowledge/index.ts";
import { countMemoryUpdatesToday } from "../knowledge/memory-usage.ts";
import { OperatorPrinciplesError } from "../knowledge/operator-principles.ts";
import type { TaskLedger } from "../ledger/index.ts";
import type { Task } from "../ledger/types.ts";
import type { ConsoleEvent } from "./index.ts";
import type { ConsoleHistory } from "./history.ts";
import { NativeUsageHistory, usageDate, validUsageDate } from "./usage-history.ts";
import { routerOriginLabel, type RouterOrigin } from "./router-origin.ts";
import { nativeSessionPage, nativeSessionLastInput, visibleToolBody } from "./web-sessions.ts";
import { readTaskRecord } from "../task-workspace.ts";
import { attachmentKey } from "../channels/material.ts";
import type { openModelSettings } from "./model-settings.ts";
import { createWebSettings } from "./web-settings.ts";
import type { createWorkLog } from "./work-log.ts";
import { createAppearance, inventory, revisionOf, type WebAPI, webError } from "./web.ts";

export const webRoom = "primary";
const webChannel = "web";
const roomKey = (channel: string, conversationId: string) => JSON.stringify([channel, conversationId]);
const webKey = roomKey(webChannel, webRoom);

const writtenBody = (e: InboxEntry) => ({
  id: e.message.messageId, role: e.message.own ? "assistant" : "user", text: e.message.text,
  senderName: e.message.senderName, createdAt: new Date(e.message.occurredAt).toISOString(),
  ...(!e.message.own && e.message.channel === webChannel && { requestId: e.message.messageId }),
  ...(e.message.attachments?.some(x => x.name && x.mediaType && x.bytes) && { attachments: e.message.attachments
    .filter(x => x.name && x.mediaType && x.bytes)
    .map(({name, mediaType, bytes}) => ({ name, mediaType, bytes })) }),
  ...(e.disposition && { status: "failed", failure: { reason: e.disposition } })
});

const materialDir = (dataDir: string) => join(dataDir, "console-materials");
export function createWebChannel(store: ChannelStore, dataDir: string): ChannelAdapter {
  return {
    id: webChannel,
    privateRecipient(recipientId, conversationId) {
      if (recipientId === "console-operator" && conversationId === webRoom)
        return { channel: webChannel, conversationId, recipientId };
    },
    receiveResource({ channel, conversationId, messageId, attachment }) {
      const row = store.message(channel, conversationId, messageId, true);
      if (channel !== webChannel || conversationId !== webRoom || !row?.message.attachments?.some(x => x.id === attachment.id))
        throw new Error("Web attachment is not part of this source message");
      return readFile(join(materialDir(dataDir), attachmentKey({ channel, conversationId, messageId, attachmentId: attachment.id })));
    },
    async send(intent) {
      const { id, channel, conversationId, text, replyTo } = intent;
      if (conversationId !== webRoom) return { id, channel, conversationId, state: "failed", reason: "unavailable-reply-destination" };
      if (intent.file) return { id, channel, conversationId, state: "failed", reason: "web-file-unsupported" };
      const messageId = "reply:" + id;
      if (!store.message(channel, conversationId, messageId)) {
        store.receive({ messageId, channel, conversationId, text, replyTo, occurredAt: Date.now(),
          own: true, senderId: "cc-bot", senderName: "CC Bot", kind: "message", revision: "original" });
      }
      return { id, channel, conversationId, state: "sent", messageId };
    }
  };
}

const taskFilter = (task: Task, recovering: boolean) => task.phase === "closed" || task.phase === "delivered" ? "finished"
  : task.followUp || task.interruption && !recovering ? "follow-up" : "progressing";

function projectTaskResult(task: Task) {
  const { work, review, reviewDisposition } = task;
  if (!work) return;
  // Display the text adopted by Lead for this candidate, not its pre-review draft.
  const adopted = (task.phase === "closed" || task.phase === "delivered") &&
    !work.operation?.authorization && review?.accepted &&
    review.requirementEventId === task.requirementEventId &&
    reviewDisposition?.workEventId === work.eventId &&
    reviewDisposition.reviewId === (review.eventId ?? work.eventId + ":legacy-review:" + review.at)
    ? reviewDisposition.nativeReviewedText : undefined;
  const summary = adopted || work.result;
  return { summary, transcriptEntryId: summary === work.result ? work.transcriptEntryId : undefined };
}

function projectTask(task: Task, executionMilliseconds: number | null, ledger: TaskLedger, owned: boolean, recovering: boolean) {
  const waiting = task.followUp?.plan;
  const assistance=waiting?.kind==="person" ? ledger.receipt(waiting.receiptId)?.assistance : undefined;
  const condition=waiting?.kind==="time" ? waiting.condition : assistance?.expectedReply;
  const end = task.delivery?.at ?? task.closure?.at;
  const blockedClose = task.closure?.eventId;
  const reportId = task.closure?.reportReceiptId ?? (blockedClose?.endsWith(":blocked-close")
    ? blockedClose.slice(0, -":blocked-close".length) + ":blocked-report" : undefined);
  const receipt = reportId ? ledger.receipt(reportId) : undefined;
  const reportOutcome = receipt?.taskId === task.id ? receipt.outcome : undefined;
  const closeReason = reportOutcome ? task.closure?.reason.replace(/（原路汇报未确认送达，见回执）$/u, "") : task.closure?.reason;
  const reportStatus = reportOutcome === "failed" ? "（原路汇报发送失败，见回执）"
    : reportOutcome === "unknown" ? "（原路汇报未确认送达，见回执）" : "";
  const status = task.phase === "closed" ? "closed" : task.phase === "delivered" ? "delivered"
    : recovering ? "running" : task.interruption ? "interrupted" : task.phase;
  const lifecycleStage = recovering ? "recovering" : task.interruption ? "attention" : task.phase === "queued" ? "queued"
    : task.phase === "running" && !waiting ? "executing" : undefined;
  return {
    taskId: task.id, title: task.title, state: status, lifecycleStage, createdAt: task.createdAt, updatedAt: task.updatedAt,
    responsiblePerson: task.responsiblePerson?.name,
    responsibilityOwners: task.responsibilityOwners?.map(({scope,name})=>({scope,name})),
    pendingFollowUp: !!waiting,
    expectedAt: status !== "closed" && status !== "delivered" ? task.expectedAt : undefined,
    checkInAt: status !== "closed" && status !== "delivered" ? task.checkInAt : undefined,
    recoveryCheckAt: status !== "closed" && status !== "delivered" ? task.expectedAt ?? task.checkInAt : undefined,
    followUpPlan: waiting && { action: waiting.nextStep, owner: assistance?.recipientName ?? waiting.assignee, expectedAt: waiting.checkAt,
      ...(typeof condition==="string" && condition.trim() && {waitingFor:condition.trim()}),
      ...(waiting.kind === "prerequisite" && { waitKind: "prerequisite", waitingFor: waiting.taskId }) },
    closeReason: closeReason && closeReason + reportStatus, closedAt: task.closure?.at,
    result: projectTaskResult(task),
    session: task.sessions.lead && { sessionId: task.sessions.lead, role: "execution", status: recovering || owned ? "running" : "idle" },
    durations: {
      observedAt: new Date().toISOString(),
      total: { milliseconds: end ? Date.parse(end) - Date.parse(task.createdAt) : 0, activeSince: end ? null : task.createdAt },
      execution: { milliseconds: executionMilliseconds, activeSince: null }
    }
  };
}

function projectEvent(event: ConsoleEvent) {
  const compaction = event.compact;
  return { id: event.id, createdAt: event.at, text: event.label, role: "assistant", kind: compaction ? "compaction" : "sdk-event",
    ...(compaction ? { compaction: { mode: "foreground", tokensBefore: compaction.beforeTokens, tokensAfter: compaction.afterTokens } } : {}),
    ...(event.callId ? { callId: event.callId } : {}),
    ...(event.failure && { failure: event.failure, status: "failed" }) };
}

const updatedTime = (task: Task) => Date.parse(task.updatedAt || task.createdAt) || 0;
const latestFirst = (a: Task, b: Task) => updatedTime(b) - updatedTime(a) || a.id.localeCompare(b.id);

const number = (input: string | null, fallback: number) => input !== null && /^\d{1,9}$/.test(input) ? Number(input) : fallback;
const page = <T>(items: readonly T[], offset: number, limit: number) =>
  ({ items: items.slice(offset, offset + limit), total: items.length, offset, nextOffset: offset + limit < items.length ? offset + limit : null });

export function createWebAPI({ app, channels, ledger, knowledge, history, options, adapters, dataDir, workspace, workLog, modelSettings, usageHistory = new NativeUsageHistory(dataDir) }:
  { app: CCApplication; channels: ChannelGateway; ledger: TaskLedger; knowledge: Knowledge; history: ConsoleHistory;
    options: { env?: NodeJS.ProcessEnv; model?: string; dingtalkSubscriptions?: DingTalkSubscriptionConfig; channelStatus?: (channel: string) => { connected: boolean; degraded: boolean } | undefined;
      conversationName?: (channel: string, conversationId: string) => string | undefined;
      conversationConnected?: (channel: string, conversationId: string) => boolean | undefined }; adapters: readonly ChannelAdapter[]; dataDir: string; workspace: string;
    workLog: Awaited<ReturnType<typeof createWorkLog>>; modelSettings?: ReturnType<typeof openModelSettings>; usageHistory?: NativeUsageHistory }) {
  const recovering = (task: Task) => !!task.interruption && !task.followUp && (task.phase==="running" || task.phase==="queued") &&
    (app?.isRecoveringInterruption?.(task.id,task.interruption.eventId) ?? false);
  const isExecuting = (task: Task) => recovering(task) || task.phase === "running" && !task.interruption && !task.followUp;
  const project = (task:Task, milliseconds:number | null = null) => projectTask(task, milliseconds, ledger, app?.ownsTaskExecution?.(task.id) ?? false, recovering(task));
  const appearance = createAppearance(join(dataDir, "console-appearance.json"));
  const operatorSettings = createWebSettings({ dataDir, workspace, env: options.env, model: options.model, skillsDir: knowledge.skillsDir, workLog, modelSettings });
  const namesFile = join(dataDir, "console-conversation-names.json");
  const names = async () => readFile(namesFile, "utf8").then(x => JSON.parse(x) as Record<string, string>)
    .catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return {} as Record<string, string>;
      throw err;
    });
  let renamePending: Promise<unknown> = Promise.resolve();
  const feishu = adapters.find((a): a is FeishuChannel => a.id === "feishu" && a instanceof FeishuChannel);
  const feishuRoom = (id: string) => feishu?.rooms?.rows().find(r => r.conversationId === id);
  const roomType = (channel: string, id: string) => channel === webChannel ? "chat"
    : channel === "feishu" ? channels.conversationType(channel, id)
    : configuredRooms(channel).find(room => room.id === id)?.type ?? (id.startsWith("cid") ? "chat-room" : "chat");
  const singleRoom = (channel: string) => adapters.find(adapter => adapter.id === channel)?.singleConversation;
  const roomName = (channel: string, id: string, type = roomType(channel, id)) => (singleRoom(channel)?.id === id ? singleRoom(channel)?.name : undefined) || options.conversationName?.(channel, id) ||
    (type === "chat-room" ? "未命名群聊" : type === "chat" ? "未命名单聊" : "未命名会话");
  // Keep the original console link when a first-contact address resolves to a chat.
  const consoleKey = (channel:string, id:string) => {
    return roomKey(channel, channel === "feishu" && feishu ? feishu.originalId(id) : id);
  };
  const decodeRoom = (value: string) => {
    try {
      const r: unknown = JSON.parse(value);
      if (Array.isArray(r) && r.length === 2 && r.every(item => typeof item === "string" && item.length > 0)) {
        if (r[0] === "feishu" && feishu) r[1] = feishu.address(r[1]).conversationId;
        return r as [string, string];
      }
    } catch {}
    return undefined;
  };
  const listRooms = async () => {
    const aliases = await names();
    const rooms = new Map<string, { channel: string; conversationId: string; updatedAt?: number }>();
    const history = new Map<string, { channel: string; conversationId: string; updatedAt: number }>();
    for (const source of channels.store.conversationSummaries()) {
      const room = feishu?.matches(source.channel,source.conversationId)
        ? {...source,channel:feishu.id,conversationId:feishu.address(source.conversationId).conversationId} : source;
      if (room.channel === webChannel || !knownChannels.includes(room.channel)) continue;
      const conversationId = singleRoom(room.channel)?.id ?? room.conversationId;
      const key = consoleKey(room.channel, conversationId);
      const previous = history.get(key);
      if (!previous || previous.updatedAt < room.updatedAt) history.set(key, { ...room, conversationId });
    }
    // Keep the saved channel order; recent activity changes timestamps, not card positions.
    for (const channel of knownChannels) for (const room of [
      ...configuredRooms(channel), ...[singleRoom(channel)].filter(room => room !== undefined)
    ]) {
      const key = consoleKey(channel, room.id);
      if (!rooms.has(key)) rooms.set(key, history.get(key) ?? { channel, conversationId: room.id });
    }
    for (const [key, room] of history) if (!rooms.has(key)) rooms.set(key, room);
    return [...rooms].map(([id,room])=>projectRoom(id,room,aliases));
  };
  const projectRoom = (id: string, {channel,conversationId,updatedAt}: {channel:string;conversationId:string;updatedAt?:number}, aliases: Record<string,string>) => {
      const subscribed = configuredRooms(channel).some(room => room.id === conversationId);
      const connection = options.conversationConnected?.(channel, conversationId);
      const type = roomType(channel, conversationId);
      const managed = channel === "feishu" ? feishuRoom(conversationId) : undefined;
      const saved = channel === "dingtalk" ? options.dingtalkSubscriptions?.rows().find(row => row.subscription.conversationId === conversationId) : undefined;
      return { id, channelId: channel === "feishu" && subscribed ? managed?.channelId ?? "feishu-" + conversationId : channel,
        type: type ?? "unknown", ...(channel === "feishu" && {feishuChatId:conversationId}),
        ...(channel === "feishu" && !subscribed && {pendingSubscription:true}),
        name: managed?.name || aliases[id] || managed?.resolvedName || managed?.channelId || saved?.name || roomName(channel, conversationId, type),
        customName: aliases[id] ?? null, updatedAt: updatedAt === undefined ? undefined : new Date(updatedAt).toISOString(),
        ...(subscribed && { subscriptionState: channels.store.intake(channel === "feishu" && feishu ? feishu.address(conversationId).channel : channel).paused ? "paused" : connection === true ? "ready" : connection === false ? "reconnecting" : "unknown" }) };
  };
  const findRoom = async (id:string) => {
    const room = decodeRoom(id);
    if (!room || room[0]===webChannel || !knownChannels.includes(room[0])) return;
    const [channel,conversationId] = room;
    const single=singleRoom(channel);
    if (single && single.id!==conversationId) return;
    const configured=configuredRooms(channel).some(row=>row.id===conversationId);
    const updatedAt=channels.store.conversationUpdatedAt(channel,single?undefined:conversationId);
    if (!configured && !single && updatedAt===undefined) return;
    const key=consoleKey(channel,conversationId);
    return projectRoom(key,{channel,conversationId,updatedAt},await names());
  };

  const knownChannels = adapters.map(adapter => adapter.id);
  const ingressErrors = new Set<string>();
  type Feedback = { id: string; title: string; body: string; state: "ready"; target: string };
  const feedback = new Map<string, { owner: string; expires: number; draft: Feedback }>();
  const knownSecrets = () => [...new Set([
    ...(modelSettings?.knownSecrets() ?? []),
    ...Object.entries(options.env ?? {}).flatMap(([key, value]) =>
      /token|password|secret|api[_-]?key/i.test(key) && value && value.length >= 8 ? [value] : [])
  ])].sort((a, b) => b.length - a.length);
  const safeFeedback = (text: string) => knownSecrets()
    .reduce((value, secret) => value.replaceAll(secret, "[redacted]"), text);
  const cleanFeedback = () => {
    const now = Date.now();
    for (const [id, draft] of feedback) if (draft.expires <= now) feedback.delete(id);
  };
  const configuredRooms = (id: string): { id: string; type?: "chat-room" | "chat" }[] => {
    if (id === "feishu") {
      const ids = new Set((options.env?.CC_FEISHU_RECOVERY_ROOMS ?? "").split(",").map(r => r.trim()).filter(Boolean));
      for (const row of feishu?.rooms?.rows() ?? []) ids.add(row.conversationId);
      return [...ids].map(id => ({id}));
    }
    if (id !== "dingtalk") return [];
    const configured: unknown = JSON.parse(options.env?.CC_DINGTALK_SUBSCRIPTIONS ?? "[]");
    const deployed = Array.isArray(configured) ? configured.flatMap(room => typeof room?.conversationId === "string"
      ? [{ id: room.conversationId, type: room.kind === "direct" ? "chat" as const : "chat-room" as const }] : []) : [];
    return [...deployed, ...(options.dingtalkSubscriptions?.rows().map(row => ({
      id: row.subscription.conversationId, type: row.conversationType
    })) ?? [])];
  };
  const listTransports = async () => {
    const custom = await names();
    return knownChannels.map(channelId => {
      const intake = channels.store.intake(channelId);
      const adapter = adapters.find(x => x.id === channelId)!;
      const web = channelId === webChannel;
      const issue = ingressErrors.has(channelId);
      const runtime = options.channelStatus?.(channelId);
      const savedVersion = revisionOf(JSON.stringify([channelId, intake.pausedAt ?? null]));
      return { channelId, savedVersion, configurationSource: "runtime", type: web ? "web-console" : channelId === "dingtalk" ? "dingtalk-dws" : channelId,
        name: web ? custom[webKey] || "Web" : channelId === "dingtalk" ? "DingTalk" : channelId === "feishu" ? "Feishu" : channelId,
        enabled: true, connected: web ? true : runtime?.connected,
        connectionState: intake.paused ? "paused" : web ? "ready" : runtime?.connected === true ? "ready"
          : runtime?.connected === false ? "recovering" : runtime?.degraded ? "error" : "unknown",
        ingress: { supported: !web, available: !web, backfill: adapter.history && configuredRooms(channelId).length ? "history" : "none",
          requestedPaused: intake.paused, state: issue ? "error" : intake.paused ? "paused" : web ? "unavailable"
            : runtime?.connected === false ? "recovering" : runtime?.degraded ? "error" : "receiving",
          errorCode: issue ? "CHANNEL_HISTORY_RECOVERY_FAILED" : null } };
    });
  };
  const bindingVersion = (id:string) => {
    const channel = feishu!.address(id).channel;
    const pausedAt = channels.store.intake(channel).pausedAt;
    const room = feishuRoom(id);
    return room ? feishuVersion(room,pausedAt) : revisionOf(JSON.stringify([channel,id,pausedAt]));
  };
  const listChannels = async () => {
    const transports = await listTransports();
    const transport = transports.find(row => row.channelId === "feishu");
    if (!transport || !feishu) return transports;
    const aliases = await names();
    const bindings = configuredRooms("feishu").map(({id}) => {
      const saved = feishuRoom(id);
      const destinationId = consoleKey("feishu", id);
      const channelId = saved?.channelId ?? "feishu-" + id;
      const paused = channels.store.intake(channelId).paused;
      const failed = feishu.recoveryFailures.has(id);
      const savedVersion = bindingVersion(id);
      return {...transport, channelId, destinationId, feishuChatId:id, savedVersion, runningVersion:savedVersion,
        conversationType: channels.conversationType("feishu", id), writesAuthorized: feishu.allowsOutboundConversation(id),
        removable: !!saved && !feishu.deployed(id),
        name: saved?.name || aliases[destinationId] || saved?.resolvedName || saved?.channelId || id, editable: !!saved,
        ...(failed && {errorCode:"CHANNEL_HISTORY_RECOVERY_FAILED"}),
        ingress: {...transport.ingress, available:true, requestedPaused:paused,
          state:paused ? "paused" : failed ? "error" : "receiving", errorCode:failed ? "CHANNEL_HISTORY_RECOVERY_FAILED" : null}};
    });
    return [...transports.filter(row => row !== transport), ...bindings];
  };
  const operator = options.env?.CC_BOT_CONSOLE_OPERATOR || "Operator";
  const taskAt = (id: string) => ledger.task(decodeURIComponent(id)) ?? webError(404, "TASK_NOT_FOUND");
  const contexts = async (scope: "router" | "lead", task?: Task) => {
    const live = projectContextWindow(history.contextEvents(scope, task?.id), task && !task.sessions.lead ? "task-not-started" : undefined,
      (modelSettings?.forRole(scope).env ?? options.env ?? process.env).CLAUDE_CODE_AUTO_COMPACT_WINDOW);
    const sessionId = task?.sessions.lead;
    if (live.status !== "unavailable" || !sessionId) return live;
    const recorded = await nativeSessionLastInput(dataDir, sessionId).catch(() => undefined);
    return recorded ? { ...live, status: "ready", basis: "last-provider-input", ...recorded } : live;
  };
  const pendingChannelIds = new Set<{channelId: unknown}>();
  const reservedForFeishu = (id: string) => knownChannels.includes(id)
    || configuredRooms("feishu").some(room => (feishuRoom(room.id)?.channelId ?? "feishu-" + room.id) === id)
    || [...pendingChannelIds].some(input => input.channelId === id)
    || !!options.dingtalkSubscriptions?.rows().some(row => row.channelId === id);

  const webapi: WebAPI = async request => {
    const { path, query, method, body, sessionId } = request;
    const get = method === "GET" || method === "HEAD", ok = (value: unknown, status?: number) => ({value, status});
    const offset = number(query.get("offset"), 0), limit = Math.min(Math.max(number(query.get("limit"), 20), 1), 500);
    if (path === "/settings/bot-profile" && (get || method === "PUT")) {
      try {
        return ok(get ? await knowledge.operatorPrinciples.read("bot")
          : await knowledge.operatorPrinciples.save("bot", await body()));
      } catch (error) {
        if (error instanceof OperatorPrinciplesError) return webError(error.status, error.code);
        throw error;
      }
    }
    if (get && path === "/settings") {
      const brand = await appearance.get(), settings = operatorSettings.project();
      return ok({ ...settings, appearance: brand, version: brand.version });
    }
    const settings = await operatorSettings.api(request);
    if (settings) return settings;
    if (path === "/settings/appearance" && method === "PUT") return ok(await appearance.save(await body()));
    if (get && path === "/usage") {
      const date = query.get("date") ?? usageDate();
      if (!validUsageDate(date)) return webError(400, "INVALID_USAGE_DATE");
      return ok(await usageHistory.read(date));
    }
    if (get && path === "/overview") {
      if (query.get("summary") === "1") return ok({running:{total:ledger.executingTaskCount(recovering)}});
      const tasks = ledger.tasks();
      const recent = tasks.toSorted((a, b) => Number(isExecuting(b)) - Number(isExecuting(a)) || latestFirst(a, b));
      return ok({ tasks: page(recent.map(task => project(task)), 0, 10), running: page(tasks.filter(isExecuting).map(task => project(task)), 0, 30),
        interrupted: page(tasks.filter(x => x.interruption && !recovering(x)).map(task => project(task)), 0, 30), channels: await listChannels(),
        conversations: await listRooms(), timestamp: new Date().toISOString() });
    }
    if (get && path === "/tasks") {
      const requested = query.get("state");
      const state = requested === "closed" || requested === "delivered" ? "finished" : requested;
      const rows = ledger.tasks().filter(t => !state || (state === "not-running" ? t.phase === "queued" && !recovering(t) : taskFilter(t,recovering(t)) === state));
      rows.sort(latestFirst);
      return ok(page(rows.map(task => project(task)), offset, limit));
    }
    const taskRow = /^\/tasks\/([^/]+)(?:\/(session|context-window|learning|dialogue|executions|record))?$/.exec(path);
    if (get && taskRow) {
      const task = taskAt(taskRow[1]!);
      switch (taskRow[2]) {
        case undefined: return ok(project(task, history.leadExecutionMilliseconds(task.id)));
        case "context-window": return ok(await contexts("lead", task));
        case "learning": return ok({ status: "unavailable", reason: "CC_SDK_LEARNING_PROVENANCE_UNAVAILABLE", reviews: null, changes: null });
        case "session": return ok(await session(task));
        case "record": {
          const record = await readTaskRecord(workspace, task.id);
          return ok(record.status === "ready" ? { ...record, text: visibleToolBody(record.text, knownSecrets()) } : record);
        }
        case "executions": return ok(page(ledger.events(task.id).filter(event => event.kind === "work-complete" || event.kind === "review").map(event => ({ id: event.id, kind: event.kind, at: event.at, sessionId: event.sessionId })), offset, limit));
      }
    }
    if (get && path === "/router/context-window") return ok(await contexts("router"));
    if (get && path === "/router/session") return ok(await session());
    if (get && path === "/router/inbox-summary") {
      const { items, counts, total } = channels.store.consoleInbox(offset, limit, query.get("status"));
      return ok({ counts, total, nextOffset: offset + limit < total ? offset + limit : null,
        items: items.map(x => ({ id: String(x.sequence), title: x.message.text.slice(0, 200), kind: "message",
          status: x.handedOffAt ? "processing" : "waiting", createdAt: new Date(x.receivedAt).toISOString() })) });
    }
    const scheduleOccurrencePath = /^\/schedules\/([^/]+)\/occurrences$/.exec(path);
    if (get && scheduleOccurrencePath) {
      return ok({ items: ledger.scheduleOccurrences(decodeURIComponent(scheduleOccurrencePath[1]!), number(query.get("limit"), 50)) });
    }
    if (get && path === "/schedules") {
      const state = query.get("state");
      const rows = ledger.schedules().filter(x => !state || (x.enabled && !x.acknowledgedAt ? "active" : "inactive") === state)
        .map(x => ({ id: x.id, title: x.instruction, state: x.enabled && !x.acknowledgedAt ? "active" : "inactive",
          kind: x.recurrence?.kind ?? "once", scheduledAt: x.checkAt,
          scheduleSummary: scheduleSummary(x.recurrence), ...(x.lastTriggeredAt ? { lastTriggeredAt: x.lastTriggeredAt } : {}) }));
      return ok(page(rows, Math.min(offset, Math.floor(Math.max(rows.length - 1, 0) / limit) * limit), limit));
    }
    if (get && path === "/channels") return ok({ items: await listChannels() });
    if (path === "/settings/channels/assistance-fallback" && (get || method === "PUT")) {
      if (!get) {
        const value = await body();
        if (!value || typeof value !== "object" || !("channelId" in value) ||
            (value.channelId !== null && (typeof value.channelId !== "string" || !value.channelId.trim())))
          return webError(400, "INVALID_ASSISTANCE_FALLBACK");
        const requested = "destinationId" in value ? value.destinationId : undefined;
        const room = typeof requested === "string" ? decodeRoom(requested) : undefined;
        if (value.channelId === "feishu" && !room) return webError(422, "ASSISTANCE_FALLBACK_CHANNEL_UNAVAILABLE");
        if (requested !== undefined && (!room || room[0] !== value.channelId ||
            !(room[0] === webChannel && room[1] === webRoom) &&
            !configuredRooms(room[0]).some(item => item.id === room[1])))
          return webError(422, "ASSISTANCE_FALLBACK_CHANNEL_UNAVAILABLE");
        if (room?.[0] === "feishu" && !channels.allowsOutboundConversation("feishu",room[1]))
          return webError(422, "FEISHU_FALLBACK_RECEIVE_ONLY");
        if (!app.setAssistanceFallbackChannel(value.channelId,room?.[1],!!room && roomType(room[0],room[1])==="chat"))
          return webError(422, "ASSISTANCE_FALLBACK_CHANNEL_UNAVAILABLE");
      }
      const settings = app.assistanceFallbackSettings();
      const {channels: fallbackChannels, conversationId, privateConversation} = settings;
      const channelId = settings.channelId && feishu?.binding(settings.channelId) ? feishu.id : settings.channelId;
      return ok({channelId, channels:fallbackChannels,
        ...(channelId === "feishu" && conversationId && {writesAuthorized:channels.allowsOutboundConversation(channelId,conversationId)}),
        ...(channelId && conversationId && {destinationId:consoleKey(channelId,conversationId),privateConversation})});
    }
    if (get && path === "/settings/channels") {
      const rows = await listTransports();
      return ok({ version: revisionOf(JSON.stringify(rows.map(x => x.channelId))),
        items: rows.map(x => ({ type: x.type, name: x.name, configurable: false, fields: null })),
        feishuAvailable: !!feishu?.rooms,
        dingtalkReceiveOnlyCreate: !!options.dingtalkSubscriptions,
        channels: rows.map(x => ({ type: x.type, channelId: x.channelId, enabled: x.enabled, editable: false, config: null })) });
    }
    if (method === "POST" && path === "/channels/feishu/deliveries/query") {
      const {conversationId:requested, id} = await body();
      const conversationId = typeof requested === "string" && feishu?.address(requested).conversationId;
      if (!feishu || typeof conversationId !== "string" || !feishu.subscribed(conversationId))
        return webError(404, "FEISHU_NOT_FOUND");
      if (id === undefined) return ok({items:channels.store.recentFeishuReceipts(conversationId)
        .map(({id,state,messageId,providerId,sentText,recallFailure}) => ({id,state,recallFailure,messageId:messageId ?? providerId,preview:sentText?.slice(0,60)}))});
      const prior = typeof id === "string" && channels.store.receipt(id);
      if (!prior || !feishu.matches(prior.channel,prior.conversationId) || feishu.address(prior.conversationId).conversationId !== conversationId)
        return webError(404, "FEISHU_NOT_FOUND");
      const observed = await feishu.status(prior).catch(() => undefined);
      const readers = observed && await feishu.readCount(observed).catch(() => undefined);
      const current = channels.store.receipt(prior.id);
      if (current?.state !== prior.state) return ok({state:current?.state,recallFailure:current?.recallFailure});
      const state = observed?.state ?? prior.state;
      return ok({state, ...(state === "sent" && current.recallFailure && {recallFailure:current.recallFailure}), verified:!!observed?.messageId && observed.state === "sent", readers});
    }
    const removeId = method === "DELETE" && /^\/channels\/(?:feishu\/)?([a-zA-Z0-9._-]+)$/.exec(path)?.[1];
    if (removeId && feishu?.rooms && (feishu.binding(removeId) || path.startsWith("/channels/feishu/"))) {
      const input = await body();
      const row = feishu.rooms.rows().find(r => r.channelId === removeId);
      if (!row || feishu.deployed(row.conversationId)) return webError(404,"FEISHU_NOT_FOUND");
      if (input.confirm !== true) return webError(400,"CHANNEL_DELETE_CONFIRMATION_REQUIRED");
      if (input.expectedVersion !== bindingVersion(row.conversationId)) return webError(409,"FEISHU_VERSION_CONFLICT");
      const fallback = app.assistanceFallbackSettings();
      if (fallback.channelId === removeId || fallback.channelId === feishu.id && fallback.conversationId === row.conversationId)
        return webError(409,"FEISHU_FALLBACK_IN_USE");
      feishu.rooms.save({...row,removed:true,writesAuthorized:false});
      channels.store.archiveFeishuBinding(removeId,row.conversationId);
      feishu.recoveryFailures.delete(row.conversationId);
      return ok({ok:true,channelId:removeId,changed:true,restartRequired:false,liveApplied:true});
    }
    if ((path === "/channels/feishu" || path === "/channels/feishu/groups" || path === "/channels/feishu/people") && method === "POST" ||
        /^\/channels\/feishu\/[a-zA-Z0-9._-]+$/.test(path) && (get || method === "PATCH"))
      return configureFeishu(request, feishu, reservedForFeishu);
    if (method === "POST" && path === "/channels/dingtalk") {
      if (!options.dingtalkSubscriptions || !knownChannels.includes("dingtalk"))
        return webError(501, "DINGTALK_CHANNEL_CREATE_UNAVAILABLE");
      try {
        const input = await body();
        if (feishu?.rooms?.rows().some(row => row.channelId === input.channelId)) return webError(409, "DINGTALK_CHANNEL_EXISTS");
        const { row, changed, liveApplied } = await options.dingtalkSubscriptions.add(input);
        const version = revisionOf(JSON.stringify(row));
        const channel = { channelId: row.channelId, name: row.name ?? row.resolvedName ?? row.channelId,
          type: "dingtalk-dws", conversationType: row.conversationType, enabled: true, savedVersion: version,
          runningVersion: liveApplied ? version : null, restartRequired: false, liveApplied };
        return ok({ ok: true, changed, liveApplied, restartRequired: false, channel }, changed ? 201 : 200);
      } catch (error) {
        if (error instanceof DingTalkConfigError) return webError(error.status, error.code);
        throw error;
      }
    }
    // Edit the saved room name and outbound consent without changing its provider binding.
    const dingtalkDetail = /^\/channels\/dingtalk\/([^/]+)$/.exec(path);
    if (dingtalkDetail && (get || method === "PATCH")) {
      const id = decodeURIComponent(dingtalkDetail[1]!);
      const route = decodeRoom(id);
      const raw: unknown = JSON.parse(options.env?.CC_DINGTALK_SUBSCRIPTIONS ?? "[]");
      const added = options.dingtalkSubscriptions?.rows().find(row => row.channelId === id ||
        route?.[0] === "dingtalk" && row.subscription.conversationId === route[1]);
      const room = route?.[0] === "dingtalk" && knownChannels.includes("dingtalk") && Array.isArray(raw)
        ? raw.find(row => row?.conversationId === route[1]) : undefined;
      if (!added && (!room || !route)) return webError(404, "CHANNEL_NOT_FOUND");
      const conversationId = added?.subscription.conversationId ?? route![1];
      const aliasKey = roomKey("dingtalk", conversationId);
      const conversationType = added?.conversationType ?? (room.kind === "direct" ? "chat" : "chat-room");
      const targetKind = added?.targetKind ?? "id";
      const target = added?.target ?? (typeof room.peerId === "string" && conversationType === "chat" ? room.peerId : conversationId);
      const config = options.dingtalkSubscriptions;
      const describe = (aliases: Record<string, string>) => {
        const writesAuthorized = config?.writesAuthorized(conversationId) ?? (!added && typeof adapters.find(adapter => adapter.id === "dingtalk")?.send === "function");
        return {
        channelId: id, name: aliases[aliasKey] ?? (added ? added.name ?? "" : roomName("dingtalk", conversationId)), conversationType,
        targetKind, target, writesAuthorized, writesEditable: !!config,
        version: revisionOf(JSON.stringify([id, targetKind, target, conversationType, writesAuthorized, aliases[aliasKey] ?? null]))
        };
      };
      if (get) return ok(describe(await names()));
      const next = await body();
      const action = renamePending.then(async () => {
        const aliases = await names();
        const before = describe(aliases);
        if (next.expectedVersion !== before.version) return webError(409, "DINGTALK_CHANNEL_VERSION_CONFLICT");
        if (next.conversationType !== conversationType || next.targetKind !== targetKind || next.target !== target ||
            typeof next.writesAuthorized !== "boolean" || (!config && next.writesAuthorized !== before.writesAuthorized))
          return webError(400, "CHANNEL_CONFIGURATION_UNAVAILABLE");
        if (typeof next.name !== "string" || next.name.length > 80 || next.name.includes("\0"))
          return webError(400, "SETTINGS_INPUT_INVALID");
        const label = next.name.trim();
        const nameChanged = label !== before.name;
        const authorizationChanged = await config?.setWritesAuthorized(conversationId, next.writesAuthorized).catch(error => {
          if (error instanceof DingTalkConfigError) return webError(error.status, error.code);
          throw error;
        });
        if (nameChanged) {
          if (label) aliases[aliasKey] = label;
          else delete aliases[aliasKey];
          await writeFile(namesFile, JSON.stringify(aliases), { mode: 0o600 });
        }
        const detail = describe(aliases);
        const parent = (await listChannels()).find(row => row.channelId === "dingtalk")!;
        return ok({ ok: true, changed: nameChanged || authorizationChanged === true, restartRequired: false, liveApplied: true, detail: {...detail, name: nameChanged && !label ? "" : detail.name},
          channel: {...parent, channelId: id, name: detail.name, conversationType, savedVersion: detail.version,
            runningVersion: detail.version, restartRequired: false, liveApplied: true} });
      });
      renamePending = action.catch(() => {});
      return action;
    }
    const ingress = /^\/channels\/([^/]+)\/ingress$/.exec(path);
    if (method === "POST" && (ingress || path === "/channels/ingress")) {
      const channel = decodeURIComponent(ingress?.[1] ?? query.get("channelId") ?? "");
      const bound = feishu?.binding(channel);
      if (feishu && bound) {
        const input = await body();
        if (!feishu.subscribed(bound)) return webError(404,"FEISHU_NOT_FOUND");
        if (input.confirm !== true) return webError(400,"CHANNEL_INGRESS_CONFIRMATION_REQUIRED");
        if (typeof input.paused !== "boolean") return webError(400,"CHANNEL_INGRESS_REQUEST_INVALID");
        if (input.expectedVersion !== bindingVersion(bound)) return webError(409,"CHANNEL_RUNTIME_VERSION_CONFLICT");
        const changed = channels.store.intake(channel).paused !== input.paused;
        if (input.paused) channels.store.pauseIntake(channel);
        else if (changed || feishu.recoveryFailures.has(bound)) {
          try { await channels.resumeIntake(channel,[bound]); }
          catch { feishu.recoveryFailures.add(bound); }
        }
        return ok({ok:true,changed,restartRequired:false,liveApplied:input.paused || !feishu.recoveryFailures.has(bound),
          channel:(await listChannels()).find(x=>x.channelId===channel)});
      }
      if (channel === webChannel || !knownChannels.includes(channel)) return webError(400, "CHANNEL_INGRESS_CONTROL_UNSUPPORTED");
      const input = await body(), before = channels.store.intake(channel);
      if (input.confirm !== true) return webError(400, "CHANNEL_INGRESS_CONFIRMATION_REQUIRED");
      if (typeof input.paused !== "boolean") return webError(400, "CHANNEL_INGRESS_REQUEST_INVALID");
      if (input.expectedVersion !== revisionOf(JSON.stringify([channel, before.pausedAt ?? null])))
        return webError(409, "CHANNEL_RUNTIME_VERSION_CONFLICT");
      const changed = before.paused !== input.paused;
      if (input.paused) {
        channels.store.pauseIntake(channel);
        ingressErrors.delete(channel);
      } else if (changed || ingressErrors.has(channel)) {
        try { await channels.resumeIntake(channel, configuredRooms(channel).map(room => room.id)); ingressErrors.delete(channel); }
        catch { ingressErrors.add(channel); }
      }
      return ok({ ok: true, changed, restartRequired: false, liveApplied: !ingressErrors.has(channel),
        channel: (await listTransports()).find(x => x.channelId === channel) });
    }
    if (get && path === "/feedback") return ok({ target: "zzusp/cc-bot", model: null, submissionAvailable: false });
    if (method === "POST" && path === "/feedback/draft") {
      const input = await body();
      if (typeof input.title !== "string" || typeof input.description !== "string" || !input.title.trim() || !input.description.trim() ||
          input.title.length > 160 || input.description.length > 6000) return webError(400, "FEEDBACK_INPUT_INVALID");
      cleanFeedback();
      if (feedback.size >= 16) return webError(429, "FEEDBACK_LIMIT");
      const row = { id: randomUUID(), state: "ready" as const, title: safeFeedback(input.title.trim()),
        body: safeFeedback(input.description.trim()), target: "zzusp/cc-bot" };
      feedback.set(row.id, { owner: sessionId, expires: Date.now() + 30 * 60 * 1000, draft: row });
      return ok(row, 201);
    }
    const feedbackId = /^\/feedback\/([0-9a-f-]{36})$/.exec(path)?.[1];
    if (feedbackId) {
      cleanFeedback();
      const record = feedback.get(feedbackId);
      if (!record || record.owner !== sessionId) return webError(404, "FEEDBACK_NOT_FOUND");
      if (get) return ok(record.draft);
      if (method === "DELETE") { feedback.delete(feedbackId); return ok({ ok: true }); }
      if (method === "PATCH") {
        const next = await body();
        if (typeof next.title !== "string" || typeof next.body !== "string" || !next.title.trim() || !next.body.trim() ||
            next.title.length > 160 || next.body.length > 48000) return webError(400, "FEEDBACK_INPUT_INVALID");
        record.draft = { ...record.draft, title: safeFeedback(next.title), body: safeFeedback(next.body) };
        return ok(record.draft);
      }
    }
    if (get && path === "/conversations") return ok({ items: await listRooms() });
    const conversationDetail = /^\/conversations\/([^/]+)$/.exec(path);
    if (get && conversationDetail) {
      const room=await findRoom(decodeURIComponent(conversationDetail[1]!));
      return room ? ok(room) : webError(404,"CONVERSATION_NOT_FOUND");
    }
    const conversation = /^\/conversations\/([^/]+)\/(messages|name|tasks)(?:\/([^/]+))?$/.exec(path);
    if (conversation) {
      const id = decodeURIComponent(conversation[1]!);
      const room = decodeRoom(id);
      if (!room || !knownChannels.includes(room[0]) || !(room[0] === webChannel && room[1] === webRoom ||
        room[0] === "feishu" && feishu?.rooms?.bindings().some(r => r.conversationId === room[1]) ||
        singleRoom(room[0])?.id === room[1] || configuredRooms(room[0]).some(x => x.id === room[1]) ||
        channels.store.conversationSummaries().some(x => x.channel === room[0] && x.conversationId === room[1])))
        return webError(404, "CONVERSATION_NOT_FOUND");
      const [channel, conversationId] = room;
      const isSingle = singleRoom(channel)?.id === conversationId;
      if (get && conversation[2] === "messages") {
        const index = number(query.get("messageOffset"), 0);
        const result = channels.store.conversationMessages(channel, isSingle ? undefined : conversationId, index, limit);
        const revision = String(result.revision);
        const ask = query.get("messageRevision");
        if (ask !== null && ask !== revision) return webError(409, "SESSION_PAGE_STALE");
        return ok({ items: result.items.map(writtenBody).reverse(), pages: {
          messages: { total: result.total, nextOffset: index + limit < result.total ? index + limit : null, revision },
          outbox: { total: 0, nextOffset: null }
        } });
      }
      if (get && conversation[2] === "tasks") {
        const tasks = ledger.tasksInScope({channel, conversationId: isSingle ? undefined : conversationId});
        if (channel === "feishu" && feishu) {
          const scope = feishu.address(conversationId);
          const original = feishu.originalId(conversationId);
          const prior = original !== conversationId ? ledger.tasksInScope({channel,conversationId:original}) : [];
          for (const task of [...prior,...(scope.channel !== channel ? ledger.tasksInScope(scope) : [])])
            if (!tasks.some(row => row.id === task.id)) tasks.push(task);
        }
        if (!conversation[3]) return ok(page(tasks.map(task => project(task)), offset, limit));
        const task = tasks.find(x => x.id === decodeURIComponent(conversation[3]!));
        return task ? ok(project(task, history.leadExecutionMilliseconds(task.id))) : webError(404, "TASK_NOT_FOUND");
      }
      if (method === "PATCH" && conversation[2] === "name") {
        const next = await body();
        const action = renamePending.then(async () => {
          const prior = await names();
          if ((prior[id] ?? null) !== next.expectedName) return webError(409, "SETTINGS_VERSION_CONFLICT");
          if (typeof next.name !== "string" || next.name.length > 80) return webError(400, "SETTINGS_INPUT_INVALID");
          if (next.name.trim()) prior[id] = next.name.trim();
          else delete prior[id];
          await writeFile(namesFile, JSON.stringify(prior), { mode: 0o600 });
          return ok({ id, name: prior[id] || (channel === webChannel ? "Web" : roomName(channel, conversationId)) });
        });
        renamePending = action.catch(() => {});
        return action;
      }
    }
    if (get && path === "/chat-current") return ok({ conversationId: webRoom, groupId: webKey, channelId: webChannel, customName: (await names())[webKey] ?? null });
    if (get && (path === "/chat" || path === "/recent-conversations")) {
      const rooms: {id: string; title: string; updatedAt: string; kind: "web" | "channel"}[] = [];
      if (path === "/recent-conversations") for (const room of await listRooms()) {
        if (!room.updatedAt || room.pendingSubscription) continue;
        rooms.push({ id: room.id, title: room.name, updatedAt: room.updatedAt, kind: "channel" });
      }
      const web = channels.store.conversationSummaries().find(x => x.channel === webChannel && x.conversationId === webRoom);
      if (web) rooms.push({ id: webRoom, title: (await names())[webKey] || "Web", updatedAt: new Date(web.updatedAt).toISOString(), kind: "web" });
      return ok(page(rooms.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt)), offset, limit));
    }
    if (get && path === "/chat/" + webRoom) {
      const { items, total } = channels.store.conversationMessages(webChannel, webRoom, 0, 500);
      const taskSummaries = ledger.tasksInScope({ channel: webChannel, conversationId: webRoom }).map(task => project(task));
      return ok({ conversationId: webRoom, messages: items.map(writtenBody).reverse(),
        status: items.some(x => !x.message.own && !x.disposition && !x.handedOffAt) ? "pending" : "ready",
        truncated: total > items.length, taskIds: taskSummaries.map(x => x.taskId), taskSummaries, taskHistoryStatus: "ready" });
    }
    const receipt = /^\/requests\/([^/]+)$/.exec(path);
    if (get && receipt) {
      const record = channels.store.message(webChannel, webRoom, decodeURIComponent(receipt[1]!));
      return record ? ok({ conversationId: webRoom, status: "accepted" }) : webError(404, "REQUEST_NOT_FOUND");
    }
    const taskInput = /^\/tasks\/([^/]+)\/input(?:\/([^/]+))?$/.exec(path);
    if (get && taskInput?.[2]) {
      const task = taskAt(taskInput[1]!);
      const requestId = decodeURIComponent(taskInput[2]);
      const stored = channels.store.message(webChannel, webRoom, requestId)?.message.operatorTaskInput;
      return stored?.taskId === task.id ? ok({ ...stored, requestId, status: "accepted" }) : webError(404, "TASK_INPUT_NOT_FOUND");
    }
    if (method === "POST" && (path === "/chat" || (taskInput && !taskInput[2]))) {
      const input = await body();
      const task = taskInput ? taskAt(taskInput[1]!) : undefined;
      const sessionId = task?.sessions.lead;
      if (task && (!sessionId || input.sessionId !== sessionId)) return webError(409, "TASK_INPUT_SESSION_STALE");
      const operatorTaskInput = task && sessionId ? { taskId: task.id, sessionId } : undefined;
      if (!task && input.conversationId !== webRoom) return webError(400, "WEB_CHAT_SINGLETON");

      if (typeof input.requestId !== "string" || !/^[0-9a-f-]{36}$/.test(input.requestId) ||
          typeof input.text !== "string" || Buffer.byteLength(input.text) > 64 * 1024)
        return webError(400, "INVALID_REQUEST");
      const requestId = input.requestId;
      const raw = input.attachments ?? [];
      if (!Array.isArray(raw) || raw.length > 8) return webError(400, "CHAT_ATTACHMENTS_INVALID");
      let total = 0;
      const files = raw.map((value: { name?: unknown; mediaType?: unknown; data?: unknown } | null, index: number) => {
        if (!value || typeof value.name !== "string" || !value.name.trim() || value.name.length > 255 ||
          typeof value.mediaType !== "string" || !/^[a-z0-9][a-z0-9.+_-]{0,63}\/[a-z0-9][a-z0-9.+_-]{0,63}$/.test(value.mediaType) ||
          typeof value.data !== "string" || !value.data.length) return webError(400, "CHAT_ATTACHMENTS_INVALID");
        const buffer = Buffer.from(value.data, "base64");
        if (!buffer.length || buffer.toString("base64") !== value.data) return webError(400, "CHAT_ATTACHMENTS_INVALID");
        total += buffer.length;
        if (total > 8 * 1024 * 1024) return webError(413, "CHAT_ATTACHMENTS_TOO_LARGE");
        const id = revisionOf(JSON.stringify([index, value.name, value.mediaType, value.data]));
        const entry = { id, name: value.name, mediaType: value.mediaType, bytes: buffer.length,
          kind: value.mediaType.startsWith("image/") ? "image" as const : "file" as const };
        return { buffer, entry };
      });
      if (!input.text.trim() && !files.length) return webError(400, "INVALID_REQUEST");
      const attached = files.map(file => file.entry);
      const source = { channel: webChannel, conversationId: webRoom, messageId: requestId };
      const verify = () => {
        const stored = channels.store.message(source.channel, source.conversationId, source.messageId);
        if (stored && (stored.message.text !== input.text ||
          stored.message.operatorTaskInput?.taskId !== operatorTaskInput?.taskId ||
          stored.message.operatorTaskInput?.sessionId !== operatorTaskInput?.sessionId ||
          JSON.stringify(stored.message.attachments?.map(x=>x.id) ?? []) !== JSON.stringify(attached.map(x=>x.id))))
          return webError(409, task ? "DYNAMIC_COMMAND_ID_CONFLICT" : "ROUTER_OPERATOR_REQUEST_CONFLICT");
        return !!stored;
      };
      if (!verify() && files.length) {
        const dir = materialDir(dataDir);
        await mkdir(dir, { recursive: true });
        for (const { buffer, entry } of files) {
          const target = join(dir, attachmentKey({ ...source, attachmentId: entry.id }));
          const temp = target + "." + randomUUID() + ".tmp";
          try {
            await writeFile(temp, buffer, { mode: 0o600, flag: "wx" });
            await rename(temp, target);
          } finally { await unlink(temp).catch(() => {}); }
        }
      }
      if (!verify()) channels.receive({ ...source, senderId: "console-operator", senderName: operator,
        text: input.text, occurredAt: Date.now(), revision: "original", kind: "message", origin: "live",
        ...(attached.length && { attachments: attached }), ...(operatorTaskInput && { operatorTaskInput }) });
      return ok(operatorTaskInput ? { ...operatorTaskInput, requestId, status: "accepted" }
        : { conversationId: webRoom, accepted: true, status: "accepted" }, 202);
    }
    if (get && (path === "/evolution" || path.startsWith("/evolution/items/"))) {
      const kind = query.get("kind");
      const { files, categories } = await inventory(knowledge.memoryIndexPath, knowledge.skillsDir,
        kind === "contact" ? knowledge.contactsIndexPath : undefined);
      const skillUsage = knowledge.readSkillUsage?.();
      const recentSkillUse = Date.now() - 7 * 86400000;
      const entryUsage = (row: (typeof files)[number]) =>
        row.memoryPath ? knowledge.readMemoryEntryUsage?.(row.memoryPath) : undefined;
      const withUsage = (row: (typeof files)[number], memoryUse = entryUsage(row)) => {
        const observed = row.skillKey && skillUsage?.entry(row.skillKey);
        return { ...row.data, ...(memoryUse && { memoryUse }), ...(observed && {
          ...observed, temperature: observed.lastUsedAt && Date.parse(observed.lastUsedAt) >= recentSkillUse ? "hot" : "cold"
        }) };
      };
      if (path !== "/evolution") {
        const row = files.find(x => x.data.id === path.split("/").at(-1) && (kind !== "contact" || x.data.kind === "contact"));
        if (!row) return webError(404, "EVOLUTION_CONTENT_UNAVAILABLE");
        if (row.data.revision !== query.get("revision")) return webError(409, "SESSION_PAGE_STALE");
        return ok({ ...withUsage(row), current: { text: row.text, updatedAt: row.data.updatedAt, revision: row.data.revision }, previous: null,
          comparison: { status: "no_previous", reason: "not_recorded", added: 0, removed: 0, lines: [] }, redacted: false });
      }
      const search = (query.get("q") ?? "").toLowerCase();
      const category = kind !== "skill" && kind !== "contact" ? query.get("category") : null;
      const rows = files.map(x => x.data).filter(x => (kind !== "memory" && kind !== "skill" && kind !== "contact" || x.kind === kind)
        && (!category || x.categories.includes(category))
        && (!search || (x.name + " " + (x.summary ?? "")).toLowerCase().includes(search)));
      if (!query.has("sort") || query.get("sort") === "updated") {
        const direction = query.get("direction") === "asc" ? 1 : -1;
        rows.sort((a, b) => direction * a.updatedAt.localeCompare(b.updatedAt) || a.id.localeCompare(b.id));
      }
      const memories = files.filter(x => x.data.kind === "memory");
      const usage = knowledge.readMemoryUsage();
      const skillEntries = files.filter(x => x.data.kind === "skill");
      const skills = skillEntries.length;
      const byId = new Map(files.map(x => [x.data.id, x]));
      const memoryOrder = kind === "memory" && query.get("sort") === "usage";
      const usageById = new Map(memoryOrder ? rows.map(row => [row.id, entryUsage(byId.get(row.id)!)] as const) : []);
      if (memoryOrder) {
        const direction = query.get("direction") === "asc" ? 1 : -1;
        rows.sort((a, b) => {
          const x = usageById.get(a.id)?.readCount, y = usageById.get(b.id)?.readCount;
          if (x === undefined || y === undefined) return Number(x === undefined) - Number(y === undefined) || a.id.localeCompare(b.id);
          return direction * (x - y) || a.id.localeCompare(b.id);
        });
      }
      const skillSort = query.get("sort");
      if (kind === "skill" && skillUsage && (skillSort === "usage" || skillSort === "lastUsed")) {
        const direction = query.get("direction") === "asc" ? 1 : -1;
        const rank = new Map(rows.map(row => {
          const observed = skillUsage.entry(byId.get(row.id)!.skillKey!);
          return [row.id, skillSort === "usage" ? observed.modelUseCount + observed.fileReadCount
            : observed.lastUsedAt ? Date.parse(observed.lastUsedAt) : null];
        }));
        rows.sort((a,b) => {
          const x=rank.get(a.id)!, y=rank.get(b.id)!;
          if (x === null || y === null) return Number(x === null) - Number(y === null) || a.id.localeCompare(b.id);
          return direction * (x-y) || a.id.localeCompare(b.id);
        });
      }
      const pageRows = page(rows, offset, limit);
      return ok({ ...pageRows, items: pageRows.items.map(row => withUsage(byId.get(row.id)!, usageById.get(row.id))), limit, status: "ready", coverage: "bot-shared-current-state",
        memory: { categories, learning:ledger?.learning?.snapshot(), acceptedCount: memories.length, candidateCount: 0,
          todayUpdatedCount: countMemoryUpdatesToday(memories.map(x => x.data.updatedAt)),
          readCount: usage?.readCount ?? null, searchCount: usage?.searchCount ?? null,
          lastUsedAt: usage?.lastUsedAt ?? null, trackingSince: usage?.trackingSince ?? null },
        skills: { activeCount: skills, candidateCount: 0, loadCount: skillUsage?.modelUseCount ?? null,
          todayUpdatedCount: countMemoryUpdatesToday(skillEntries.map(x => x.data.updatedAt)),
          modelUseCount: skillUsage?.modelUseCount ?? null, fileReadCount: skillUsage?.fileReadCount ?? null,
          lastUsedAt: skillUsage?.lastUsedAt ?? null, trackingSince: skillUsage?.trackingSince ?? null,
          coverage: "bot-installed-and-learned", totalCount: skills, installedCount: skills, inventoryComplete: true } });
    }
    async function session(task?: Task) {
       const scope = task ? "lead" : "router";
      const phase = app.liveExecution(scope, task?.id);
      const active = !!phase;
      const live = {active, items: [], ...phase};
      const sessionId = task ? task.sessions.lead : await readFile(join(dataDir, "router-session"), "utf8").then(text => text.trim())
        .catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; return undefined; });
      const aliases = scope === "router" ? await names() : {};
      let schedules: ReturnType<typeof ledger.schedules> | undefined;
      const resolveOrigin = scope === "router" ? (value: RouterOrigin) => routerOriginLabel(value, {
        conversation: ({channel,conversationId,messageId}) => {
          const kind = roomType(channel,conversationId);
          const name = aliases[roomKey(channel,conversationId)] || options.conversationName?.(channel,conversationId) ||
            (kind === "chat" ? channels.store.message(channel,conversationId,messageId,true)?.message.senderName : undefined);
          return {kind,name};
        },
        task: id => ledger.task(id)?.title,
        schedule: id => (schedules ??= ledger.schedules()).find(row=>row.id === id)?.instruction
      }) : undefined;
      const native = await nativeSessionPage({ dataDir, sessionId, query, active, role: scope, secrets: knownSecrets(), resolveOrigin });
      if (native) return { ...native, live, items: native.items.map(item => {
        if (item.kind !== "tool-result" || !item.isError || !item.callId) return item;
        const event = history.event(nativeToolResultId(native.sessionId, item.callId));
        return event?.failure ? { ...item, ...(item.detailState !== "withheld" && { failure: event.failure }), toolName: item.toolName || event.failure.toolName,
          ...(event.timingMs !== undefined && { timing: { durationMs: event.timingMs } }) } : item;
      }) };
      const { events: rows, nextCursor, cursorUnavailable } = history.pageScope(scope, { taskId: task?.id, before: query.get("before") ?? undefined, limit });
      if (cursorUnavailable) return webError(409, "SESSION_PAGE_STALE");
      return { items: [...rows].reverse().map(projectEvent), total: rows.length, before: nextCursor, status: "ready",
        scope: "cc-sdk-observations", sessionId: task?.sessions.lead ?? null, live };
    }
    return undefined;
  };
  // Feishu saves synchronously after lookup. Include other providers still awaiting their own commit.
  const api: WebAPI = async request => {
    if (!feishu?.rooms || request.method !== "POST" || request.path === "/channels/feishu" ||
        !knownChannels.some(id => request.path === "/channels/" + id)) return webapi(request);
    const pending: {channelId: unknown} = {channelId: undefined};
    try {
      return await webapi({...request, body:async () => {
        const input = await request.body();
        pending.channelId = input.channelId;
        pendingChannelIds.add(pending);
        return input;
      }});
    } finally { pendingChannelIds.delete(pending); }
  };
  const changeState = () => {
    // Only configuration and connection facts; no lists of messages or tasks.
    const roomKeys = knownChannels.flatMap(channel=>configuredRooms(channel).map(room=>[channel,room.id] as const));
    const nameStat = statSync(namesFile,{throwIfNoEntry:false});
    return {
      channels: revisionOf(JSON.stringify([nameStat?.mtimeMs,nameStat?.ctimeMs,nameStat?.ino,nameStat?.size,roomKeys,
        feishu?.rooms?.rows().map(({channelId,conversationId,conversationType,name,resolvedName,writesAuthorized,chatId})=>
          [channelId,conversationId,conversationType,name,resolvedName,writesAuthorized,chatId]),
        options.dingtalkSubscriptions?.rows().map(row=>[row.channelId,row.subscription.conversationId,row.conversationType,row.name,row.resolvedName,row.writesAuthorized])])),
      connections: revisionOf(JSON.stringify([knownChannels.map(channel=>[channel,options.channelStatus?.(channel)]),
        roomKeys.map(([channel,id])=>[channel,id,options.conversationConnected?.(channel,id)]),
        [...ingressErrors].sort(),[...(feishu?.recoveryFailures ?? [])].sort()]))
    };
  };
  return { api, appearance: appearance.get, operatorName: operator, changeState };
}
