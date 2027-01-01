import assert from "node:assert/strict";
import { createCipheriv, createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ChannelGateway, ChannelStore, DingTalkChannel, FeishuChannel } from "../src/channels/index.ts";
import { startChannelLookup, queryChannelLookup } from "../src/channels/lookup.ts";
import type { ChannelAdapter, DingTalkTransport, InboundMessage } from "../src/channels/index.ts";

test("live Bot channel lookup reports the provider outcome per instance",async()=>{
  const first=await mkdtemp(join(tmpdir(),"cc-channel-lookup-a-"));
  const second=await mkdtemp(join(tmpdir(),"cc-channel-lookup-b-"));
  const oneStore=new ChannelStore(":memory:"), twoStore=new ChannelStore(":memory:");
  const ding=new DingTalkChannel({selfSenderId:"fixture-self",transport:{
    async *events(){},
    async run(args){
      if(args.includes("+search-user"))return {outcome:"success",data:{count:2,users:[
        {name:"Same name",openDingTalkId:"peer-1"},{name:"Same name",openDingTalkId:"peer-2"}
      ]}};
      if(args.includes("+conversation-info"))return {outcome:"success",data:{conversationInfo:{openConversationId:"room-2",singleChat:true}}};
      throw Error("unexpected provider call");
    }
  }});
  const one=new ChannelGateway({store:oneStore,adapters:[ding]});
  const two=new ChannelGateway({store:twoStore,adapters:[]});
  const serverOne=await startChannelLookup(first,one), serverTwo=await startChannelLookup(second,two);
  try{
    assert.deepEqual(await queryChannelLookup(first),{channels:["dingtalk"]});
    assert.deepEqual(await queryChannelLookup(second),{channels:[]});
    const request={channel:"dingtalk",name:"Same name"};
    assert.deepEqual(await queryChannelLookup(first,request),{status:"ambiguous",...request,reason:"multiple provider matches"});
    assert.deepEqual(await queryChannelLookup(first,{...request,recipientId:"peer-2"}),{
      status:"resolved",name:"Same name",channel:"dingtalk",conversationId:"room-2",recipientId:"peer-2"
    });
    assert.deepEqual(await queryChannelLookup(second,request),{status:"unavailable",...request,reason:"no usable address returned"});
  } finally {
    await serverOne.close();await serverTwo.close();
    oneStore.close();twoStore.close();
    await rm(first,{recursive:true,force:true});await rm(second,{recursive:true,force:true});
  }
});

test("private files never use a group or a different DingTalk peer", async () => {
  const calls: string[][] = [];
  const channel = new DingTalkChannel({selfSenderId:"self", directPeers:{other:"someone-else"},
    transport:{async *events(){}, async run(args){calls.push([...args]);}}});
  for (const conversationId of ["missing", "other"]) {
    const receipt = await channel.send({channel:"dingtalk", id:conversationId, conversationId, text:"",
      file:{path:import.meta.filename, kind:"file", privateRecipientId:"requester"}});
    assert.equal(receipt.state, "failed");
  }
  assert.deepEqual(calls, []);
});

test("DingTalk self direct messages use the personal recipient route", async () => {
  const calls: string[][] = [];
  const channel = new DingTalkChannel({selfSenderId:"self", directPeers:{"self-dm":"self"}, transport:{
    async *events(){}, async run(args){calls.push([...args]); return {ok:true,data:{openMessageId:"sent",openConversationId:"self-dm"}};}
  }});
  const receipt = await channel.send({channel:"dingtalk",id:"self-send",conversationId:"self-dm",text:"visible self message"});
  assert.equal(receipt.state,"sent");
  assert.ok(calls.some(args=>args.includes("--open-dingtalk-id") && args.includes("self")));
  assert.ok(!calls.some(args=>args.includes("--chat-id") && args.includes("self-dm")));
});

test("DingTalk files require a known conversation after restart", async () => {
  const calls: string[][] = [];
  const channel = new DingTalkChannel({selfSenderId:"self", directPeers:{dm:"requester"}, transport:{
    async *events(){}, async run(args){calls.push([...args]); return {ok:true, data:{messageId:"sent"}};}
  }});
  const send = (conversationId:string, privateRecipientId?:string) => channel.send({channel:channel.id, id:conversationId,
    conversationId, text:"", file:{path:import.meta.filename, kind:"file", privateRecipientId}});
  const receipt = await send("legacy-dm");
  assert.deepEqual(calls, []);
  assert.equal(receipt.state, "failed");
  channel.registerReceiveOnly({kind:"group", conversationId:"subscribed"});
  channel.setOutboundAuthorization("subscribed", true);
  channel.message({type:"user_im_message_receive_group", conversationId:"observed", messageId:"start", senderId:"requester"});
  await send("subscribed");
  await send("observed");
  await send("dm", "requester");
  assert.deepEqual(calls.map(args => args.slice(4, 6)), [["--group","subscribed"],["--group","observed"],["--chat-id","dm"]]);
});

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
    const edited = reopened.nextBatch(20);
    assert.deepEqual(edited.map(e => e.message.revision), ["edited"]);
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
  assert.equal(gateway.receive(adapter.message(event)!), true);
  assert.deepEqual(gateway.nextBatch(10), []);
  assert.equal(gateway.receive(adapter.message({ ...event, message_id: "human-message", payload: {}, content: "human" })!), true);
  assert.equal((await gateway.refresh(intent.id))?.messageId, "server-message");
  assert.equal(store.message(adapter.id, "chat-a", "server-message")?.message.own,true);
  assert.equal((await gateway.recall(intent.id))?.state, "recalled");
  assert.deepEqual(await gateway.receiveResource({ channel: adapter.id, conversationId: "chat-a", messageId: "human-message",
    attachment: { id: "asset-a", kind: "image", resourceType: "mediaId" } }), Buffer.from([1, 2, 3]));
  assert.ok(calls.some(c=>c.includes("pending-task")));
  assert.ok(calls.some(c=>c.includes("+messages-recall")&&c.includes("server-message")));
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
  const receipt = await adapter.send!(outgoing);
  assert.equal(receipt.messageId, "sent-a");
  assert.deepEqual(calls.slice(1, 3), ["/open-apis/im/v1/messages/deleted/reply", "/open-apis/im/v1/messages"]);
  assert.equal((await adapter.recall(receipt)).state, "recalled");
  assert.equal((await adapter.history("chat-a", moment, moment + 10))[0]?.text, "history");
  assert.deepEqual(await adapter.receiveResource({ channel: "feishu", conversationId: "chat-a", messageId: "message-a",
    attachment: { id: "image-a", kind: "image" } }), new Uint8Array([5, 6]));
});

