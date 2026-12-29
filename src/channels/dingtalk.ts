import { channelReconnectDelay } from "./recovery.ts";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import type { Attachment, ChannelAdapter, DeliveryReceipt, InboundMessage, ReceiveResource, SendIntent } from "./types.ts";
import { fields, record, text, timestamp } from "./values.ts";

export interface DingTalkTransport {
  run(args: readonly string[], cwd?: string, signal?: AbortSignal): Promise<unknown>;
  events(args: readonly string[], ready: () => void, signal?: AbortSignal, interrupted?: () => void): AsyncIterable<unknown>;
}

function missingQuotedSource(value: unknown): boolean {
  const error = fields(fields(value).error);
  return error.category === "validation" && error.code === 3 &&
    error.message === "未找到精确匹配的源消息 ID；未执行写入";
}

function processTransport(binary: string, profile?: string): DingTalkTransport {
  const options = profile ? ["--profile", profile] : [];
  return {
    run(args, cwd, signal) {
      return new Promise((done, fail) => {
        execFile(binary, [...options, ...args, "-f", "json"], { cwd, signal, encoding: "utf8", windowsHide: true, maxBuffer: 16 << 20 },
          (error, stdout, stderr) => {
            if (error?.name === "AbortError") return fail(error);
            try { return done(JSON.parse(stdout)); } catch {}
            if (args[1] === "+messages-reply" && error?.code === 3) {
              try {
                const reported: unknown = JSON.parse(stderr);
                if (missingQuotedSource(reported)) return done(reported);
              } catch {}
            }
            fail(new Error(error ? "DingTalk CLI did not return a receipt" : "DingTalk CLI returned malformed JSON"));
          });
      });
    },
    async *events(args, ready, signal, interrupted) {
      if (signal?.aborted) return;
      const child = spawn(binary, [...options, ...args, "-f", "ndjson"], {
        windowsHide: true, stdio: ["pipe", "pipe", "pipe"]
      });
      const stop = () => child.stdin.end();
      child.stdin.on("error", () => undefined);
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) stop();
      let failed = false;
      const exit = new Promise<number | null>(done => {
        child.once("close", done);
        child.once("error", () => { failed = true; });
      });
      const diagnostics = createInterface({ input: child.stderr });
      const transportPrefix = "[event] transport ";
      let reconnectCount: number | undefined;
      let awaitingConnection = false;
      let failureHint: string | undefined;
      diagnostics.on("line", row => {
        if (!row.startsWith(transportPrefix)) {
          const http = row.match(/\b(?:HTTP(?:\/[\d.]+)?|status(?:_code)?)\s*[:= ]\s*(401|403|409|429|500|502|503|504)\b/i);
          if (http) failureHint = "HTTP " + http[1];
          else if (/\b(?:ECONNREFUSED|ETIMEDOUT|EADDRINUSE|ENOTFOUND|ECONNRESET)\b/.test(row))
            failureHint = row.match(/\b(?:ECONNREFUSED|ETIMEDOUT|EADDRINUSE|ENOTFOUND|ECONNRESET)\b/)?.[0];
        }
        if (/^\[event\] ready (?:event_key|event_count)=/.test(row)) ready();
        if (!row.startsWith(transportPrefix)) return;
        let status: Record<string, unknown>;
        try { status = fields(JSON.parse(row.slice(transportPrefix.length))); } catch { return; }
        const count = status.reconnect_count;
        if (typeof count !== "number") return;
        reconnectCount ??= count;
        if (status.observed !== true) return;
        if (status.state === "connected") {
          if (awaitingConnection || count > reconnectCount) ready();
          reconnectCount = count;
          awaitingConnection = false;
        } else if (["connecting", "reconnecting", "disconnected"].includes(String(status.state))) {
          awaitingConnection = true;
          interrupted?.();
        }
      });
      const lines = createInterface({ input: child.stdout });
      try {
        for await (const row of lines) {
          if (!row.trim()) continue;
          try { yield JSON.parse(row) as unknown; } catch { throw new Error("DingTalk event stream returned invalid NDJSON"); }
        }
        const status = await exit;
        if (!signal?.aborted && (failed || status !== 0)) throw new Error("DingTalk event connection closed: " + (failureHint ?? (failed ? "spawn failed" : "exit " + status)));
      } finally {
        lines.close();
        diagnostics.close();
        signal?.removeEventListener("abort", stop);
        stop();
      }
    }
  };
}

function dingTalkTimestamp(...values: unknown[]): number {
  return timestamp(...values.map(value => {
    const local = typeof value === "string" ? value.trim() : "";
    return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(local)
      ? local.replace(" ", "T") + "+08:00" : value;
  }));
}
function dedupeKey(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 32);
}

