import assert from "node:assert/strict";
import { createCipheriv, createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { ChannelGateway, ChannelStore, DingTalkChannel, FeishuChannel } from "../src/channels/index.ts";
import type { ChannelAdapter, DingTalkTransport, InboundMessage } from "../src/channels/index.ts";

const moment = 1_800_000_000_000;
const msg = (id: string, conversationId = "chat-a", revision = "original"): InboundMessage => ({
  channel: "fixture", conversationId, messageId: id, senderId: "human", kind: "message",
  text: id, occurredAt: moment, revision
});

test("persist, deduplicate, preserve versions and don't skip a conversation boundary", async () => {
  const root = resolve(tmpdir());
  const directory = await mkdtemp(join(root, "cc-bot-channel-test-"));
  try {
    const path = join(directory, "inbox.sqlite");
    const store = new ChannelStore(path);
    const gateway = new ChannelGateway({ store, adapters: [] });
    assert.ok(gateway.receive({ ...msg("a"), replyTo: "unavailable" }, moment));
    assert.equal(gateway.receive(msg("a"), moment + 10), false);
    assert.ok(gateway.receive({ ...msg("a", "chat-a", "edited"), attachments: [{ id: "img", kind: "image" }] }));
    assert.ok(gateway.receive(msg("b", "chat-b")));
    assert.ok(gateway.receive(msg("c")));
    assert.equal(store.pendingCount(), 4);
    assert.equal(store.message("fixture", "chat-a", "a")?.handedOffAt, undefined);
    const first = gateway.nextBatch(1);
    assert.equal(first[0]?.message.replyTo, "unavailable");
    assert.equal(first[0]?.receivedAt, moment);
    assert.ok(first[0]?.handedOffAt);
    gateway.acknowledge(first.map(e => e.sequence));
    assert.equal(store.pendingCount(), 3);
    store.close();

    const reopened = new ChannelStore(path);
    assert.equal(reopened.message("fixture", "chat-a", "a")?.message.attachments?.[0]?.id, "img");
    assert.deepEqual(reopened.nextBatch(20).map(e => e.message.revision), ["edited"]);
    const edited = reopened.nextBatch(20);
    reopened.acknowledge(edited.map(e => e.sequence));
    assert.deepEqual(reopened.nextBatch(20).map(e => e.message.messageId), ["b"]);
    reopened.close();
  } finally { if (dirname(resolve(directory)) === root) await rm(directory, { recursive: true, force: true }); }
});

test("a receipt arriving after the echo removes queued echoes without replaying an uncertain send", async () => {
  let calls = 0;
  let failRecall = 0;
  const store = new ChannelStore(":memory:");
  const adapter: ChannelAdapter = {
    id: "fixture",
    async send({ id, channel, conversationId }) {
      calls++;
      if (id === "unknown") throw new Error("network disconnected");
      return { id, channel, conversationId, state: "pending", providerId: "provider-task" };
    },
    async status(receipt) { return { ...receipt, state: "sent", messageId: "provider-message" }; },
    async recall() { failRecall++; throw new Error("network disconnected"); }
  };
  const gateway = new ChannelGateway({ store, adapters: [adapter] });
  const target = { channel: "fixture", conversationId: "chat-a", text: "done" };
  assert.equal((await gateway.send({ ...target, id: "accepted" })).state, "pending");
  assert.ok(gateway.receive(msg("provider-message")));
  assert.ok(gateway.receive(msg("real-human")));
  assert.equal((await gateway.refresh("accepted"))?.state, "sent");
  assert.deepEqual(gateway.nextBatch(10).map(e => e.message.messageId), ["real-human"]);
  assert.equal((await gateway.send({ ...target, id: "unknown" })).state, "unknown");
  assert.equal((await gateway.send({ ...target, id: "unknown" })).state, "unknown");
  assert.equal(calls, 2);
  assert.equal((await gateway.recall("accepted"))?.state, "recall-unknown");
  await gateway.recall("accepted");
  assert.equal(failRecall, 1);
  store.close();
});

test("catch up ordered history and only advance the cursor after a successful read", async () => {
  const seen: number[] = [];
  const store = new ChannelStore(":memory:");
  const gateway = new ChannelGateway({ store, adapters: [{
    id: "fixture",
    async send() { throw new Error("not used"); },
    async history(_, start) {
      seen.push(start);
      if (seen.length === 2) throw new Error("network disconnected");
      if (seen.length !== 1) return [];
      return [
        { ...msg("newest"), occurredAt: moment + 20 },
        { ...msg("newer"), occurredAt: moment + 15 },
        { ...msg("existing"), occurredAt: moment }
      ];
    }
  }]});
  gateway.receive(msg("existing"));
  assert.equal(await gateway.catchUp("fixture", "chat-a", moment, moment + 30), 2);
  await assert.rejects(gateway.catchUp("fixture", "chat-a", moment, moment + 60));
  assert.equal(await gateway.catchUp("fixture", "chat-a", moment, moment + 90), 0);
  assert.deepEqual(seen, [moment, moment + 30, moment + 30]);
  assert.deepEqual(gateway.nextBatch(10).map(e => e.message.messageId), ["existing", "newer", "newest"]);
  store.close();
});

test("DingTalk reuses the send receipt, reads a file and distinguishes human traffic from outgoing echo", async () => {
  const calls: string[][] = [];
  const transport: DingTalkTransport = {
    async run(args, cwd) {
      calls.push([...args]);
      if (args.includes("+messages-send")) return { outcome: "success", data: { sendReceipt: { openTaskId: "pending-task" } } };
      if (args.includes("+messages-query-send-status")) return { outcome: "success", data: { result: {
        sendStatus: "SUCCESS", openMessageId: "server-message", openConversationId: "chat-a"
      }}};
      if (args.includes("+messages-recall")) return { outcome: "success", data: {} };
      if (args.includes("+messages-resource-download")) {
        await writeFile(join(cwd!, "out.png"), Buffer.from([1, 2, 3]));
        return { outcome: "success", data: {} };
      }
      throw new Error("unexpected transport call");
    },
    async *events() {}
  };
  const adapter = new DingTalkChannel({ selfSenderId: "current-user", transport });
  const store = new ChannelStore(":memory:");
  const gateway = new ChannelGateway({ store, adapters: [adapter] });
  const event = {
    type: "user_im_message_receive_group_all", conversation_id: "chat-a", create_time: moment,
    sender_open_dingtalk_id: "current-user", message_id: "server-message", payload: { message_ai_send_flag: true }
  };
  const intent = { id: "out-1", channel: adapter.id, conversationId: "chat-a", text: "hello" };
  assert.equal((await gateway.send(intent)).state, "pending");
  assert.equal(gateway.receive(adapter.message(event)!), false);
  assert.equal(store.message(adapter.id, "chat-a", "server-message")?.message.own, true);
  assert.equal(gateway.receive(adapter.message({ ...event, message_id: "human-message", payload: {}, content: "human" })!), true);
  assert.equal((await gateway.refresh(intent.id))?.messageId, "server-message");
  assert.equal((await gateway.recall(intent.id))?.state, "recalled");
  assert.deepEqual(await gateway.receiveResource({ channel: adapter.id, conversationId: "chat-a", messageId: "human-message",
    attachment: { id: "asset-a", kind: "image", resourceType: "mediaId" } }), Buffer.from([1, 2, 3]));
  assert.ok(calls[1]?.includes("pending-task"));
  assert.ok(calls[2]?.includes("server-message"));
  const reaction = adapter.message({ type: "user_im_message_reaction_group_all", conversation_id: "chat-a",
    message_id: "human-message", reaction_name: "OK", operation_type: "add", event_id: "reaction-1" });
  assert.equal(reaction?.kind, "reaction");
  assert.equal(reaction?.reaction?.name, "OK");
  store.close();
});

test("DingTalk invokes recovery on native ready before yielding subscribed messages", async () => {
  const abort = new AbortController();
  const order: string[] = [];
  const channel = new DingTalkChannel({
    selfSenderId: "sender", transport: {
      async run() { return {}; },
      async *events(args, ready) {
        assert.deepEqual(args, ["event", "consume", "user_im_message_receive_group", "user_im_message_recall_group",
          "user_im_message_reaction_group", "--group", "chat-a", "--flatten"]);
        ready();
        yield { message_id: "live-id", conversation_id: "chat-a", content: "live" };
      }
    }
  });
  await channel.listen({ kind: "group", conversationId: "chat-a" }, m => {
    order.push(m.messageId);
    abort.abort();
  }, { recover: async () => { order.push("recover"); }, signal: abort.signal });
  assert.deepEqual(order, ["recover", "live-id"]);
});

test("Feishu accepts a valid encrypted callback and rejects the wrong signature", async () => {
  const secret = "sample-encryption-key";
  const token = "sample-verification-token";
  const adapter = new FeishuChannel({ appId: "sample-app", appSecret: "unused", verificationToken: token, encryptKey: secret });
  const messageBody = {
    header: { event_type: "im.message.receive_v1", token },
    event: { sender: { sender_type: "user", sender_id: { open_id: "one-user" } }, message: {
      chat_id: "chat-a", message_id: "message-a", parent_id: "parent-message", create_time: String(moment),
      content: JSON.stringify({ image_key: "some-image" })
    }}
  };
  const iv = Buffer.alloc(16, 2);
  const cipher = createCipheriv("aes-256-cbc", createHash("sha256").update(secret).digest(), iv);
  const encrypt = Buffer.concat([iv, cipher.update(JSON.stringify(messageBody)), cipher.final()]).toString("base64");
  const raw = JSON.stringify({ encrypt });
  const stamp = "123000", nonce = "test";
  const signature = createHash("sha256").update(stamp + nonce + secret + raw).digest("hex");
  const headers = new Headers({
    "x-lark-request-timestamp": stamp, "x-lark-request-nonce": nonce, "x-lark-signature": signature
  });
  const messages: InboundMessage[] = [];
  const receive = (m: InboundMessage) => { messages.push(m); };
  assert.equal((await adapter.webhook(raw, headers, receive)).status, 200);
  headers.set("x-lark-signature", "not-signed");
  assert.equal((await adapter.webhook(raw, headers, receive)).status, 401);
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.replyTo, "parent-message");
  assert.deepEqual(messages[0]?.attachments, [{ id: "some-image", kind: "image" }]);
});

