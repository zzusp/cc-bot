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

test("Lead result is durable before stalled teardown and cleanup failure cannot duplicate or downgrade it", {timeout:9000}, async t => {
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
    if (options.role === "router") return role("router","",{action:"lead",title:"Task",instruction:turn.message});
    if (options.role === "lead") return finishRoleRun(async () => role("lead","Observed finding"),
      async () => { entered(); await held; throw Error("late close failure"); },onResult,50);
    reviewed++;
    return role("review","",{accepted:true,finalApproved:true,reason:"checked"});
  })});
  t.after(async () => { release(); await app.close(); ledger.close(); store.close(); await rm(dir,{recursive:true,force:true}); });
  channels.receive({...source,kind:"message", revision:"original", senderId:"user", text:"Check a finding",occurredAt:Date.now()});
  await app.poll();
  await Promise.race([closing,app.waitForWork().then(()=>assert.fail("Lead did not persist a result before teardown"))]);
  const current = ledger.tasks()[0]!;
  assert.equal(current.work?.result,"Observed finding");
  assert.equal(current.phase,"running");
  assert.equal(reviewed,0);
  assert.equal(sends,0);
  assert.equal(app.auditUntrackedTasks(new Date(Date.now()+120_000).toISOString()),0);
  await app.waitForWork(); // held cleanup times out, independently of the save
  assert.equal(reviewed,0,"Cleanup does not initiate an independent review");
  assert.equal(sends,0,"A stored finding is not an outward send");
  release();
  await Promise.resolve();
  assert.equal(ledger.events(current.id).filter(e => e.kind==="work-complete").length,1);
  assert.equal(ledger.task(current.id)?.work?.eventId,current.work?.eventId);
});

// The Lead's decision and the external wait are written in one transaction.
// A restart must not synthesize a Review disposition or re-execute the saved work.
for (const changed of [false,true]) test("restart preserves the recorded Lead wait and rejects stale completion; changed="+changed, async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-native-decision-cut-")),path=join(dir,"tasks.sqlite");
  let ledger=new TaskLedger(path);const store=new ChannelStore(":memory:");const channels=new ChannelGateway({store,adapters:[]});
  let calls=0;const appFor=()=>new CCApplication({workspace:dir,dataDir:dir,ledger,channels,run:async()=>{calls++;throw Error("External wait must not be re-executed before its due time");}});let app:CCApplication|undefined;
  t.after(async()=>{await app?.close();ledger.close();store.close();await rm(dir,{recursive:true,force:true});});
  const task=ledger.createTask({id:"saved-plan",title:"Await scheduled snapshot",at:old});ledger.record(task.id,{kind:"start",roundId:"round-a",at:old});ledger.record(task.id,{kind:"link-session",role:"lead",sessionId:"original-lead",at:old});ledger.record(task.id,{kind:"work-complete",id:"round-a",sessionId:"original-lead",result:"Partial finding",reviewOwner:"lead",at:old});
  const plan={kind:"time",assignee:"Fixture publisher",nextStep:"Check the scheduled snapshot",checkAt:"2090-01-01T00:00:00Z",trigger:"automatic",condition:"Scheduled snapshot publication"};
  assert.ok(ledger.leadResult(task.id,"round-a",0,"original-wait",{decision:{kind:"wait",reason:"Waiting for external snapshot"},update:{action:"follow_up",plan}}));
  assert.equal(ledger.task(task.id)?.followUp?.plan.nextStep,plan.nextStep);
  // Crash exactly before the settlement status is projected; reopen the durable data.
  ledger.close();ledger=new TaskLedger(path);
  if(changed)ledger.record(task.id,{kind:"add-source",source:{...source,messageId:"new-requirement"},requirement:true});
  app=appFor();await app.poll();await app.waitForWork();assert.equal(calls,0);
  const current=ledger.task(task.id)!;assert.equal(current.sessions.lead,"original-lead");assert.equal(current.work?.eventId,"round-a");assert.equal(current.followUp?.plan.nextStep,plan.nextStep);assert.equal(current.phase,"running");assert.equal(current.delivery,undefined);
  assert.equal(ledger.leadResult(task.id,"round-a",0,"stale-complete",{decision:{kind:"complete",reason:"Old result"}}),false);
  assert.equal(ledger.events(task.id).filter(e=>e.kind==="start").length,1);assert.equal(ledger.events(task.id).filter(e=>e.kind==="follow-up").length,1);
  if(changed)assert.notEqual(current.settlement?.requirement,current.requirementEventId);
  else {assert.equal(current.settlement?.decision?.kind,"wait");assert.equal(current.settlement?.waitEventId,current.followUp?.eventId);assert.equal(ledger.checkLead(task.id,"round-a",0)?.state,"passed");assert.equal(ledger.events(task.id).filter(e=>e.kind==="follow-up").length,1);}
});

test("stale Lead conclusion cannot promote an earlier result after a new requirement",()=>{
  const ledger=new TaskLedger(":memory:");try{
    const task=ledger.createTask({id:"task",title:"Existing task",source,at:old});ledger.record(task.id,{kind:"start",roundId:"old-result",at:old});ledger.record(task.id,{kind:"link-session",role:"lead",sessionId:"original-lead",at:old});ledger.record(task.id,{kind:"work-complete",id:"old-result",sessionId:"original-lead",result:"Previous finding",reviewOwner:"lead",at:old});
    ledger.record(task.id,{kind:"add-source",source:{...source,messageId:"changed"},requirement:true});
    assert.equal(ledger.leadResult(task.id,"old-result",0,"late-decision",{decision:{kind:"complete",reason:"Old finding only"}}),false);
    assert.equal(ledger.task(task.id)?.phase,"running");assert.equal(ledger.task(task.id)?.work?.eventId,"old-result");assert.deepEqual(ledger.finalReceiptsForWork("old-result"),[]);
  }finally{ledger.close();}
});
