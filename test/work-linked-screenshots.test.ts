import { withReplyReview } from "./fixtures/reply-review.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import type { InboundMessage } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPuoAAAAASUVORK5CYII=", "base64");
const checkThis = "\u67e5\u4e00\u4e0b\u8fd9\u4e2a";
const room = "original-room";
const fixtureResult = (sessionId: string, text = "", output?: unknown) => ({
  sessionId, text, output, durationMs: 1, firstOutputMs: 1, usage: { inputTokens: 1, outputTokens: 1 }
});

test("a second Lead turn reads original screenshots through the linked same-room quote chain without redownloading", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-work-linked-images-"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const downloads: string[] = [];
  const channels = new ChannelGateway({ store, adapters: [{
    id: "fixture", async send(intent) { return { id: intent.id, channel: intent.channel, conversationId: intent.conversationId, state: "sent", messageId: "reply-" + intent.id }; },
    async receiveResource(ref) {
      assert.equal(ref.conversationId, room);
      assert.ok(["209", "210"].includes(ref.messageId));
      downloads.push(ref.messageId);
      return png;
    }
  }] });
  const runs: { resume?: string; paths: string[]; message: string }[] = [];
  const app = new CCApplication({ channels, ledger, workspace: dir, dataDir: dir, run: withReplyReview(async (options, turn ) => {
    if (options.role === "lead" && options.readOnlyProgress) return fixtureResult("original-work","",{action:"follow_up",followUp:{kind:"time",checkAt:"2030-01-01T06:00:00Z",assignee:"requester",nextStep:"Recheck the fixture."}});
    if (options.role === "lead") {
      const paths = (turn.attachments ?? []).map(line => line.replace(/^Local attachment: /, ""));
      assert.equal(paths.length, 2);
      for (const path of paths) assert.deepEqual(await readFile(path), png);
      runs.push({ resume: options.resume, paths: paths.sort(), message: turn.message });
      return fixtureResult("original-work", "Saw both screenshots.");
    }
    if ((options.role === "review" || options.role === "goal-review")) return fixtureResult("review", "", { accepted: true, goalStatus:"partial",finalApproved:false,reason: "Verified the fixture reads." });
    if (turn.objective.includes("passed temporary review"))
      return fixtureResult("router", "", { action: "follow_up", followUp: {
        kind: "time", checkAt: "2030-01-01T06:00:00Z", assignee: "requester", nextStep: "Recheck the fixture."
      } });
    return fixtureResult("router", "", { action: "lead", taskId: ledger.tasks()[0]?.id, title: "Original screenshots" });
  }) });
  t.after(async () => { await app.close(); store.close(); ledger.close(); await rm(dir, { recursive: true, force: true }); });
  const now = Date.now();
  const receive = (seq: number, text: string, fields: Partial<InboundMessage> = {}) => channels.receive({
    channel: "fixture", conversationId: room, messageId: String(seq), text, senderId: "original-requester",
    occurredAt: now - (240 - seq) * 1_000, revision: "1", kind: "message", origin: "live", ...fields
  });
  const screenshot = { kind: "image" as const, name: "fixture.png" };
  receive(208, "from another sender", { senderId: "unrelated-person", attachments: [{ ...screenshot, id: "unrelated" }] });
  receive(209, "first screenshot", { attachments: [{ ...screenshot, id: "img-209" }] });
  receive(210, "second screenshot", { attachments: [{ ...screenshot, id: "img-210" }] });
  receive(212, checkThis);
  receive(220, "first bot response", { own: true, replyTo: "212" });
  receive(223, "continue", { replyTo: "220" });
  channels.acknowledge(channels.nextBatch(20).map(entry => entry.sequence));
  receive(225, "Check the original screenshots", { senderId: "helper", replyTo: "223" });
  await app.poll();
  await app.waitForWork();
  const taskId = ledger.tasks()[0]!.id;
  assert.equal(runs.length, 1);
  assert.deepEqual(downloads.slice().sort(), ["209", "210"]);
  receive(229, "report", { own: true, replyTo: "225" });
  channels.acknowledge(channels.nextBatch(20).map(entry => entry.sequence));
  receive(233, "Check again now", { senderId: "different-requester", replyTo: "229" });
  await app.poll();
  await app.waitForWork();
  assert.deepEqual(ledger.tasks().map(task => task.id), [taskId]);
  assert.deepEqual(runs.map(x => x.resume), [undefined, "original-work"],"a recheck resumes the original Lead with the original evidence");
  assert.deepEqual(runs[1]?.paths, runs[0]?.paths);
  assert.equal(runs[1]?.message, "Check again now");
  receive(211, "cross-room image", { conversationId: "other-room", attachments: [{ ...screenshot, id: "cross-room-img" }] });
  channels.acknowledge(channels.nextBatch(1).map(entry => entry.sequence));
  receive(234, "One more check", { replyTo: "211", replyToConversationId: "other-room" });
  await app.poll();
  await app.waitForWork();
  assert.deepEqual(runs[2]?.paths, runs[0]?.paths);
  assert.equal(runs[2]?.resume, "original-work");
  assert.deepEqual(downloads.slice().sort(), ["209", "210"]);
});