test("Feishu resource failures preserve the provider error code and message", async () => {
  const adapter = new FeishuChannel({ appId: "sample-app", appSecret: "example-app-secret",
    fetch: (async (input) => {
      const url = new URL(String(input));
      if (url.pathname.includes("/auth/")) return Response.json({ code: 0, tenant_access_token: "example-token", expire: 7200 });
      return Response.json({ code: 230001, msg: "permission denied for message resource" }, { status: 403 });
    }) as typeof fetch
  });
  await assert.rejects(adapter.receiveResource({ channel: "feishu", conversationId: "private-chat", messageId: "message-a",
    attachment: { id: "img-user", kind: "image" } }), /Feishu HTTP 403 \/ API 230001: permission denied/);
});

test("Feishu extracts and downloads user images and files, and sends file attachments", async () => {
  const calls: { path: string; query: string; method: string }[] = [];
  const adapter = new FeishuChannel({ appId: "sample-app", appSecret: "example-app-secret", verificationToken: "token",
    fetch: (async (input, init) => {
      const url = new URL(String(input));
      calls.push({ path: url.pathname, query: url.search, method: init?.method ?? "GET" });
      if (url.pathname.includes("/auth/")) return Response.json({ code: 0, tenant_access_token: "example-token", expire: 7200 });
      if (url.pathname.includes("/resources/")) return new Response(new Uint8Array([7, 8, 9]), { headers: { "content-type": "application/octet-stream" } });
      if (url.pathname.endsWith("/files")) return Response.json({ code: 0, data: { file_key: "uploaded-file" } });
      if (url.pathname.endsWith("/messages")) return Response.json({ code: 0, data: { message_id: "sent-file" } });
      return Response.json({ code: 0, data: {} });
    }) as typeof fetch
  });
  const received: InboundMessage[] = [];
  const raw = JSON.stringify({
    header: { event_type: "im.message.receive_v1", token: "token" },
    event: { sender: { sender_type: "user", sender_id: { open_id: "user" } }, message: {
      chat_id: "chat-a", message_id: "file-message", message_type: "file", create_time: String(moment),
      content: JSON.stringify({ file_key: "received-file", file_name: "report.pdf" })
    }}
  });
  assert.equal((await adapter.webhook(raw, new Headers(), message => { received.push(message); })).status, 200);
  assert.deepEqual(received[0]?.attachments, [{ id: "received-file", kind: "file", name: "report.pdf" }]);
  assert.deepEqual(await adapter.receiveResource({ channel: "feishu", conversationId: "chat-a", messageId: "file-message",
    attachment: received[0]!.attachments![0]! }), new Uint8Array([7, 8, 9]));
  assert.equal(calls.find(call => call.path.includes("/resources/"))?.query, "?type=file");
  const imageRaw = JSON.stringify({
    header: { event_type: "im.message.receive_v1", token: "token" },
    event: { sender: { sender_type: "user", sender_id: { open_id: "user" } }, message: {
      chat_id: "chat-a", message_id: "image-message", message_type: "image", create_time: String(moment),
      content: JSON.stringify({ image_key: "received-image" })
    }}
  });
  await adapter.webhook(imageRaw, new Headers(), message => { received.push(message); });
  assert.deepEqual(received[1]?.attachments, [{ id: "received-image", kind: "image" }]);
  assert.deepEqual(await adapter.receiveResource({ channel: "feishu", conversationId: "chat-a", messageId: "image-message",
    attachment: received[1]!.attachments![0]! }), new Uint8Array([7, 8, 9]));
  assert.equal(calls.find(call => call.path.includes("/resources/") && call.query === "?type=image")?.query, "?type=image");

  const receipt = await adapter.send({ channel: "feishu", id: "out-file", conversationId: "chat-a", text: "",
    file: { path: import.meta.filename, kind: "file" } });
  assert.equal(receipt.state, "sent");
  assert.equal(receipt.messageId, "sent-file");
  assert.ok(calls.some(call => call.path.endsWith("/files") && call.method === "POST"));
  assert.ok(calls.some(call => call.path.endsWith("/messages") && call.method === "POST"));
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
test("DWS verifies a receiptless Bot reply before Router admission and can then recall it", async () => {
  const store = new ChannelStore(":memory:");
  try {
    const calls: string[][] = [];
    const transport: DingTalkTransport = {
      async run(args) {
        calls.push([...args]);
        if (args.includes("+messages-reply")) return { outcome: "unknown" };
        if (args.includes("+messages-mget")) {
          const id = args[args.indexOf("--msg-ids") + 1];
          return { contractVersion: "im.message-list.v1", messagesComplete: true, failedCount: 0, messages: [{
            messageId: id, conversationId: "chat-a", senderId: "current-user", text: "accepted",
            quotedMessage: { messageId: "request" }, ...(id === "bot" ? { messageAiSendFlag: "DWS" } : {})
          }] };
        }
        if (args.includes("+messages-recall")) return { outcome: "success" };
        throw new Error("unexpected transport call");
      },
      async *events() {}
    };
    const adapter = new DingTalkChannel({ selfSenderId: "current-user", transport });
    const gateway = new ChannelGateway({ store, adapters: [adapter] });
    const channel = adapter.id;
    gateway.receive({ ...msg("request"), channel });
    gateway.acknowledge(gateway.nextBatch(10).map(row => row.sequence));
    const receipt = await gateway.send({ id: "ack", channel, conversationId: "chat-a", replyTo: "request", text: "accepted" });
    assert.equal(receipt.state, "unknown");
    assert.equal(receipt.sentText, "accepted");
    const inbound = (id: string, text = "accepted"): InboundMessage => ({
      ...msg(id), channel, origin: "live", fromChannelAccount: true, senderId: "current-user", text, replyTo: "request"
    });
    gateway.receive(inbound("bot"));
    gateway.receive(inbound("human", "human follow-up"));
    assert.deepEqual(gateway.nextBatch(10), []);
    await new Promise<void>(done => setImmediate(done));
    assert.equal(store.message(channel, "chat-a", "bot")?.message.own, true);
    assert.deepEqual(gateway.nextBatch(10).map(row => row.message.messageId), ["human"]);
    assert.equal(store.receipt("ack")?.messageId, "bot");
    assert.equal(store.outbound(channel, "chat-a", { messageId: "bot" })[0]?.id, "ack");
    assert.equal((await gateway.recall("ack"))?.state, "recalled");
    gateway.receive({ ...inbound("bot"), kind: "recall", revision: "r" });
    await gateway.recall("ack");
    assert.equal(calls.filter(args => args.includes("+messages-recall")).length, 1);
    assert.deepEqual(calls.find(args => args.includes("+messages-recall")),
      ["chat", "+messages-recall", "--conversation-id", "chat-a", "--msg-id", "bot", "--yes"]);
    assert.equal(gateway.nextBatch(10).some(row => row.message.kind === "recall"), false);
  } finally { store.close(); }
});

test("an identical human message on the shared account is not adopted as a Bot send", async () => {
  const store = new ChannelStore(":memory:");
  try {
    const adapter: ChannelAdapter = {
      id: "dingtalk",
      async send({ id, channel, conversationId }) { return { id, channel, conversationId, state: "unknown" }; },
      async verifyOwnMessage(message) { return message; },
      async recall() { assert.fail("must not recall an unconfirmed message"); }
    };
    const gateway = new ChannelGateway({ store, adapters: [adapter] });
    const { id } = await gateway.send({ id: "unknown", channel: adapter.id, conversationId: "chat-a", text: "same text" });
    gateway.receive({ ...msg("person"), channel: adapter.id, text: "same text", origin: "live", fromChannelAccount: true });
    await new Promise<void>(done => setImmediate(done));
    assert.equal((await gateway.recall(id))?.state, "unknown");
    assert.equal(store.message(adapter.id, "chat-a", "person")?.message.own, undefined);
    const future = new Date(Date.now() + 16_000);
    const now = Date.now;
    try {
      Date.now = () => future.getTime();
      assert.deepEqual(gateway.nextBatch(10).map(row => row.message.messageId), ["person"]);
    } finally { Date.now = now; }
  } finally { store.close(); }
});

test("historical delivery confirmation uses one verified same-room quote, never identical human text", () => {
  const store = new ChannelStore(":memory:");
  try {
    const sentAt = Date.now() - 60_000;
    const final = { id: "final", channel: "dingtalk", conversationId: "room", state: "unknown" as const, originalReplyTo: "request" };
    assert.ok(store.reserve(final));
    const echo = (messageId: string, fields = {}) => ({
      ...msg(messageId, "room"), channel: "dingtalk", replyTo: "request", text: "Verified outcome", ...fields
    });
    store.receive(echo("human", {fromChannelAccount: true}), sentAt + 400);
    store.receive(echo("different-room", {own: true, conversationId: "other"}), sentAt + 500);
    store.receive(echo("different-quote", {own: true, replyTo: "another"}), sentAt + 550);
    store.receive(echo("stale", {own: true}), sentAt - 10);
    store.receive(echo("other-text", {own: true, text: "Other"}), sentAt + 800);
    assert.equal(store.confirmObservedReply(final.id, "Verified outcome", sentAt), undefined);
    store.receive(echo("bot", {own: true}), sentAt + 1200);
    assert.equal(store.confirmObservedReply(final.id, "Verified outcome", sentAt)?.messageId, "bot");
    assert.equal(store.receipt(final.id)?.state, "sent");
    assert.ok(store.reserve({ ...final, id: "second" }));
    assert.equal(store.confirmObservedReply("second", "Verified outcome", sentAt), undefined);
    store.receive(echo("another-bot", {own: true}), sentAt + 1400);
    assert.equal(store.confirmObservedReply("second", "Verified outcome", sentAt), undefined);
  } finally { store.close(); }
});

test("same wording is independent for new operations; replay retains the original receipt", async () => {
  let calls = 0;
  const store = new ChannelStore(":memory:");
  const adapter: ChannelAdapter = {
    id: "dingtalk",
    async send({ id, channel, conversationId }) {
      calls++;
      return { id, channel, conversationId, state: "sent", messageId: "provider-" + calls };
    }
  };
  const gateway = new ChannelGateway({ store, adapters: [adapter] });
  const target = { channel: "dingtalk", conversationId: "chat-a", replySourceId: "request-1", replyTo: "request-1", text: "same reply" };
  const first = await gateway.send({ ...target, id: "operation-1" });
  const duplicate = await gateway.send({ ...target, id: "operation-2" });
  assert.equal(first.messageId, "provider-1");
  assert.equal(duplicate.messageId, "provider-2");
  assert.notEqual(first.id, duplicate.id);
  const replay = await gateway.send({ ...target, id: "operation-1" });
  assert.deepEqual(replay, first);
  assert.equal(calls, 2);
  store.close();
});

test("send operation identity persists pending and failed outcomes, a new call may send identical text", async () => {
  const store = new ChannelStore(":memory:");
  let calls=0,queries=0;
  const gateway=new ChannelGateway({store,adapters:[{id:"dingtalk",async send(i){
    calls++;
    return {id:i.id,channel:i.channel,conversationId:i.conversationId,...(calls===1 ? {state:"pending" as const,providerId:"provider-pending"} : calls===2 ? {state:"failed" as const,reason:"provider failure"} : {state:"sent" as const,messageId:"confirmed-3"})};
  },async status(receipt){queries++;assert.equal(receipt.providerId,"provider-pending");return {...receipt,state:"sent",messageId:"confirmed-1"};}}]});
  try {
    const body={channel:"dingtalk",conversationId:"chat-a",replySourceId:"request-1",replyTo:"request-1",text:"exact same message"};
    const first=await gateway.send({...body,id:"call-1",toolCallId:"toolu_call1"});
    assert.equal(first.state,"pending");
    const pending=await gateway.send({...body,id:"call-1",toolCallId:"toolu_call1"});
    assert.equal(pending.providerId,"provider-pending");assert.equal(calls,1);
    assert.equal((await gateway.refresh(first.id))?.messageId,"confirmed-1");assert.equal(queries,1);assert.equal(calls,1);
    assert.equal((await gateway.send({...body,id:"call-2",toolCallId:"toolu_call2"})).state,"failed");
    assert.equal((await gateway.send({...body,id:"call-2",toolCallId:"toolu_call2"})).state,"failed");assert.equal(calls,2);
    assert.equal((await gateway.send({...body,id:"call-3",toolCallId:"toolu_call3"})).messageId,"confirmed-3");assert.equal(calls,3);
    assert.equal(store.receipt("call-1")?.toolCallId,"toolu_call1");
  } finally {store.close();}
});

test("an admitted inbound message is not handed to Router again until a restart recovery", () => {
  const store = new ChannelStore(":memory:");
  try {
    store.receive(msg("router-once"));
    const first = store.nextBatch(1);
    assert.equal(first.length, 1);
    assert.deepEqual(store.nextBatch(1), []);
    assert.equal(store.recoverUnfinishedHandoffs(), 1);
    assert.deepEqual(store.nextBatch(1).map(row => row.message.messageId), ["router-once"]);
  } finally { store.close(); }
});

test("releasing abandoned admissions preserves other in-flight and durable decisions",()=>{
  const store=new ChannelStore(":memory:");
  try{
    for(const id of ["abandoned","owned","deferred","decided"])store.receive(msg(id));
    const entries=store.nextBatch(4);const [abandoned,owned,deferred,decided]=entries;assert.ok(abandoned&&owned&&deferred&&decided);
    store.deferControl(deferred.sequence,{instruction:"Check",candidates:[]});
    store.saveRouterDecision(decided.sequence,{action:"ignore"});
    assert.equal(store.recoverUnfinishedHandoffs([abandoned.sequence,deferred.sequence,decided.sequence]),1);
    assert.deepEqual(store.nextBatch(4).map(e=>e.message.messageId),["abandoned"]);
    assert.ok(store.message("fixture","chat-a","owned")?.handedOffAt);
    assert.ok(store.pendingControl(1,[])[0]?.entry.handedOffAt);
    assert.equal(store.pendingRouterDecisions().get(decided.sequence)?.action,"ignore");
    store.acknowledge([abandoned.sequence,deferred.sequence]);
    assert.deepEqual(store.nextBatch(4).map(e=>e.message.messageId),["decided"]);
    store.acknowledge([owned.sequence,decided.sequence]);
    assert.equal(store.pendingCount(),0);
  }finally{store.close();}
});

test("restart preserves durable Control admission and acknowledges older deferred rows", async () => {
  const path=await mkdtemp(join(tmpdir(),"cc-deferred-admission-"));
  const db=join(path,"inbox.sqlite");let store=new ChannelStore(db);
  try {
    store.receive(msg("deferred"));const first=store.nextBatch(1)[0]!;
    store.deferControl(first.sequence,{instruction:"Check the fixture",candidates:[]});
    store.saveControlResult(first.sequence,{text:"Verified evidence",at:new Date().toISOString()});
    assert.equal(store.recoverUnfinishedHandoffs(),0);
    assert.equal(store.pendingControl(1,[])[0]?.entry.handedOffAt,first.handedOffAt);
    assert.deepEqual(store.nextBatch(1),[]);
    store.acknowledge([first.sequence]);assert.equal(store.pendingCount(),0);
    // An earlier release cleared the admission timestamp on persisted lookups.
    // The durable lookup is already proof of handoff; no new routing is needed.
    store.receive(msg("legacy-deferred"));const legacy=store.nextBatch(1)[0]!;
    store.deferControl(legacy.sequence,{instruction:"Check existing evidence",candidates:[]});
    store.saveControlResult(legacy.sequence,{text:"Saved result",at:new Date().toISOString()});
    store.close();const old=new DatabaseSync(db);
    try{old.prepare("UPDATE channel_inbox SET handed_off_at=NULL WHERE sequence=?").run(legacy.sequence);}finally{old.close();}
    store=new ChannelStore(db);assert.deepEqual(store.nextBatch(1),[]);
    assert.equal(store.pendingControl(1,[])[0]?.result?.text,"Saved result");
    store.acknowledge([legacy.sequence]);assert.equal(store.pendingCount(),0);
    assert.equal(store.pendingControl(1,[]).length,0);
  }finally{store.close();await rm(path,{recursive:true,force:true});}
});

test("explicit recovery re-admits the selected failed task source only once",()=>{
  const store=new ChannelStore(":memory:");
  try{
    store.receive(msg("failed-task"));const first=store.nextBatch(1)[0]!;
    store.recordFailure([first.sequence],"failed",undefined,"original-task");
    assert.deepEqual(store.nextBatch(1),[]);
    assert.equal(store.requeueFailedForTask("unrelated-task"),0);
    assert.equal(store.requeueFailedForTask("original-task"),1);
    assert.deepEqual(store.nextBatch(1).map(row=>row.sequence),[first.sequence]);
    assert.deepEqual(store.nextBatch(1),[]);
    store.acknowledge([first.sequence]);assert.equal(store.pendingCount(),0);
  }finally{store.close();}
});

test("historical final delivery only reads the exact native structured reply call", async () => {
  const { nativeReplyText } = await import("../src/console/web-sessions.ts");
  const root = resolve(tmpdir());
  const dir = await mkdtemp(join(root, "cc-final-receipt-native-"));
  try {
    const project = join(dir, "claude", "projects", "fixture");
    await mkdir(project, { recursive: true });
    const sessionId = "a8484fb5-3b8d-41e2-9ab1-91cb668d2e54";
    const timestamp = "2026-12-14T06:28:27.397Z";
    const line = (id: string, text: string, extra = {}) => JSON.stringify({
      type: "assistant", sessionId, timestamp, ...extra,
      message: {content: [{type: "tool_use", name: "StructuredOutput", id, input: {action: "reply", text}}]}
    });
    await writeFile(join(project, sessionId + ".jsonl"), [
      line("call_final", "A previous decision", {timestamp: "2026-12-14T06:20:00.000Z"}),
      line("call_other", "An unrelated reply"),
      line("call_final", "The observed result"),
      line("call_final", "Side agent output", {isSidechain: true})
    ].join("\n"));
    assert.equal(await nativeReplyText(dir, sessionId, "call_final", Date.parse(timestamp)), "The observed result");
    assert.equal(await nativeReplyText(dir, sessionId, "call_missing", Date.parse(timestamp)), undefined);
  } finally { if (dirname(resolve(dir)) === root) await rm(dir, {recursive: true, force: true}); }
});

for (const legacy of [false,true]) test("old receipts recover from the exact native delivery envelope when console history is absent: " + legacy, async () => {
  const { historicalFinalReply } = await import("../src/console/web-sessions.ts");
  const root = resolve(tmpdir()), dir = await mkdtemp(join(root, "cc-receipt-aged-"));
  try {
    const project = join(dir, "claude", "projects", "fixture");
    await mkdir(project, { recursive: true });
    const sessionId = "5d2f86bf-5a6d-4bfb-9272-9c7b90da36c7";
    const source = { channel: "dingtalk", conversationId: "room", messageId: "question" };
    const operation = "work-event:delivery", recordedAt = Date.parse("2026-12-14T06:28:28.000Z");
    const line = (offset: number, type: string, content: unknown) => JSON.stringify({
      type, sessionId, timestamp: new Date(recordedAt + offset).toISOString(), message: {content}
    });
    const long = "x".repeat(8192);
    const input = "<turn>\n<role>router</role>\n"
      + (legacy ? "<objective>The attached work passed temporary review.</objective>\n" : "<event>reviewed-result</event>\n")
      + "<reference>" + (legacy ? "Original delivery binding (reply to this message): " : "Original message delivery reference: ") + JSON.stringify(source) + "</reference>\n"
      + "<reference>Recorded final delivery operation: " + JSON.stringify({id: operation, state: "not-started"}) + "</reference>\n</turn>";
    await writeFile(join(project, sessionId + ".jsonl"), [
      ...Array.from({length: 700}, (_, i) => line(-700000 + i * 100, "user", long)),
      line(-10_000, "user", input),
      line(-600, "assistant", [{type:"tool_use",id:"call_final",name:"StructuredOutput",input:{action:"reply",text:"The actual final text."}}]),
      ...Array.from({length: 700}, (_, i) => line(10_000 + i*100, "user", long)), ""
    ].join("\n"));
    assert.deepEqual(await historicalFinalReply(dir, sessionId, operation, source, recordedAt), {at: recordedAt-600,text:"The actual final text."});
    assert.equal(await historicalFinalReply(dir, sessionId, operation, {...source,conversationId:"different"}, recordedAt), undefined);
  } finally { if (dirname(resolve(dir)) === root) await rm(dir, {recursive:true,force:true}); }
});

test("DingTalk preserves a bounded send diagnostic without copying provider error text or retrying unknown sends", async () => {
  let calls = 0;
  const adapter = new DingTalkChannel({ selfSenderId: "bot", transport: {
    async *events() {},
    async run() { calls++; return { ok: false, error: { code: "provider_timeout", message: "private provider diagnostic" } }; }
  } });
  const status = await adapter.send!({id:"diagnostic",channel:"dingtalk",conversationId:"room",replyTo:"original",text:"Fixture reply."});
  assert.equal(calls, 1);
  assert.equal(status.state, "unknown");
  assert.equal(status.reason, "dingtalk-send:provider_timeout");
  assert.equal(JSON.stringify(status).includes("private provider diagnostic"), false);
});


test("historical DingTalk quote can confirm its unique own formatted echo without changing facts", () => {
  const store = new ChannelStore(":memory:");
  try {
    const sentAt = Date.now() - 60_000;
    const original = { id:"formatted-final", channel:"dingtalk", conversationId:"room", state:"unknown" as const, originalReplyTo:"request" };
    const expected = "已更新 " + String.fromCharCode(96) + "联系人资料" + String.fromCharCode(96) + "：\n• 称呼：示例";
    const display = "已更新 **联系人资料** ： • 称呼： 示例";
    assert.ok(store.reserve(original));
    const echo=(id:string,text:string,extra={})=>({...msg(id,"room"),channel:"dingtalk",replyTo:"request",text,...extra});
    store.receive(echo("human",display,{fromChannelAccount:true}),sentAt+400);
    store.receive(echo("wrong-quote",display,{own:true,replyTo:"other"}),sentAt+500);
    store.receive(echo("changed-fact",display.replace("示例","另一个人"),{own:true}),sentAt+550);
    store.receive(echo("old-echo",display,{own:true}),sentAt-10);
    assert.equal(store.confirmObservedReply(original.id,expected,sentAt),undefined);
    store.receive(echo("own-echo",display,{own:true}),sentAt+600);
    assert.equal(store.confirmObservedReply(original.id,expected,sentAt)?.messageId,"own-echo");
    assert.equal(store.receipt(original.id)?.sentText,expected);
    assert.ok(store.reserve({...original,id:"second"}));
    store.receive(echo("duplicate-echo",display,{own:true}),sentAt+700);
    assert.equal(store.confirmObservedReply("second",expected,sentAt),undefined);
  } finally { store.close(); }
});


test("verified DingTalk echoes confirm narrow line-rendering changes without treating human input as an echo", () => {
  const store = new ChannelStore(":memory:");
  try {
    const start = Date.now(), expected = "First line\n\nSecond line";
    const receipt = {id:"reply",channel:"dingtalk",conversationId:"room",state:"unknown" as const,
      sentText:expected,originalReplyTo:"request",echoCheckUntil:start+15_000};
    const echo = (messageId:string, extra = {}) => ({...msg(messageId,"room"),channel:"dingtalk",
      origin:"live" as const,replyTo:"request",text:"First line Second line",...extra});
    store.reserve(receipt);
    const manual = echo("manual",{fromChannelAccount:true});
    store.receive(manual,start+100);
    assert.deepEqual(store.nextBatch(10), []);
    store.finishEchoCheck(store.message("dingtalk","room","manual")!.sequence,manual);
    store.receive(echo("wrong-quote",{own:true,replyTo:"other"}),start+150);
    store.receive(echo("wrong-fact",{own:true,text:"First line Third line"}),start+200);
    assert.equal(store.receipt("reply")?.state,"unknown");
    store.reserve({...receipt,id:"ambiguous"});
    store.receive(echo("ambiguous-echo",{own:true}),start+300);
    assert.equal(store.receipt("reply")?.state,"unknown");
    assert.equal(store.receipt("ambiguous")?.state,"unknown");
    store.record({...receipt,id:"ambiguous",state:"failed"});
    store.reserve({...receipt,id:"tracking",state:"pending",providerId:"provider-operation"});
    store.receive(echo("confirmed-echo",{own:true}),start+400);
    assert.equal(store.receipt("reply")?.messageId,"confirmed-echo");
    assert.equal(store.receipt("tracking")?.state,"pending");
    assert.deepEqual(store.nextBatch(10).map(x => x.message.messageId),["manual"]);
  } finally {store.close();}
});

test("a late DingTalk history echo confirms one owned reply by quote and provider time without comparing its rendered text", () => {
  const sentAt=Date.now()-120_000, until=sentAt+15_000;
  for(const mode of ["unique","other-pending","other-own","out-of-window","human"]){
    const store=new ChannelStore(":memory:");
    try{
      const prior={id:"unknown",channel:"dingtalk",conversationId:"room",state:"unknown" as const,
        originalReplyTo:"origin",sentText:"Original markdown with invisible formatting.",echoCheckUntil:until};
      assert.ok(store.reserve(prior));
      const echo=(messageId:string,extra={})=>({...msg(messageId,"room"),channel:"dingtalk",origin:"history" as const,
        own:true as const,replyTo:"origin",occurredAt:sentAt+400,text:"Differently rendered provider message.",...extra});
      store.receive(echo("unrelated",{replyTo:"other"}),until+400);
      store.receive(echo("candidate",mode==="human"?{own:undefined,fromChannelAccount:true}:
        mode==="out-of-window"?{occurredAt:until+500}:{}),until+500);
      if(mode==="other-own")store.receive(echo("also-bot",{occurredAt:sentAt+600}),until+600);
      if(mode==="other-pending")store.reserve({...prior,id:"competing",echoCheckUntil:until+300});
      assert.equal(store.confirmObservedReply(prior.id,prior.sentText,sentAt)?.messageId, mode==="unique"?"candidate":undefined,mode);
      assert.equal(store.receipt(prior.id)?.state, mode==="unique"?"sent":"unknown",mode);
    }finally{store.close();}
  }
});

test("shared account: incomplete lookups stay pending through history, retries and restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-echo-"));
  const path = join(dir, "inbox.sqlite");
  let store = new ChannelStore(path);
  t.after(async () => { store.close(); await rm(dir, {recursive:true,force:true}); });
  const base = {conversationId:"chat-a",senderId:"self",text:"same",createTime:moment};
  let available = false;
  const calls = new Map<string, number>();
  const adapter = new DingTalkChannel({selfSenderId:"self",transport:{
    async *events(){},
    async run(args) {
      if (args.includes("+chat-messages")) return {contractVersion:"im.message-list.v1",complete:true,failedCount:0,
        messages:["bot","human"].map(messageId=>({...base,messageId}))};
      const id=args[args.indexOf("--msg-ids")+1]!;
      const count=(calls.get(id)??0)+1;
      calls.set(id,count);
      if (!available && id==="bot") throw Error("offline");
      return {contractVersion:"im.message-list.v1",messagesComplete:available||id==="human",failedCount:0,
        messages:[{...base,messageId:id,...(id!=="human" && count>1 ? {messageAiSendFlag:"DWS"} : {})}]};
    }
  }});
  const channel=adapter.id, conversationId="chat-a";
  const live=(messageId:string)=>({...adapter.message({...base,messageId})!,origin:"live" as const});
  let gateway=new ChannelGateway({store,adapters:[adapter]});
  for (const id of ["bot","file","formatted","legacy"]) {
    store.reserve({id,channel,conversationId,state:"pending",providerId:id,submittedAt:moment});
  }
  await gateway.catchUp(channel,conversationId,moment-1000,moment+1);
  gateway.receive(live("bot"));
  gateway.receive({...live("file"),text:"",attachments:[{kind:"image",id:"pic"}]});
  gateway.receive({...live("formatted"),text:"**same**"});
  gateway.receive({...live("legacy"),echoChecked:true} as InboundMessage);
  assert.deepEqual(gateway.nextBatch(10),[]);
  const flush=()=>new Promise<void>(resolve=>setImmediate(resolve));
  await flush();
  const batch=gateway.nextBatch(10);
  assert.deepEqual(batch.map(x=>x.message.messageId),["human"]);
  gateway.acknowledge(batch.map(x=>x.sequence));
  assert.deepEqual(store.assistanceCandidates(channel,conversationId,"self",0,moment+1,"q").map(x=>x.messageId),["human"]);
  await assert.rejects(gateway.readHistory({channel,conversationId},moment-1000,moment+1));
  store.close();
  store=new ChannelStore(path);
  gateway=new ChannelGateway({store,adapters:[adapter]});
  const now=Date.now;
  try {
    Date.now=()=>now()+60_000;
    assert.deepEqual(gateway.nextBatch(10),[]);
    await flush();
    assert.deepEqual(gateway.nextBatch(10),[]);
    available=true;
    Date.now=()=>now()+120_000;
    assert.deepEqual(gateway.nextBatch(10),[]);
    await flush();
    assert.deepEqual(gateway.nextBatch(10),[]);
    assert.equal(store.pendingCount(),4);
    for (const id of ["bot","file","formatted","legacy"]) {
      store.record({id,channel,conversationId,state:"sent",messageId:id});
      const row=store.message(channel,conversationId,id)!;
      assert.equal(row.message.own,true);
      assert.equal(row.handedOffAt,undefined);
    }
    const history=await gateway.readHistory({channel,conversationId},moment-1000,moment+1);
    assert.deepEqual(history?.map(m=>!!m.own),[true,false]);
  } finally {Date.now=now;}
});

