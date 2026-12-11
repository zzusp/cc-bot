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
const recipientRef = { ...source, messageId: "known-helper" };
const crossRef = { ...recipientRef, conversationId: "helper-room", messageId: "helper-in-linked-room" };
const unrelatedRef = { ...recipientRef, conversationId: "unrelated-room", messageId: "unrelated-person" };
const ownRef = { ...recipientRef, messageId: "bot-echo" };
const assistance = { recipientRef, text: "Verify the release", replyTo: "not-in-this-room",
  nextStep: "Use the reply to verify the release", checkAt: date(30) };

function incoming(messageId: string, text: string, conversationId = source.conversationId, replyTo?: string): InboundMessage {
  return { channel: source.channel, messageId, conversationId, senderId: "requester",
    occurredAt: Date.now(), kind: "message", revision: "1", text, replyTo };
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
    if (turn.message === "Ask the person") {
      assert.ok(turn.evidence?.some(line => line === "Observed channel person: " + JSON.stringify({ senderId: "helper", recipientRef })));
      return decision({ action: "assist", title: "Original release", assistance });
    }
    if (turn.message === "Ask on the failed task") {
      assert.ok(turn.evidence?.some(line => line.includes(crossRef.messageId)));
      return decision({ action: "assist", taskId: "failed-task",
        assistance: { ...assistance, recipientRef: crossRef, text: "Known failure" } });
    }
    if (turn.message === "Try an invented reference") return decision({ action: "assist", title: "Invented recipient",
      assistance: { ...assistance, recipientRef: { ...recipientRef, messageId: "does-not-exist" } } });
    if (turn.message === "Try an unrelated person") return decision({ action: "assist", title: "Unrelated recipient",
      assistance: { ...assistance, recipientRef: unrelatedRef } });
    if (turn.message === "Try a bot echo") return decision({ action: "assist", title: "Bot echo recipient",
      assistance: { ...assistance, recipientRef: ownRef } });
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
  for (const ref of [recipientRef, crossRef, unrelatedRef]) {
    service.channels.receive({ ...incoming(ref.messageId, "Earlier human message", ref.conversationId), senderId: "helper" });
    await service.app.poll();
  }
  service.channels.receive({ ...incoming(ownRef.messageId, "Bot message"), senderId: "bot", own: true });
  service.ledger.createTask({ id: "failed-task", title: "Another task", source });
  service.ledger.record("failed-task", { kind: "add-source", source: crossRef });
  service.channels.receive(incoming("known-quote", "Ask the person", source.conversationId, recipientRef.messageId));
  service.channels.receive(incoming("failure-quote", "Ask on the failed task"));
  service.channels.receive(incoming("invented-quote", "Try an invented reference"));
  service.channels.receive(incoming("unrelated-quote", "Try an unrelated person"));
  service.channels.receive(incoming("echo-quote", "Try a bot echo"));
  await service.app.poll();
  const task = service.ledger.tasks().find(task => task.title === "Original release")!;
  assert.equal(task.source?.messageId, "known-quote");
  assert.equal(sends.length, 2);
  assert.equal(sends[0].conversationId, source.conversationId);
  assert.deepEqual(sends[0].mentions, ["helper"]);
  assert.equal(sends[0].replyTo, undefined);
  assert.equal(sends[1].conversationId, crossRef.conversationId);
  assert.deepEqual(sends[1].mentions, ["helper"]);
  for (const title of ["Invented recipient", "Unrelated recipient", "Bot echo recipient"]) {
    const rejected = service.ledger.tasks().find(task => task.title === title)!;
    assert.equal(rejected.followUp, undefined);
    assert.equal(rejected.interruption?.reason, "assistance-failed");
  }
  assert.equal(task.work, undefined);
  assert.equal(task.followUp, undefined);
  assert.equal(service.ledger.receipt(sends[1].id)?.outcome, "failed");
  assert.equal(service.ledger.task("failed-task")?.followUp, undefined);
  assert.equal(service.ledger.task("failed-task")?.interruption?.reason, "assistance-failed");
  await service.app.reconcileAssistance();
  assert.equal(service.ledger.task(task.id)?.followUp, undefined);
  service.close();

  verified = true;
  service = open();
  await service.app.reconcileAssistance();
  assert.equal(sends.length, 2);
  assert.deepEqual(service.ledger.task(task.id)?.followUp?.plan, { kind: "person", receiptId: sends[0].id,
    assignee: "helper", nextStep: assistance.nextStep, checkAt: assistance.checkAt });
  assert.equal(service.ledger.task(task.id)?.phase, "queued");
  assert.equal(service.ledger.task("failed-task")?.followUp, undefined);
  assert.deepEqual(service.ledger.tasksForMessage({ ...crossRef, messageId: "confirmed-request" }), []);
  assert.deepEqual(service.ledger.tasksForMessage({ ...recipientRef, messageId: "confirmed-request" }).map(task => task.id), [task.id]);
  service.channels.receive({ ...incoming("answer", "Helper answer", source.conversationId, "confirmed-request"), senderId: "helper" });
  await service.app.poll();
  assert.equal(JSON.parse(assistanceReplyEvidence[0]).id, task.id);
  await service.app.reconcileAssistance();
  assert.equal(service.ledger.events(task.id).filter(event => event.kind === "follow-up").length, 1);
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
