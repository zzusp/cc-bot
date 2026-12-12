import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskLedger } from "../src/ledger/index.ts";
import type { SourceRef } from "../src/ledger/index.ts";

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();
const source: SourceRef = { channel: "demo", conversationId: "room", messageId: "question" };

test("work, review and real delivery are separate durable facts", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-bot-ledger-"));
  const path = join(dir, "tasks.sqlite");
  let db = new TaskLedger(path);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  db.createTask({ id: "t", title: "Find the cause", source, at: at(0) });
  db.createTask({ id: "elsewhere", title: "Do something else", source: { ...source, messageId: "other" } });
  db.record("t", { kind: "link-session", role: "router", sessionId: "router" });
  db.record("t", { kind: "link-session", role: "work", sessionId: "work", at: at(1) });
  db.record("t", { kind: "start", at: at(1) });
  assert.equal(db.task("t")?.phase, "running");

  db.record("t", { kind: "work-complete", id: "attempt1", sessionId: "work", result: "draft", at: at(2) });
  db.record("t", { kind: "review", sessionId: "review1", accepted: false, reason: "missing evidence", at: at(3) });
  assert.equal(db.task("t")?.phase, "completed");
  assert.equal(db.task("t")?.review?.accepted, false);

  db.record("t", { kind: "resume", at: at(4) });
  assert.equal(db.task("t")?.sessions.work, "work");
  db.record("t", { kind: "work-complete", id: "attempt2", sessionId: "work", result: "confirmed cause", at: at(5) });
  db.record("t", { kind: "link-session", role: "review", sessionId: "review2" });
  assert.throws(() => db.record("t", { kind: "review", sessionId: "review2", workEventId: "attempt1", accepted: true }), /no matching/);
  db.record("t", { kind: "review", sessionId: "review2", workEventId: "attempt2", accepted: true, at: at(6) });
  assert.equal(db.task("t")?.phase, "completed");

  db.recordReceipt({ id: "send", taskId: "t", source, outcome: "unknown", final: true, workEventId: "attempt2", at: at(7) });
  db.recordReceipt({ id: "late", taskId: "t", source, outcome: "unknown", final: true, workEventId: "attempt2", at: at(7) });
  assert.throws(() => db.record("t", { kind: "delivered", receiptId: "send" }), /No confirmed/);
  assert.throws(() => db.recordReceipt({ id: "send", taskId: "t", source, outcome: "sent" }), /message ID/);
  db.recordReceipt({ id: "wrong-room", taskId: "t", source: { ...source, conversationId: "another" },
    outcome: "sent", messageId: "reply", at: at(8) });
  assert.throws(() => db.record("t", { kind: "delivered", receiptId: "wrong-room" }), /No confirmed/);
  const receipt = db.recordReceipt({ id: "send", taskId: "t", source, outcome: "sent",
    messageId: "reply", at: at(8) });
  assert.deepEqual(db.recentReceiptsInScope("t", source).map(({ id, outcome }) => [id, outcome]),
    [["send", "sent"], ["late", "unknown"]]);

  assert.equal(db.task("t")?.phase, "completed");
  assert.throws(() => db.record("elsewhere", { kind: "delivered", receiptId: receipt.id }), /No confirmed/);
  db.record("t", { kind: "delivered", id: "deliver", receiptId: receipt.id, at: at(9) });
  const events = db.events("t").length;
  db.close();

  db = new TaskLedger(path);
  assert.deepEqual(db.recordReceipt({ id: "send", taskId: "t", source, outcome: "unknown" }), receipt);
  db.record("t", { kind: "delivered", id: "deliver", receiptId: receipt.id });
  assert.equal(db.events("t").length, events);
  assert.equal(db.task("t")?.phase, "delivered");
  assert.equal(db.task("t")?.delivery?.receiptId, "send");
  assert.equal(db.tasksForMessage(source)[0]?.id, "t");
  assert.equal(db.tasksForMessage({ ...source, messageId: "reply" })[0]?.id, "t");
  db.record("t", { kind: "resume", at: at(10) });
  db.record("t", { kind: "work-complete", sessionId: "work", result: "new work", at: at(11) });
  assert.throws(() => db.record("t", { kind: "delivered", receiptId: "send" }), /earlier work result/);
  db.recordReceipt({ id: "late", taskId: "t", source, outcome: "sent", messageId: "late-reply", at: at(11) });
  assert.throws(() => db.record("t", { kind: "delivered", receiptId: "late" }), /earlier work result/);
  const firstSeenLate = db.recordReceipt({ id: "returned-only-after-new-work", taskId: "t",
    source, outcome: "sent", final: true, workEventId: "attempt2", messageId: "older-send", at: at(12) });
  assert.equal(firstSeenLate.workEventId, "attempt2");
  assert.throws(() => db.record("t", { kind: "delivered", receiptId: firstSeenLate.id }), /earlier work result/);
  const progress = db.recordReceipt({ id: "progress-reply", taskId: "t", source, outcome: "sent",
    messageId: "progress-message", at: at(12) });
  assert.equal(progress.workEventId, undefined);
  assert.throws(() => db.record("t", { kind: "delivered", receiptId: progress.id }), /No confirmed delivery/);
  assert.equal(db.task("t")?.phase, "completed");
  db.record("t", { kind: "cancel", reason: "request withdrawn", at: at(12) });
  assert.equal(db.task("t")?.closure?.cancelled, true);
});

