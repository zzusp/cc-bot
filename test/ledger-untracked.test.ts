import { withReplyReview } from "./fixtures/reply-review.ts";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TaskLedger } from "../src/ledger/index.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import { CCApplication } from "../src/application.ts";

const old = "2026-12-14T10:00:00.000Z";
const now = "2026-12-14T10:02:00.000Z";
const later = "2026-12-15T10:02:00.000Z";
const source = {channel:"fixture", conversationId:"scope", messageId:"request"};

test("bounded untracked audit finds queued, disconnected work, and missing review without disturbing owned or explicitly waiting tasks", () => {
  const ledger = new TaskLedger(":memory:");
  try {
    for (const id of ["queue","active","running","review","wait","closed","schedule","pending-send","recent"])
      ledger.createTask({id,title:id,at:id === "recent" ? now : old});
    for (const id of ["active","running"]) ledger.record(id,{kind:"start",at:old});
    for (const id of ["review","pending-send"]) {
      ledger.record(id,{kind:"start",at:old});
      ledger.record(id,{kind:"work-complete",id:id + ":result",sessionId:id + ":lead",result:"Saved finding",at:old});
    }
    ledger.recordReceipt({id:"pre-existing-send",taskId:"pending-send",source,outcome:"unknown",workEventId:"pending-send:result",final:true,at:old});
    ledger.record("wait",{kind:"follow-up",plan:{kind:"time",assignee:"lead",nextStep:"Wait for snapshot",checkAt:later},at:old});
    ledger.record("closed",{kind:"close",reason:"Closed",at:old});
    ledger.saveSchedule({id:"planned",taskId:"schedule",instruction:"Run as planned",checkAt:later},old);
    assert.equal(ledger.auditUntrackedTasks(task => task.id === "active",now),3);
    assert.equal(ledger.auditUntrackedTasks(task => task.id === "active",now),0);
    assert.equal(ledger.task("queue")?.interruption?.reason,"disconnected");
    assert.equal(ledger.task("running")?.interruption?.reason,"unknown-effect");
    assert.equal(ledger.task("running")?.phase,"running");
    assert.equal(ledger.task("review")?.interruption?.reason,"unreviewed-result");
    for (const id of ["active","wait","closed","schedule","pending-send","recent"]) assert.equal(ledger.task(id)?.interruption,undefined,id);
  } finally { ledger.close(); }
});

test("audit pagination passes old but still owned rows and does not duplicate a notice", () => {
  const ledger = new TaskLedger(":memory:");
  try {
    for (let index=0;index<81;index++) ledger.createTask({id:"queue:" + String(index).padStart(3,"0"),title:"Page fixture",at:old});
    const owned = (task: {id:string}) => task.id !== "queue:080";
    assert.equal(ledger.auditUntrackedTasks(owned,now),0);
    assert.equal(ledger.auditUntrackedTasks(owned,now),1);
    assert.equal(ledger.auditUntrackedTasks(owned,now),0);
    assert.equal(ledger.events("queue:080").filter(event => event.kind === "interrupted").length,1);
  } finally { ledger.close(); }
});

test("queue audit leaves an unacknowledged source to Router and detects the same task after intake is acknowledged", async t => {
  const dir=await mkdtemp(join(tmpdir(),"cc-queue-ownership-"));
  const ledger=new TaskLedger(":memory:");
  const store=new ChannelStore(":memory:");
  const channels=new ChannelGateway({store,adapters:[]});
  const app=new CCApplication({workspace:dir,dataDir:dir,channels,ledger,run:withReplyReview(async () => assert.fail("Audit launches no model turns"))});
  t.after(async () => {await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  channels.receive({...source,kind:"message",revision:"original",senderId:"fixture-user",text:"Do the work",occurredAt:Date.parse(old)});
  ledger.createTask({id:"queued",title:"A staged task",source,at:old});
  const intake=store.message(source.channel,source.conversationId,source.messageId,true)!;
  assert.equal(app.auditUntrackedTasks(now),0);
  assert.equal(channels.nextBatch(1)[0]?.sequence,intake.sequence);
  channels.acknowledge([intake.sequence]);
  assert.equal(app.auditUntrackedTasks(now),1);
  assert.equal(ledger.task("queued")?.interruption?.reason,"disconnected");
});

test("missing goal review goes to the same Lead read-only, then Goal Review uses the existing work without starting it again", async t => {
  const dir=await mkdtemp(join(tmpdir(),"cc-unreviewed-"));
  const ledger=new TaskLedger(":memory:");
  const store=new ChannelStore(":memory:");
  const sends:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:source.channel,async send(intent) {
    sends.push(intent.text);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"fixture-delivery"};
  }}]});
  const calls:string[]=[];
  const app=new CCApplication({workspace:dir,dataDir:dir,channels,ledger,run:withReplyReview(async (options,turn) => {
    calls.push(options.role);
    if (options.role === "work") {
      assert.equal(options.resume,"original-lead");
      assert.equal(options.readOnlyProgress,true);
      assert.equal(turn.objective,"Continue the original task.");
      assert.equal(JSON.parse(turn.message).reason,"unreviewed-result");
      assert.ok(turn.evidence?.includes("Latest Work findings: Saved and verified"));
      return {sessionId:"original-lead",text:"",durationMs:1,output:{action:"review"}};
    }
    assert.equal(options.role,"goal-review");
    assert.ok(turn.evidence?.includes("Work result to verify: Saved and verified"));
    return {sessionId:"original-review",text:"",durationMs:1,output:{accepted:true,finalApproved:true,reason:"Existing work checked"}};
  })});
  t.after(async () => {await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  channels.receive({...source,kind:"message",revision:"original",senderId:"fixture-user",text:"Do the work",occurredAt:Date.parse(old)});
  const intake=store.message(source.channel,source.conversationId,source.messageId,true)!;
  assert.equal(channels.nextBatch(1)[0]?.sequence,intake.sequence);
  channels.acknowledge([intake.sequence]);
  const task=ledger.createTask({id:"retained",title:"Retain result",source,at:old});
  ledger.record(task.id,{kind:"start",at:old});
  ledger.record(task.id,{kind:"work-complete",id:"saved-result",sessionId:"original-lead",result:"Saved and verified",at:old});
  assert.equal(app.auditUntrackedTasks(now),1);
  assert.deepEqual(calls,[]);
  await app.patrol(now);
  await app.waitForWork();
  assert.deepEqual(calls,["work","goal-review"]);
  assert.equal(ledger.task(task.id)?.work?.eventId,"saved-result");
  assert.equal(ledger.task(task.id)?.phase,"delivered");
  assert.equal(ledger.events(task.id).filter(event=>event.kind==="start").length,1);
  assert.deepEqual(sends,["Saved and verified"]);
  assert.equal(app.auditUntrackedTasks(now),0);
  assert.equal(await app.patrol(now),undefined);
});