test("Feishu falls back only for a missing reply target, refreshes history and downloads assets", async () => {
  const calls: string[] = [];
  const adapter = new FeishuChannel({
    appId: "sample-app", appSecret: "example-app-secret", verificationToken: "token",
    fetch: (async (input, init) => {
      const url = new URL(String(input)); calls.push(url.pathname);
      if (url.pathname.includes("/auth/")) return Response.json({ code: 0, tenant_access_token: "example-token", expire: 7200 });
      if (url.pathname.endsWith("/reply")) return Response.json({ code: 231003 });
      if (url.pathname.includes("/resources/")) return new Response(new Uint8Array([5, 6]));
      if (init?.method === "GET" || init?.method === undefined) {
        return Response.json({ code: 0, data: { items: [{
          chat_id: "chat-a", message_id: "message-a", create_time: String(moment + 1),
          sender: { id: "user", sender_type: "user" }, body: { content: JSON.stringify({ text: "history" }) }
        }], has_more: false } });
      }
      if (init.method === "DELETE") return Response.json({ code: 0 });
      return Response.json({ code: 0, data: { message_id: "sent-a" } });
    }) as typeof fetch
  });
  const outgoing = { id: "out-1", channel: adapter.id, conversationId: "chat-a", text: "hello", replyTo: "deleted" };
  const receipt = await adapter.send(outgoing);
  assert.equal(receipt.messageId, "sent-a");
  assert.deepEqual(calls.slice(1, 3), ["/open-apis/im/v1/messages/deleted/reply", "/open-apis/im/v1/messages"]);
  assert.equal((await adapter.recall(receipt)).state, "recalled");
  assert.equal((await adapter.history("chat-a", moment, moment + 10))[0]?.text, "history");
  assert.deepEqual(await adapter.receiveResource({ channel: "feishu", conversationId: "chat-a", messageId: "message-a",
    attachment: { id: "image-a", kind: "image" } }), new Uint8Array([5, 6]));
});

test("a quote outside the selected conversation becomes a plain send to that destination", async () => {
  const receipts: (string | undefined)[] = [];
  const store = new ChannelStore(":memory:");
  const gateway = new ChannelGateway({ store, adapters: [{
    id: "fixture",
    async send({ id, channel, conversationId, replyTo }) {
      receipts.push(replyTo);
      return { id, channel, conversationId, state: "sent", messageId: id };
    }
  }] });
  gateway.receive(msg("only-in-chat-b", "chat-b"));
  gateway.receive(msg("original-in-chat-a"));
  const target = { channel: "fixture", conversationId: "chat-a", text: "hello" };
  await gateway.send({ ...target, id: "test-a", replyTo: "only-in-chat-b" });
  await gateway.send({ ...target, id: "test-b", replyTo: "original-in-chat-a" });
  assert.deepEqual(receipts, [undefined, "original-in-chat-a"]);
  store.close();
});