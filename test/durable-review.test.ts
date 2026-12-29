import { withReplyReview } from "./fixtures/reply-review.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";
import { finishRoleRun, type RoleResult } from "../src/role-runner.ts";

const source = {channel:"web",conversationId:"fixture",messageId:"request"};
const old = "2020-01-01T00:00:00Z";
const role = (sessionId: string, text: string, output?: unknown): RoleResult =>
  ({sessionId,text,durationMs:1,output,usage:{inputTokens:0,outputTokens:0}});

test("Lead result is durable before stalled teardown and cleanup failure cannot duplicate or downgrade it", async t => {
  const dir = await mkdtemp(join(tmpdir(),"cc-result-cut-"));
  const ledger = new TaskLedger(":memory:");
  const store = new ChannelStore(":memory:");
  const channels = new ChannelGateway({store,adapters:[{id:source.channel,async send(intent) {
    if (!intent.id.endsWith(":ack")) sends++;
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:intent.id};
  }}]});
  let entered!: () => void, release!: () => void;
  const closing = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  let reviewed = 0, sends = 0;
  const app = new CCApplication({workspace:dir,dataDir:dir,ledger,channels,run:withReplyReview(async (options,turn,_observe,_progress,onResult) => {
    if (options.role === "router") return role("router","",{action:"work",title:"Task",instruction:turn.message});
    if (options.role === "work") return finishRoleRun(async () => role("lead","Observed finding"),
      async () => { entered(); await held; throw Error("late close failure"); },onResult,50);
    reviewed++;
    return role("review","",{accepted:true,finalApproved:true,reason:"checked"});
  })});
  t.after(async () => { release(); await app.close(); ledger.close(); store.close(); await rm(dir,{recursive:true,force:true}); });
  channels.receive({...source,kind:"message", revision:"original", senderId:"user", text:"Check a finding",occurredAt:Date.now()});
  await app.poll();
  await closing;
  const current = ledger.tasks()[0]!;
  assert.equal(current.work?.result,"Observed finding");
  assert.equal(current.phase,"running");
  assert.equal(reviewed,0);
  assert.equal(sends,0);
  assert.equal(app.auditUntrackedTasks(new Date(Date.now()+120_000).toISOString()),0);
  await app.waitForWork(); // held cleanup times out, independently of the save
  assert.equal(reviewed,1);
  assert.equal(sends,1);
  release();
  await Promise.resolve();
  assert.equal(ledger.events(current.id).filter(e => e.kind==="work-complete").length,1);
  assert.equal(ledger.task(current.id)?.work?.eventId,current.work?.eventId);
});

for (const changed of [false,true]) test("restart replays only the saved disposition for its exact reviewed result; changed="+changed, async t => {
  const dir = await mkdtemp(join(tmpdir(),"cc-disposition-cut-"));
  const path = join(dir,"tasks.sqlite");
  let ledger = new TaskLedger(path);
  const store = new ChannelStore(":memory:");
  const channels = new ChannelGateway({store,adapters:[]});
  const plan = {kind:"time",assignee:"lead",nextStep:"Wait for the scheduled snapshot",checkAt:"2090-01-01T00:00:00Z"};
  let calls = 0;
  const makeApp = () => new CCApplication({workspace:dir,dataDir:dir,channels,ledger,run:withReplyReview(async (options,turn) => {
    calls++;
    assert.equal(options.role,"work");
    assert.equal(options.resume,"original-lead");
    assert.equal(options.readOnlyProgress,true);
    assert.match(turn.objective,/interim verdict/);
    return role("original-lead","",{action:"follow_up",followUp:plan});
  })});
  let app = makeApp();
  t.after(async () => {await app.close();ledger.close();store.close();await rm(dir,{recursive:true,force:true});});
  ledger.createTask({id:"task",title:"Existing task",at:old});
  ledger.record("task",{kind:"start",at:old});
  ledger.record("task",{kind:"work-complete",id:"work-a",sessionId:"original-lead",result:"Partial finding",at:old});
  ledger.record("task",{kind:"review",id:"review-a",workEventId:"work-a",sessionId:"original-review",accepted:true,finalApproved:false,reason:"Partial evidence",at:old});
  const auditAt = new Date(Date.now()+120_000).toISOString();
  assert.equal(app.auditUntrackedTasks(auditAt),1);
  assert.equal(ledger.task("task")?.interruption?.reason,"review-decision-missing");
  // Crash cut: the decision has committed, but its effect has not started.
  const write = ledger.record.bind(ledger);
  ledger.record = (id,event) => { if (event.kind==="follow-up") throw Error("restart before applying"); return write(id,event); };
  await app.patrol(auditAt);
  assert.equal(ledger.task("task")?.reviewDisposition?.decision.followUp?.nextStep,plan.nextStep);
  assert.equal(ledger.task("task")?.followUp,undefined);
  assert.equal(calls,1);
  await app.close(); ledger.close();
  ledger = new TaskLedger(path);
  if (changed) ledger.record("task",{kind:"add-source",source:{...source,messageId:"new-request"},requirement:true});
  app = makeApp();
  await app.patrol(auditAt);
  await app.waitForWork();
  assert.equal(calls,1);
  if (changed) {
    assert.equal(ledger.task("task")?.interruption?.reason,"review-requirements-changed");
    assert.equal(ledger.task("task")?.followUp,undefined);
  } else {
    assert.equal(ledger.task("task")?.followUp?.plan.nextStep,plan.nextStep);
    assert.equal(ledger.task("task")?.interruption,undefined);
    await app.patrol(auditAt);
    assert.equal(calls,1);
  }
  assert.equal(ledger.events("task").filter(e=>e.kind==="start").length,1);
  assert.equal(ledger.events("task").filter(e=>e.kind==="review").length,1);
});


test("an approval that arrives after a requirement update cannot send the former result", async t => {
  const dir = await mkdtemp(join(tmpdir(),"cc-review-change-"));
  const ledger = new TaskLedger(":memory:");
  const store = new ChannelStore(":memory:");
  const channels = new ChannelGateway({store,adapters:[]});
  const app = new CCApplication({workspace:dir,dataDir:dir,channels,ledger,run:withReplyReview(async options => {
    assert.equal(options.role,"goal-review");
    ledger.record("task",{kind:"add-source",source:{...source,messageId:"changed"},requirement:true});
    return role("review","",{accepted:true,finalApproved:true,reason:"old result only"});
  })});
  t.after(async () => {await app.close();ledger.close();store.close();await rm(dir,{recursive:true,force:true});});
  ledger.createTask({id:"task",title:"Existing task",at:old});
  ledger.record("task",{kind:"start",at:old});
  ledger.record("task",{kind:"work-complete",id:"work-a",sessionId:"original-lead",result:"Previous finding",at:old});
  await app.poll();
  await app.waitForWork();
  assert.equal(ledger.task("task")?.interruption?.reason,"review-requirements-changed");
  assert.equal(ledger.task("task")?.review,undefined);
  assert.equal(ledger.task("task")?.work?.eventId,"work-a");
  assert.deepEqual(ledger.finalReceiptsForWork("work-a"),[]);
});
