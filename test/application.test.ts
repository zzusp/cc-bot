import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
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

type BatchInput = { position: number; text: string; source: { conversationId: string; messageId: string }; taskIdIfNew: string };
const readBatch = (turn: { objective: string; message: string }): BatchInput[] | undefined =>
  turn.objective.startsWith("Process this numbered batch") ? JSON.parse(turn.message) as BatchInput[] : undefined;
const ignoreBatch = (batch: BatchInput[]) => ({
  action: "batch", decisions: batch.map(({ position }) => ({ position, decision: { action: "ignore" } }))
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
  await f.app.waitForControl();
  assert.equal(f.ledger.tasks().length, 1);
  assert.equal(f.sent.at(-1)?.text, "The fixture was verified.");
  assert.equal(f.sent.at(-1)?.replyTo, "progress");
});

test("model quota pauses Router but does not lose intake", async t => {
  let calls = 0;
  const f = await fixture(t, async (_options, turn) => {
    calls++;
    if (calls === 1) throw new RoleRunError("rate_limit", "quota");
    const batch = readBatch(turn);
    return result("router", "", batch ? ignoreBatch(batch) : { action: "ignore" });
  });
  f.channels.receive(message("quota", "First"));
  await assert.rejects(f.app.poll(), /rate_limit/);
  assert.equal(f.ledger.modelAvailability(), "quota");
  f.channels.receive(message("more", "Second"));
  assert.equal(await f.app.poll(), 0);
  assert.equal(calls, 1);
  f.ledger.setModelAvailability("available");
  assert.equal(await f.app.poll(), 2);
  assert.equal(calls, 2);
});

test("Control sees a bounded current Work observation, not a completion or a child transcript", async t => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const waiting = "One fixture check passed; the actual verification is still running.";
  let controlFacts: any;
  const f = await fixture(t, async (options, turn, observe) => {
    if (options.role === "work") {
      observe?.({ type: "system", subtype: "init", session_id: "live-work" } as SDKMessage);
      observe?.({ type: "assistant", session_id: "live-work", parent_tool_use_id: null,
        message: { content: [{ type: "text", text: waiting + " ".repeat(820) + "TRUNCATED_END" }] } } as SDKMessage);
      observe?.({ type: "assistant", session_id: "live-work", parent_tool_use_id: "child",
        message: { content: [{ type: "text", text: "CHILD_ONLY_TRANSCRIPT" }] } } as SDKMessage);
      started.resolve();
      await release.promise;
      return result("live-work", "Synthetic final result");
    }
    if (options.role === "control") {
      controlFacts = JSON.parse(turn.evidence!.find(line => line.startsWith("{"))!);
      return result("control", "Current native Work is running; no completion receipt.");
    }
    if (options.role === "review") return result("review", "", { accepted: true });
    if (turn.message === "Perform synthetic fixture check")
      return result("router", "", { action: "work", title: "Synthetic fixture check" });
    if (turn.evidence?.includes("Current native Work is running; no completion receipt."))
      return result("router", "", { action: "reply", text: "The check is still running." });
    if (turn.objective.includes("passed temporary review"))
      return result("router", "", { action: "close" });
    return result("router", "", { action: "control" });
  });
  try {
    f.channels.receive(message("start-current", "Perform synthetic fixture check"));
    await f.app.poll();
    await started.promise;
    f.channels.receive(message("ask-current", "What is the latest progress?", "start-current"));
    assert.equal(await f.app.poll(), 1);
    await f.app.waitForControl();
    assert.equal(f.sent.at(-1)?.replyTo, "ask-current");
    assert.equal(controlFacts.status, "running");
    assert.equal(controlFacts.recordedWork, undefined);
    assert.equal(controlFacts.nativeWorkObservation.sessionId, "live-work");
    assert.ok(controlFacts.nativeWorkObservation.excerpt.startsWith(waiting));
    assert.ok(controlFacts.nativeWorkObservation.excerpt.length <= 800);
    assert.doesNotMatch(JSON.stringify(controlFacts), /TRUNCATED_END|CHILD_ONLY_TRANSCRIPT/);
  } finally {
    release.resolve();
    await f.app.waitForWork();
  }
});


