import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CCApplication } from "../src/application.ts";
import type { ApplicationOptions } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import type { ChannelAdapter, InboundMessage, SendIntent } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";

const date = (minute: number) => new Date(Date.UTC(2027, 0, 3, 10, minute)).toISOString();
const source = { channel: "fixture", conversationId: "original-room", messageId: "original" };
const recipient = { channel: "fixture", conversationId: "helper-room", recipientId: "helper" };
const assistance = { ...recipient, text: "Verify the release", replyTo: "not-in-this-room",
  nextStep: "Use the reply to verify the release", checkAt: date(30) };

function incoming(messageId: string, text: string, conversationId = source.conversationId, replyTo?: string): InboundMessage {
  return { channel: source.channel, messageId, conversationId, senderId: conversationId === recipient.conversationId
    ? recipient.recipientId : "requester", occurredAt: Date.now(), kind: "message", revision: "1", text, replyTo };
}

const decision = (output: unknown) => ({ sessionId: "test-router", text: "", output, durationMs: 1 });

test("Router asks before Work, records only confirmed assistance and associates the reply after restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-assistance-"));
  const sends: SendIntent[] = [];
  let verified = false;
  let assistanceReplyEvidence: string[] = [];
  const adapter: ChannelAdapter = {
    id: "fixture",
    async send(intent) {
      sends.push(intent);
      const { id, channel, conversationId } = intent;
      return intent.text === "Known failure" ? { id, channel, conversationId, state: "failed" }
        : { id, channel, conversationId, state: "pending", providerId: "pending-1" };
    },
    async status(receipt) {
      return verified ? { ...receipt, state: "sent", messageId: "confirmed-request" } : receipt;
    }
  };
  const run: ApplicationOptions["run"] = async ({ role }, turn) => {
    assert.equal(role, "router");
    if (turn.message === "Ask the person") return decision({ action: "assist", taskId: "original-task", assistance });
    if (turn.message === "Ask on the failed task") return decision({ action: "assist", taskId: "failed-task",
      assistance: { ...assistance, text: "Known failure" } });
    if (turn.message === "Helper answer") assistanceReplyEvidence = turn.evidence ?? [];
    return decision({ action: "ignore" });
  };
  function open() {
    const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
    const store = new ChannelStore(join(dir, "channels.sqlite"));
    const channels = new ChannelGateway({ store, adapters: [adapter] });
    const app = new CCApplication({ dataDir: dir, workspace: dir, channels, ledger, run });
    return { app, ledger, channels, close: () => { store.close(); ledger.close(); } };
  }
  let service = open();
  t.after(async () => { service.close(); await rm(dir, { recursive: true, force: true }); });
  service.ledger.createTask({ id: "original-task", title: "Original release", source });
  service.ledger.createTask({ id: "failed-task", title: "Another task", source });
  service.channels.receive(incoming("known-quote", "Ask the person"));
  service.channels.receive(incoming("failure-quote", "Ask on the failed task"));
  await service.app.poll();
  assert.equal(sends.length, 2);
  assert.equal(sends[0].conversationId, "helper-room");
  assert.deepEqual(sends[0].mentions, ["helper"]);
  assert.equal(sends[0].replyTo, undefined);
  assert.equal(service.ledger.task("original-task")?.work, undefined);
  assert.equal(service.ledger.task("original-task")?.followUp, undefined);
  assert.equal(service.ledger.receipt(sends[1].id)?.outcome, "failed");
  assert.equal(service.ledger.task("failed-task")?.followUp, undefined);
  assert.equal(service.ledger.task("failed-task")?.interruption?.reason, "assistance-failed");
  await service.app.reconcileAssistance();
  assert.equal(service.ledger.task("original-task")?.followUp, undefined);
  service.close();

  verified = true;
  service = open();
  await service.app.reconcileAssistance();
  assert.equal(sends.length, 2);
  assert.deepEqual(service.ledger.task("original-task")?.followUp?.plan, { kind: "person", receiptId: sends[0].id,
    assignee: "helper", nextStep: assistance.nextStep, checkAt: assistance.checkAt });
  assert.equal(service.ledger.task("original-task")?.phase, "queued");
  assert.equal(service.ledger.task("failed-task")?.followUp, undefined);
  assert.deepEqual(service.ledger.tasksForMessage({ ...source, messageId: "confirmed-request" }), []);
  service.channels.receive(incoming("answer", "Helper answer", "helper-room", "confirmed-request"));
  await service.app.poll();
  assert.ok(assistanceReplyEvidence.some(line => line.includes('"id":"original-task"')));
  assert.ok(assistanceReplyEvidence.every(line => !line.includes('"id":"failed-task"')));
  await service.app.reconcileAssistance();
  assert.equal(service.ledger.events("original-task").filter(event => event.kind === "follow-up").length, 1);
});