test("only the three real follow-ups wake Router, one oldest unacknowledged notice at a time", t => {
  const db = new TaskLedger(":memory:");
  t.after(() => db.close());
  for (const id of ["person", "time", "dependent", "prerequisite"]) {
    db.createTask({ id, title: id, source, at: at(0) });
  }
  const person = { kind: "person", receiptId: "ask", nextStep: "check reply", assignee: "recipient", checkAt: at(4) } as const;
  db.recordReceipt({ id: "ask", taskId: "person", source, recipientId: "recipient",
    purpose: "assistance", outcome: "failed", at: at(1) });
  assert.throws(() => db.record("person", { kind: "follow-up", plan: person }), /No confirmed/);
  db.recordReceipt({ id: "ask", taskId: "person", source, recipientId: "recipient",
    purpose: "assistance", outcome: "sent", messageId: "ask-message", at: at(2) });
  assert.throws(() => db.record("person", { kind: "follow-up", plan: { ...person, assignee: "someone else" } }), /different recipient/);
  db.record("person", { kind: "follow-up", id: "wait-person", plan: person, at: at(2) });
  const time = { kind: "time", nextStep: "verify event", assignee: "router", checkAt: at(5) } as const;
  db.record("time", { kind: "follow-up", id: "wait-time", plan: time, at: at(2) });
  db.record("dependent", { kind: "follow-up", id: "wait-dependency",
    plan: { kind: "prerequisite", taskId: "prerequisite", nextStep: "confirm upstream result", assignee: "router", checkAt: at(10) },
    at: at(2) });
  assert.equal(db.nextDue(at(2)), undefined);

  db.record("prerequisite", { kind: "close", id: "upstream", reason: "await Router decision", at: at(3) });
  const upstream = db.nextDue(at(6))!;
  assert.equal(upstream.id, "follow-up:wait-dependency:upstream");
  assert.deepEqual(upstream.kind === "follow-up" && upstream.trigger, "prerequisite");
  db.acknowledgeDue(upstream, at(6));
  assert.equal(db.task("dependent")?.phase, "queued");
  assert.ok(db.task("dependent")?.followUp);

  // An unrelated update to the predecessor does not re-notify the dependency.
  db.record("prerequisite", { kind: "add-source", source: { ...source, messageId: "extra" }, at: at(6) });
  const p = db.nextDue(at(7))!;
  assert.equal(p.id, "follow-up:wait-person");
  db.acknowledgeDue(p);
  const timeNotice = db.nextDue(at(7))!;
  assert.equal(timeNotice.id, "follow-up:wait-time");
  db.acknowledgeDue(timeNotice);
  db.record("time", { kind: "follow-up", id: "same-plan", plan: time, at: at(7) });
  assert.equal(db.nextDue(at(11)), undefined);
  assert.equal(db.task("person")?.work, undefined);
});

test("quota and outages pause wakeups but not recording; resolution is not an automatic retry", t => {
  const db = new TaskLedger(":memory:");
  t.after(() => db.close());
  db.createTask({ id: "refused", title: "Task A", source, at: at(0) });
  db.createTask({ id: "continue", title: "Task B", source, at: at(0) });
  db.setModelAvailability("quota", at(1));
  assert.equal(db.modelAvailability(), "quota");
  db.record("refused", { kind: "start", at: at(1) });
  db.record("refused", { kind: "work-complete", sessionId: "w-a", result: "partial evidence", at: at(2) });
  db.record("refused", { kind: "interrupted", id: "pol", sessionId: "w-a", reason: "refused", at: at(3) });
  db.record("continue", { kind: "start", at: at(2) });
  db.record("continue", { kind: "interrupted", id: "lost", sessionId: "w-b", reason: "disconnected", at: at(4) });
  db.recordReceipt({ id: "pending", taskId: "continue", source, outcome: "unknown", at: at(5) });
  assert.equal(db.nextDue(at(6)), undefined);
  assert.equal(db.receipt("pending")?.outcome, "unknown");

  db.setModelAvailability("unavailable", at(6));
  assert.equal(db.nextDue(at(7)), undefined);
  db.setModelAvailability("available", at(8));
  const refused = db.nextDue(at(9))!;
  assert.equal(refused.kind === "interruption" && refused.reason, "refused");
  db.acknowledgeDue(refused, at(9));
  assert.equal(db.task("refused")?.work?.result, "partial evidence");
  assert.equal(db.task("refused")?.interruption?.reason, "refused");
  const disconnected = db.nextDue(at(9))!;
  assert.equal(disconnected.kind === "interruption" && disconnected.reason, "disconnected");
  db.acknowledgeDue(disconnected, at(9));
  db.record("continue", { kind: "resume", at: at(10) });
  assert.equal(db.task("continue")?.phase, "queued");
  assert.equal(db.task("continue")?.sessions.work, "w-b");
  assert.equal(db.nextDue(at(12)), undefined);
});

