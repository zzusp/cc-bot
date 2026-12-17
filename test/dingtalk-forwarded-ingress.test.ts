
import assert from "node:assert/strict";
import test from "node:test";
import { ChannelGateway, ChannelStore, DingTalkChannel } from "../src/channels/index.ts";

const moment = Date.parse("2026-12-15T04:24:20Z");
const target = { channel: "dingtalk", conversationId: "example-group" };
const forwarded = Array.from({ length: 34 }, (_, i) => ({
  messageId: "nested-" + (i + 1), sender: "Member", text: "Context item " + (i + 1),
}));
const card = { messageId: "card", conversationId: target.conversationId, senderId: "sender",
  sender: "Member", createTime: moment, messageType: "chatRecord", text: "Conversation title", forwarded };

test("a raw scoped DingTalk push saves one merged card, including its entire sample conversation", async () => {
  const abort = new AbortController();
  const store = new ChannelStore(":memory:");
  try {
    const adapter = new DingTalkChannel({ selfSenderId: "bot", transport: {
      async run() { throw Error("native push should not need a history lookup"); },
      async *events(_args, ready) {
        ready();
        yield { type: "event", event_type: "user_im_message_receive_group", data: JSON.stringify({
          payload: { body: { openConversationId: card.conversationId, openMessageId: card.messageId,
            senderOpenDingTalkId: card.senderId, sender: card.sender, createTime: moment,
            messageType: card.messageType, content: { title: card.text }, forwarded } }
        }) };
      },
    } });
    const gateway = new ChannelGateway({ store, adapters: [adapter] });
    await adapter.listen({ kind: "group", conversationId: target.conversationId }, message => {
      gateway.receive(message);
      abort.abort();
    }, { exactTarget: true, signal: abort.signal });
    const pending = gateway.nextBatch(20);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.message.messageId, card.messageId);
    assert.equal(pending[0]?.message.forwardedChatCount, 34);
    assert.match(pending[0]!.message.text, /Conversation title/);
    assert.match(pending[0]!.message.text, /34\. Member：Context item 34/);
  } finally { store.close(); }
});

test("a card missing from native push enters the inbox from its own history without an @ and is delivered once", async () => {
  const store = new ChannelStore(":memory:");
  const calls: Array<readonly string[]> = [];
  let fail = true;
  let wake = 0;
  try {
    const adapter = new DingTalkChannel({ selfSenderId: "bot", transport: {
      async run(args) {
        calls.push(args);
        if (fail) return { ok: false, data: { partial: true } };
        return { contractVersion: "im.message-list.v1", complete: true, failedCount: 0, messages: [
          { ...card, messageId: "ordinary", messageType: "text", forwarded: undefined, text: "Unrelated normal push" },
          { ...card, messageId: "other-room", conversationId: "other-group" },
          { ...card, messageId: "old", createTime: moment - 5_000 },
          { ...card, messageId: "bot-card", senderId: "bot", messageAiSendFlag: "DWS" }, card,
        ] };
      },
      async *events() {},
    } });
    const gateway = new ChannelGateway({ store, adapters: [adapter], onInboxAdded: () => { wake++; } });
    store.reserve({...target,id:"sent-card",state:"sent",messageId:"bot-card"});
    const from = moment - 1000, through = moment + 1000;
    await assert.rejects(gateway.recoverForwarded(target, from, through), /history was not returned completely/);
    assert.equal(gateway.nextBatch(20).length, 0);
    fail = false;
    assert.equal(await gateway.recoverForwarded(target, from, through), 1);
    assert.equal(await gateway.recoverForwarded(target, from, through), 0);
    assert.equal(wake, 1);
    assert.ok(calls.every(args => args.includes("+chat-messages") && args.includes(target.conversationId)));
    assert.equal(store.recoveredThrough(target.channel, target.conversationId), undefined);
    assert.equal(store.message(target.channel, target.conversationId, "ordinary"), undefined);
    const pending = gateway.nextBatch(20);
    assert.deepEqual(pending.map(row => row.message.messageId), ["card"]);
    assert.equal(pending[0]?.message.origin, "history");
    assert.match(pending[0]!.message.text, /Context item 34/);
    assert.equal(gateway.receive({ ...adapter.message(card)!, origin: "live" }), false);
  } finally { store.close(); }
});

test("history enriches a push that only carried the card title without creating another inbox row", async () => {
  const store = new ChannelStore(":memory:");
  try {
    const adapter = new DingTalkChannel({ selfSenderId: "bot", transport: {
      async run() { return { ok: true, data: { messages: [card] } }; },
      async *events() {},
    } });
    const gateway = new ChannelGateway({ store, adapters: [adapter] });
    gateway.receive({ ...adapter.message({ ...card, forwarded: undefined })!, origin: "live" });
    const before = store.message(target.channel, target.conversationId, "card");
    assert.equal(before?.message.forwardedChatCount, 0);
    assert.equal(await gateway.recoverForwarded(target, moment - 1000, moment + 1000), 0);
    assert.equal(gateway.nextBatch(20).length, 1);
    const after = store.message(target.channel, target.conversationId, "card");
    assert.equal(after?.sequence, before?.sequence);
    assert.equal(after?.message.forwardedChatCount, 34);
  } finally { store.close(); }
});