test("patrol hands Router the due predecessor facts and resumes the original Work", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-follow-up-"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const channels = new ChannelGateway({ store, adapters: [] });
  t.after(async () => { store.close(); ledger.close(); await rm(dir, { recursive: true, force: true }); });
  ledger.createTask({ id: "prereq", title: "Approve release" });
  ledger.createTask({ id: "dependent", title: "Verify release" });
  ledger.createTask({ id: "timed", title: "Record on schedule" });
  ledger.record("dependent", { kind: "link-session", role: "work", sessionId: "original-work" });
  const plan = { kind: "prerequisite", taskId: "prereq", assignee: "router",
    nextStep: "Verify against the prerequisite outcome", checkAt: date(4) } as const;
  ledger.record("dependent", { kind: "follow-up", plan, at: date(0) });
  ledger.record("timed", { kind: "follow-up", plan: { kind: "time", assignee: "router",
    nextStep: "Check the scheduled delivery", checkAt: date(6) }, at: date(0) });
  let resumed: string | undefined;
  let observed = 0;
  const app = new CCApplication({ dataDir: dir, workspace: dir, channels, ledger, run: async ({ role, resume }, turn) => {
    if (role === "work") {
      resumed = resume;
      return { sessionId: "original-work", text: "Verified result", durationMs: 1 };
    }
    if (role === "review") return { ...decision({ accepted: true, reason: "Verified" }), sessionId: "review" };
    if (!turn.objective.startsWith("Consider this due item")) return decision({ action: "close" });
    const notice = JSON.parse(turn.message);
    observed++;
    if (notice.taskId === "timed") return decision({ action: "ignore" });
    const predecessor = JSON.parse(turn.evidence!.find(line => line.startsWith("Prerequisite: "))!.slice(14));
    assert.equal(predecessor.id, "prereq");
    if (notice.trigger === "time") {
      assert.equal(predecessor.status, "queued");
      return decision({ action: "follow_up", followUp: { ...plan, checkAt: date(20) } });
    }
    assert.equal(predecessor.status, "closed");
    assert.equal(predecessor.closure.reason, "Verified prerequisite");
    return decision({ action: "work", instruction: "Continue from the confirmed prerequisite" });
  } });
  assert.equal((await app.patrol(date(4)))?.taskId, "dependent");
  assert.deepEqual(ledger.task("dependent")?.followUp?.plan, { ...plan, checkAt: date(20) });
  assert.equal(await app.patrol(date(5)), undefined);
  ledger.record("prereq", { kind: "close", reason: "Verified prerequisite", at: date(7) });
  assert.equal((await app.patrol(date(8)))?.taskId, "timed");
  assert.equal((await app.patrol(date(8)))?.taskId, "dependent");
  await app.waitForWork();
  assert.equal(resumed, "original-work");
  assert.equal(ledger.task("dependent")?.phase, "closed");
  assert.equal(await app.patrol(date(22)), undefined);
  assert.equal(observed, 3);
});
