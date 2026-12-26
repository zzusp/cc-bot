import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChannelGateway, ChannelStore, FeishuChannel } from "../src/channels/index.ts";
import { createWebAPI } from "../src/console/web-api.ts";

test("Feishu room types survive untyped messages, duplicate delivery and restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-feishu-type-"));
  const db = join(dir, "channels.sqlite");
  let store = new ChannelStore(db);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const adapter = new FeishuChannel({ appId: "cli_0123456789abcdef", appSecret: "unused" });
  const receive = async (chat_id: string, message_id: string, chat_type?: string) => {
    let inserted;
    await adapter.handleEvent({ event_type: "im.message.receive_v1" }, {
      message: { chat_id, message_id, chat_type, content: '{"text":"test"}' },
      sender: { sender_id: { open_id: "ou_test" } }
    }, message => { inserted = store.receive(message); });
    return inserted;
  };
  assert.equal(await receive("oc_group", "one", "group"), true);
  assert.equal(await receive("oc_group", "one", "group"), false);
  await receive("oc_group", "two");
  await receive("oc_direct", "three", "p2p");
  await receive("oc_history", "four");
  assert.equal(await receive("oc_history", "four", "group"), false);
  store.close();
  store = new ChannelStore(db);
  const { api } = createWebAPI({
    dataDir: dir, workspace: dir, knowledge: { skillsDir: dir },
    options: { env: { CC_FEISHU_RECOVERY_ROOMS: "oc_group,oc_direct,oc_history" } },
    adapters: [adapter], channels: new ChannelGateway({store, adapters:[adapter]})
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const result = await api({ method: "GET", path: "/conversations", query: new URLSearchParams(),
    base: "http://127.0.0.1", sessionId: "test", body: async () => null });
  const { items } = result?.value as { items: { type: string; name: string }[] };
  assert.deepEqual(items.map(i => [i.type, i.name]), [
    ["chat-room", "未命名群聊"], ["chat", "未命名单聊"], ["chat-room", "未命名群聊"]
  ]);
});

test("conflicting replay cannot turn a known Feishu group into a private chat", t => {
  const store = new ChannelStore(":memory:");
  t.after(() => store.close());
  const message = { channel: "feishu", conversationId: "oc_same", messageId: "one", senderId: "ou_test",
    text: "test", occurredAt: 100, kind: "message", revision: "original", conversationType: "chat-room" } as const;
  assert.equal(store.receive(message), true);
  assert.equal(store.recovered("feishu", "oc_same", 200, [
    { ...message, origin: "history", conversationType: "chat" }
  ]), 0);
  assert.equal(store.conversationType("feishu", "oc_same"), "chat-room");
  store.receive({ ...message, messageId: "another", conversationType: "chat" });
  assert.equal(store.conversationType("feishu", "oc_same"), "chat-room");
  const direct = { ...message, conversationId: "oc_conflict", conversationType: "chat" } as const;
  assert.equal(store.receive(direct), true);
  assert.equal(store.receive({ ...direct, conversationType: "chat-room" }), false);
  assert.equal(store.conversationType("feishu", "oc_conflict"), "chat-room");
  assert.equal(store.conversationType("dingtalk", "oc_same"), undefined);
});

test("inbox write failure rolls back Feishu conversation metadata", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-feishu-rollback-"));
  const path = join(dir, "channels.sqlite");
  const store = new ChannelStore(path);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const db = new DatabaseSync(path);
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON channel_inbox BEGIN SELECT RAISE(ABORT, 'inbox failure'); END");
  db.close();
  assert.throws(() => store.receive({ channel: "feishu", conversationId: "oc_test", messageId: "one",
    senderId: "ou_test", text: "test", occurredAt: 100, kind: "message", revision: "original",
    conversationType: "chat" }), /inbox failure/);
  assert.equal(store.conversationType("feishu", "oc_test"), undefined);
});