test("ownership survives revisions, failed assignment, late receipt and missing sender", async () => {
  const store=new ChannelStore(":memory:");
  try {
    const adapter=new DingTalkChannel({selfSenderId:"self",transport:{async *events(){},async run(){throw Error("offline");}}});
    const gateway=new ChannelGateway({store,adapters:[adapter]});
    const ref={channel:adapter.id,conversationId:"chat-a",messageId:"id"};
    gateway.receive({...msg("id"),...ref});
    const [admitted]=gateway.nextBatch(1);
    store.recordFailure([admitted!.sequence],"failed");
    const receipt={...ref,id:"send",state:"sent" as const};
    store.reserve({...receipt,messageId:undefined,state:"unknown"});
    store.record(receipt);
    assert.equal(store.message(ref.channel,ref.conversationId,"id")?.message.own,true);
    assert.equal(gateway.receive({...msg("id"),...ref,revision:"edited"}),false);
    assert.equal(gateway.receive(adapter.message({...ref,messageId:"flag",aiSend:"DWS"})!),true);
    store.reserve({...receipt,id:"flag",messageId:"flag"});
    store.record({...receipt,id:"flag",messageId:"flag"});
    assert.equal(gateway.receive(adapter.message({...ref,messageId:"flag",revision:"edit",senderId:"self"})!),false);
    gateway.receive(adapter.message({...ref,messageId:"missing"})!);
    assert.deepEqual(gateway.nextBatch(10),[]);
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.deepEqual(gateway.nextBatch(10),[]);
    assert.equal(gateway.receive({...msg("id"),...ref,kind:"reaction",senderId:"peer"}),true);
    assert.deepEqual(gateway.nextBatch(10).map(x=>x.message.kind),["reaction"]);
  } finally {store.close();}
});

