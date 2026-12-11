import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import type { ChannelAdapter, SendIntent, InboundMessage } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";
import { RoleRunError } from "../src/role-runner.ts";
import type { ApplicationOptions } from "../src/application.ts";

const result = (sessionId: string, text = "", output?: unknown) => ({
  sessionId, text, output, durationMs: 10, firstOutputMs: 2,
  usage: {inputTokens: 20, outputTokens: 5}
});

const message = (messageId: string, text: string, replyTo?: string): InboundMessage => ({
  channel: "fixture", conversationId: "test-room", messageId, text, replyTo,
  occurredAt: Date.now(), senderId: "operator", revision: "1", kind: "message"
});

async function fixture(t: import("node:test").TestContext, run: ApplicationOptions["run"]) {
  const path = await mkdtemp(join(tmpdir(), "cc-app-"));
  const store = new ChannelStore(join(path, "channels.sqlite"));
  const ledger = new TaskLedger(join(path, "tasks.sqlite"));
  const sent: SendIntent[] = [];
  const adapter: ChannelAdapter = {
    id: "fixture",
    async send(intent) {
      sent.push(intent);
      if (intent.text === "Verified result") return {
        id: intent.id, channel: intent.channel, conversationId: intent.conversationId,
        state: "pending", providerId: "provider-pending"
      };
      return {
        id: intent.id, channel: intent.channel, conversationId: intent.conversationId,
        state: "sent", messageId: "sent-" + sent.length
      };
    },
    async status(receipt) {
      return { ...receipt, state: "sent", messageId: "confirmed-final" };
    }
  };
  const channels = new ChannelGateway({ store, adapters: [adapter] });
  const app = new CCApplication({ workspace: path, dataDir: path, ledger, channels, run });
  t.after(async () => {
    store.close();
    ledger.close();
    await rm(path, { recursive: true, force: true });
  });
  return { app, channels, ledger, sent };
}

test("channel → Router → Work → review → original Work → confirmed delivery", async t => {
  const workResume: (string | undefined)[] = [];
  let reviews = 0;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "router") {
      if (turn.objective.includes("passed temporary review")) return result("router", "", {action:"reply",text:"Verified result"});
      if (turn.message === "Check the fixture") return result("router", "", {
        action:"work",title:"Fixture check",instruction:"Check the fixture",text:"On it",expectedAt:"2027-01-01T12:00:00Z"
      });
      if (turn.evidence?.includes("Control found the original result.")) return result("router", "", {
        action:"reply",text:"The fixture was verified."
      });
      return result("router", "", {action:"control",instruction:"Check original result"});
    }
    if (options.role === "control") {
      assert.ok(turn.evidence?.some(line => line.includes("Fixture check")));
      return result("control", "Control found the original result.");
    }
    if (options.role === "work") {
      workResume.push(options.resume);
      return result("work", options.resume ? "Full evidence" : "Partial evidence");
    }
    return result("review-" + (++reviews), "", { accepted: reviews > 1, reason: "Verify the last condition." });
  });

  f.channels.receive(message("original", "Check the fixture"));
  assert.equal(await f.app.poll(), 1);
  await f.app.waitForWork();
  const [task] = f.ledger.tasks();
  assert.deepEqual(workResume, [undefined, "work"]);
  assert.equal(reviews, 2);
  assert.equal(task!.phase, "completed");
  assert.equal(task!.expectedAt, "2027-01-01T12:00:00.000Z");
  assert.equal(f.sent[1]?.replyTo, "original");
  assert.equal(f.sent.length, 2);

  await f.app.reconcileDeliveries();
  assert.equal(f.ledger.task(task!.id)?.phase, "delivered");
  f.channels.receive(message("progress", "How is it going?", "confirmed-final"));
  assert.equal(await f.app.poll(), 1);
  assert.equal(f.ledger.tasks().length, 1);
  assert.equal(f.sent.at(-1)?.text, "The fixture was verified.");
  assert.equal(f.sent.at(-1)?.replyTo, "progress");
});

test("model quota pauses Router but does not lose intake", async t => {
  let calls = 0;
  const f = await fixture(t, async () => {
    calls++;
    if (calls === 1) throw new RoleRunError("rate_limit", "quota");
    return result("router", "", { action: "ignore" });
  });
  f.channels.receive(message("quota", "First"));
  await assert.rejects(f.app.poll(), /rate_limit/);
  assert.equal(f.ledger.modelAvailability(), "quota");
  f.channels.receive(message("more", "Second"));
  assert.equal(await f.app.poll(), 0);
  assert.equal(calls, 1);
  f.ledger.setModelAvailability("available");
  assert.equal(await f.app.poll(), 2);
  assert.equal(calls, 3);
});
