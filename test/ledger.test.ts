import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { TaskLedger } from "../src/ledger/index.ts";
import type { SourceRef } from "../src/ledger/index.ts";

const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes)).toISOString();
const source: SourceRef = { channel: "demo", conversationId: "room", messageId: "question" };

test("closed task preserves state when adding facts, and requires resume before execution", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-bot-ledger-resume-"));
  const db = new TaskLedger(join(dir, "tasks.sqlite"));
  t.after(async () => { db.close(); await rm(dir, { recursive: true, force: true }); });
  db.createTask({ id: "closed", title: "Closed task", source });
  db.record("closed", { kind: "close", reason: "done" });
  db.record("closed", { kind: "add-source", source: { ...source, messageId: "new" } });
  db.record("closed", { kind: "link-session", role: "work", sessionId: "late" });
  assert.equal(db.task("closed")?.phase, "closed");
  assert.throws(() => db.record("closed", { kind: "start" }), /Resume/);
  db.record("closed", { kind: "resume" });
  assert.equal(db.task("closed")?.phase, "queued");
  db.record("closed", { kind: "add-source", source: { ...source, messageId: "new" } });
  db.record("closed", { kind: "link-session", role: "work", sessionId: "late" });
});

test("round-close ends only the current settlement round", t => {
  const db = new TaskLedger(":memory:");
  t.after(() => db.close());
  db.createTask({ id: "parent", title: "Original business task", source });
  db.record("parent", { kind: "start", roundId: "round-1" });
  db.record("parent", { kind: "settlement", value: {
    roundId: "round-1", inputSeq: 0, attempts: 0, state: "open",
    decision: { kind: "quiet_close", scope: "round", reason: "Confirmation round ended." }
  }});
  db.record("parent", { kind: "round-close", roundId: "round-1", reason: "Confirmation round ended." });
  const task = db.task("parent")!;
  assert.equal(task.phase, "running");
  assert.equal(task.settlement, undefined);
  assert.equal(task.closure, undefined);
});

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
  assert.equal(db.task("t")?.phase, "running");
  assert.equal(db.task("t")?.review?.accepted, false);

  db.record("t", { kind: "resume", at: at(4) });
  assert.equal(db.task("t")?.sessions.work, "work");
  db.record("t", { kind: "work-complete", id: "attempt2", sessionId: "work", result: "confirmed cause", at: at(5) });
  db.record("t", { kind: "link-session", role: "review", sessionId: "review2" });
  assert.throws(() => db.record("t", { kind: "review", sessionId: "review2", workEventId: "attempt1", accepted: true }), /no matching/);
  db.record("t", { kind: "review", sessionId: "review2", workEventId: "attempt2", accepted: true, finalApproved: true, at: at(6) });
  assert.equal(db.task("t")?.phase, "running");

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

  assert.equal(db.task("t")?.phase, "running");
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
  assert.equal(db.task("t")?.phase, "running");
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
    purpose: "assistance", outcome: "sent", messageId: "ask-message", at: at(2),
    assistance: {channel:source.channel,conversationId:source.conversationId,nextStep:person.nextStep,checkAt:person.checkAt} });
  db.record("person", { kind: "follow-up", plan: { ...person, assignee: "someone else" } });
  assert.equal(db.task("person")?.followUp?.plan.assignee, "someone else");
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