test("DWS is shared: another agent and the human reach Router, even when their text matches our send",async()=>{
  const store=new ChannelStore(":memory:");
  try {
    const conversationId="shared", channel="dingtalk";
    const adapter=new DingTalkChannel({selfSenderId:"self",transport:{
      async *events(){},
      async run(args){
        const messageId=args[args.indexOf("--msg-ids")+1]!;
        return {contractVersion:"im.message-list.v1",messagesComplete:true,failedCount:0,messages:[
          {messageId,conversationId,senderId:"self",text:"same",createTime:moment,
            ...(messageId==="human"?{}:{messageAiSendFlag:"DWS"})}]};
      }
    }});
    const gateway=new ChannelGateway({store,adapters:[adapter]});
    const incoming=(messageId:string)=>({...adapter.message({messageId,conversationId,senderId:"self",text:"same",createTime:moment,
      ...(messageId==="agent"?{messageAiSendFlag:"DWS"}:{})})!,origin:"live" as const});
    const receipt={id:"xxp",channel,conversationId,state:"pending" as const,providerId:"tracking",submittedAt:moment};
    store.reserve(receipt);
    gateway.receive(incoming("xxp"),moment);
    gateway.receive(incoming("agent"),moment);
    gateway.receive(incoming("human"),moment);
    await new Promise<void>(r=>setImmediate(r));
    const first=gateway.nextBatch(10);
    assert.deepEqual(first.map(x=>x.message.messageId),["human"]);
    gateway.acknowledge(first.map(x=>x.sequence));
    store.record({...receipt,state:"sent",messageId:"xxp"});
    const now=Date.now;
    try {
      Date.now=()=>now()+11000;
      gateway.nextBatch(10);
      await new Promise<void>(r=>setImmediate(r));
      const second=gateway.nextBatch(10);
      assert.deepEqual(second.map(x=>x.message.messageId),["agent"]);
      assert.equal(second[0]?.message.fromChannelAccount,undefined);
      assert.equal(second[0]?.message.sharedDws,true);
      assert.equal(store.message(channel,conversationId,"xxp")?.handedOffAt,undefined);
    } finally {Date.now=now;}
  } finally {store.close();}
});