function projectedFileId(value: unknown): string | undefined {
  const r = fields(value), download = fields(r.download), args = fields(download.arguments);
  const id = text(r.resourceId);
  if (r.type === "fileId" && download.shortcut === "+messages-resource-download" && args.type === "fileId" &&
      id === args["resource-id"] && !text(args["message-id"], args["open-conversation-id"])) return id;
}

function ownProjectedResources(message: Record<string, unknown>): unknown[] {
  if (!Array.isArray(message.resourceRefs)) return [];
  const nested = new Map<string, number>();
  for (const source of [message.quotedMessage, ...(Array.isArray(message.forwarded) ? message.forwarded : [])]) {
    const refs = fields(source).resourceRefs;
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) {
      const id = projectedFileId(ref);
      if (id) nested.set(id, (nested.get(id) ?? 0) + 1);
    }
  }
  if (!nested.size) return message.resourceRefs;
  return message.resourceRefs.slice().reverse().filter(ref => {
    const id = projectedFileId(ref);
    const count = id ? nested.get(id) ?? 0 : 0;
    if (!count || !id) return true;
    nested.set(id, count - 1);
    return false;
  }).reverse();
}

function attachmentData(message: Record<string, unknown>, conversationId: string, messageId: string): Attachment[] {
  const entries = [...ownProjectedResources(message),
    ...(Array.isArray(message.resource_refs) ? message.resource_refs : [])];
  const out = new Map<string, Attachment>();
  function add(value: unknown): void {
    const r = fields(value), origin = fields(fields(r.download).arguments);
    const owner = text(origin["message-id"]), room = text(origin["open-conversation-id"]);
    if ((owner && owner !== messageId) || (room && room !== conversationId)) return;
    const resourceType = r.type === "fileId" || r.resourceType === "fileId" || !!text(r.fileId, r.file_id) ? "fileId" : "mediaId";
    const id = text(r.resourceId, r.resource_id, r.mediaId, r.media_id, r.fileId, r.file_id);
    if (!id) return;
    const kind = text(r.kind, r.msgType, r.messageType, r.type);
    const category = kind === "video" || kind === "audio" || kind === "image" || kind === "file" ? kind
      : resourceType === "fileId" ? "file" : "image";
    const name = text(r.fileName, r.file_name, r.name);
    out.set(id, { id, kind: category, resourceType, ...(name ? { name } : {}) });
  }
  for (const entry of entries) add(entry);
  add(fields(message.content));
  add(message);
  return [...out.values()];
}

function messageBody(input: unknown): string {
  if (typeof input !== "string") {
    const v = fields(input);
    return text(v.text, v.content, v.title) ?? "";
  }
  if (!input.startsWith("{")) return input;
  try { return messageBody(JSON.parse(input)); } catch { return input; }
}

function forwardedChatBody(m: Record<string, unknown>): { text: string; count: number } | undefined {
  let raw = m.content;
  if (typeof raw === "string" && raw.startsWith("{")) {
    try { raw = JSON.parse(raw); } catch {}
  }
  const content = fields(raw);
  const forwarded = m.forwarded ?? content.forwarded;
  const type = text(m.messageType, m.msgType, m.msg_type, m.message_type, content.messageType, content.msgType, content.type);
  if (type !== "chatRecord" && !Array.isArray(forwarded)) return;
  const title = messageBody(m.text ?? m.content).trim();
  const items = Array.isArray(forwarded) ? forwarded : [];
  let result = title ? "【合并转发】" + title.slice(0, 512) : "【合并转发】";
  for (const [index, item] of items.entries()) {
    const row = fields(item);
    const sender = text(row.senderName, row.sender)?.replace(/\s+/g, " ").slice(0, 96);
    const body = messageBody(row.content ?? row.text).trim() || "[非文本消息]";
    const line = "\n" + (index + 1) + ". " + (sender ? sender + "：" : "") + body;
    if (result.length + line.length > 24_000) {
      result += "\n" + line.slice(0, Math.max(0, 24_000 - result.length - 1)) +
        "\n[转发内容较长，以上仅展示部分]";
      break;
    }
    result += line;
  }
  return { text: result, count: items.length };
}