test("review sees the original request and current requirement updates, not other task messages", async t => {
  const firstWork = Promise.withResolvers<void>(), finishWork = Promise.withResolvers<void>();
  const reviewInputs: { message: string; evidence?: readonly string[] }[] = [];
  let first = true, taskId = "";
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "router") {
      if (turn.objective.includes("passed temporary review")) return result("router", "", { action:"ignore" });
      if (turn.message === "What is the status?") return result("router", "", { action:"reply", taskId, text:"Still running" });
      return result("router", "", { action:"work", taskId: taskId || undefined,
        title:"Fixture check", instruction:"Verify the candidate procedure" });
    }
    if (options.role === "work") {
      if (first) { first = false; firstWork.resolve(); await finishWork.promise; }
      return result("work", "Evidence is in result.csv");
    }
    reviewInputs.push(turn);
    return result("review-" + reviewInputs.length, "", { accepted:true, reason:"Verified" });
  });
  try {
    f.channels.receive(message("original","Accept only when the fixture has a result CSV."));
    assert.equal(await f.app.poll(), 1);
    await firstWork.promise;
    taskId = f.ledger.tasks()[0]!.id;
    f.channels.receive(message("amended","Check ten rows.","original"));
    assert.equal(await f.app.poll(), 1);
    f.channels.receive(message("withdrawn","Check this withdrawn requirement.","original"));
    assert.equal(await f.app.poll(), 1);
    f.channels.receive(message("status","What is the status?","original"));
    assert.equal(await f.app.poll(), 1);
    f.channels.receive({ ...message("amended","Check eleven rows.","original"), revision:"2" });
    f.channels.receive({ ...message("withdrawn","","original"), revision:"2", kind:"recall" });
  } finally {
    finishWork.resolve();
    await f.app.waitForWork();
  }
  const review = reviewInputs[0]!;
  assert.equal(review.message, "Accept only when the fixture has a result CSV.");
  assert.match(review.evidence?.join("\n") ?? "", /Check eleven rows\./);
  assert.doesNotMatch(review.evidence?.join("\n") ?? "", /Check ten rows\.|withdrawn requirement|What is the status/);
  assert.ok(review.evidence?.includes("Assigned Work instruction: Verify the candidate procedure"));
  assert.ok(review.evidence?.includes("Work result to verify: Evidence is in result.csv"));
});