test("DingTalk sends named links as Markdown in the same conversation", async () => {
  const calls: string[][] = [];
  const channel = new DingTalkChannel({ selfSenderId: "self", transport: {
    async run(args) {
      calls.push([...args]);
      return { outcome: "success", data: { sendStatus: "SUCCESS", openMessageId: "sent" } };
    },
    async *events() {}
  } });
  const link = "[Issue #1108](https://example.com/issues/1108)";
  await channel.send({ id: "linked-quote", channel: channel.id, conversationId: "original-room",
    replyTo: "original-message", text: link, mentions: ["person"] });
  await channel.send({ id: "ordinary-quote", channel: channel.id, conversationId: "original-room",
    replyTo: "original-message", text: "No link here." });
  await channel.send({ id: "linked-no-quote", channel: channel.id, conversationId: "original-room", text: link });
  assert.deepEqual(calls.map(args => args[1]), ["+messages-send", "+messages-reply", "+messages-send"]);
  assert.deepEqual(calls.map(args => args[args.indexOf("--group") + 1]), Array(3).fill("original-room"));
  assert.equal(calls[0]![calls[0]!.indexOf("--markdown") + 1], "<@person> " + link);
  assert.equal(calls[0]![calls[0]!.indexOf("--at-open-dingtalk-ids") + 1], "person");
  assert.equal(calls[1]![calls[1]!.indexOf("--message-id") + 1], "original-message");
  assert.equal(calls[2]![calls[2]!.indexOf("--markdown") + 1], link);
});