test("an untracked running task stays unresolved even if the audit model asks to replay it", async t => {
  const dir=await mkdtemp(join(tmpdir(),"cc-untracked-execution-"));
  const ledger=new TaskLedger(":memory:");
  const store=new ChannelStore(":memory:");
  const channels=new ChannelGateway({store,adapters:[]});
  let inspections=0;
  const app=new CCApplication({workspace:dir,dataDir:dir,channels,ledger,run:withReplyReview(async (options,turn) => {
    assert.equal(options.role,"work");
    assert.equal(options.resume,"original-task");
    assert.equal(options.readOnlyProgress,true);
    assert.equal(turn.objective,"Continue the original task.");
    assert.equal(JSON.parse(turn.message).reason,"unknown-effect");
    inspections++;
    return {sessionId:"original-task",text:"",durationMs:1,output:{action:"work",instruction:"Retry the prior step"}};
  })});
  t.after(async () => {await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  ledger.createTask({id:"old",title:"Old Work",at:old});
  ledger.record("old",{kind:"start",at:old});
  ledger.record("old",{kind:"link-session",role:"work",sessionId:"original-task",at:old});
  assert.equal(app.auditUntrackedTasks(now),1);
  const notice=await app.patrol(now);
  await app.waitForWork();
  assert.equal(inspections,1);
  assert.equal(ledger.events("old").filter(event => event.kind === "start").length,1);
  assert.equal(ledger.task("old")?.interruption?.reason,"unknown-effect");
  assert.equal(ledger.nextDue(now)?.id,notice?.id);
});


test("old live Work is not mistaken for an orphan while its original Lead owns execution", async t => {
  const dir=await mkdtemp(join(tmpdir(),"cc-live-owner-"));
  const ledger=new TaskLedger(":memory:");
  const store=new ChannelStore(":memory:");
  const channels=new ChannelGateway({store,adapters:[{id:source.channel,async send(intent) {
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:intent.id};
  }}]});
  let entered!: () => void, release!: () => void;
  const active=new Promise<void>(resolve=>{entered=resolve;});
  const finish=new Promise<void>(resolve=>{release=resolve;});
  const app=new CCApplication({workspace:dir,dataDir:dir,channels,ledger,run:withReplyReview(async (options,turn) => {
    if (options.role==="router") return {sessionId:"router",text:"",durationMs:1,output:{action:"work",title:"Live task",instruction:turn.message}};
    if (options.role==="work") {
      entered();
      await finish;
      return {sessionId:"live-lead",text:"Completed",durationMs:1};
    }
    return {sessionId:"review",text:"",durationMs:1,output:{accepted:true,finalApproved:true,reason:"Checked"}};
  })});
  t.after(async () => {release();await app.waitForWork();await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  channels.receive({...source,kind:"message",revision:"original",senderId:"fixture-user",text:"Do the work",occurredAt:Date.now()});
  try {
    await app.poll();
    await active;
    assert.equal(store.pendingCount(),0,"intake already settled before the audit");
    const task=ledger.tasks()[0]!;
    assert.equal(task.phase,"running");
    assert.equal(app.auditUntrackedTasks(new Date(Date.now()+5*60_000).toISOString()),0);
    assert.equal(ledger.task(task.id)?.interruption,undefined);
  } finally {release();}
});