function delivery(data: Record<string, unknown>, base: DeliveryReceipt): DeliveryReceipt {
  const send = fields(data.sendReceipt);
  data = { ...fields(data.result), ...send, ...data };
  const reference = fields(data.messageRef);
  const providerId = text(data.openTaskId, data.taskId, base.providerId);
  const messageId = text(data.openMessageId, data.messageId, data.msgId, reference.openMessageId);
  const actualConversation = text(data.openConversationId, data.conversationId, reference.openConversationId);
  const status = text(data.deliveryStatus, data.sendStatus, data.status)?.toLowerCase();
  if (actualConversation && actualConversation !== base.conversationId) return { ...base, state: "unknown" };
  const tracked = { ...base, ...(providerId ? { providerId } : {}) };
  if (status === "failed" || status === "failure" || status === "rejected") return { ...tracked, state: "failed" };
  if (status === "processing" || status === "pending" || status === "accepted" || status === "submitted") {
    return { ...tracked, state: "pending" };
  }
  if (messageId && (status === undefined || ["success", "sent", "delivered"].includes(status))) {
    return { ...tracked, messageId, state: "sent" };
  }
  return { ...tracked, state: providerId ? "pending" : "unknown" };
}

function outcome(value: unknown): { data: Record<string, unknown>; success: boolean; pending: boolean; error?: Record<string, unknown> } {
  const v = fields(value);
  return { data: fields(v.data ?? v.result ?? v), success: v.ok === true || v.success === true || v.outcome === "success",
    pending: v.outcome === "pending",
    ...(record(v.error) ? { error: fields(v.error) } : {}) };
}

