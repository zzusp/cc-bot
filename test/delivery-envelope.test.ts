import test from "node:test";
import assert from "node:assert/strict";
import { workCompletion } from "../src/work-result.ts";

test("work result preserves one structured outward delivery envelope", () => {
  const parsed = workCompletion([
    "已核对结果。",
    '<delivery-target>{"channel":"dingtalk","conversationId":"private-triss","conversationKind":"private","recipientId":"triss-id","recipientName":"翠丝","replyTo":{"messageId":"msg-2"},"mentions":["triss-id"]}</delivery-target>'
  ].join("\n"));
  assert.equal(parsed.result, "已核对结果。");
  assert.deepEqual(parsed.deliveryTarget, {
    channel: "dingtalk",
    conversationId: "private-triss",
    conversationKind: "private",
    recipientId: "triss-id",
    recipientName: "翠丝",
    replyTo: { messageId: "msg-2" },
    mentions: ["triss-id"]
  });
});
