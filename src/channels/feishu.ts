import { createDecipheriv, createHash, timingSafeEqual } from "node:crypto";
import { openAsBlob } from "node:fs";
import { basename } from "node:path";
import type { Attachment, ChannelAdapter, DeliveryReceipt, InboundMessage, ReceiveResource, SendIntent } from "./types.ts";
import { fields, record, text, timestamp } from "./values.ts";

interface FeishuOptions {
  id?: string;
  appId: string;
  appSecret: string;
  verificationToken?: string;
  encryptKey?: string;
  botOpenId?: string;
  fetch?: typeof fetch;
  api?: string;
}

class FeishuError extends Error {
  readonly status: number;
  readonly code?: number;

  constructor(status: number, code?: number, detail?: string) {
    super(`Feishu HTTP ${status}${code === undefined ? "" : ` / API ${code}`}${detail ? `: ${detail}` : ""}`);
    this.status = status;
    this.code = code;
  }
}

function equal(a: string | undefined, b: string): boolean {
  return a !== undefined && Buffer.byteLength(a) === Buffer.byteLength(b)
    && timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function providerId(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 48);
}

function escapeMarkup(value: string): string {
  return value.replace(/[&<">]/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[char]!);
}

function contentValue(content: unknown): unknown {
  if (typeof content !== "string") return content;
  try { return JSON.parse(content) as unknown; } catch { return content; }
}

function parseContent(body: unknown): { text: string; attachments: Attachment[] } {
  const attachments = new Map<string, Attachment>();
  const parts: string[] = [];
  function walk(value: unknown): void {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    const object = record(value);
    if (!object) { if (typeof value === "string") parts.push(value); return; }
    if (typeof object.text === "string") parts.push(object.text);
    if (typeof object.image_key === "string") attachments.set(object.image_key, { id: object.image_key, kind: "image" });
    if (typeof object.file_key === "string") attachments.set(object.file_key, {
      id: object.file_key, kind: "file", ...(text(object.file_name) ? { name: text(object.file_name) } : {})
    });
    for (const [key, child] of Object.entries(object)) {
      if (key !== "text" && child && typeof child === "object") walk(child);
    }
  }
  walk(contentValue(body));
  return { text: parts.join("\n"), attachments: [...attachments.values()] };
}

export class FeishuChannel implements ChannelAdapter {
  readonly id: string;
  readonly #options: FeishuOptions;
  readonly #fetch: typeof fetch;
  readonly #api: string;
  #auth?: { token: string; until: number };

  constructor(options: FeishuOptions) {
    this.id = options.id ?? "feishu";
    this.#options = options;
    this.#fetch = options.fetch ?? globalThis.fetch;
    this.#api = options.api ?? "https://open.feishu.cn/open-apis";
  }

  #normalize(message: unknown, senderValue?: unknown): InboundMessage | undefined {
    const m = fields(message), sender = fields(senderValue ?? m.sender), actor = fields(sender.sender_id);
    const conversationId = text(m.chat_id), messageId = text(m.message_id);
    if (!conversationId || !messageId) return undefined;
    const senderId = text(actor.open_id, actor.user_id, actor.union_id, sender.id, m.sender_id) ?? "";
    const sentAt = timestamp(m.create_time);
    if (m.deleted === true) return {
      channel: this.id, conversationId, messageId, senderId: "", kind: "recall",
      revision: "recalled", text: "", occurredAt: sentAt
    };
    const body = parseContent(fields(m.body).content ?? m.content);
    const replyTo = text(m.parent_id);
    const mentions = (Array.isArray(m.mentions) ? m.mentions : []).flatMap(tag => {
      const id = fields(fields(tag).id);
      const value = text(id.open_id, id.user_id, id.union_id, fields(tag).id);
      return value ? [value] : [];
    });
    const media = text(m.message_type, m.msg_type);
    if (media === "audio" || media === "media") {
      for (const attachment of body.attachments) {
        if (attachment.kind === "file") attachment.kind = media === "audio" ? "audio" : "video";
      }
    }
    const own = (sender.sender_type === "app" || sender.sender_type === "bot")
      && (senderId === this.#options.appId || senderId === this.#options.botOpenId);
    return {
      channel: this.id, conversationId, messageId, senderId,
      kind: "message", revision: m.updated === true ? String(m.update_time ?? "edited") : "original",
      text: body.text, occurredAt: sentAt, ...(replyTo ? { replyTo } : {}),
      ...(body.attachments.length ? { attachments: body.attachments } : {}),
      ...(mentions.length ? { mentions } : {}),
      ...(own ? { own: true } : {})
    };
  }

  // Pass the raw HTTP body so signature verification covers exactly what Feishu sent.
  async webhook(raw: string, headers: Headers, receive: (message: InboundMessage) => void | Promise<void>): Promise<Response> {
    if (!this.#options.verificationToken) return new Response(null, { status: 401 });
    let envelope: Record<string, unknown>;
    try {
      envelope = fields(JSON.parse(raw));
      const encryptionKey = this.#options.encryptKey;
      if (encryptionKey) {
        const encrypted = text(envelope.encrypt);
        if (!encrypted) return new Response(null, { status: 401 });
        const bytes = Buffer.from(encrypted, "base64");
        const key = createHash("sha256").update(encryptionKey).digest();
        const cipher = createDecipheriv("aes-256-cbc", key, bytes.subarray(0, 16));
        envelope = fields(JSON.parse(Buffer.concat([cipher.update(bytes.subarray(16)), cipher.final()]).toString("utf8")));
        if (envelope.type !== "url_verification") {
          const stamp = headers.get("x-lark-request-timestamp"), nonce = headers.get("x-lark-request-nonce");
          const signature = headers.get("x-lark-signature") ?? undefined;
          if (!stamp || !nonce || !equal(signature, createHash("sha256").update(stamp + nonce + encryptionKey + raw).digest("hex"))) {
            return new Response(null, { status: 401 });
          }
        }
      }
    } catch { return new Response(null, { status: 400 }); }

    const header = fields(envelope.header);
    if (!equal(text(header.token, envelope.token), this.#options.verificationToken)) return new Response(null, { status: 401 });
    if (envelope.type === "url_verification") return Response.json({ challenge: envelope.challenge });
    return this.handleEvent(header, fields(envelope.event), receive);
  }

  // Only called after webhook verification or by the authenticated WebSocket dispatcher.
  async handleEvent(header: Record<string, unknown>, event: Record<string, unknown>,
    receive: (message: InboundMessage) => void | Promise<void>): Promise<Response> {
    const type = header.event_type;
    if (type === "im.message.reaction.created_v1" || type === "im.message.reaction.deleted_v1") {
      const messageId = text(event.message_id), revision = text(header.event_id);
      const name = text(fields(event.reaction_type).emoji_type);
      const actor = fields(event.user_id);
      const senderId = event.operator_type === "app" ? text(event.app_id) : text(actor.open_id, actor.user_id, actor.union_id);
      if (!messageId || !revision || !name || !senderId) return new Response(null, { status: 400 });
      const result = await this.#json("/im/v1/messages/" + encodeURIComponent(messageId));
      const hit = (Array.isArray(result.items) ? result.items : []).map(fields).find(item => item.message_id === messageId);
      const conversationId = text(hit?.chat_id);
      if (!conversationId) return new Response(null, { status: 502 });
      await receive({ channel: this.id, conversationId, messageId, senderId, kind: "reaction", revision,
        text: "", occurredAt: timestamp(event.action_time, header.create_time), origin: "live",
        reaction: { name, operation: type === "im.message.reaction.created_v1" ? "add" : "remove" },
        ...(event.operator_type === "app" && senderId === this.#options.appId ? { own: true } : {}) });
    } else if (type === "im.message.receive_v1" || type === "im.message.recalled_v1") {
      const message = type === "im.message.receive_v1"
        ? this.#normalize(event.message, event.sender)
        : this.#normalize({ ...event, deleted: true, create_time: event.recall_time });
      if (!message) return new Response(null, { status: 400 });
      await receive({ ...message, origin: "live" });
    }
    return Response.json({});
  }

  async #authToken(): Promise<string> {
    if (this.#auth && this.#auth.until > Date.now()) return this.#auth.token;
    const response = await this.#fetch(this.#api + "/auth/v3/tenant_access_token/internal", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ app_id: this.#options.appId, app_secret: this.#options.appSecret })
    });
    const value = fields(await response.json());
    const token = text(value.tenant_access_token);
    if (!response.ok || value.code !== 0 || !token) throw new FeishuError(response.status, typeof value.code === "number" ? value.code : undefined);
    const expires = typeof value.expire === "number" ? value.expire : 0;
    this.#auth = { token, until: Date.now() + Math.max(0, expires - 60) * 1000 };
    return token;
  }

  async #request(path: string, init?: RequestInit): Promise<Response> {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${await this.#authToken()}`);
    return this.#fetch(this.#api + path, { ...init, headers });
  }

  async #json(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
    const response = await this.#request(path, init);
    const result = fields(await response.json());
    if (!response.ok || result.code !== 0) throw new FeishuError(response.status,
      typeof result.code === "number" ? result.code : undefined, text(result.msg, result.message));
    return fields(result.data);
  }

  async send({ id, channel, conversationId, text: body, replyTo, file, mentions }: SendIntent): Promise<DeliveryReceipt> {
    const receipt = { id, channel, conversationId };
    let value: { msg_type: string; content: string };
    let sentText: string | undefined;
    if (file) {
      try {
        const form = new FormData();
        const key = file.kind === "image" ? "image_key" : "file_key";
        const isImage = file.kind === "image";
        const blob = await openAsBlob(file.path);
        form.set(isImage ? "image_type" : "file_type", isImage ? "message" : "stream");
        if (!isImage) form.set("file_name", basename(file.path));
        form.set(isImage ? "image" : "file", blob, basename(file.path));
        const upload = await this.#json(`/im/v1/${isImage ? "images" : "files"}`, { method: "POST", body: form });
        if (!text(upload[key])) return { ...receipt, state: "failed", reason: "Upload did not return a resource key" };
        if (isImage && body) {
          value = { msg_type: "post", content: JSON.stringify({ zh_cn: { content: [
            [{ tag: "text", text: body }], [{ tag: "img", image_key: upload[key] }]
          ] } }) };
          sentText = body;
        } else value = { msg_type: file.kind, content: JSON.stringify({ [key]: upload[key] }) };
      } catch { return { ...receipt, state: "failed", reason: "Attachment upload did not complete" }; }
    } else {
      const tags = mentions?.map(id => '<at user_id="' + escapeMarkup(id) + '">' + escapeMarkup(id) + '</at>') ?? [];
      value = { msg_type: "text", content: JSON.stringify({ text: [...tags, body].join(" ") }) };
      sentText = body;
    }

    const json = (url: string, data: object) => this.#json(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data)
    });
    try {
      let result: Record<string, unknown>;
      try {
        result = replyTo
          ? await json(`/im/v1/messages/${encodeURIComponent(replyTo)}/reply`, { ...value, uuid: providerId(id) })
          : await json("/im/v1/messages?receive_id_type=chat_id", { ...value, uuid: providerId(id), receive_id: conversationId });
      } catch (error) {
        // These are the reply endpoint's explicit missing/recalled-message codes, not timeout.
        if (!(error instanceof FeishuError) || !replyTo || ![230011, 231003].includes(error.code ?? -1)) throw error;
        result = await json("/im/v1/messages?receive_id_type=chat_id", { ...value, uuid: providerId(id), receive_id: conversationId });
      }
      const messageId = text(result.message_id);
      return messageId ? { ...receipt, state: "sent", messageId, sentText } : { ...receipt, state: "unknown" };
    } catch (error) {
      if (error instanceof FeishuError && (error.status < 500 && error.status !== 408 && error.status !== 429)) {
        return { ...receipt, state: "failed", reason: error.message };
      }
      return { ...receipt, state: "unknown" };
    }
  }

  async recall(receipt: DeliveryReceipt): Promise<DeliveryReceipt> {
    if (!receipt.messageId) return receipt;
    await this.#json(`/im/v1/messages/${encodeURIComponent(receipt.messageId)}`, { method: "DELETE" });
    return { ...receipt, state: "recalled" };
  }

  async history(conversationId: string, from: number, to: number): Promise<InboundMessage[]> {
    const output: InboundMessage[] = [];
    let cursor: string | undefined;
    do {
      const params = new URLSearchParams({
        container_id_type: "chat", container_id: conversationId, start_time: String(Math.floor(from / 1000)),
        end_time: String(Math.ceil(to / 1000)), sort_type: "ByCreateTimeAsc", page_size: "50"
      });
      if (cursor) params.set("page_token", cursor);
      const result = await this.#json(`/im/v1/messages?${params}`);
      for (const source of Array.isArray(result.items) ? result.items : []) {
        const m = this.#normalize(source);
        if (m && m.occurredAt >= from && m.occurredAt < to) output.push({ ...m, origin: "history" });
      }
      const next = result.has_more === true ? text(result.page_token) : undefined;
      if (result.has_more === true && (!next || next === cursor)) throw new Error("Feishu history did not advance");
      cursor = next;
    } while (cursor);
    return output;
  }

  async receiveResource({ messageId, attachment }: ReceiveResource): Promise<Uint8Array> {
    const type = attachment.kind === "image" ? "image" : "file";
    const response = await this.#request(`/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(attachment.id)}?type=${type}`);
    if (!response.ok || response.headers.get("content-type")?.includes("application/json")) {
      const result = fields(await response.json().catch(() => undefined));
      throw new FeishuError(response.status, typeof result.code === "number" ? result.code : undefined,
        text(result.msg, result.message));
    }
    return new Uint8Array(await response.arrayBuffer());
  }
}
