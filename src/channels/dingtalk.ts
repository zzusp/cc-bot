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
  events(args: readonly string[], ready: () => void, signal?: AbortSignal): AsyncIterable<unknown>;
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
        execFile(binary, [...args, ...options, "-f", "json"], { cwd, signal, encoding: "utf8", windowsHide: true, maxBuffer: 16 << 20 },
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
    async *events(args, ready, signal) {
      if (signal?.aborted) return;
      const child = spawn(binary, [...args, ...options, "-f", "ndjson"], {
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
      diagnostics.on("line", row => {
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
        }
      });
      const lines = createInterface({ input: child.stdout });
      try {
        for await (const row of lines) {
          if (!row.trim()) continue;
          try { yield JSON.parse(row) as unknown; } catch { throw new Error("DingTalk event stream returned invalid NDJSON"); }
        }
        const status = await exit;
        if (!signal?.aborted && (failed || status !== 0)) throw new Error("DingTalk event connection closed");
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

function attachmentData(message: Record<string, unknown>, conversationId: string, messageId: string): Attachment[] {
  const entries = [...(Array.isArray(message.resourceRefs) ? message.resourceRefs : []),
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
  transport?: DingTalkTransport;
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
      typeof body.content !== "string") return;
  if (subscription.kind === "direct" && senderId !== self && senderId !== subscription.peerId) return;

  return {
    type, conversation_id: body.openConversationId, message_id: messageId, sender_open_dingtalk_id: senderId,
    sender: body.sender, content: body.content, create_time: body.createTime, event_time: payload.event_time, quotedMessage: body.quotedMessage,
    timestamp: typeof data.occurredAtMs === "number" && data.occurredAtMs > 0 ? data.occurredAtMs : envelope.event_born_time,
    messageAiSendFlag: body.messageAiSendFlag === "DWS" ? "DWS" : undefined
  };
}

export class DingTalkChannel implements ChannelAdapter {
  readonly id: string;
  readonly #transport: DingTalkTransport;
  readonly #self: string;
  readonly #peers: Map<string, string>;

  constructor(options: DingTalkOptions) {
    this.id = options.id ?? "dingtalk";
    this.#self = options.selfSenderId;
    this.#peers = new Map(Object.entries(options.directPeers ?? {}));
    this.#transport = options.transport ?? processTransport(options.binary ?? "dws", options.profile);
  }

  message(value: unknown, fallbackConversation?: string): InboundMessage | undefined {
    const m = fields(value), data = fields(m.payload);
    const type = text(m.type, m.event_type) ?? "";
    const conversationId = text(m.conversation_id, m.conversationId, m.openConversationId, data.conversation_id, fallbackConversation);
    const messageId = text(m.message_id, m.messageId, m.openMessageId, data.message_id);
    if (!conversationId || !messageId) return undefined;
    const sender = fields(m.sender);
    const senderId = text(m.sender_open_dingtalk_id, m.senderId, m.senderOpenDingTalkId,
      m.recaller_open_dingtalk_id, m.operator_open_dingtalk_id, sender.openDingTalkId, data.sender_open_dingtalk_id) ?? "";
    if (type.includes("_o2o") && senderId && senderId !== this.#self) this.#peers.set(conversationId, senderId);
    const kind = type.includes("recall") ? "recall" : type.includes("reaction") ? "reaction" : "message";
    if (type.includes("_read")) return undefined;
    const senderName = kind === "message" ? text(m.senderName, m.sender)?.trim() : undefined;
    const ai = [m.aiSend, m.ai_send, m.messageAiSendFlag, m.message_ai_send_flag, data.ai_send,
      data.message_ai_send_flag, fields(m.platformFlags).aiSend].some(value => value === "DWS" || value === true || value === 1);
    const quoted = fields(m.quoted_message ?? m.quotedMessage ?? m.referencedMessage);
    const replyTo = text(quoted.message_id, quoted.messageId, quoted.openMessageId, m.replyToMessageId);
    const replyToConversationId = text(quoted.conversation_id, quoted.conversationId, quoted.openConversationId);
    const attachments = attachmentData(m, conversationId, messageId);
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
      ...(senderName && senderName !== "null" && senderName !== senderId ? { senderName } : {}),
      text: messageBody(m.content ?? m.text ?? data.content),
      occurredAt: dingTalkTimestamp(m.create_time, m.createTime, m.recall_time, m.operation_time, m.event_time, m.timestamp),
      ...(replyTo ? { replyTo, ...(replyToConversationId ? { replyToConversationId } : {}) } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(mentions.length ? { mentions } : {}),
      ...(kind === "reaction" ? { reaction: {
        name: text(m.reaction_name, m.reaction_text) ?? "", operation: text(m.operation_type) ?? ""
      } } : {}),
      ...(kind === "message" && senderId === this.#self ? ai ? { own: true } : { fromChannelAccount: true } : {})
    };
  }

  async listen(subscription: DingTalkSubscription, receive: (message: InboundMessage) => void | Promise<void>, options: {
    recover?: () => Promise<unknown>;
    onDisconnect?: (error: unknown) => void;
    onRecoveryError?: (error: unknown) => void;
    signal?: AbortSignal;
  } = {}): Promise<void> {
    const args = ["event", "consume"];
    if (subscription.kind === "group") {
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
    while (!options.signal?.aborted) {
      let recover: Promise<void> | undefined;
      try {
        for await (const row of this.#transport.events(args, () => {
          if (!options.recover) return;
          recover = (recover ?? Promise.resolve()).then(options.recover).then(() => undefined)
            .catch(error => { options.onRecoveryError?.(error); });
        }, options.signal)) {
          await recover;
          const frame = fields(row);
          const value = (frame.type === "event" ? projectScopedFallback(frame, subscription, this.#self) : undefined) ?? row;
          const message = this.message(value, "conversationId" in subscription ? subscription.conversationId : undefined);
          if (message) await receive({ ...message, origin: "live" });
        }
        await recover;
        if (!options.signal?.aborted) options.onDisconnect?.(new Error("DingTalk event connection ended"));
      } catch (error) {
        if (options.signal?.aborted) return;
        if (!options.onDisconnect) throw error;
        options.onDisconnect(error);
      }
      if (options.signal?.aborted) return;
      await pause(1000, undefined, { signal: options.signal }).catch(error => {
        if (!options.signal?.aborted) throw error;
      });
    }
  }

  #recipient(conversationId: string): string[] {
    const peer = this.#peers.get(conversationId);
    return peer ? ["--open-dingtalk-id", peer] : ["--group", conversationId];
  }

  async send(intent: SendIntent): Promise<DeliveryReceipt> {
    const base: DeliveryReceipt = { id: intent.id, channel: this.id, conversationId: intent.conversationId, state: "unknown" };
    const target = this.#recipient(intent.conversationId);
    const key = dedupeKey(intent.id);
    const groupMentions = target[0] === "--group" ? [...new Set(intent.mentions ?? [])] : [];
    const mentions = groupMentions.length ? ["--at-open-dingtalk-ids", groupMentions.join(",")] : [];
    const mentionTokens = groupMentions.map(actor => "<@" + actor + ">").filter(token => !intent.text.includes(token));
    const messageText = mentionTokens.length ? [...mentionTokens, intent.text].filter(Boolean).join(" ") : intent.text;
    const plain = (withContent: string[], cwd?: string) => this.#transport.run(
      ["chat", "+messages-send", "--as", "user", ...target, ...withContent, ...mentions, "--idempotency-key", key, "--yes"], cwd);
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
    } else if (intent.replyTo) {
      output = await this.#transport.run(["chat", "+messages-reply", ...target, "--message-id", intent.replyTo,
        "--content", messageText, ...mentions, "--idempotency-key", key, "--yes"]);
      const result = outcome(output);
      if (!result.success && (missingQuotedSource(output) ||
          ["RESOURCE_NOT_FOUND", "message_not_found"].includes(String(result.error?.code ?? "")))) {
        output = await plain(["--text", messageText]);
      }
    } else output = await plain(["--text", messageText]);
    const result = outcome(output);
    const submitted = intent.text && intent.file?.kind !== "file" ? { ...base, sentText: intent.text } : base;
    return result.success || result.pending ? delivery(result.data, submitted) : base;
  }

  async status(receipt: DeliveryReceipt, signal?: AbortSignal): Promise<DeliveryReceipt> {
    if (!receipt.providerId) return receipt;
    const result = outcome(await this.#transport.run(["chat", "+messages-query-send-status", "--open-task-id", receipt.providerId], undefined, signal));
    return result.success || result.pending ? delivery(result.data, receipt) : receipt;
  }

  async recall(receipt: DeliveryReceipt): Promise<DeliveryReceipt> {
    if (!receipt.messageId) return receipt;
    const result = outcome(await this.#transport.run(["chat", "+messages-recall", "--conversation-id", receipt.conversationId,
      "--msg-id", receipt.messageId, "--yes"]));
    return result.success ? { ...receipt, state: "recalled" } : { ...receipt, state: "recall-unknown" };
  }

  async history(conversationId: string, from: number, to: number): Promise<InboundMessage[]> {
    const start = new Date(Math.floor(from / 1000) * 1000).toISOString();
    const end = new Date(Math.ceil(to / 1000) * 1000).toISOString();
    const response = fields(await this.#transport.run(["chat", "+chat-messages", ...this.#recipient(conversationId),
      "--start", start, "--end", end, "--order", "asc", "--page-all"]));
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

  async discoverResources({ conversationId, messageId }: Omit<ReceiveResource, "attachment">): Promise<Attachment[]> {
    const { data, error } = outcome(await this.#transport.run([
      "chat", "+messages-mget", "--msg-ids", messageId, "--no-reactions", "--no-threads"
    ]));
    if (error || data.contractVersion !== "im.message-list.v1" || data.messagesComplete !== true ||
        data.failedCount !== 0 || !Array.isArray(data.messages)) return [];
    const original = data.messages.map(fields).find(row => row.messageId === messageId && row.conversationId === conversationId);
    return original ? attachmentData(original, conversationId, messageId) : [];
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