test("quota stops queued review and patrol, then resumes results and stored messages once", async t => {
  const releaseWork = Promise.withResolvers<void>();
  const failingRouter = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  const finishedReview = Promise.withResolvers<void>();
  const received: string[] = [];
  let workCalls = 0, reviewCalls = 0, deliveries = 0, patrols = 0;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "work") {
      workCalls++;
      await releaseWork.promise;
      return result("provider-work", "Work evidence");
    }
    if (options.role === "review") {
      reviewCalls++;
      finishedReview.resolve();
      return result("provider-review", "", { accepted: true, reason: "Evidence verified" });
    }
    if (turn.objective.includes("passed temporary review")) {
      deliveries++;
      return result("router", "", { action: "reply", text: "Delivered after recovery" });
    }
    if (turn.objective.includes("this due item")) {
      patrols++;
      return result("router", "", { action: "ignore" });
    }
    if (turn.message === "Initial assignment")
      return result("router", "", { action: "work", title: "Original task" });
    if (turn.message === "Before outage" && !received.includes(turn.message)) {
      received.push(turn.message);
      failingRouter.resolve();
      await fail.promise;
      throw new RoleRunError("rate_limit", "quota");
    }
    const batch = readBatch(turn);
    if (batch) {
      received.push(...batch.map(entry => entry.text));
      return result("router", "", ignoreBatch(batch));
    }
    received.push(turn.message);
    return result("router", "", { action: "ignore" });
  });
  f.channels.receive(message("assignment", "Initial assignment"));
  assert.equal(await f.app.poll(), 1);
  f.channels.receive(message("before", "Before outage"));
  const failedTurn = assert.rejects(f.app.poll(), /rate_limit/);
  await failingRouter.promise;
  releaseWork.resolve();
  await finishedReview.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  const plan = f.ledger.saveSchedule({ id: "due-plan", instruction: "Check the plan", checkAt: "2026-01-01T00:00:00Z" });
  const queuedPatrol = f.app.patrol().catch(error => error);
  fail.resolve();
  await Promise.all([failedTurn, queuedPatrol, f.app.waitForWork()]);
  assert.equal(f.ledger.modelAvailability(), "quota");
  f.channels.receive(message("during", "During outage"));
  assert.equal(f.channels.store.pendingCount(), 2);
  assert.equal(await f.app.poll(), 0);
  assert.equal(await f.app.patrol(), undefined);
  assert.deepEqual([deliveries, patrols, f.sent.length], [0, 0, 0]);
  const [task] = f.ledger.tasks();
  assert.equal(task?.review?.sessionId, "provider-review");
  assert.equal(task?.delivery, undefined);
  assert.equal(f.ledger.schedules()[0]?.acknowledgedAt, undefined);

  f.ledger.setModelAvailability("available");
  assert.equal(await f.app.poll(), 2);
  await f.app.waitForWork();
  assert.equal((await f.app.patrol())?.id, "schedule:" + plan.revision);
  assert.deepEqual(received, ["Before outage", "Before outage", "During outage"]);
  assert.deepEqual([workCalls, reviewCalls, deliveries, patrols], [1, 1, 1, 1]);
  assert.equal(f.sent[0]?.replyTo, "assignment");
  assert.equal(f.ledger.task(task!.id)?.phase, "delivered");
  assert.equal(await f.app.poll(), 0);
  assert.equal(await f.app.patrol(), undefined);
});
test("Bot-wide discovery keeps status checks read-only and resumes the quoted original Work", async t => {
  const resumed: (string | undefined)[] = [];
  let originalId = "";
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "work") {
      resumed.push(options.resume);
      return result("helix-work", "PRIVATE_SOURCE_RESULT");
    }
    if (options.role === "review") return result("review", "", { accepted: true });
    if (turn.objective.includes("passed temporary review"))
      return result("router", "", { action: "reply", text: "Helix round complete." });
    if (turn.message === "Start Helix integration")
      return result("router", "", { action: "work", title: "Dataset Helix acceptance" });
    const packet = turn.evidence!.filter(line => line.startsWith("{")).map(line => JSON.parse(line));
    const candidate = packet.find(row => row.id === originalId);
    assert.ok(candidate);
    if (turn.message === "Helix 进度？") {
      assert.ok(!JSON.stringify(packet).includes("PRIVATE_SOURCE_RESULT"));
      return result("router", "", { action: "reply", text: "The task exists." });
    }
    return result("router", "", { action: "work", taskId: originalId, instruction: "Verify the added scenario" });
  });
  const original = message("start-helix", "Start Helix integration");
  f.channels.receive(original);
  await f.app.poll(); await f.app.waitForWork();
  originalId = f.ledger.tasks()[0]!.id;
  assert.equal(f.ledger.task(originalId)?.phase, "delivered");
  const oldReply = "sent-1";
  f.channels.receive({ ...message("cross-status", "Helix 进度？"), conversationId: "other-room", senderId: "different" });
  await f.app.poll(); await f.app.waitForWork();
  assert.equal(f.ledger.task(originalId)?.phase, "delivered");
  assert.deepEqual(resumed, [undefined]);
  assert.equal(f.sent.at(-1)?.conversationId, "other-room");
  f.channels.receive({ ...message("append-scenario", "Please check one more case", oldReply), senderId: "teammate" });
  await f.app.poll(); await f.app.waitForWork();
  assert.deepEqual(resumed, [undefined, "helix-work"]);
  assert.deepEqual(f.ledger.tasks().map(task => task.id), [originalId]);
});

