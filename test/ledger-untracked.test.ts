import { withReplyReview } from "./fixtures/reply-review.ts";
import { fixture, preparedRouterSend } from "./sdk-fixture.ts";
import { startSession } from "../src/runtime.ts";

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

test("a historical saved result goes to the same Lead without starting another execution or automatic review", async t => {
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
    if (options.role === "lead") {
      assert.equal(options.resume,"original-lead");
      assert.equal(options.readOnlyProgress,true);
      assert.equal(turn.objective,"Continue the original task.");
      assert.equal(JSON.parse(turn.message).reason,"unreviewed-result");
      assert.ok(turn.evidence?.includes("Latest Work findings: Saved and verified"));
      return {sessionId:"original-lead",text:"",durationMs:1,output:{action:"close",instruction:"Original owner determined no outward delivery is required"}};
    }
    assert.fail(`Unexpected automatic collaborator: ${options.role}`);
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
  assert.deepEqual(calls,["lead"]);
  assert.equal(ledger.task(task.id)?.work?.eventId,"saved-result");
  assert.equal(ledger.task(task.id)?.phase,"closed");
  assert.equal(ledger.events(task.id).filter(event=>event.kind==="start").length,1);
  assert.deepEqual(sends,[]);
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
    assert.equal(options.role,"lead");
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
  assert.equal(notice?.kind,"interruption");
  assert.equal(ledger.nextDue(now)?.id,notice?.id);
});


test("an active Lead is not mistaken for an orphan while it owns execution", {timeout:90000}, async t => {
  const active=Promise.withResolvers<void>();
  const finish=Promise.withResolvers<void>();
  const f=await fixture(t,request=>{
    const last=JSON.stringify(request.messages.at(-1));
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      active.resolve();
      return {type:"tool_use",id:"toolu_live_owner_close",name:"StructuredOutput",wait:finish.promise,
        input:{decision:{kind:"close",reason:"Fixture execution ended"}}};
    }
    const publication=preparedRouterSend(request,"toolu_live_owner_assign");if(publication)return publication;
    if(last.includes("toolu_live_owner_assign"))return {type:"tool_use",id:"toolu_live_owner_ignore",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_live_owner_route",name:"StructuredOutput",input:{action:"lead",title:"Live task",
      instruction:"Do the work",outline:{conclusion:"Working"},text:"Working"}};
  });
  const ledger=new TaskLedger(join(f.dataDir,"live-tasks.sqlite"));
  const store=new ChannelStore(join(f.dataDir,"live-channels.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:source.channel,async send(intent) {
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"fixture-delivery"};
  }}]});
  const app=new CCApplication({...f,channels,ledger});
  try {
    await app.startRouter();
    channels.receive({...source,kind:"message",revision:"original",senderId:"fixture-user",text:"Do the work",occurredAt:Date.now()});
    await app.poll();
    await Promise.race([active.promise,app.waitForWork().then(()=>assert.fail("Lead did not enter its execution"))]);
    assert.equal(store.pendingCount(),0,"intake already settled before the audit");
    const task=ledger.tasks()[0]!;
    assert.equal(task.phase,"running");
    assert.ok(task.sessions.lead,"the original Lead owns its native session");
    assert.equal(app.auditUntrackedTasks(new Date(Date.now()+5*60_000).toISOString()),0);
    assert.equal(ledger.task(task.id)?.interruption,undefined);
    finish.resolve();await app.waitForWork();
    assert.equal(ledger.task(task.id)?.phase,"closed");
    assert.equal(ledger.task(task.id)?.sessions.lead,task.sessions.lead);
  } finally {finish.resolve();await app.close();store.close();ledger.close();}
});

// The actual reminder schema offers `work`. The original Lead can choose it
// without the Router or an automatic review round swallowing that decision.
test("a person deadline resumes the original Lead when it chooses concrete remaining work", {timeout:90000}, async t => {
  let reminder=false,continued=false;
  const f=await fixture(t,request=>{
    const schema=request.tools?.find((tool:any)=>tool.name==="StructuredOutput")?.input_schema;
    const action=schema?.properties?.action?.enum;
    if(action?.includes("work") && action?.includes("follow_up")){
      reminder=true;return {type:"tool_use",name:"StructuredOutput",id:"toolu_deadline_continue",input:{action:"work",instruction:"Record the verified remaining finding without waiting"}};
    }
    if(schema?.properties?.decision){
      reminder=JSON.stringify(request.messages).includes("Recorded request and deadline:");continued=true;return {type:"tool_use",name:"StructuredOutput",id:"toolu_deadline_closed",input:{decision:{kind:"close",reason:"The remaining fixture finding was recorded"}}};
    }
    if(action?.includes("ignore"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_deadline_ignore",input:{action:"ignore"}};
    return {type:"text",text:"Independent fixture facts are already available."};
  });
  let sid:string|undefined;
  for await(const event of startSession({...f,role:"lead",input:"Store the original fixture task history",maxTurns:2}))if(event.type==="result"&&event.subtype==="success")sid=event.session_id;
  assert.ok(sid);
  const ledger=new TaskLedger(join(f.dataDir,"deadline-tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"deadline-channels.sqlite"));
  const sends:string[]=[];const channels=new ChannelGateway({store,adapters:[{id:source.channel,async send(intent){sends.push(intent.text);return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"unexpected"};}}]});
  const app=new CCApplication({...f,ledger,channels});
  const deadline="2020-01-01T00:05:00Z",at="2020-01-01T00:00:00Z";
  const task=ledger.createTask({id:"deadline-task",title:"Original external dependency",source,at});
  ledger.record(task.id,{kind:"start",at});ledger.record(task.id,{kind:"link-session",role:"lead",sessionId:sid,at});
  store.receive({...source,kind:"message",revision:"original",senderId:"fixture-user",text:"Continue if a remaining finding is available",occurredAt:Date.parse(at)},Date.parse(at),true);
  ledger.recordReceipt({id:"deadline-help",taskId:task.id,source,outcome:"sent",purpose:"assistance",messageId:"help-sent",recipientId:"helper",at,
    assistance:{channel:source.channel,conversationId:"helper-room",nextStep:"Check fixture evidence",checkAt:deadline,requestedAt:at,recipientName:"Helper",requestText:"Confirm the finding"}});
  try{
    assert.equal(ledger.task(task.id)?.followUp?.plan.kind,"person");
    await app.startRouter();await app.patrol(deadline);await app.waitForWork();
    assert.ok(reminder,"the same Lead received the due person reminder");
    assert.ok(continued,"the valid continuation decision must start the same Lead again");
    assert.equal(ledger.tasks().length,1);assert.equal(ledger.task(task.id)?.sessions.lead,sid);assert.equal(ledger.task(task.id)?.phase,"closed");assert.deepEqual(sends,[]);
  }finally{await app.close();store.close();ledger.close();}
});