async function tempDirectory<T>(use: (directory: string) => Promise<T>): Promise<T> {
  const parent = resolve(tmpdir());
  const directory = await mkdtemp(join(parent, "cc-bot-dws-"));
  try { return await use(directory); } finally {
    if (dirname(resolve(directory)) === parent && basename(directory).startsWith("cc-bot-dws-")) {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export interface DingTalkOptions {
  id?: string;
  binary?: string;
  profile?: string;
  selfSenderId: string;
  directPeers?: Readonly<Record<string, string>>;
  groups?: readonly string[];
  transport?: DingTalkTransport;
}

export type ScopedDingTalkSubscription = Extract<DingTalkSubscription, { conversationId: string }>;
export class DingTalkConfigError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) { super(code); this.status = status; this.code = code; }
}
export type DingTalkSubscription =
  | { kind: "group"; conversationId: string }
  | { kind: "direct"; conversationId: string; peerId: string }
  | { kind: "all-group" | "all-direct" };

function projectScopedFallback(envelope: Record<string, unknown>, subscription: DingTalkSubscription, self: string) {
  if (!("conversationId" in subscription) || typeof envelope.data !== "string") return;
  const type = subscription.kind === "group" ? "user_im_message_receive_group" : "user_im_message_receive_o2o";
  if (envelope.event_type !== type) return;

  let data: Record<string, unknown>;
  try { data = fields(JSON.parse(envelope.data)); } catch { return; }
  if (data.eventKey !== undefined && data.eventKey !== type) return;
  const payload = fields(data.payload), body = fields(payload.body);
  const messageId = text(body.openMessageId), senderId = text(body.senderOpenDingTalkId);
  if (!messageId?.trim() || !senderId?.trim() || body.openConversationId !== subscription.conversationId ||
      typeof body.content !== "string" && !record(body.content) && !Array.isArray(body.forwarded)) return;
  if (subscription.kind === "direct" && senderId !== self && senderId !== subscription.peerId) return;

  return {
    type, conversation_id: body.openConversationId, message_id: messageId, sender_open_dingtalk_id: senderId,
    sender: body.sender, content: body.content, create_time: body.createTime, event_time: payload.event_time, quotedMessage: body.quotedMessage,
    messageType: body.messageType ?? body.msgType, forwarded: body.forwarded,
    timestamp: typeof data.occurredAtMs === "number" && data.occurredAtMs > 0 ? data.occurredAtMs : envelope.event_born_time,
    messageAiSendFlag: body.messageAiSendFlag ?? body.aiSend ?? fields(body.platformFlags).aiSend
  };
}

export class DingTalkChannel implements ChannelAdapter {
  readonly id: string;
  readonly contactLookupGuidance = "Read-only person and private conversation lookup through the configured official DWS client. Use CC_DINGTALK_BINARY as its executable (it may be outside PATH; default dws), and CC_DINGTALK_PROFILE with --profile when set. Run contact +search-user --query <name> followed by chat +conversation-info --open-dingtalk-id <returned openDingTalkId> -f json. Use the actual singleChat and openConversationId fields from the conversation result and the matching provider recipient ID.";
  readonly #transport: DingTalkTransport;
  readonly #self: string;
  readonly #groups: Set<string>;
  readonly #peers: Map<string, string>;
  readonly #receiveOnly = new Set<string>();
  readonly #outboundDirectPeers: Set<string>;
  readonly #resolvedDirectPeers = new Map<string,string>();
  // Saved channel subscriptions already contain provider-verified names. Keep
  // those aliases so a named private request does not depend on a fresh
  // directory search being available at delivery time.
  readonly #directNames = new Map<string,string>();

  constructor(options: DingTalkOptions) {
    this.id = options.id ?? "dingtalk";
    this.#self = options.selfSenderId;
    this.#groups = new Set(options.groups);
    this.#peers = new Map(Object.entries(options.directPeers ?? {}));
    this.#outboundDirectPeers = new Set(this.#peers.keys());
    this.#transport = options.transport ?? processTransport(options.binary ?? "dws", options.profile);
  }

  setOutboundAuthorization(conversationId: string, authorized: boolean): void {
    if (authorized) {
      this.#receiveOnly.delete(conversationId);
      if (this.#peers.has(conversationId)) this.#outboundDirectPeers.add(conversationId);
    } else {
      this.#receiveOnly.add(conversationId);
      this.#outboundDirectPeers.delete(conversationId);
    }
  }

  registerReceiveOnly(subscription: ScopedDingTalkSubscription): void {
    this.setOutboundAuthorization(subscription.conversationId, false);
    if (subscription.kind === "direct") this.#peers.set(subscription.conversationId, subscription.peerId);
    else this.#groups.add(subscription.conversationId);
  }

  registerDirectRecipientName(conversationId: string, name: string): void {
    const normalized = name.normalize("NFKC").trim();
    if (normalized) this.#directNames.set(conversationId, normalized);
  }

  privateRecipient(recipientId: string, preferredConversationId: string) {
    const rooms = [...new Set([...this.#outboundDirectPeers, ...this.#resolvedDirectPeers.keys()])]
      .filter(room => (this.#peers.get(room) ?? this.#resolvedDirectPeers.get(room)) === recipientId && !this.#receiveOnly.has(room));
    const conversationId = rooms.includes(preferredConversationId) ? preferredConversationId : rooms.length === 1 ? rooms[0] : undefined;
    return conversationId ? { channel: this.id, conversationId, recipientId } : undefined;
  }

  async resolveDirectAssistanceRecipient(name: string, signal?: AbortSignal, observedPeerId?: string) {
    const normalized = name.normalize("NFKC").trim();
    for (const [conversationId, alias] of this.#directNames) if (alias === normalized) {
      const peer = this.#peers.get(conversationId) ?? this.#resolvedDirectPeers.get(conversationId);
      const route = peer && this.privateRecipient(peer, conversationId);
      if (route && (!observedPeerId || observedPeerId === route.recipientId)) return route;
    }
    const { subscription } = await this.resolveSubscription("chat",
      observedPeerId ? "id" : "name", observedPeerId ?? name, signal);
    if (subscription.kind !== "direct") return;
    const { conversationId, peerId } = subscription;
    const configured = this.#peers.get(conversationId) ?? this.#resolvedDirectPeers.get(conversationId);
    if (this.#receiveOnly.has(conversationId) || (configured && configured !== peerId) ||
        peerId === this.#self || (observedPeerId && observedPeerId !== peerId)) return;
    // Provider-confirmed addressing for outgoing direct messages does not subscribe to incoming traffic.
    this.#resolvedDirectPeers.set(conversationId,peerId);
    return { channel: this.id, conversationId, recipientId: peerId };
  }

  async resolveSubscription(type: "chat" | "chat-room", targetKind: "id" | "name", target: string,
    signal?: AbortSignal): Promise<{ subscription: ScopedDingTalkSubscription; name?: string }> {
    const query = async (args: string[]) => {
      const timeout = AbortSignal.timeout(7500);
      try { return fields(await this.#transport.run(args, undefined, signal ? AbortSignal.any([signal, timeout]) : timeout)); }
      catch { throw new DingTalkConfigError(503, "DINGTALK_QUERY_FAILED"); }
    };
    const nameOf = (row: Record<string, unknown>) => text(row.name, row.orgUserName, row.title);
    let id = target, display: string | undefined;
    if (targetKind === "name") {
      const group = type === "chat-room";
      const raw = await query(group ? ["chat", "+chat-search", "--query", target, "--page-all"] : ["contact", "+search-user", "--query", target]);
      const result = outcome(raw), projected = group ? result.data.chats : result.data.users;
      const results = Array.isArray(projected) ? projected.map(fields) : [];
      const idOf = (row: Record<string, unknown>) => text(group ? row.openConversationId : row.openDingTalkId);
      const count = result.data.count ?? raw.count;
      if (!Array.isArray(projected) || count !== results.length || results.some(row => !idOf(row)) || result.error ||
        raw.complete === false || result.data.complete === false || raw.partial === true || result.data.partial === true ||
        (group ? (result.data.complete ?? raw.complete) !== true || (result.data.hasMore ?? raw.hasMore) !== false : !result.success))
        throw new DingTalkConfigError(503, "DINGTALK_QUERY_INCOMPLETE");
      const exact = new Map(results.filter(row => nameOf(row)?.normalize("NFKC").trim() === target.normalize("NFKC"))
        .map(row => [idOf(row)!, nameOf(row)] as const));
      if (exact.size !== 1) throw new DingTalkConfigError(exact.size ? 409 : 404, exact.size ? "DINGTALK_TARGET_AMBIGUOUS" : "DINGTALK_TARGET_NOT_FOUND");
      [id, display] = exact.entries().next().value!;
    }
    const infoResult = outcome(await query(["chat", "+conversation-info", type === "chat" ? "--open-dingtalk-id" : "--group", id, "--timeout", "6"]));
    const info = fields(infoResult.data.conversationInfo);
    const room = text(info.openConversationId);
    if (!infoResult.success || !room || info.singleChat !== (type === "chat") || (type === "chat-room" && room !== id))
      throw new DingTalkConfigError(404, "DINGTALK_TARGET_NOT_FOUND");
    return { subscription: type === "chat" ? { kind: "direct", conversationId: room, peerId: id } : { kind: "group", conversationId: room },
      name: display ?? text(info.title) };
  }
  message(value: unknown, fallbackConversation?: string, trackPeers = true): InboundMessage | undefined {
    const m = fields(value), data = fields(m.payload);
    const type = text(m.type, m.event_type) ?? "";
    const conversationId = text(m.conversation_id, m.conversationId, m.openConversationId, data.conversation_id, fallbackConversation);
    const messageId = text(m.message_id, m.messageId, m.openMessageId, data.message_id);
    if (!conversationId || !messageId) return undefined;
    if (trackPeers && (type === "user_im_message_receive_group" || type === "user_im_message_receive_group_all"))
      this.#groups.add(conversationId);
    const sender = fields(m.sender);
    const senderId = text(m.sender_open_dingtalk_id, m.senderId, m.senderOpenDingTalkId,
      m.recaller_open_dingtalk_id, m.operator_open_dingtalk_id, sender.openDingTalkId, data.sender_open_dingtalk_id) ?? "";
    if (trackPeers && !this.#receiveOnly.has(conversationId) && type.includes("_o2o") && senderId && senderId !== this.#self && !this.#peers.has(conversationId)) this.#peers.set(conversationId, senderId);
    const kind = type.includes("recall") ? "recall" : type.includes("reaction") ? "reaction" : "message";
    if (type.includes("_read")) return undefined;
    const senderName = kind === "message" ? text(m.senderName, m.sender)?.trim() : undefined;
    const ai = [m.aiSend, m.ai_send, m.messageAiSendFlag, m.message_ai_send_flag, data.ai_send, data.aiSend, data.messageAiSendFlag,
      data.message_ai_send_flag, fields(m.platformFlags).aiSend].some(value => value === "DWS" || value === true || value === 1);
    const quoted = fields(m.quoted_message ?? m.quotedMessage ?? m.referencedMessage);
    const replyTo = text(quoted.message_id, quoted.messageId, quoted.openMessageId, m.replyToMessageId);
    const replyToConversationId = text(quoted.conversation_id, quoted.conversationId, quoted.openConversationId);
    const attachments = attachmentData(m, conversationId, messageId);
    const forward = kind === "message" ? forwardedChatBody(m) : undefined;
    const tagged = m.mentions ?? m.at_users ?? m.atUsers ?? data.at_users;
    const mentions = (Array.isArray(tagged) ? tagged : []).flatMap(tag => {
      const v = fields(tag);
      const id = text(tag, v.open_dingtalk_id, v.openDingTalkId, v.user_id, v.userId);
      return id ? [id] : [];
    });
    const revision = kind === "message"
      ? String(m.edit_time ?? m.editTime ?? m.updateTime ?? m.version ?? "original")
      : text(m.event_id, m.eventId) ?? JSON.stringify([senderId, m.reaction_name, m.operation_type, m.operation_time, m.recall_time]);
    return {
      channel: this.id, conversationId, messageId, senderId, kind, revision,
      ...(type.includes("_o2o") && { privateConversation: true }),
      ...(senderName && senderName !== "null" && senderName !== senderId ? { senderName } : {}),
      text: forward?.text ?? messageBody(m.content ?? m.text ?? data.content),
      ...(forward === undefined ? {} : { forwardedChat: true, forwardedChatCount: forward.count }),
      occurredAt: dingTalkTimestamp(m.create_time, m.createTime, m.recall_time, m.operation_time, m.event_time, m.timestamp),
      ...(replyTo ? { replyTo, ...(replyToConversationId ? { replyToConversationId } : {}) } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(mentions.length ? { mentions } : {}),
      ...(kind === "reaction" ? { reaction: {
        name: text(m.reaction_name, m.reaction_text) ?? "", operation: text(m.operation_type) ?? ""
      } } : {}),
      ...(kind === "message" && (senderId === this.#self || !senderId) && ai ? { sharedDws: true } :
        kind === "message" && senderId === this.#self ? { fromChannelAccount: true } : {})
    };
  }

  async listen(subscription: DingTalkSubscription, receive: (message: InboundMessage) => void | Promise<void>, options: {
    recover?: () => Promise<unknown>;
    exactTarget?: boolean;
    onDisconnect?: (error: unknown) => void;
    onConnection?: (connected: boolean) => void;
    onRecoveryError?: (error: unknown) => void;
    signal?: AbortSignal;
  } = {}): Promise<void> {
    const args = ["event", "consume"];
    if (subscription.kind === "group") {
      this.#groups.add(subscription.conversationId);
      args.push("user_im_message_receive_group", "user_im_message_recall_group", "user_im_message_reaction_group",
        "--group", subscription.conversationId);
    } else if (subscription.kind === "direct") {
      this.#peers.set(subscription.conversationId, subscription.peerId);
      args.push("user_im_message_receive_o2o", "user_im_message_recall_o2o", "user_im_message_reaction_o2o",
        "--open-dingtalk-id", subscription.peerId);
    } else {
      args.push(subscription.kind === "all-group" ? "user_im_message_receive_group_all" : "user_im_message_receive_o2o_all");
    }
    args.push("--flatten");
    let failures = 0;
    while (!options.signal?.aborted) {
      let recover: Promise<void> | undefined;
      let connectedSince: number | undefined;
      try {
        for await (const row of this.#transport.events(args, () => {
          connectedSince ??= Date.now();
          options.onConnection?.(true);
          if (!options.recover) return;
          recover = (recover ?? Promise.resolve()).then(options.recover).then(() => undefined)
            .catch(error => { options.onRecoveryError?.(error); });
        }, options.signal, () => options.onConnection?.(false))) {
          await recover;
          const frame = fields(row);
          const value = (frame.type === "event" ? projectScopedFallback(frame, subscription, this.#self) : undefined) ?? row;
          const message = this.message(value, "conversationId" in subscription ? subscription.conversationId : undefined, !options.exactTarget);
          if (message && (!options.exactTarget || !("conversationId" in subscription) ||
            message.conversationId === subscription.conversationId &&
            (subscription.kind !== "direct" || message.senderId === subscription.peerId || message.senderId === this.#self)))
            await receive({ ...message, origin: "live" });
        }
        await recover;
        if (!options.signal?.aborted) options.onDisconnect?.(new Error("DingTalk event connection ended"));
      } catch (error) {
        if (options.signal?.aborted) return;
        if (!options.onDisconnect) throw error;
        options.onDisconnect(error);
      }
      if (options.signal?.aborted) return;
      options.onConnection?.(false);
      failures = connectedSince !== undefined && Date.now()-connectedSince >= 30000 ? 1 : failures+1;
      await pause(channelReconnectDelay(failures), undefined, { signal: options.signal }).catch(error => {
        if (!options.signal?.aborted) throw error;
      });
    }
  }

  async verifyOwnMessage(message: InboundMessage, signal?: AbortSignal): Promise<InboundMessage | undefined> {
    // DWS omits the AI flag on manual messages. Never infer that from a push,
    // a list projection or a failed lookup. Re-read unmarked single-message results.
    if (message.sharedDws && message.senderId) return message;
    let manual: InboundMessage | undefined;
    for (let attempt = 0; attempt < 2 && !signal?.aborted; attempt++) {
      const row = await this.readMessage(message, signal).catch(() => undefined);
      if (!row || row.kind !== "message") return;
      if (row.own || row.sharedDws && row.senderId) return row;
      if (!row.senderId || (message.senderId && row.senderId !== message.senderId)) return;
      if (manual?.senderId === row.senderId) return message.sharedDws && row.senderId === this.#self
        ? { ...row, sharedDws: true, fromChannelAccount: undefined } : row;
      manual = row;
    }
  }

  async conversationName(conversationId: string, signal?: AbortSignal): Promise<string | undefined> {
    const result = outcome(await this.#transport.run(["chat", "+conversation-info", ...this.#recipient(conversationId), "--timeout", "8"], undefined, signal));
    const info = fields(result.data.conversationInfo);
    if (result.success && info.openConversationId === conversationId) return text(info.title);
  }

  #recipient(conversationId: string): string[] {
    const peer = this.#peers.get(conversationId) ?? this.#resolvedDirectPeers.get(conversationId);
    return peer ? ["--open-dingtalk-id", peer] : ["--group", conversationId];
  }

  #sendTarget(conversationId: string): string[] {
    // The send CLI accepts a chat ID for direct messages. Using only the peer
    // ID lets DWS choose another direct conversation for the same person, which
    // breaks exact saved-route delivery when several chats share that peer.
    const peer = this.#peers.get(conversationId) ?? this.#resolvedDirectPeers.get(conversationId);
    if (peer === this.#self) return ["--open-dingtalk-id", peer];
    return peer ? ["--chat-id", conversationId] : ["--group", conversationId];
  }

  allowsOutboundConversation(conversationId: string): boolean {
    return !this.#receiveOnly.has(conversationId) && (this.#groups.has(conversationId) ||
      this.#outboundDirectPeers.has(conversationId) || this.#resolvedDirectPeers.has(conversationId));
  }

  fileTarget(conversationId: string) {
    if (this.#receiveOnly.has(conversationId)) return;
    const peer = this.#peers.get(conversationId) ?? this.#resolvedDirectPeers.get(conversationId);
    if (this.#groups.has(conversationId)) return peer ? undefined : {};
    if (peer && this.privateRecipient(peer, conversationId)?.conversationId === conversationId)
      return { privateRecipientId: peer };
  }

  async send(intent: SendIntent): Promise<DeliveryReceipt> {
    const base: DeliveryReceipt = { id: intent.id, channel: this.id, conversationId: intent.conversationId, state: "unknown" };
    const fileTarget = intent.file && this.fileTarget(intent.conversationId);
    if (this.#receiveOnly.has(intent.conversationId) || intent.file && (!fileTarget || fileTarget.privateRecipientId !== intent.file.privateRecipientId))
      return { ...base, state: "failed" };
    const target = this.#sendTarget(intent.conversationId);
    const key = dedupeKey(intent.id);
    const groupMentions = target[0] === "--group" ? [...new Set(intent.mentions ?? [])] : [];
    const mentions = groupMentions.length ? ["--at-open-dingtalk-ids", groupMentions.join(",")] : [];
    const mentionTokens = groupMentions.map(actor => "<@" + actor + ">").filter(token => !intent.text.includes(token));
    const messageText = mentionTokens.length ? [...mentionTokens, intent.text].filter(Boolean).join(" ") : intent.text;
    const plain = (withContent: string[], cwd?: string) => this.#receiveOnly.has(intent.conversationId)
      ? Promise.resolve(undefined) : this.#transport.run(
        ["chat", "+messages-send", "--as", "user", ...target, ...withContent, ...mentions, "--idempotency-key", key, "--yes"], cwd);
    // Ordinary DWS quotes are plain text even when the body contains Markdown.
    // Send link-bearing text as Markdown to the same verified recipient instead.
    const hasLink = /(?<!\\)\[[^\]\r\n]+\]\(https?:\/\/[^\s<>]+\)/iu.test(messageText);
    let output: unknown;
    if (intent.file) {
      const file = intent.file;
      try {
        output = await tempDirectory(async cwd => {
          if (file.kind === "image") {
            const name = "image" + extname(file.path).replace(/[^.a-zA-Z0-9]/g, "");
            await copyFile(file.path, join(cwd, name));
            return plain(["--markdown", [messageText, "![](" + name + ")"].filter(Boolean).join("\n\n")], cwd);
          }
          const name = basename(file.path);
          await copyFile(file.path, join(cwd, name));
          return plain(["--file", name], cwd);
        });
      } catch { return base; }
    } else if (hasLink) {
      output = await plain(["--markdown", messageText]);
    } else if (intent.replyTo) {
      output = await this.#transport.run(["chat", "+messages-reply", ...target, "--message-id", intent.replyTo,
        "--content", messageText, ...mentions, "--idempotency-key", key, "--yes"]);
      const result = outcome(output);
      if (!result.success && (missingQuotedSource(output) ||
          ["RESOURCE_NOT_FOUND", "message_not_found"].includes(String(result.error?.code ?? "")))) {
        output = await plain(["--text", messageText]);
      }
    } else output = await plain(["--text", messageText]);
    if (output === undefined && this.#receiveOnly.has(intent.conversationId)) return { ...base, state: "failed" };
    const result = outcome(output);
    const submitted = intent.text && intent.file?.kind !== "file" ? { ...base, sentText: intent.text } : base;
    if (result.success || result.pending) return delivery(result.data, submitted);
    const code = result.error?.code;
    const safeCode = (typeof code === "string" || typeof code === "number") && /^[A-Za-z0-9_.-]{1,64}$/.test(String(code)) ? String(code) : undefined;
    return { ...base, reason: safeCode ? "dingtalk-send:" + safeCode : "dingtalk-send-unconfirmed" };
  }

  async status(receipt: DeliveryReceipt, signal?: AbortSignal): Promise<DeliveryReceipt> {
    if (!receipt.providerId) return receipt;
    const result = outcome(await this.#transport.run(["chat", "+messages-query-send-status", "--open-task-id", receipt.providerId], undefined, signal));
    return result.success || result.pending ? delivery(result.data, receipt) : receipt;
  }

  async recall(receipt: DeliveryReceipt): Promise<DeliveryReceipt> {
    if (this.#receiveOnly.has(receipt.conversationId) || !receipt.messageId) return receipt;
    const result = outcome(await this.#transport.run(["chat", "+messages-recall", "--conversation-id", receipt.conversationId,
      "--msg-id", receipt.messageId, "--yes"]));
    return result.success ? { ...receipt, state: "recalled" } : { ...receipt, state: "recall-unknown" };
  }

  async history(conversationId: string, from: number, to: number, signal?: AbortSignal): Promise<InboundMessage[]> {
    const start = new Date(Math.floor(from / 1000) * 1000).toISOString();
    const end = new Date(Math.ceil(to / 1000) * 1000).toISOString();
    const response = fields(await this.#transport.run(["chat", "+chat-messages", ...this.#recipient(conversationId),
      "--start", start, "--end", end, "--order", "asc", "--page-all"], undefined, signal ?? AbortSignal.timeout(12_000)));
    const result = outcome(response);
    const list = result.data.messages ?? fields(result.data.result).messages;
    const completeList = response.contractVersion === "im.message-list.v1" && response.complete === true
      && response.failedCount === 0 && response.success === undefined && response.ok === undefined
      && response.outcome === undefined && !result.error;
    if ((!result.success && !completeList) || !Array.isArray(list) || result.data.complete === false
      || result.data.partial === true || result.data.truncated === true || result.data.hasMore === true) {
      throw new Error("DingTalk history was not returned completely");
    }
    return list.flatMap(source => {
      const message = this.message(source, conversationId);
      if (!message || message.occurredAt < from || message.occurredAt >= to) return [];
      return [{ ...message, origin: "history" }];
    });
  }

  async readMessage({ conversationId, messageId }: Omit<ReceiveResource, "attachment">, signal?: AbortSignal): Promise<InboundMessage | undefined> {
    const timeout = AbortSignal.timeout(3500);
    const response = fields(await this.#transport.run([
      "chat", "+messages-mget", "--msg-ids", messageId, "--no-reactions", "--no-threads", "--timeout", "2"
    ], undefined, signal ? AbortSignal.any([signal, timeout]) : timeout));
    const { data, error } = outcome(response);
    const list = data.messages ?? response.messages;
    if (error || (data.contractVersion ?? response.contractVersion) !== "im.message-list.v1" ||
      (data.messagesComplete ?? response.messagesComplete) !== true ||
      (data.failedCount ?? response.failedCount) !== 0 || !Array.isArray(list)) return;
    const matches = list.map(fields).filter(row => row.messageId === messageId && row.conversationId === conversationId);
    if (matches.length !== 1) return;
    const original = matches[0];
    const message = original && this.message(original, conversationId);
    return message && { ...message, origin: "history" };
  }

  async discoverResources(source: Omit<ReceiveResource, "attachment">): Promise<Attachment[]> {
    return (await this.readMessage(source))?.attachments ?? [];
  }

  receiveResource({ conversationId, messageId, attachment }: ReceiveResource): Promise<Uint8Array> {
    return tempDirectory(async cwd => {
      const output = "download-" + randomUUID();
      const result = outcome(await this.#transport.run(["chat", "+messages-resource-download",
        "--type", attachment.resourceType ?? "mediaId", "--resource-id", attachment.id,
        "--message-id", messageId, "--open-conversation-id", conversationId, "--output", output], cwd));
      const { data } = result;
      const nativeReceipt = !result.error && !result.pending && data.messageVerified === true &&
        data.messageId === messageId && data.resourceId === attachment.id &&
        data.resourceType === (attachment.resourceType ?? "mediaId") && typeof data.localPath === "string";
      if (!result.success && !nativeReceipt) throw new Error("DingTalk did not confirm the resource download");
      const children = await readdir(cwd, { withFileTypes: true });
      if (children.length !== 1) throw new Error("DingTalk resource download did not yield one file");
      const only = children[0]!;
      if (only.isFile()) return readFile(join(cwd, only.name));
      if (only.isDirectory()) {
        const files = await readdir(join(cwd, only.name), { withFileTypes: true });
        if (files.length === 1 && files[0]!.isFile()) return readFile(join(cwd, only.name, files[0]!.name));
      }
      throw new Error("DingTalk resource download did not yield one file");
    });
  }
}