test("verified DingTalk private send works without an inbound subscription",async()=>{
  const calls:string[][]=[];
  const a=new DingTalkChannel({selfSenderId:"current-user",transport:{
    async run(args){
      calls.push([...args]);
      if(args.includes("+search-user"))return {outcome:"success",data:{count:1,users:[{name:"Exact name",openDingTalkId:"named-peer"}]}};
      if(args.includes("+conversation-info"))return {outcome:"success",data:{conversationInfo:{openConversationId:"private-room",singleChat:true}}};
      if(args.includes("+messages-send"))return {outcome:"success",data:{sendReceipt:{openTaskId:"pending"}}};
      if(args.includes("+messages-query-send-status"))return {outcome:"success",data:{result:{sendStatus:"SUCCESS",openMessageId:"confirmed",openConversationId:"private-room"}}};
      throw Error("unhandled call");
    },
    async *events(){throw Error("sending must not start a subscription");}
  }});
  const store=new ChannelStore(":memory:"), g=new ChannelGateway({store,adapters:[a]});
  try{
    const route=await g.resolveDirectAssistanceRecipient(a.id,"Exact name");
    assert.deepEqual(route,{channel:"dingtalk",conversationId:"private-room",recipientId:"named-peer"});
    const sent=await g.send({...route!,id:"direct-without-subscription",text:"Scoped private message."});
    assert.equal(sent.state,"pending");
    assert.equal((await g.refresh(sent.id))?.messageId,"confirmed");
    const wire=calls.find(x=>x.includes("+messages-send"))!;
    assert.ok(wire.includes("--chat-id")&&wire.includes("private-room"));
    assert.equal(wire.includes("--group"),false);
    a.setOutboundAuthorization("private-room",false);
    assert.equal(await g.resolveDirectAssistanceRecipient(a.id,"Exact name","named-peer"),undefined);
    assert.equal((await g.send({...route!,id:"paused-outbound",text:"Do not send."})).state,"failed");
    assert.equal(calls.filter(x=>x.includes("+messages-send")).length,1);
  }finally{store.close();}
});