test("a real final channel receipt settles delivery without an independent review gate", t => {
  const db = new TaskLedger(":memory:");
  t.after(() => db.close());
  for (const taskId of ["unreviewed", "returned", "approved", "reopened", "closed"]) {
    db.createTask({ id: taskId, title: taskId, source, at: at(0) });
    const workEventId = taskId + "-work";
    db.record(taskId, { kind: "work-complete", id: workEventId, sessionId: taskId, result: taskId, at: at(1) });
    if (taskId !== "unreviewed") db.record(taskId, {
      kind: "review", sessionId: taskId + "-review", workEventId, accepted: taskId !== "returned", finalApproved: taskId !== "returned", at: at(2)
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
  assert.deepEqual(db.pendingDeliveries().map(r => r.taskId).sort(), ["approved", "closed", "reopened", "returned", "unreviewed"]);
  for (const taskId of ["unreviewed", "returned"]) {
    db.record(taskId, { kind: "delivered", receiptId: taskId + "-final" });
    assert.equal(db.task(taskId)?.phase, "delivered");
  }

  for (const taskId of ["approved", "reopened", "closed"])
    db.recordReceipt({ id: taskId + "-final", taskId, source, outcome: "failed", at: at(6) });
  db.recordReceipt({ id: "progress", taskId: "approved", source, outcome: "failed", at: at(6) });
  assert.equal(db.task("reopened")?.interruption, undefined);
  assert.equal(db.task("closed")?.interruption, undefined);
  assert.equal(db.task("approved")?.phase, "running");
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
test("minute audit retains an unconfirmed assistance receipt and clears only after a valid confirmation", t => {
  const db=new TaskLedger(":memory:");
  t.after(()=>db.close());
  db.createTask({id:"assistance",title:"Check assistance",source,at:at(0)});
  const request={id:"pending-help",taskId:"assistance",source,purpose:"assistance",recipientId:"known-contact",
    assistance:{channel:source.channel,conversationId:source.conversationId,nextStep:"Read response",checkAt:at(10),requestedAt:at(1)},at:at(1)} as const;
  db.recordReceipt({...request,outcome:"unknown"});
  assert.equal(db.auditAssistance(new Date(Date.parse(at(2))-1).toISOString()),0);
  db.setModelAvailability("quota",at(2));
  assert.equal(db.auditAssistance(at(2)),1);
  assert.equal(db.receipt(request.id)?.outcome,"unknown");
  assert.equal(db.task("assistance")?.followUp,undefined);
  assert.equal(db.task("assistance")?.interruption?.reason,"assistance-unconfirmed");
  assert.equal(db.nextDue(at(2)),undefined);
  db.setModelAvailability("available",at(3));
  assert.equal(db.nextDue(at(3))?.id,"interruption:assistance-audit:pending-help");
  assert.equal(db.auditAssistance(at(3)),0);
  db.recordReceipt({...request,outcome:"sent",messageId:"channel-help",at:at(4)});
  assert.equal(db.task("assistance")?.interruption,undefined);
  assert.equal(db.task("assistance")?.followUp?.plan.checkAt,at(10));
  assert.equal(db.nextDue(at(4)),undefined);
});

test("a delivered assistance message without a valid deadline is still a ledger breakpoint", t => {
  const db=new TaskLedger(":memory:");
  t.after(()=>db.close());
  db.createTask({id:"no-deadline",title:"Check assistance",source,at:at(0)});
  db.recordReceipt({id:"missing-date",taskId:"no-deadline",source,purpose:"assistance",recipientId:"known-contact",
    outcome:"sent",messageId:"channel-help",assistance:{channel:source.channel,conversationId:source.conversationId,nextStep:"Read response",checkAt:""},at:at(1)});
  assert.throws(()=>db.record("no-deadline",{kind:"follow-up",plan:{kind:"person",assignee:"known-contact",receiptId:"missing-date",nextStep:"Wait",checkAt:at(10)}}),/recorded deadline/);
  assert.equal(db.auditAssistance(at(2)),1);
  assert.equal(db.task("no-deadline")?.followUp,undefined);
  assert.match(db.task("no-deadline")?.interruption?.detail??"",/No valid assistance deadline/);
  assert.doesNotMatch(db.task("no-deadline")?.interruption?.detail??"",/No confirmed delivery/);
  assert.equal(db.auditAssistance(at(3)),0);
});


test("ordinary wake is consumed only by its durable start; stale waits cannot apply", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-durable-due-"));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const file = join(dir, "tasks.sqlite");
  const date = (minute: number) => new Date(Date.UTC(2026, 11, 14, 12, minute)).toISOString();
  const plan = {kind:"time",nextStep:"Continue with the new evidence",assignee:"lead",checkAt:date(2)} as const;
  let ledger = new TaskLedger(file);
  ledger.createTask({id:"original",title:"Original task"});
  ledger.record("original", {id:"wait-1",kind:"follow-up",plan,at:date(0)});
  const first = ledger.nextDue(date(3))!;
  assert.equal(first.kind, "follow-up");
  if (first.kind !== "follow-up") throw new Error("Expected the original follow-up");
  ledger.close(); // The Host had read the notice but had not started execution.
  ledger = new TaskLedger(file);
  try {
    assert.equal(ledger.nextDue(date(3))?.id, first.id);
    ledger.record("original", {id:"wait-2",kind:"follow-up",plan:{...plan,checkAt:date(4)},at:date(3)});
    assert.equal(ledger.startDueWork(first), undefined);
    assert.equal(ledger.applyDueTaskDecision(first, {kind:"close",reason:"Stale decision"}), false);
    const next = ledger.nextDue(date(5))!;
    if (next.kind !== "follow-up") throw new Error("Expected the replacement follow-up");
    assert.equal(ledger.applyDueTaskDecision(next, {kind:"follow-up",plan}, date(5)), false);
    assert.equal(ledger.nextDue(date(5))?.id, next.id);
    assert.equal(ledger.startDueWork(next)?.followUp?.eventId, "wait-2");
    assert.equal(ledger.startDueWork(next), undefined);
    assert.equal(ledger.events("original").filter(event => event.kind === "start").length, 1);
    assert.equal(ledger.nextDue(date(5)), undefined);
  } finally { ledger.close(); }
});

test("old estimates cannot fire after reopening a closed task, including retained snapshots", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-stale-estimate-"));
  const path=join(dir,"ledger.sqlite");
  const ledger=new TaskLedger(path);
  t.after(async()=>{ledger.close();await rm(dir,{recursive:true,force:true});});
  const task=ledger.createTask({id:"same",title:"Check a fixture",source,at:at(0)});
  ledger.record(task.id,{kind:"link-session",role:"work",sessionId:"same-lead",at:at(0)});
  ledger.record(task.id,{kind:"estimate",expectedAt:at(2),at:at(0)});
  ledger.recordReceipt({id:"original:ack",taskId:task.id,source,promisedAt:at(2),outcome:"sent",messageId:"original-promise",at:at(0)});
  const original=ledger.nextEstimateDue(at(2))!;
  assert.ok(original);
  ledger.record(task.id,{kind:"close",reason:"Waiting for new direction",at:at(3)});
  ledger.record(task.id,{kind:"resume",at:at(4)});
  assert.equal(ledger.task(task.id)?.expectedAt,undefined);
  assert.equal(ledger.currentEstimate(original),undefined);
  assert.equal(ledger.task(task.id)?.sessions.work,"same-lead");
  // Model the prior release retaining expectedAt on a reopened persisted row.
  const keepObsoleteField=()=>{const d=new DatabaseSync(path);try{d.prepare("update tasks set body=json_set(body,'$.expectedAt',?) where id=?").run(at(2),task.id);}finally{d.close();}};
  keepObsoleteField();
  assert.equal(ledger.nextEstimateDue(at(5)),undefined);
  const assistance={id:"help",taskId:task.id,source,purpose:"assistance" as const,recipientId:"helper",
    assistance:{channel:source.channel,conversationId:source.conversationId,nextStep:"Check the reply",requestedAt:at(5),checkAt:at(12)}};
  ledger.recordReceipt({...assistance,outcome:"unknown",at:at(5)});
  assert.equal(ledger.task(task.id)?.followUp,undefined);
  ledger.recordReceipt({...assistance,outcome:"sent",messageId:"help-sent",at:at(6)});
  assert.equal(ledger.task(task.id)?.expectedAt,at(2));
  keepObsoleteField();
  assert.equal(ledger.nextEstimateDue(at(12)),undefined);
  assert.equal(ledger.nextDue(at(12))?.kind,"follow-up");
  ledger.record(task.id,{kind:"estimate",expectedAt:at(16),at:at(13)});
  ledger.recordReceipt({id:"new:ack",taskId:task.id,source,promisedAt:at(16),outcome:"sent",messageId:"new-promise",at:at(13)});
  assert.equal(ledger.nextEstimateDue(at(16))?.promiseReceiptId,"new:ack","only a new explicit promise supersedes the wait");
});

test("legacy review-pending rows remain active and preserve the exact result", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-lead-state-")), path = join(dir, "tasks.sqlite");
  let ledger = new TaskLedger(path);
  t.after(async () => { ledger.close(); await rm(dir, {recursive:true,force:true}); });
  ledger.createTask({id:"legacy", title:"Existing task"});
  ledger.record("legacy", {kind:"work-complete", id:"existing-result", sessionId:"original-lead", result:"Saved result"});
  ledger.close();
  const legacy = new DatabaseSync(path);
  legacy.prepare("UPDATE tasks SET body=json_remove(json_set(body, '$.phase', 'completed'), '$.candidateEventId') WHERE id=?").run("legacy");
  legacy.close();
  ledger = new TaskLedger(path);
  const current = ledger.task("legacy");
  assert.equal(current?.phase, "running");
  assert.equal(current?.candidateEventId, "existing-result");
  assert.equal(current?.sessions.work, "original-lead");
  ledger.record("legacy", {kind:"start"});
  assert.throws(() => ledger.record("legacy", {kind:"review", sessionId:"old-review", accepted:true, workEventId:"existing-result"}), /no matching work result/);
});

test("a historically suspended malformed interim plan is returned to Lead and cannot bind a missing prerequisite", t=>{
  const db=new TaskLedger(":memory:");
  t.after(()=>db.close());
  db.createTask({id:"t",title:"Verify signed result",source,at:at(0)});
  db.record("t",{kind:"start",at:at(1)});
  db.record("t",{kind:"work-complete",id:"w",sessionId:"lead",reviewOwner:"lead",result:"Pending permission",at:at(2)});
  db.record("t",{kind:"review",id:"r",sessionId:"review",accepted:true,finalApproved:false,workEventId:"w",requirements:"v1",at:at(3)});
  const plan={checkAt:at(10),nextStep:"Verify permission"};
  db.record("t",{kind:"review-disposition",reviewId:"r",workEventId:"w",requirements:"v1",decision:{
    action:"follow_up",followUp:plan as import("../src/ledger/index.ts").FollowUp},at:at(4)});
  db.record("t",{kind:"interrupted",reason:"review-decision-missing",detail:"Incomplete plan",at:at(5)});
  const notice=db.nextDue(at(6))!;
  assert.ok(notice.kind==="interruption");
  assert.equal(db.applyDueTaskDecision(notice,{kind:"follow-up",plan:{...plan,kind:"prerequisite",assignee:"Lead",taskId:undefined!}},at(6)),false);
  db.suspendDue(notice,"no-progress");
  db.suspendDue({id:notice.id+":repair-follow-up"},"no-progress");
  const repair=db.nextDue(at(7));
  assert.ok(repair?.kind==="interruption" && repair.id===notice.id);
  assert.equal(db.currentDueTask(notice)?.id,"t");
  const timer={...plan,kind:"time",assignee:"Lead",trigger:"automatic",condition:"Scheduled publication"} as const;
  assert.equal(db.receipt("w:round-outcome"),undefined);
  assert.equal(db.applyDueTaskDecision(repair,{kind:"follow-up",plan:{...timer,condition:""}},at(7)),false);
  assert.equal(db.applyDueTaskDecision(repair,{kind:"follow-up",plan:{...timer,condition:timer.nextStep}},at(7)),true,"text equality does not invalidate a Lead timer");
  assert.equal(db.task("t")?.interruption,undefined);
  assert.equal(db.task("t")?.sessions.work,"lead");
  assert.equal(db.nextDue(at(8)),undefined);
  assert.equal(db.nextDue(at(11))?.kind,"follow-up");
});

test("Goal Review can be recorded while recovering a review-decision-missing breakpoint", t=>{
  const db = new TaskLedger(":memory:");
  t.after(() => db.close());
  db.createTask({id:"missing-verdict", title:"Missing Goal Review verdict", source, at:at(0)});
  db.record("missing-verdict", {kind:"start", at:at(1)});
  db.record("missing-verdict", {kind:"link-session", role:"work", sessionId:"work-session", at:at(2)});
  db.record("missing-verdict", {kind:"link-session", role:"goal-review", sessionId:"review-session", at:at(2)});
  db.record("missing-verdict", {kind:"work-complete", id:"work-result", sessionId:"work-session", result:"Saved result", at:at(3)});
  db.record("missing-verdict", {kind:"interrupted", reason:"review-decision-missing", detail:"Goal Review returned no verdict", at:at(4)});
  const notice = db.nextDue(at(5));
  assert.ok(notice?.kind === "interruption");
  const judged = db.recordDueReview(notice as any, {
    kind:"review", role:"goal-review", sessionId:"review-session", workEventId:"work-result",
    completionOnly:true, accepted:true, finalApproved:true, reason:"Saved result is aligned with the goal.", at:at(6)
  } as any);
  assert.equal(judged?.goalReview?.accepted, true);
  assert.equal(judged?.interruption, undefined);
});

test("historical terminal proposal remains evidence while Lead can settle without Goal Review", t => {
  const db = new TaskLedger(":memory:");
  t.after(() => db.close());
  db.createTask({id:"proposal", title:"Proposal", source});
  db.record("proposal", {kind:"start", roundId:"round"});
  db.record("proposal", {kind:"link-session", role:"work", sessionId:"lead"});
  db.record("proposal", {kind:"work-complete", id:"round", sessionId:"lead", result:"Saved result"});
  const output={decision:{kind:"quiet_close", reason:"Await review."}};
  assert.equal(db.recordSettlementProposal("proposal", "round", 0, "terminal", output), true);
  assert.equal(db.task("proposal")?.settlement?.decision, undefined);
  assert.deepEqual(db.task("proposal")?.settlement?.proposal, {resultId:"terminal", output});
  assert.equal(db.leadResult("proposal", "round", 0, "terminal", output), true);
  assert.equal(db.task("proposal")?.settlement?.decision?.kind, "quiet_close");
});

test("a newer Lead proposal supersedes an old proposal with or without a review", t => {
  const db = new TaskLedger(":memory:");
  t.after(() => db.close());
  db.createTask({id:"lead-decision", title:"Lead decision", source});
  db.record("lead-decision", {kind:"start", roundId:"round"});
  db.record("lead-decision", {kind:"link-session", role:"work", sessionId:"lead"});
  db.record("lead-decision", {kind:"work-complete", id:"round", sessionId:"lead", result:"Saved result"});
  const first={decision:{kind:"quiet_close", reason:"Before review"}};
  const second={decision:{kind:"wait", reason:"Continue after review", waiting:true},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",condition:"new evidence",assignee:"Lead",nextStep:"check",checkAt:"2090-01-01T01:00:00+08:00"}}};
  assert.equal(db.recordSettlementProposal("lead-decision", "round", 0, "first", first), true);
  assert.equal(db.recordSettlementProposal("lead-decision", "round", 0, "second", second), true);
  db.record("lead-decision", {kind:"review", role:"goal-review", sessionId:"review", workEventId:"round", accepted:false, finalApproved:false, reason:"Missing evidence"});
  assert.deepEqual(db.task("lead-decision")?.settlement?.proposal, {resultId:"second", output:second});
  assert.equal(db.task("lead-decision")?.settlement?.decision, undefined);
});

test("收尾在重启、迟到决定和多条回件间只消费当前等待",async t=>{
  const root=await mkdtemp(join(tmpdir(),"lead-wait-"));
  const file=join(root,"tasks.sqlite");
  let db=new TaskLedger(file);
  t.after(async()=>{db.close();await rm(root,{recursive:true,force:true});});
  const reopen=()=>{db.close();db=new TaskLedger(file);};
  db.createTask({id:"t",title:"核查",source});
  db.record("t",{kind:"start",roundId:"r"});
  db.record("t",{kind:"link-session",role:"work",sessionId:"lead"});
  const plan={kind:"time",trigger:"automatic",condition:"核查结束",assignee:"Lead",nextStep:"查结果",checkAt:"2090-01-01T01:00:00+08:00"};
  const output={decision:{kind:"wait",reason:"等核查"},update:{action:"follow_up",plan}};
  for(const invalid of [{...output,extra:1},{decision:output.decision},{...output,decision:{...output.decision,extra:true}},
    {...output,update:{action:"follow_up",plan:{...plan,checkAt:"2090-01-01"}}},
    {...output,update:{action:"follow_up",plan:{...plan,checkAt:"2020-01-01T00:00:00Z"}}}])
    assert.equal(db.leadResult("t","r",0,"bad",invalid),false);
  assert.equal(db.auditUntrackedTasks(()=>false,"2090-01-01T00:00:00Z"),0);
  // 模拟等待事件写完、写收尾记录前 SQLite 拒绝提交。
  const fault=new DatabaseSync(file);
  try {
    fault.exec(`CREATE TRIGGER reject_settlement BEFORE INSERT ON task_events
      WHEN NEW.id='lead-result:r:fail' BEGIN SELECT RAISE(ABORT,'settlement fault'); END`);
    assert.throws(()=>db.leadResult("t","r",0,"fail",output),/settlement fault/);
    fault.exec("DROP TRIGGER reject_settlement");
  } finally {fault.close();}
  reopen();
  assert.equal(db.task("t")?.followUp,undefined);
  assert.equal(db.task("t")?.settlement?.state,"open");
  const old=db.record("t",{kind:"interrupted",reason:"review-decision-missing",detail:"旧决定缺失"}).interruption!;
  const ids=new Set<string>();
  for(let n=0;n<3;n++){
    const seq=n*2;
    assert.ok(db.leadResult("t","r",seq,"decision-"+n,output));
    reopen();
    assert.equal(db.task("t")?.interruption,undefined);
    const notice=db.nextDue("2090-01-01T00:00:00Z");
    assert.ok(notice?.kind==="follow-up");
    ids.add(notice.id);
    assert.equal(db.leadResult("t","r",seq,"decision-"+n,output),false);
    assert.equal(db.leadResult("t","r",seq,"conflict",{decision:{kind:"quiet_close",reason:"迟到"}}),false);
    if(n!==1)assert.equal(db.checkLead("t","r",seq)?.state,"passed");
    const wait=db.task("t")!.followUp!.eventId;
    assert.equal(db.leadInput("t","r","reply-"+n),seq+1);
    assert.equal(db.leadInput("t","r","reply-"+n),undefined);
    assert.equal(db.leadInput("t","r",notice.id,wait),undefined);
    assert.equal(db.startDueWork(notice),undefined);
    assert.equal(db.leadInput("t","r","another-"+n),seq+2);
    assert.equal(db.leadResult("t","r",seq,"late",output),false);
    assert.equal(db.nextDue("2090-01-01T00:00:00Z"),undefined);
  }
  assert.equal(ids.size,3);
  const claim=db.checkLead("t","r",6,"claim")!;
  assert.equal(claim.attempts,1);
  reopen();
  assert.equal(db.checkLead("t","r",6,"claim")?.claimed,claim.claimed);
  assert.equal(db.task("t")?.settlement?.sessionId,"lead");
  db.checkLead("t","r",6,"returned");
  assert.equal(db.checkLead("t","r",6,"claim")?.attempts,2);
  db.checkLead("t","r",6,"returned");
  assert.equal(db.checkLead("t","r",6,"claim")?.attempts,3);
  reopen();
  assert.equal(db.checkLead("t","r",6,"claim")?.attempts,3);
  db.checkLead("t","r",6,"returned");
  assert.equal(db.checkLead("t","r",6,"claim")?.attempts,4);
  assert.equal(db.task("t")?.settlement?.state,"open");
  assert.equal(db.events("t").filter(e=>e.kind==="interrupted" && e.id!==old.eventId).length,0);
});

test("求助回执和等待计划任意顺序恢复，提前回复、失败、错人均不假等待",async t=>{
  const root=await mkdtemp(join(tmpdir(),"lead-help-"));
  const file=join(root,"tasks.sqlite");
  let db=new TaskLedger(file);
  t.after(async()=>{db.close();await rm(root,{recursive:true,force:true});});
  for(const round of ["sent-first","decision-first","early","failed","wrong","edited","cancel","fault"]){
    db.createTask({id:round,source,title:"询问负责人"});
    db.record(round,{kind:"start",roundId:round});
    const receiptId=round+":assistance",checkAt="2090-04-01T12:00:00Z",nextStep="核对回复";
    const r={taskId:round,id:receiptId,source,purpose:"assistance" as const,recipientId:"alice",
      assistance:{channel:"demo",conversationId:"room",checkAt,nextStep}};
    const output={decision:{kind:"blocked",reason:"等负责人"},update:{action:"follow_up",
      plan:{kind:"person",assignee:round==="wrong"?"bob":"alice",receiptId,nextStep,checkAt}}};
    db.recordReceipt({...r,outcome:"unknown"});
    const sent={...r,outcome:"sent" as const,messageId:"confirmed-"+round};
    if(round==="sent-first")db.recordReceipt(sent);
    else assert.ok(db.leadResult(round,round,0,"result",output));
    assert.equal(db.task(round)?.followUp,undefined);
    db.close();db=new TaskLedger(file);
    if(round==="early")db.leadInput(round,round,"person-answer");
    if(round==="edited")db.record(round,{kind:"add-source",source,requirement:true});
    if(round==="fault")db.record(round,{kind:"interrupted",reason:"unknown-effect",detail:"更新的故障"});
    if(round==="cancel")db.checkLead(round,round,0,"cancel");
    if(round==="sent-first")assert.ok(db.leadResult(round,round,0,"result",output));
    else if(round==="failed")db.recordReceipt({...r,outcome:"failed"});
    else db.recordReceipt(sent);
    if(round!=="failed")db.recordReceipt(sent);
    if(round==="fault"){
      assert.equal(db.task(round)?.interruption?.reason,"unknown-effect");
      assert.equal(db.checkLead(round,round,0)?.state,"open");
      continue;
    }
    const expected=round.endsWith("-first") || round==="wrong";
    assert.equal(!!db.task(round)?.followUp,expected,round);
    assert.equal(db.events(round).filter(e=>e.kind==="follow-up").length,Number(expected));
    if(expected){
      assert.equal(db.checkLead(round,round,0)?.state,"passed");
      assert.equal(db.task(round)?.settlement?.attempts,0);
    }
  }
});

test("Lead 自选本任务的求助回执，跨轮次、有新求助或原期限已过均按新计划续等",()=>{
  const db=new TaskLedger(":memory:");
  try {
    const checkAt="2090-01-01T00:00:00.000Z";
    const sent=(taskId:string,id:string,deadline=checkAt)=>db.recordReceipt({taskId,id,source,purpose:"assistance",
      recipientId:"alice",outcome:"sent",messageId:id,assistance:{channel:"demo",conversationId:"room",
        checkAt:deadline,nextStep:"核对回复"}});
    const blocked=(receiptId:string,assignee="alice")=>({decision:{kind:"blocked",reason:"缺摘要"},
      update:{action:"follow_up",plan:{kind:"person",receiptId,assignee,nextStep:"查摘要",checkAt}}});
    for(const id of ["t","other"]){
      db.createTask({id,title:"核对版本和摘要",source});
      db.record(id,{kind:"start",roundId:id});
    }
    sent("other","foreign");
    sent("t","original","2020-01-01T00:00:00Z");
    sent("t","t:assistance");
    assert.ok(db.leadResult("t","t",0,"natural-language-assignee",blocked("t:assistance","internal-peer-id")));
    assert.equal(db.checkLead("t","t",0)?.state,"passed");
    assert.equal(db.task("t")?.followUp?.plan.assignee,"internal-peer-id");
    db.record("t",{kind:"start",roundId:"next"});
    sent("t","next:assistance");
    assert.equal(db.leadResult("t","next",0,"foreign",blocked("foreign")),false);
    assert.match(db.task("t")!.settlement!.rejection!,/for this task/);
    assert.ok(db.leadResult("t","next",0,"composite-assignee",blocked("next:assistance","孙鹏（DOii4...）")));
    assert.equal(db.checkLead("t","next",0)?.state,"passed");
    assert.deepEqual(db.task("t")?.followUp?.plan,blocked("next:assistance","孙鹏（DOii4...）").update.plan);
    assert.equal(db.leadInput("t","next","answer"),1);
    assert.ok(db.leadResult("t","next",1,"remaining",blocked("t:assistance")));
    assert.equal(db.checkLead("t","next",1)?.state,"passed");
  } finally { db.close(); }
});


test("native final receipt can precede work persistence while keeping its actual send time", t => {
  const ledger=new TaskLedger(":memory:");
  t.after(()=>ledger.close());
  ledger.createTask({id:"native",title:"Verify result",source,at:at(0)});
  ledger.record("native",{kind:"start",roundId:"round",at:at(1)});
  ledger.recordReceipt({id:"round:delivery",taskId:"native",source,final:true,workEventId:"round",outcome:"unknown",at:at(2)});
  const sent=ledger.recordReceipt({id:"round:delivery",taskId:"native",source,outcome:"sent",messageId:"actual-message",at:at(3)},true);
  ledger.record("native",{kind:"work-complete",id:"round",sessionId:"lead",result:"Result",at:at(4)});
  ledger.record("native",{kind:"review",sessionId:"review",workEventId:"round",accepted:true,finalApproved:true,at:at(5)});
  ledger.record("native",{kind:"delivered",receiptId:sent.id,at:at(6)});
  assert.equal(ledger.task("native")?.delivery?.receiptId,sent.id);
  assert.equal(ledger.receipt(sent.id)?.at,at(3),"retain the real channel confirmation time");
  assert.equal(ledger.receipt(sent.id)?.workEventId,"round");
});


test("confirmed final receipt does not replace a later explicit Lead wait", t=>{
  const ledger=new TaskLedger(":memory:");
  t.after(()=>ledger.close());
  ledger.createTask({id:"waiting",title:"Wait for future evidence",source});
  ledger.record("waiting",{kind:"start",roundId:"waiting-round"});
  ledger.record("waiting",{kind:"link-session",role:"work",sessionId:"lead"});
  ledger.recordReceipt({id:"waiting-round:delivery",taskId:"waiting",source,final:true,workEventId:"waiting-round",outcome:"sent",messageId:"already-sent"},true);
  const plan={kind:"time",trigger:"automatic",condition:"New evidence becomes available",assignee:"Lead",nextStep:"Read new evidence",checkAt:"2090-01-01T00:00:00Z"};
  assert.ok(ledger.leadResult("waiting","waiting-round",0,"wait",{decision:{kind:"wait",reason:"Future evidence"},update:{action:"follow_up",plan}}));
  ledger.record("waiting",{kind:"work-complete",id:"waiting-round",sessionId:"lead",result:"Current report"});
  ledger.record("waiting",{kind:"review",sessionId:"review",workEventId:"waiting-round",accepted:true,finalApproved:true});
  assert.equal(ledger.task("waiting")?.phase,"running");
  assert.ok(ledger.task("waiting")?.followUp);
  assert.equal(ledger.finalReceiptsForWork("waiting-round")[0]?.messageId,"already-sent");
  assert.deepEqual(ledger.pendingDeliveries(),[],"confirmed receipt is evidence, not authority to replace a wait");
});

test("public completion and report commitments are independent of external wait and only change on confirmed send", async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-public-promises-"));
  const ledger=new TaskLedger(join(dir,"ledger.sqlite"));t.after(async()=>{ledger.close();await rm(dir,{recursive:true,force:true});});
  const task=ledger.createTask({id:"public-promises",title:"Fixture",source,at:at(0)});
  ledger.record(task.id,{kind:"link-session",role:"work",sessionId:"lead",at:at(0)});
  assert.equal(ledger.task(task.id)?.checkInAt,undefined,"no invented acceptance deadline");
  const receipt={id:"promise",taskId:task.id,source,commitments:{expectedAt:at(20),checkInAt:at(10)}};
  ledger.recordReceipt({...receipt,outcome:"unknown",at:at(0)});
  assert.equal(ledger.task(task.id)?.expectedAt,undefined);
  ledger.recordReceipt({...receipt,outcome:"sent",messageId:"sent-commitment",at:at(1)});
  assert.equal(ledger.task(task.id)?.expectedAt,at(20));
  assert.equal(ledger.task(task.id)?.checkInAt,at(10));
  ledger.recordReceipt({id:"assist",taskId:task.id,source,purpose:"assistance",outcome:"sent",messageId:"assist-sent",recipientId:"helper",
    assistance:{channel:source.channel,conversationId:source.conversationId,nextStep:"Check the response",requestedAt:at(2),checkAt:at(30)},at:at(2)});
  assert.equal(ledger.task(task.id)?.followUp?.plan.checkAt,at(30));
  assert.equal(ledger.task(task.id)?.expectedAt,at(20));
  assert.equal(ledger.task(task.id)?.checkInAt,at(10));
  const first=ledger.nextEstimateDue(at(10))!;assert.equal(first.kind,"checkInAt");
  ledger.acknowledgeDue(first);
  assert.equal(ledger.nextEstimateDue(at(20))?.kind,"expectedAt");
  const revised={id:"revised",taskId:task.id,source,commitments:{expectedAt:null,checkInAt:at(40)}};
  ledger.recordReceipt({...revised,outcome:"failed",at:at(21)});
  assert.equal(ledger.task(task.id)?.expectedAt,at(20));
  ledger.recordReceipt({...revised,id:"revised-success",outcome:"sent",messageId:"revised-sent",at:at(23)});
  assert.equal(ledger.task(task.id)?.expectedAt,undefined);
  assert.equal(ledger.task(task.id)?.checkInAt,at(40));
  assert.equal(ledger.task(task.id)?.followUp?.plan.checkAt,at(30));
  assert.equal(ledger.nextEstimateDue(at(39)),undefined);
  assert.equal(ledger.nextEstimateDue(at(40))?.promiseReceiptId,"revised-success");
});

test("marked final external wait remains durable through a due Lead round and closure", t=>{
  const db=new TaskLedger(":memory:");
  t.after(()=>db.close());
  const taskId="wait-close";
  const earlier=new Date(Date.now()-1000).toISOString();
  const plan={kind:"time" as const,trigger:"automatic" as const,condition:"External publication",nextStep:"Read artifact",assignee:"Lead",checkAt:earlier,lastCheck:true};
  db.createTask({id:taskId,title:"Verify publication"});
  db.record(taskId,{kind:"start",roundId:"first"});
  db.record(taskId,{kind:"link-session",role:"work",sessionId:"original-lead"});
  db.record(taskId,{kind:"follow-up",plan});
  const due=db.nextDue()!;
  assert.equal(due.kind,"follow-up");
  assert.deepEqual(db.startDueWork(due as Extract<typeof due,{kind:"follow-up"}>,"last")?.followUp?.plan,plan);
  assert.deepEqual(db.task(taskId)?.settlement?.checkedFollowUp,plan);
  assert.ok(db.leadResult(taskId,"last",0,"ending",{decision:{kind:"quiet_close",waiting:true,reason:"No new artifact"}}));
  db.record(taskId,{kind:"close",reason:"No new artifact",waiting:db.task(taskId)?.settlement?.checkedFollowUp});
  assert.deepEqual(db.task(taskId)?.closure?.waiting,plan);
  assert.equal(db.task(taskId)?.delivery,undefined);
  assert.equal(db.nextDue(),undefined);
  db.record(taskId,{kind:"resume"});
  db.record(taskId,{kind:"start",roundId:"new"});
  assert.equal(db.task(taskId)?.sessions.work,"original-lead");
  assert.equal(db.task(taskId)?.settlement?.checkedFollowUp,undefined);
  const future={...plan,checkAt:new Date(Date.now()+60000).toISOString(),lastCheck:false};
  assert.ok(db.leadResult(taskId,"new",0,"progress",{decision:{kind:"wait",reason:"new evidence"},update:{action:"follow_up",plan:future}}));
  assert.equal(db.task(taskId)?.followUp?.plan.lastCheck,false);
});


test("Goal Review verdicts keep their own session through successive results and replay", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-goal-review-ledger-"));
  const path=join(dir,"tasks.sqlite");
  let db=new TaskLedger(path);
  t.after(async()=>{db.close();await rm(dir,{recursive:true,force:true});});
  db.createTask({id:"goal",title:"Verify two facts",source});
  db.record("goal",{kind:"start"});
  db.record("goal",{kind:"link-session",role:"work",sessionId:"lead"});
  db.record("goal",{kind:"link-session",role:"review",sessionId:"other-review"});
  db.record("goal",{kind:"work-complete",id:"first",sessionId:"lead",result:"First fact verified"});
  db.record("goal",{kind:"link-session",role:"goal-review",sessionId:"goal-review-1"});
  db.record("goal",{kind:"review",role:"goal-review",sessionId:"goal-review-1",workEventId:"first",accepted:true,finalApproved:false});
  db.record("goal",{kind:"work-complete",id:"second",sessionId:"lead",result:"Both facts verified"});
  db.record("goal",{kind:"link-session",role:"goal-review",sessionId:"goal-review-2"});
  db.record("goal",{kind:"review",role:"goal-review",sessionId:"goal-review-2",workEventId:"second",accepted:true,finalApproved:true});
  db.close();db=new TaskLedger(path);
  const task=db.task("goal")!;
  assert.equal(task.sessions.review,"other-review");
  assert.equal(task.sessions["goal-review"],"goal-review-2");
  assert.equal(task.review?.role,"goal-review");
  assert.equal(task.review?.workEventId,"second");
  assert.equal(task.review?.finalApproved,true);
});

test("a Goal Reviewed final result settles its exact selected cross-conversation delivery without changing task sources", t=>{
  const ledger=new TaskLedger(":memory:");
  t.after(()=>ledger.close());
  const target={channel:"another-channel",conversationId:"private-recipient",messageId:"conversation-anchor"};
  ledger.createTask({id:"cross",title:"Verify and send to the selected recipient",source});
  ledger.record("cross",{kind:"start",roundId:"round"});
  ledger.record("cross",{kind:"link-session",role:"work",sessionId:"lead"});
  ledger.record("cross",{kind:"work-complete",id:"round",sessionId:"lead",result:"Verified result",resultRequest:{source:target,sequence:2}});
  ledger.leadResult("cross","round",0,"complete",{decision:{kind:"complete",reason:"Verified result; final delivery selected"}});
  ledger.record("cross",{kind:"review",role:"goal-review",sessionId:"review",workEventId:"round",accepted:true,finalApproved:true});
  const wrong={id:"wrong",taskId:"cross",source,final:true as const,workEventId:"round",outcome:"sent" as const,messageId:"wrong-route-message"};
  ledger.recordReceipt(wrong,true);
  assert.equal(ledger.finishGoalReviewedDelivery("cross","round","wrong"),undefined,"the original request conversation is not the selected destination");
  const sent=ledger.recordReceipt({...wrong,id:"round:delivery",source:target,messageId:"actual-provider-message"},true);
  assert.equal(ledger.task("cross")?.phase,"delivered");
  const delivered=ledger.task("cross")!;
  assert.equal(delivered.phase,"delivered");
  assert.equal(delivered.settlement?.state,"passed");
  assert.equal(delivered.delivery?.receiptId,sent.id);
  assert.deepEqual(delivered.sources,[source],"a destination is not a new task origin");
  assert.equal(ledger.receipt(sent.id)?.messageId,"actual-provider-message");
});

test("direct final receipt survives legacy result anchor advancing to its own outgoing message", t=>{
  const ledger=new TaskLedger(":memory:"); t.after(()=>ledger.close());
  const target={channel:"another-channel",conversationId:"private-recipient",messageId:"inbound-anchor"};
  ledger.createTask({id:"echo-anchor",title:"Direct completion",source});
  ledger.record("echo-anchor",{kind:"start",roundId:"round"});
  ledger.record("echo-anchor",{kind:"link-session",role:"work",sessionId:"lead"});
  ledger.recordReceipt({id:"round:delivery",taskId:"echo-anchor",source:target,final:true,workEventId:"round",outcome:"sent",messageId:"outgoing-id"},true);
  ledger.record("echo-anchor",{kind:"work-complete",id:"round",sessionId:"lead",result:"Done",resultRequest:{source:{...target,messageId:"outgoing-id"},sequence:2}});
  ledger.leadResult("echo-anchor","round",0,"complete",{decision:{kind:"complete",reason:"Confirmed send"}});
  ledger.finishGoalReviewedDelivery("echo-anchor","round","round:delivery");
  assert.equal(ledger.task("echo-anchor")?.phase,"delivered");
  assert.equal(ledger.task("echo-anchor")?.delivery?.receiptId,"round:delivery");
  assert.equal(ledger.task("echo-anchor")?.review,undefined);
  ledger.record("echo-anchor",{kind:"resume",id:"inbox-recovery:echo-anchor"});
  assert.equal(ledger.task("echo-anchor")?.phase,"queued");
  ledger.record("echo-anchor",{kind:"delivered",receiptId:"round:delivery"});
  assert.equal(ledger.task("echo-anchor")?.phase,"delivered");
  assert.equal(ledger.task("echo-anchor")?.settlement?.decision?.kind,"complete");
});

test("Legacy Work alias cannot reject the actual current Lead result", t=>{
  const ledger=new TaskLedger(":memory:"); t.after(()=>ledger.close());
  ledger.createTask({id:"lead-owner",title:"Same task owner",source});
  ledger.record("lead-owner",{kind:"start",roundId:"round"});
  ledger.record("lead-owner",{kind:"link-session",role:"work",sessionId:"legacy-work"});
  ledger.record("lead-owner",{kind:"link-session",role:"lead",sessionId:"current-lead"});
  ledger.record("lead-owner",{kind:"work-complete",id:"round",sessionId:"current-lead",reviewOwner:"lead",result:"Actual Lead's result"});
  assert.equal(ledger.task("lead-owner")?.work?.sessionId,"current-lead");
  assert.equal(ledger.task("lead-owner")?.sessions.lead,"current-lead");
  assert.equal(ledger.task("lead-owner")?.sessions.work,"current-lead");
});

test("recorded Lead close still ends the task after legacy settlement exhaustion", t=>{
  const ledger=new TaskLedger(":memory:");t.after(()=>ledger.close());
  ledger.createTask({id:"lead-close",title:"Close from Lead decision",source});
  ledger.record("lead-close",{kind:"start",roundId:"round"});
  ledger.record("lead-close",{kind:"link-session",role:"lead",sessionId:"lead"});
  ledger.leadResult("lead-close","round",0,"close",{decision:{kind:"close",reason:"No more work requested"}});
  const s=ledger.task("lead-close")!.settlement!;
  ledger.record("lead-close",{kind:"settlement",value:{...s,state:"exhausted"}});
  ledger.record("lead-close",{kind:"close",reason:s.decision!.reason});
  assert.equal(ledger.task("lead-close")?.phase,"closed");
  assert.equal(ledger.task("lead-close")?.settlement?.state,"passed");
});

test("late public commitment receipts keep the newer confirmed value per field", t=>{
  const db=new TaskLedger(":memory:");t.after(()=>db.close());
  const taskId="late-commitments";db.createTask({id:taskId,title:"Independently revise time promises",source});
  const a={id:"older",taskId,source,commitments:{expectedAt:at(20),checkInAt:at(10)},purpose:"reply" as const};
  const b={id:"newer",taskId,source,commitments:{expectedAt:null},purpose:"reply" as const};
  db.recordReceipt({...a,outcome:"unknown"});db.recordReceipt({...b,outcome:"sent",messageId:"newer-sent"});
  db.recordReceipt({...a,outcome:"sent",messageId:"older-sent"});
  assert.equal(db.receipt(a.id)?.outcome,"sent");
  assert.equal(db.task(taskId)?.expectedAt,undefined);
  assert.equal(db.task(taskId)?.checkInAt,at(10));
  const c={id:"third",taskId,source,commitments:{checkInAt:at(30)},purpose:"reply" as const};
  const d={id:"fourth",taskId,source,commitments:{checkInAt:at(40)},purpose:"reply" as const};
  db.recordReceipt({...c,outcome:"unknown"});db.recordReceipt({...d,outcome:"unknown"});
  db.recordReceipt({...c,outcome:"sent",messageId:"third-sent"});assert.equal(db.task(taskId)?.checkInAt,at(30));
  db.recordReceipt({...d,outcome:"sent",messageId:"fourth-sent"});assert.equal(db.task(taskId)?.checkInAt,at(40));
});


test("a pending assistance receipt is evidence, not a veto on the next actual Lead decision",t=>{
  const db=new TaskLedger(":memory:");t.after(()=>db.close());
  const taskId="pending-lead";
  db.createTask({id:taskId,source,title:"Check an external response"});
  db.record(taskId,{kind:"start",roundId:"round"});
  const checkAt="2090-04-01T12:00:00Z",nextStep="Check information";
  const receipt={taskId,id:"pending-assistance",source,purpose:"assistance" as const,recipientId:"alice",
    assistance:{channel:"demo",conversationId:"room",checkAt,nextStep}};
  db.recordReceipt({...receipt,outcome:"unknown"});
  assert.ok(db.leadResult(taskId,"round",0,"pending",{decision:{kind:"wait",reason:"Ask Alice"},
    update:{action:"follow_up",plan:{kind:"person",assignee:"Alice",receiptId:receipt.id,nextStep,checkAt}}}));
  assert.ok(db.task(taskId)?.settlement?.pending);
  assert.equal(db.checkLead(taskId,"round",0,"claim")?.attempts,1);
  assert.ok(db.leadResult(taskId,"round",0,"withdraw",{decision:{kind:"close",reason:"Requester withdrew the request"}}));
  assert.equal(db.task(taskId)?.settlement?.pending,undefined);
  db.recordReceipt({...receipt,outcome:"sent",messageId:"late-confirmation"});
  assert.equal(db.task(taskId)?.followUp,undefined);
  assert.equal(db.task(taskId)?.settlement?.decision?.kind,"close");
  assert.equal(db.receipt(receipt.id)?.messageId,"late-confirmation");
});

test("historically exhausted tasks remain open to the original Lead",t=>{
  const db=new TaskLedger(":memory:");t.after(()=>db.close());
  db.createTask({id:"old-exhausted",source,title:"Continue historical task"});
  db.record("old-exhausted",{kind:"start",roundId:"round"});
  const s=db.task("old-exhausted")!.settlement!;
  db.record("old-exhausted",{kind:"settlement",value:{...s,state:"exhausted",attempts:2}});
  assert.equal(db.openSettlements()[0]?.id,"old-exhausted");
  assert.equal(db.checkLead("old-exhausted","round",0,"claim")?.attempts,3);
  assert.ok(db.leadResult("old-exhausted","round",0,"complete",{decision:{kind:"complete",reason:"Found the result independently"}}));
  assert.equal(db.task("old-exhausted")?.settlement?.decision?.kind,"complete");
});