test("one numbered Router turn admits at most 15 ordered messages from the same conversation", async t => {
  const turns: string[][] = [];
  const f = await fixture(t, async (_options, turn) => {
    const batch = readBatch(turn);
    turns.push(batch ? batch.map(entry => entry.source.messageId) : [turn.message]);
    return result("router", "", batch ? {
      action: "batch",
      decisions: batch.toReversed().map(({ position, text }) => ({
        position, decision: { action: "reply", text: "Answer to " + text }
      }))
    } : { action: "reply", text: "Answer to " + turn.message });
  });
  for (let i = 1; i <= 17; i++) f.channels.receive(message("id-" + i, "Question " + i));
  f.channels.receive({ ...message("other", "Other room"), conversationId: "other-room" });
  f.channels.receive(message("last", "Last"));

  assert.equal(await f.app.poll(40), 15);
  assert.deepEqual(turns, [Array.from({ length: 15 }, (_, i) => "id-" + (i + 1))]);
  assert.equal(f.channels.store.pendingCount(), 4);
  assert.equal(await f.app.poll(40), 2);
  assert.equal(await f.app.poll(40), 1);
  assert.equal(await f.app.poll(40), 1);
  assert.equal(await f.app.poll(), 0);
  assert.deepEqual(turns.slice(1), [["id-16", "id-17"], ["Other room"], ["Last"]]);
  assert.deepEqual(f.sent.map(send => [send.replyTo, send.conversationId]), [
    ...Array.from({ length: 17 }, (_, i) => ["id-" + (i + 1), "test-room"]),
    ["other", "other-room"], ["last", "test-room"]
  ]);
});

test("missing batch decision is resolved for that source without reprocessing an answered position", async t => {
  const turns: string[] = [];
  const f = await fixture(t, async (_options, turn) => {
    const batch = readBatch(turn);
    turns.push(batch ? "batch" : turn.message);
    return result("router", "", batch ? {
      action: "batch", decisions: [{ position: 2, decision: { action: "reply", text: "second answer" } }]
    } : { action: "reply", text: "first answer" });
  });
  f.channels.receive(message("first", "First asks"));
  f.channels.receive(message("second", "Second asks"));
  assert.equal(await f.app.poll(), 2);
  assert.deepEqual(turns, ["batch", "First asks"]);
  assert.deepEqual(f.sent.map(send => [send.replyTo, send.text]), [
    ["first", "first answer"], ["second", "second answer"]
  ]);
  assert.equal(f.channels.store.pendingCount(), 0);
});

test("a later batch message supplements the task opened by an earlier source without starting another Work", async t => {
  const started = Promise.withResolvers<string>();
  const release = Promise.withResolvers<void>();
  let workCalls = 0;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "work") {
      workCalls++;
      started.resolve(turn.objective);
      await release.promise;
      return result("work", "Verified the final combined requirements");
    }
    if (options.role === "review") return result("review", "", { accepted: true });
    const batch = readBatch(turn);
    if (!batch) return result("router", "", { action: "ignore" });
    return result("router", "", {
      action: "batch", decisions: [
        { position: 1, decision: { action: "work", title: "One task", instruction: "Use final size 20" } },
        { position: 2, decision: { action: "work", taskId: batch[0]!.taskIdIfNew, instruction: "Size corrected to 20" } }
      ]
    });
  });
  f.channels.receive(message("initial", "Use size 10"));
  f.channels.receive(message("update", "Correction: use size 20"));
  try {
    assert.equal(await f.app.poll(), 2);
    assert.equal(await started.promise, "Use final size 20");
    assert.equal(f.ledger.tasks().length, 1);
    assert.deepEqual(f.ledger.tasks()[0]!.sources.map(source => source.messageId), ["initial", "update"]);
    assert.equal(workCalls, 1);
  } finally {
    release.resolve();
    await f.app.waitForWork();
  }
});