test("settles a persisted shared-DWS echo with collapsed list breaks without routing it", () => {
  const start=Date.now()-45*60_000;
  const expected="Confirmed。\n\n- First line。\n- Second line。\n\nGo to the original task。";
  const observed="Confirmed。  \n- First line。- Second line。  Go to the original task。";
  for (const mode of ["live-format", "different-body", "different-quote", "human", "ambiguous", "late-provider-time", "different-inline-space"]){
    const store = new ChannelStore(":memory:");
    try {
      const actualSent=mode==="different-inline-space"?expected.replace("Second","Se cond"):expected;
      const outgoing={id:"pending",channel:"dingtalk",conversationId:"room",state:"unknown" as const,
        submittedAt:start,returnedAt:start+3000,originalReplyTo:"request",sentText:actualSent,echoCheckUntil:start+15000};
      store.reserve(outgoing);
      if(mode==="ambiguous")store.reserve({...outgoing,id:"competing"});
      const queued={...msg("observed","room"),channel:"dingtalk",origin:"live" as const,
        text:mode==="different-body"?observed.replace("Second","Third"):observed,
        occurredAt:start+(mode==="late-provider-time"?16000:800),replyTo:mode==="different-quote"?"different":"request",fromChannelAccount:true as const};
      store.receive(queued,start+(mode==="late-provider-time"?17000:1100));
      const entry=store.message("dingtalk","room","observed")!;
      const readback={...queued,origin:"history" as const,...(mode==="human"?{}:{fromChannelAccount:undefined,sharedDws:true as const})};
      store.finishEchoCheck(entry.sequence,readback);
      const settled = mode==="live-format";
      assert.equal(store.receipt(outgoing.id)?.state,settled?"sent":"unknown",mode);
      assert.equal(store.receipt(outgoing.id)?.messageId,settled?"observed":undefined,mode);
      if (settled) {
        assert.equal(store.pendingCount(),0);
        assert.equal(store.message("dingtalk","room","observed")?.message.own,true);
        assert.deepEqual(store.nextBatch(10),[]);
        store.finishEchoCheck(entry.sequence,readback);
        assert.equal(store.receipt(outgoing.id)?.messageId,"observed");
      }
    } finally {store.close();}
  }
});