test("a business schedule can be edited and stopped, and one revision wakes once after restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-bot-schedule-"));
  const path = join(dir, "state.sqlite");
  let db = new TaskLedger(path);
  t.after(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const plan = { id: "remind", instruction: "review delivery", checkAt: at(4) };
  const first = db.saveSchedule(plan, at(1));
  const changed = db.saveSchedule({ ...plan, checkAt: at(5) }, at(2));
  assert.notEqual(first.revision, changed.revision);
  assert.equal(db.nextDue(at(4)), undefined);
  db.saveSchedule({ ...plan, checkAt: at(5), enabled: false }, at(3));
  const editedWhileStopped = db.saveSchedule({ ...plan, checkAt: at(6) }, at(4));
  assert.equal(editedWhileStopped.enabled, false);
  assert.equal(db.nextDue(at(6)), undefined);
  db.saveSchedule({ ...plan, checkAt: at(5), enabled: true }, at(4));
  const notice = db.nextDue(at(6))!;
  assert.equal(notice.kind, "schedule");
  db.acknowledgeDue(notice, at(6));
  db.close();

  db = new TaskLedger(path);
  assert.equal(db.nextDue(at(12)), undefined);
  assert.equal(db.schedules()[0].acknowledgedAt, at(6));
  const duplicate = db.saveSchedule({ ...plan, checkAt: at(5), enabled: true }, at(8));
  assert.equal(duplicate.acknowledgedAt, at(6));
  assert.equal(db.nextDue(at(12)), undefined);
});

test("delivery requires approval; a current final failure becomes a Router interruption, not a send", t => {
  const db = new TaskLedger(":memory:");
  t.after(() => db.close());
  for (const taskId of ["unreviewed", "returned", "approved", "reopened", "closed"]) {
    db.createTask({ id: taskId, title: taskId, source, at: at(0) });
    const workEventId = taskId + "-work";
    db.record(taskId, { kind: "work-complete", id: workEventId, sessionId: taskId, result: taskId, at: at(1) });
    if (taskId !== "unreviewed") db.record(taskId, {
      kind: "review", sessionId: taskId + "-review", workEventId, accepted: taskId !== "returned", at: at(2)
    });
    db.recordReceipt({ id: taskId + "-final", taskId, source, final: true, workEventId, outcome: "unknown", at: at(3) });
  }
  db.record("reopened", { kind: "resume", at: at(4) });
  db.record("reopened", { kind: "work-complete", id: "new-work", sessionId: "reopened", result: "new result", at: at(4) });
  db.record("closed", { kind: "close", reason: "withdrawn", at: at(4) });

  for (const taskId of ["unreviewed", "returned"]) {
    const id = taskId + "-final";
    db.recordReceipt({ id, taskId, source, outcome: "sent", messageId: id, at: at(5) });
    assert.equal(db.receipt(id)?.outcome, "sent");
  }
  assert.deepEqual(db.pendingDeliveries().map(r => r.taskId).sort(), ["approved", "closed", "reopened"]);
  for (const taskId of ["unreviewed", "returned"]) {
    assert.throws(() => db.record(taskId, { kind: "delivered", receiptId: taskId + "-final" }), /approved review/);
    assert.equal(db.task(taskId)?.phase, "completed");
  }

  for (const taskId of ["approved", "reopened", "closed"])
    db.recordReceipt({ id: taskId + "-final", taskId, source, outcome: "failed", at: at(6) });
  db.recordReceipt({ id: "progress", taskId: "approved", source, outcome: "failed", at: at(6) });
  assert.equal(db.task("reopened")?.interruption, undefined);
  assert.equal(db.task("closed")?.interruption, undefined);
  assert.equal(db.task("approved")?.phase, "completed");
  assert.equal(db.task("approved")?.review?.accepted, true);
  const due = db.nextDue(at(7))!;
  assert.equal(due.kind === "interruption" && due.reason, "delivery-failed");
  assert.equal(due.taskId, "approved");
  db.recordReceipt({ id: "approved-final", taskId: "approved", source, outcome: "failed", at: at(7) });
  assert.equal(db.events("approved").filter(x => x.kind === "interrupted").length, 1);

  db.recordReceipt({ id: "approved-final", taskId: "approved", source, outcome: "sent", messageId: "provider-confirmed", at: at(8) });
  assert.deepEqual(db.pendingDeliveries().map(r => r.taskId), ["approved"]);
  db.record("approved", { kind: "delivered", receiptId: "approved-final", at: at(8) });
  assert.equal(db.task("approved")?.phase, "delivered");
  assert.equal(db.task("approved")?.interruption, undefined);
  assert.equal(db.nextDue(at(8)), undefined);
});