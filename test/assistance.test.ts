import { withReplyReview } from "./fixtures/reply-review.ts";
import { fixture, preparedRouterSend } from "./sdk-fixture.ts";
import { startSession } from "../src/runtime.ts";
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
const assistance = { recipientRef, text: "Please verify the release by 18:30.", replyTo: "not-in-this-room",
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
  let routeRecoveryCalls = 0;
  const adapter: ChannelAdapter = {
    id: "fixture",
    async send(intent) {
      sends.push(intent);
      const { id, channel, conversationId } = intent;
      return intent.text.startsWith("Known failure") ? { id, channel, conversationId, state: "failed" }
        : { id, channel, conversationId, state: "pending", providerId: "pending-1" };
    },
    async status(receipt) {
      return verified ? { ...receipt, state: "sent", messageId: "confirmed-request" } : receipt;
    }
  };
  const run: ApplicationOptions["run"] = async ({ role }, turn) => {
    if (turn.event === "ledger-notice") {
      routeRecoveryCalls++;
    }
    if (role === "lead" && turn.message === "Ask on the failed task") {
      return decision({ action: "assist", assistance: { ...assistance, text: "Known failure" } });
    }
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
    const app = new CCApplication({ dataDir: dir, workspace: dir, channels, ledger, run: withReplyReview(run) });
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
  await service.app.waitForControl();
  assert.ok(routeRecoveryCalls >= 3);
  const task = service.ledger.tasks().find(task => task.title === "Original release")!;
  assert.equal(task.source?.messageId, "known-quote");
  assert.equal(sends.length, 2);
  assert.equal(sends[0].conversationId, source.conversationId);
  assert.deepEqual(sends[0].mentions, ["helper"]);
  assert.equal(sends[0].text,assistance.text,"the visible deadline is part of the original draft, not appended by the host");
  assert.equal(sends[0].replyTo, undefined);
  const failedSend = sends.find(send => send.text.startsWith("Known failure"))!;
  assert.equal(failedSend.conversationId, crossRef.conversationId);
  assert.deepEqual(failedSend.mentions, ["helper"]);
  for (const title of ["Invented recipient", "Unrelated recipient", "Bot echo recipient"]) {
    const rejected = service.ledger.tasks().find(task => task.title === title)!;
    assert.equal(rejected.followUp, undefined);
    assert.equal(rejected.phase, "queued");
    assert.equal(rejected.interruption?.reason, "assistance-failed");
    assert.match(rejected.interruption?.detail ?? "", /No provider send was attempted/);
    assert.equal(sends.some(send=>send.replyTo===rejected.source?.messageId), false);
  }
  assert.equal(task.work, undefined);
  assert.equal(task.followUp, undefined);
  assert.equal(service.ledger.receipt(failedSend.id)?.outcome, "failed");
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

test("the original Lead reports a blocker without a named contact before closing", {timeout:90000}, async t => {
  const report = "已核对历史记录。剩余问题需要外部协助，目前没有能确认的联系人，故障本身尚未解决。";
  const reason="No confirmed external contact";
  let observed=false;
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      if(!all.includes("toolu_report_blocker"))return {type:"tool_use",id:"toolu_report_blocker",name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:report,route:source.conversationId,replyTo:"original-blocked",final:false,disposition:{action:"reply"}})}};
      assert.match(last,/blocked-receipt/);observed=true;
      return {type:"tool_use",id:"toolu_close_blocker",name:"StructuredOutput",input:{decision:{kind:"close",reason}}};
    }
    const publication=preparedRouterSend(request,"toolu_assign_blocker");if(publication)return publication;
    if(last.includes("toolu_assign_blocker"))return {type:"tool_use",id:"toolu_ignore_blocker",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_route_blocker",name:"StructuredOutput",input:{action:"lead",title:"Blocked fixture",instruction:"Check available sources and report any remaining blocker",outline:{conclusion:"Checking"},text:"Checking"}};
  });
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const sends:SendIntent[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    if(intent.text===report)assert.equal(ledger.tasks()[0]?.phase,"running","report before recording closure");
    sends.push(intent);return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:intent.text===report?"blocked-receipt":"ack"};
  }}]});
  const app=new CCApplication({...f,channels,ledger});
  try{
    await app.startRouter();channels.receive(incoming("original-blocked","Check the issue"));
    await app.poll();await app.waitForWork();
    assert.ok(observed);
    const reports=sends.filter(intent=>intent.text===report);
    assert.deepEqual(reports.map(x=>[x.conversationId,x.replyTo,x.text]),[[source.conversationId,"original-blocked",report]]);
    const task=ledger.tasks()[0]!;
    assert.equal(task.phase,"closed");assert.equal(task.closure?.reason,reason);
    assert.equal(task.followUp,undefined);assert.equal(task.delivery,undefined);
    assert.equal(ledger.receipt(reports[0]!.id)?.outcome,"sent");
    assert.equal(await app.patrol(date(35)),undefined);
  }finally{await app.close();store.close();ledger.close();}
});

for (const mode of ["report", "text", "continue", "silent"] as const) test("assistance deadline: " + mode, async t => {
  const timely=mode==="continue", silent=mode==="silent";
  const dir=await mkdtemp(join(tmpdir(),"cc-assist-deadline-"));
  const ledger=new TaskLedger(join(dir,"tasks.sqlite"));
  const store=new ChannelStore(join(dir,"channels.sqlite"));
  const ownerRef={channel:"fixture",conversationId:"owner-room",messageId:"owner-message"};
  const requestAt=Date.parse(date(3)), deadline=date(30);
  const sends: SendIntent[]=[];
  let reads=0;
  const channels=new ChannelGateway({store,adapters:[{
    id:"fixture",
    async send(intent) {
      sends.push(intent);
      return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"notice-receipt"};
    },
    async history(room, from, to) {
      reads++;
      assert.equal(room,crossRef.conversationId);
      assert.equal(from,requestAt);
      assert.equal(to,Date.parse(deadline)+1);
      const incomingAt=(messageId:string,senderId:string,at:number,text:string)=>({
        ...incoming(messageId,text,crossRef.conversationId,"assistance-message"),senderId,occurredAt:at
      });
      return [
        incomingAt("withdrawn","helper",Date.parse(date(15)),"withdrawn evidence"),
        incomingAt("wrong-person","unrelated",Date.parse(date(12)),"unrelated contact text"),
        incomingAt("late","helper",Date.parse(date(31)),"late reply"),
        ...(timely?[incomingAt("correct","helper",Date.parse(date(22)),"Verified fixture evidence")]:[])
      ];
    }
  }]});
  t.after(async()=>{store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  for(const ref of [source,ownerRef])
    channels.receive({...incoming(ref.messageId,"Stored reference",ref.conversationId),senderId:ref===ownerRef?"owner":"requester"});
  const withdrawn={...incoming("withdrawn","withdrawn evidence",crossRef.conversationId),senderId:"helper",occurredAt:Date.parse(date(15))};
  channels.receive(withdrawn);
  channels.receive({...withdrawn,kind:"recall",revision:"r",occurredAt:Date.parse(date(16))});
  const task=ledger.createTask({id:"deadline-fixture",title:"Verify controlled fixture",source});
  ledger.record(task.id,{kind:"add-source",source:ownerRef});
  const responsibility={...source,messageId:"database-responsibility"};
  channels.receive({...incoming(responsibility.messageId,"For this task Alice owns database questions.",source.conversationId),senderId:"requester"});
  ledger.record(task.id,{kind:"add-source",source:responsibility,requirement:true});
  ledger.record(task.id,{kind:"link-session",role:"lead",sessionId:"original-work"});
  ledger.recordReceipt({id:"assist-old",taskId:task.id,source,outcome:"sent",purpose:"assistance",messageId:"assistance-message",recipientId:"helper",at:date(4),
    assistance:{channel:"fixture",conversationId:crossRef.conversationId,nextStep:"Confirm fixture result",checkAt:deadline,requestedAt:date(3),recipientName:"示例同事",requestText:"核对迁移前的角色，以及当前报表权限。",blockingReason:"只读入口登录未完成，取不到记录。",ownerRef}});
  let checked=0;
  let ran=0;
  let leadCalls=0;
  const app=new CCApplication({dataDir:dir,workspace:dir,channels,ledger,run:withReplyReview(async ({role,resume,readOnlyProgress},turn)=>{
    if((role === "review" || role === "goal-review"))return {...decision({accepted:true,finalApproved:turn.objective==="Independently review whether the task ending matches the effective goal",reason:"The recorded response window ended; the fixture has no further action in this attempt."}),sessionId:"review"};
    assert.equal(role,"lead");
    assert.equal(resume,"original-work");
    assert.equal(turn.objective,"Continue the original task.");
    assert.equal(JSON.parse(turn.message).kind,"follow-up");
    if(!readOnlyProgress){
      leadCalls++;
      checked++;
      if(leadCalls===1){
        assert.equal(reads,0,"the active Lead starts from the recorded notice and chooses the lookup itself");
        return decision({action:"control",instruction:"Check the bound recipient conversation for a new result."});
      }
      assert.equal(reads,1,"Lead requested the evidence before choosing the disposition");
      if(timely){
        ran++;
        return decision({action:"close",instruction:"Work verified"});
      }
      if(silent) return decision({action:"close",instruction:"The test message did not ask for a reply."});
      if(mode==="text") return decision({action:"close",blockedOwnerRef:ownerRef,text:"示例同事还没有回复迁移前的角色和当前报表权限。"});
      return decision({action:"close",blockedOwnerRef:ownerRef,blockedSummary:{blocker:"请示例同事在 18:30 前核对，但我还没收到迁移前的角色和当前报表权限。",ask:""}});
    }
    checked++;
    return decision({action:"control",instruction:"Check the bound recipient conversation for a new result."});
  })});
  assert.equal(await app.patrol(date(29)),undefined);
  assert.equal((await app.patrol(deadline))?.taskId,task.id);
  await app.waitForWork();
  assert.equal(checked,2);
  assert.equal(reads,1);
  assert.equal(ledger.task(task.id)?.phase,"closed");
  assert.equal(ledger.task(task.id)?.followUp,undefined);
  assert.equal(await app.patrol(date(45)),undefined);
  if(timely){
    assert.equal(ran,1);
    assert.equal(sends.length,0);
  } else if(silent){
    assert.equal(ran,0);
    assert.equal(sends.length,0);
    assert.match(ledger.task(task.id)?.closure?.reason??"",/did not ask for a reply/);
  } else {
    assert.equal(ran,0);
    assert.equal(sends.length,1);
    assert.equal(sends[0]?.conversationId,ownerRef.conversationId);
    assert.equal(sends[0]?.replyTo,ownerRef.messageId);
  assert.equal(sends[0]?.mentions,undefined);
    assert.match(sends[0]?.text??"",/示例同事.*迁移前的角色和当前报表权限/);
    assert.doesNotMatch(sends[0]?.text??"",/约好|北京/);
  }
});

for (const found of [false,true,"provider-rejected","transport-disconnected"] as const) test("the original Lead uses linked responsibility to choose a helper or notify the owner: "+found,async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-lead-duty-"));
  const ledger=new TaskLedger(join(dir,"tasks.sqlite")), store=new ChannelStore(join(dir,"channels.sqlite"));
  const deadline=date(30),ownerRef={...source,messageId:"task-owner"};
  const assignmentRef={...source,messageId:"explicit-duty"};
  const sends:SendIntent[]=[];
  let historyCalls=0, contentReviews=0;
  const channels=new ChannelGateway({store,adapters:[{
    id:"fixture",
    async history(){historyCalls++;return [];},
    async resolveDirectAssistanceRecipient(name){
      assert.equal(name,"Alice");
      return {channel:"fixture",conversationId:"verified-alice-room",recipientId:"alice"};
    },
    async send(intent){
      sends.push(intent);
      if(found==="transport-disconnected") throw new Error("Provider transport disconnected");
      if(found==="provider-rejected") return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"failed"};
      return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"new-help"};
    }
  }]});
  const app=new CCApplication({dataDir:dir,workspace:dir,channels,ledger,
    resources:async()=>({indexes:[found?"Directory: Alice is reachable; Bob generally owns databases.":"Directory: Bob's profile does not cover this database."]}),
    run:withReplyReview(async(options,turn)=>{
      if((options.role === "review" || options.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return decision({accepted:true,finalApproved:true,reason:"No reachable migration owner; end this attempt with the reported gap."});
      assert.equal(options.role,"lead");assert.equal(options.resume,"original-lead");assert.equal(historyCalls,0);
      assert.match(JSON.stringify(turn.history),/Alice owns the migration database for this task/);
      assert.match(options.guidance??"",/Directory:/);
      return decision(found?{action:"assist",assistance:{recipientName:"Alice",text:"Can you confirm the missing migration timestamp?",nextStep:"Compare the migration timestamp",checkAt:"2090-01-01T00:00:00Z"}}
        :{action:"close",blockedOwnerRef:ownerRef,blockedSummary:{blocker:"I can't reach the owner of the migration database.",ask:"Who has read access and can provide the migration timestamp?"}});
    }, async()=>{contentReviews++; throw new Error("Ordinary assistance must not start content review");})});
  t.after(async()=>{await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  channels.receive(incoming(source.messageId,"Check the migration."));
  channels.receive({...incoming(ownerRef.messageId,"I own this task."),senderId:"owner"});
  channels.receive(incoming(assignmentRef.messageId,"Alice owns the migration database for this task."));
  const task=ledger.createTask({id:"assigned-db",title:"Check migration",source});
  ledger.record(task.id,{kind:"add-source",source:ownerRef});
  ledger.record(task.id,{kind:"add-source",source:assignmentRef,requirement:true});
  ledger.record(task.id,{kind:"link-session",role:"lead",sessionId:"original-lead"});
  ledger.recordReceipt({id:"previous-wait",taskId:task.id,source,outcome:"sent",purpose:"assistance",messageId:"old-help",recipientId:"different-helper",
    assistance:{channel:"fixture",conversationId:"old-room",nextStep:"Get the missing timestamp",checkAt:deadline,requestedAt:date(1)}});
  assert.equal((await app.patrol(deadline))?.taskId,task.id);
  assert.equal(contentReviews,0);
  assert.equal(sends.length,1);
  if(found==="provider-rejected" || found==="transport-disconnected"){
    const receipt=ledger.receipt(sends[0]!.id);
    assert.equal(receipt?.purpose,"assistance");
    assert.equal(receipt?.outcome,found==="provider-rejected"?"failed":"unknown");
    assert.equal(sends[0]?.conversationId,"verified-alice-room");
    assert.notEqual(ledger.task(task.id)?.followUp?.plan.assignee,"alice","unconfirmed delivery must not create a person wait");
    return;
  }
  if(found){
    assert.equal(sends[0]?.conversationId,"verified-alice-room");
    const plan=ledger.task(task.id)?.followUp?.plan;
    assert.equal(plan?.kind,"person");
    assert.ok(plan?.kind==="person" && plan.receiptId!=="previous-wait");
  } else {
    assert.equal(sends[0]?.replyTo,ownerRef.messageId);
  assert.equal(sends[0]?.mentions,undefined);
    assert.match(sends[0]?.text??"",/read access.*migration timestamp/);
    assert.equal(ledger.task(task.id)?.followUp,undefined);
  }
});

test("patrol preserves the predecessor wake for a plan recorded before the ID was retired", {timeout:90000}, async t => {
  let observed=0,continued=false;
  const f=await fixture(t,request=>{
    const schema=request.tools?.find((tool:any)=>tool.name==="StructuredOutput")?.input_schema;
    const action=schema?.properties?.action?.enum;
    const last=JSON.stringify(request.messages.at(-1));
    if(action?.includes("work") && action?.includes("follow_up")){
      observed++;
      if(last.includes("timed"))return {type:"tool_use",id:"toolu_timed_noop",name:"StructuredOutput",input:{action:"ignore"}};
      assert.match(last,/prereq/);assert.match(last,/Verified prerequisite/);assert.match(last,/closed/);
      return {type:"tool_use",id:"toolu_predecessor_resume",name:"StructuredOutput",input:{action:"work",instruction:"Continue from the confirmed prerequisite"}};
    }
    if(schema?.properties?.decision){assert.match(last,/Verified prerequisite/);observed++;continued=true;return {type:"tool_use",id:"toolu_predecessor_closed",name:"StructuredOutput",input:{decision:{kind:"close",reason:"The prerequisite and dependent result are verified."}}};
    }
    if(action?.includes("ignore")){if(last.includes("timed"))observed++;return {type:"tool_use",id:"toolu_predecessor_ignore",name:"StructuredOutput",input:{action:"ignore"}};}
    return {type:"text",text:"Original dependent task history"};
  });
  let sid:string|undefined;
  for await(const event of startSession({...f,role:"lead",input:"Save the original dependent task history",maxTurns:2}))if(event.type==="result"&&event.subtype==="success")sid=event.session_id;
  assert.ok(sid);
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const channels=new ChannelGateway({store,adapters:[]});
  const app=new CCApplication({...f,channels,ledger});
  ledger.createTask({id:"prereq",title:"Approve release"});
  ledger.createTask({id:"dependent",title:"Verify release"});
  ledger.createTask({id:"timed",title:"Record on schedule"});
  ledger.record("dependent",{kind:"link-session",role:"lead",sessionId:sid});
  const plan={kind:"prerequisite",taskId:"prereq",assignee:"router",nextStep:"Verify against the prerequisite outcome",checkAt:date(20)} as const;
  ledger.record("dependent",{kind:"follow-up",plan,at:date(0)});
  ledger.record("timed",{kind:"follow-up",plan:{kind:"time",assignee:"router",nextStep:"Check the scheduled delivery",checkAt:date(6)},at:date(0)});
  try{
    await app.startRouter();
    assert.deepEqual(ledger.task("dependent")?.followUp?.plan,plan);
    assert.equal(await app.patrol(date(5)),undefined);
    ledger.record("prereq",{kind:"close",reason:"Verified prerequisite",at:date(7)});
    assert.equal((await app.patrol(date(8)))?.taskId,"timed");
    assert.equal((await app.patrol(date(8)))?.taskId,"dependent");
    await app.waitForWork();
    assert.ok(continued);assert.equal(ledger.task("dependent")?.sessions.lead,sid);
    assert.equal(ledger.task("dependent")?.phase,"closed");
    assert.equal(ledger.nextDue(date(22))?.taskId,"timed","A no-op stays pending without starving others");
    assert.equal(observed,2);
  }finally{await app.close();store.close();ledger.close();}
});

for (const assigned of [true, false]) test("assistance audit goes directly to the existing Lead and requires a real result: " + assigned, async t => {
  const dir=await mkdtemp(join(tmpdir(),"cc-assist-audit-"));
  const ledger=new TaskLedger(join(dir,"tasks.sqlite"));
  const store=new ChannelStore(join(dir,"channels.sqlite"));
  const sends: SendIntent[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    sends.push(intent);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"blocker-receipt"};
  }}]});
  t.after(async()=>{store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  ledger.createTask({id:"assistance-audit",title:"Check receipt",source,at:date(0)});
  if (assigned) ledger.record("assistance-audit", {kind:"link-session", role:"lead", sessionId:"the-original-lead"});
  ledger.recordReceipt({id:"unknown-audit-help",taskId:"assistance-audit",source,purpose:"assistance",outcome:"unknown",recipientId:"helper",
    assistance:{channel:source.channel,conversationId:source.conversationId,nextStep:"Read help",checkAt:date(30),requestedAt:date(1)},at:date(1)});
  let pass=0, handedToLead=false;
  const app=new CCApplication({dataDir:dir,workspace:dir,channels,ledger,run:withReplyReview(async ({role,resume},turn)=>{
    if((role === "review" || role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return decision({accepted:true,finalApproved:true,reason:"No delivery confirmation or available path remains; end this audit as blocked."});
    if(!assigned && role==="lead") {
      handedToLead=true;
      return {sessionId:"new-audit-lead",text:"The earlier assistance receipt is unresolved.",output:{decision:{kind:"close",reason:"The original assistance is unresolved."}},durationMs:1};
    }
    assert.equal(role,assigned ? "lead" : "router");
    if (assigned) assert.equal(resume,"the-original-lead");
    assert.equal(turn.objective,"Continue the original task.");
    assert.equal(JSON.parse(turn.message).kind,"interruption");
    assert.ok(turn.evidence?.some(line=>line.includes("No confirmed delivery")));
    assert.ok(turn.evidence?.some(line=>line.includes("unknown-audit-help")));
    if(++pass===1) return decision({action:"reply",text:"I checked"});
    if(pass===2) return decision({action:"follow_up",followUp:{kind:"time",assignee:"Bot",checkAt:date(40),nextStep:"Wait indefinitely"}});
    return decision({action:"close",blockedReport:"Could not verify delivery to the helper. The task remains blocked."});
  })});
  assert.equal(ledger.auditAssistance(date(2)),1);
  const notice=(await app.patrol(date(2)))!;
  assert.equal((await app.patrol(date(3)))?.id,notice.id);
  assert.equal(sends.length,0);
  if(!assigned) {
    await app.waitForWork();assert.ok(handedToLead,"Router handed the original unresolved task to a Lead instead of deciding its wait or closure");
    assert.equal(ledger.task("assistance-audit")?.sessions.lead,"new-audit-lead");
    return;
  }
  assert.equal(ledger.task("assistance-audit")?.interruption?.reason,"assistance-unconfirmed");
  assert.equal(ledger.task("assistance-audit")?.followUp,undefined);
  assert.equal((await app.patrol(date(4)))?.id,notice.id);
  assert.equal(sends.length,1);
  assert.equal(sends[0]?.conversationId,source.conversationId);
  assert.equal(ledger.task("assistance-audit")?.phase,"closed");
  assert.equal(await app.patrol(date(5)),undefined);
});

for (const mode of ["work", "pending", "revise"] as const) test("the original Lead owns pre-send recovery: " + mode, async t => {
  const providerPending=mode==="pending", revise=mode==="revise";
  const dir=await mkdtemp(join(tmpdir(),"cc-assist-route-recovery-"));
  const ledger=new TaskLedger(":memory:"),store=new ChannelStore(":memory:");
  const sent:SendIntent[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    sent.push(intent);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"sent"};
  }}]});
  ledger.createTask({id:"route-recovery",title:"Continue the original work",source});
  ledger.record("route-recovery",{kind:"start"});
  ledger.record("route-recovery",{kind:"work-complete",id:"saved-work",sessionId:"same-lead",reviewOwner:"lead",result:"Retained evidence"});
  ledger.record("route-recovery",{kind:"review",id:"saved-review",sessionId:"same-review",workEventId:"saved-work",accepted:true,finalApproved:false,requirements:"v1"});
  if(providerPending) assert.equal(store.reserve({id:"saved-work:assistance",channel:source.channel,conversationId:source.conversationId,state:"unknown"}),true);
  ledger.record("route-recovery",{id:"saved-work:assistance-route-unavailable",kind:"interrupted",reason:"assistance-failed",detail:"No provider send was attempted."});
  let decisions=0, executions=0;
  const app=new CCApplication({dataDir:dir,workspace:dir,channels,ledger,run:withReplyReview(async (options,turn)=>{
    if((options.role === "review" || options.role === "goal-review")) return {sessionId:"review",text:"",output:{accepted:false,reason:"Fixture stops after continuation"},durationMs:0,usage:{inputTokens:0,outputTokens:0}};
    assert.equal(options.resume,"same-lead");
    if(options.readOnlyProgress && turn.event==="ledger-notice"){
      decisions++;
      assert.match(turn.evidence?.join(" ")??"",/No provider send was attempted/);
      if(revise){
        return decision({action:"assist",assistance:{text:"Please share the observed timestamp.",nextStep:"Check timestamp",checkAt:"2091-01-01T00:00:00.000Z"}});
      }
      return decision({action:"work",instruction:"Continue the original task using the retained evidence"});
    }
    if (options.readOnlyProgress) return decision({action:"close"});
    if (turn.objective === "Continue the original task using the retained evidence") executions++;
    return {sessionId:"same-lead",text:"Continued from retained evidence",output:undefined,durationMs:0,usage:{inputTokens:0,outputTokens:0}};
  },async()=>{throw new Error("Ordinary recovery must not start content review");})});
  t.after(async()=>{await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  await app.patrol("2090-01-01T00:00:00.000Z");
  await app.waitForWork();
  if(revise){
    assert.equal(sent.length,0,"the first attempt had no feedback route");
    assert.equal(app.setAssistanceFallbackChannel("fixture",source.conversationId),true);
    await app.patrol("2090-01-01T00:01:00.000Z");
    await app.waitForWork();
  }
  assert.equal(decisions,revise?2:1);
  assert.equal(executions,mode==="work"?1:0);
  assert.equal(sent.length,revise?1:0);
  if(revise) assert.match(sent[0]!.text,/share the observed timestamp/);
  assert.equal(ledger.task("route-recovery")?.sessions.lead,"same-lead");
});

for (const needsHelp of [true, false]) test("existing task gives the original Lead the named outreach before sending: " + needsHelp, async t => {
  t.mock.timers.enable({apis: ["Date"], now: new Date("2027-01-03T05:10:00Z")});
  const dir = await mkdtemp(join(tmpdir(), "cc-assistance-lead-"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const sends: SendIntent[] = [];
  const channels = new ChannelGateway({ store, adapters: [{
    id: "fixture",
    async send(intent) {
      sends.push(intent);
      return { id: intent.id, channel: intent.channel, conversationId: intent.conversationId, state: "sent", messageId: "sent-" + sends.length };
    }
  }] });
  const task = ledger.createTask({ id: "existing", title: "Existing entitlement investigation", source });
  ledger.record(task.id, {kind:"link-session", role:"lead", sessionId:"original-lead"});
  ledger.record(task.id, {kind:"close", reason:"Missing prior entitlement snapshot"});
  let leadCalls = 0;
  const body = "麻烦核对一下变更前是否有导出权限，回有或没有就好。我用这个判断权限是不是这次变更丢的。";
  const request = "找负责的同事核对一下呢";
  const checkAt = "2027-01-03T14:00:00+08:00";
  const app = new CCApplication({ dataDir: dir, workspace: dir, channels, ledger,
    run: withReplyReview(async ({role,resume}, turn) => {
      if (turn.message !== request) return decision({action:"ignore"});
      if (role === "router") return decision({action:"assist", taskId:task.id,
        assistance: {...assistance, text:"Router draft asking for a database entry", checkAt: date(30)}});
      assert.equal(role,"lead");
      assert.equal(resume,"original-lead");
      assert.equal(turn.task,task.id);
      assert.match(turn.objective, /answer the current question, not the whole thread/i);
      assert.match(turn.objective, /one actionable ask/i);
      assert.match(turn.currentFacts!.join(" "), /Missing prior entitlement snapshot/);
      assert.equal(sends.length,0);
      leadCalls++;
      return { ...decision(needsHelp ? {action:"assist", assistance:{ ...assistance, recipientRef: unrelatedRef,
        text:body, nextStep:"Compare the entitlement", checkAt }} : {action:"reply",text:"已经核对过了，不用再问。"}), sessionId: "original-lead" };
    })
  });
  t.after(async () => { await app.close(); store.close(); ledger.close(); await rm(dir,{recursive:true,force:true}); });
  channels.receive({...incoming(recipientRef.messageId,"Earlier reply"),senderId:"helper"});
  await app.poll();
  channels.receive(incoming("named-help",request,source.conversationId,source.messageId));
  await app.poll(); await app.waitForControl();
  assert.equal(leadCalls,1);
  assert.equal(sends.length,1);
  assert.equal(ledger.tasks().length,1);
  assert.equal(ledger.task(task.id)?.sessions.lead,"original-lead");
  if (needsHelp) {
    assert.deepEqual(sends[0].mentions,["helper"],"a Lead rewrite cannot silently replace the selected recipient");
    assert.equal(sends[0].text,body);
    assert.equal(ledger.task(task.id)?.followUp?.plan.checkAt,"2027-01-03T06:00:00.000Z");
  } else {
    assert.deepEqual(sends[0].mentions ?? [],[]);
    assert.equal(sends[0].replyTo,"named-help");
    assert.equal(ledger.task(task.id)?.phase,"closed");
  }
  await app.poll(); await app.waitForControl();
  assert.equal(sends.length,1);
});

test("original Lead replaces an unconfirmed timer with reviewed assistance to a linked private channel",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-linked-help-"));
  const ledger=new TaskLedger(":memory:"),store=new ChannelStore(":memory:"),sent:SendIntent[]=[];
  const peer={channel:"private",conversationId:"alice-room",messageId:"prior"};
  const channels=new ChannelGateway({store,adapters:[{id:"private",
    privateRecipient:(id,conversationId)=>id==="alice"&&conversationId===peer.conversationId?{...peer,recipientId:id}:undefined,
    async send(intent){sent.push(intent);return {...intent,state:"sent",messageId:"confirmed-help"};}
  }]});
  let calls=0;
  const app=new CCApplication({dataDir:dir,workspace:dir,channels,ledger,run:withReplyReview(async(options,turn)=>{
    assert.equal(options.resume,"original-lead");
    if(++calls===1)return decision({action:"follow_up",followUp:{kind:"time",assignee:"Lead",nextStep:"Check permissions",checkAt:"2090-01-01T00:00:00Z"}});
    assert.equal(turn.objective,"Continue the original task.");
    assert.ok(turn.currentFacts?.some(x=>x.includes("The proposed follow-up was not recorded")));
    return decision({action:"assist",assistance:{recipientName:"Alice",text:"Please confirm the service access grant.",checkAt:"2090-01-01T00:00:00Z",nextStep:"Verify access"}});
  })});
  t.after(async()=>{await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  channels.receive({...incoming("prior","I handle access."),...peer,senderId:"alice",senderName:"Alice"});
  ledger.createTask({id:"case",source,title:"Verify access"});
  ledger.record("case",{kind:"add-source",source:peer});
  ledger.record("case",{kind:"start"});
  ledger.record("case",{kind:"work-complete",id:"w",sessionId:"original-lead",reviewOwner:"lead",result:"Not yet authorized"});
  ledger.record("case",{kind:"interrupted",reason:"disconnected",detail:"Resume decision"});
  await app.patrol("2029-01-01T00:00:00Z");
  assert.equal(calls,2);
  assert.equal(sent.length,1);
  assert.equal(sent[0]?.conversationId,peer.conversationId);
  const plan=ledger.task("case")?.followUp?.plan;
  assert.ok(plan?.kind==="person");
  assert.equal(plan.assignee,"alice");
  assert.equal(ledger.receipt(plan.receiptId)?.messageId,"confirmed-help");
  const agreed="2090-01-02T09:00:00.000Z";
  ledger.record("case",{kind:"add-source",source:{...peer,messageId:"agreed-time"}});
  ledger.record("case",{kind:"follow-up",plan:{...plan,checkAt:agreed}});
  assert.equal(ledger.task("case")?.followUp?.plan.checkAt,agreed);
  assert.equal(ledger.receipt(plan.receiptId)?.assistance?.checkAt,"2090-01-01T00:00:00.000Z");
});

test("one configured assistance fallback routes the named person privately and waits only after provider confirmation", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-assist-fallback-"));
  const store = new ChannelStore(join(dir,"channels.sqlite"));
  const ledger = new TaskLedger(join(dir,"tasks.sqlite"));
  t.after(async()=>{store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  const sent: SendIntent[] = [];
  let confirmed = false;
  const fallback: ChannelAdapter = {id:"helper-chat",
    async resolveDirectAssistanceRecipient(name) {
      return name==="Release Coordinator" ? {channel:"helper-chat",conversationId:"private-verified",recipientId:"coordinator"} : undefined;
    },
    async send(intent) {sent.push(intent);return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"pending",providerId:"accepted-only"};},
    async status(receipt) {return confirmed ? {...receipt,state:"sent",messageId:"remote-message"} : receipt;}
  };
  const inbound: ChannelAdapter = {id:"fixture",async send(intent){return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"original-channel-only"};}};
  const channels=new ChannelGateway({store,adapters:[inbound,fallback]});
  const run:ApplicationOptions["run"]=async ({role},turn)=>{
    assert.equal(role,"router");
    assert.ok(turn.evidence?.some(x=>x.includes('Outbound assistance fallback')&&x.includes('Release Coordinator')));
    return decision({action:"assist",title:turn.message,assistance:{text:"Who owns release verification?",nextStep:"Verify release",checkAt:date(30),
      recipientName:turn.message==="Named fallback"?"Release Coordinator":"Missing Person",privateOnly:true,
      ...(turn.message==="Unconfigured route"&&{channelId:"not-configured"})}});
  };
  const app=new CCApplication({dataDir:dir,workspace:dir,ledger,channels,run:withReplyReview(run),
    env:{CC_ASSISTANCE_FALLBACK_CHANNEL:"helper-chat",CC_ASSISTANCE_FALLBACK_RECIPIENT:"Release Coordinator"}});
  for(const [i,text] of ["Named fallback","Missing contact","Unconfigured route"].entries()){
    channels.receive(incoming("fallback-"+i,text)); await app.poll(); await app.waitForControl();
  }
  assert.equal(sent.length,1);assert.equal(sent[0].conversationId,"private-verified");
  assert.deepEqual(sent[0].mentions,["coordinator"]);
  const task=ledger.tasks().find(x=>x.title==="Named fallback")!;
  assert.equal(ledger.task(task.id)?.followUp,undefined);
  assert.equal(ledger.receipt(sent[0].id)?.outcome,"unknown");
  confirmed=true;await app.reconcileAssistance();
  assert.equal(ledger.task(task.id)?.followUp?.plan.kind,"person");
  assert.equal(sent.length,1);
});

import { createWebAPI } from "../src/console/web-api.ts";

test("channel settings show the deployment default and persist a live UI override including Off", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-assist-settings-"));
  const ledger = new TaskLedger(join(dir,"tasks.sqlite"));
  const fixture = (id: string, outbound: boolean): ChannelAdapter => ({id,
    async send() {assert.fail("changing settings must not send messages");},
    ...(outbound && {async resolveDirectAssistanceRecipient(){assert.fail("changing settings must not contact people");}})});
  const env = {CC_ASSISTANCE_FALLBACK_CHANNEL:"dingtalk",CC_DINGTALK_SUBSCRIPTIONS:JSON.stringify([{kind:"group",conversationId:"known-group"},{kind:"direct",conversationId:"known-dm"}])};
  const adapters = [fixture("dingtalk",true),fixture("private-chat",true),fixture("custom",false),fixture("web",false),{id:"ingress-only"}];
  function open() {
    const store = new ChannelStore(join(dir,"channels.sqlite"));
    const channels = new ChannelGateway({store,adapters});
    const app = new CCApplication({dataDir:dir,workspace:dir,ledger,channels,env});
    const {api} = createWebAPI({app,channels,ledger,adapters,dataDir:dir,workspace:dir,options:{env},knowledge:{skillsDir:dir}} as unknown as Parameters<typeof createWebAPI>[0]);
    const call = async (method: string, value?: unknown) => (await api({method,path:"/settings/channels/assistance-fallback",
      query:new URLSearchParams(),base:"http://127.0.0.1",sessionId:"test",body:async()=>value}))?.value;
    return {store,app,call};
  }
  let f = open();
  t.after(async()=>{f.store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  assert.deepEqual(await f.call("GET"),{channelId:"dingtalk",channels:["dingtalk","private-chat","custom","web"]});
  await assert.rejects(f.call("PUT",{channelId:"ingress-only"}),/ASSISTANCE_FALLBACK_CHANNEL_UNAVAILABLE/);
  await assert.rejects(f.call("PUT",{channelId:"unconfigured"}),/ASSISTANCE_FALLBACK_CHANNEL_UNAVAILABLE/);
  for (const [channelId,room,isPrivate] of [["dingtalk","known-group",false],["dingtalk","known-dm",true],["web","primary",true]] as const){
    const destinationId=JSON.stringify([channelId,room]);
    assert.deepEqual(await f.call("PUT",{channelId,destinationId}),{channelId,channels:["dingtalk","private-chat","custom","web"],destinationId,privateConversation:isPrivate});
  }
  assert.deepEqual(await f.call("PUT",{channelId:"custom"}),{channelId:"custom",channels:["dingtalk","private-chat","custom","web"]});
  await assert.rejects(f.call("PUT",{channelId:"dingtalk",destinationId:JSON.stringify(["dingtalk","unconfigured"])}),/ASSISTANCE_FALLBACK_CHANNEL_UNAVAILABLE/);
  await assert.rejects(f.call("PUT",{channelId:[]}),/INVALID_ASSISTANCE_FALLBACK/);
  assert.deepEqual(await f.call("PUT",{channelId:"private-chat"}),{channelId:"private-chat",channels:["dingtalk","private-chat","custom","web"]});
  assert.equal(f.app.assistanceFallbackSettings().channelId,"private-chat");
  f.store.close();f=open();
  assert.equal(f.app.assistanceFallbackSettings().channelId,"private-chat");
  assert.deepEqual(await f.call("PUT",{channelId:null}),{channelId:null,channels:["dingtalk","private-chat","custom","web"]});
  f.store.close();f=open();
  assert.equal(f.app.assistanceFallbackSettings().channelId,null);
});

test("a configured group can be the fallback when a private request has no direct route", async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-group-fallback-"));
  const store=new ChannelStore(join(dir,"channels.sqlite"));
  const ledger=new TaskLedger(join(dir,"tasks.sqlite"));
  t.after(async()=>{store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  const sends:SendIntent[]=[];
  const make=(id:string):ChannelAdapter=>({id,async send(intent){
    sends.push(intent);return {id:intent.id,channel:id,conversationId:intent.conversationId,state:"sent",messageId:intent.id+"-remote"};
  }});
  const channels=new ChannelGateway({store,adapters:[make("dingtalk"),make("fixture")]});
  const run:ApplicationOptions["run"]=async({role},turn)=>{
    assert.equal(role,"router");
    if(turn.message==="First observed message")return decision({action:"ignore"});
    return decision({action:"assist",title:turn.message,assistance:{...(turn.message==="Group is fine" && {recipientName:"Group Helper"}),text:"Can you confirm the release?",
      nextStep:"Confirm release",checkAt:date(30),privateOnly:turn.message==="Must be private"}});
  };
  const app=new CCApplication({dataDir:dir,workspace:dir,ledger,channels,run:withReplyReview(run)});
  assert.equal(app.setAssistanceFallbackChannel("dingtalk","known-group"),true);
  channels.receive({...incoming("observed","First observed message","known-group"),channel:"dingtalk",senderId:"group-helper-id",senderName:"Group Helper"});
  await app.poll();
  channels.receive(incoming("group-allowed","Group is fine"));
  await app.poll();await app.waitForControl();
  channels.receive(incoming("group-unnamed","Fallback without a person"));
  await app.poll();await app.waitForControl();
  channels.receive(incoming("group-forbidden","Must be private"));
  await app.poll();await app.waitForControl();
  const groupSends=sends.filter(x=>x.conversationId==="known-group");
  assert.equal(groupSends.length,3);
  assert.deepEqual(groupSends[0]?.mentions,["group-helper-id"]);
  assert.equal(groupSends[1]?.mentions,undefined);
  assert.equal(groupSends[2]?.mentions,undefined);
  assert.equal(ledger.tasks().find(x=>x.title==="Fallback without a person")?.followUp?.plan.kind,"person");
  assert.equal(ledger.tasks().find(x=>x.title==="Group is fine")?.followUp?.plan.kind,"person");
  assert.equal(ledger.tasks().find(x=>x.title==="Must be private")?.followUp?.plan.kind,"person");
});

test("a saved Feishu fallback needs confirmed p2p evidence to be private", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-feishu-fallback-"));
  const store = new ChannelStore(":memory:");
  const ledger = new TaskLedger(":memory:");
  t.after(async () => { store.close(); ledger.close(); await rm(dir, {recursive:true, force:true}); });
  const channels = new ChannelGateway({store, adapters:[{id:"feishu", async send(){ throw Error("unexpected send"); }}]});
  const app = new CCApplication({dataDir:dir, workspace:dir, ledger, channels});
  for (const type of ["chat-room", "chat", undefined] as const) {
    const id = "oc_" + type;
    assert.equal(app.setAssistanceFallbackChannel("feishu", id, true), true);
    store.receive({...incoming("one", "test", id), channel:"feishu", conversationType:type});
    assert.equal(app.assistanceFallbackSettings().privateConversation, type === "chat");
  }
});

for (const type of ["chat","chat-room",undefined] as const) test("Feishu Lead receives stored audience without content review: "+type, async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-feishu-review-"));
  const store = new ChannelStore(":memory:"), ledger = new TaskLedger(":memory:");
  const channels = new ChannelGateway({store, adapters:[{id:"feishu",async send(intent){
    return {...intent,state:"sent",messageId:"sent"};
  }}]});
  const ref = {...source,channel:"feishu"};
  store.receive({...incoming(ref.messageId,"Initial request"),channel:"feishu",conversationType:type});
  channels.acknowledge(store.nextBatch(1).map(e=>e.sequence));
  const task = ledger.createTask({id:"existing",title:"Existing investigation",source:ref});
  ledger.record(task.id,{kind:"link-session",role:"lead",sessionId:"original-lead"});
  ledger.record(task.id,{kind:"close",reason:"Already resolved"});
  let evidence: string | undefined;
  const app = new CCApplication({dataDir:dir,workspace:dir,channels,ledger,
    run:withReplyReview(async ({role},turn)=>{
      if(role==="router") return decision({action:"assist",taskId:task.id,assistance});
      evidence=[...(turn.evidence??[]),...(turn.currentFacts??[])].find(line=>line.includes("Conversation facts"));
      return {...decision({action:"reply",text:"Already confirmed."}),sessionId:"original-lead"};
    },async()=>assert.fail("Content review must not run"))});
  t.after(async()=>{await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  channels.receive({...incoming("follow-up","Please check again",ref.conversationId,ref.messageId),channel:"feishu"});
  await app.poll();
  await app.waitForControl();
  assert.ok(evidence);
  assert.match(evidence,/feishu/);
  assert.ok(evidence.includes(ref.conversationId));
  if(type) assert.ok(evidence.includes(type));
});

test("assistance deadline reports to the original task source, not the helper receipt route", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-assist-original-report-"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const original = { channel: "fixture", conversationId: "requester-room", messageId: "requester-message" };
  const helper = { channel: "fixture", conversationId: "cui-si-room", messageId: "helper-message" };
  const deadline = date(30);
  const sends: SendIntent[] = [];
  const channels = new ChannelGateway({ store, adapters: [{
    id: "fixture",
    async send(intent) {
      sends.push(intent);
      return { id: intent.id, channel: intent.channel, conversationId: intent.conversationId, state: "sent" as const, messageId: "blocked-report" };
    },
    async history(room) {
      assert.equal(room, helper.conversationId);
      return [];
    }
  }] });
  t.after(async () => { store.close(); ledger.close(); await rm(dir, { recursive: true, force: true }); });
  channels.receive({ ...incoming(original.messageId, "Original request", original.conversationId), senderId: "requester" });
  channels.receive({ ...incoming(helper.messageId, "Helper request", helper.conversationId), senderId: "cui-si" });
  const task = ledger.createTask({ id: "original-report-route", title: "Route the blocked report", source: original });
  ledger.record(task.id, { kind: "link-session", role: "lead", sessionId: "original-lead" });
  ledger.recordReceipt({
    id: "helper-assistance", taskId: task.id, source: original, outcome: "sent", purpose: "assistance",
    messageId: "helper-request", recipientId: "cui-si", at: date(4),
    assistance: { channel: "fixture", conversationId: helper.conversationId, nextStep: "Return the missing fact",
      checkAt: deadline, requestedAt: date(3), recipientName: "翠丝", requestText: "Please check the issue.",
      blockingReason: "The helper has not returned the missing fact." }
  });
  let leadCalls = 0;
  const app = new CCApplication({ dataDir: dir, workspace: dir, channels, ledger, run: withReplyReview(async ({ role, readOnlyProgress }, turn) => {
    if (role === "review" || role === "goal-review") return { ...decision({ accepted: true, finalApproved: turn.objective === "Independently review whether the task ending matches the effective goal", reason: "The helper did not return a result." }), sessionId: "review" };
    assert.equal(role, "lead");
    if (readOnlyProgress) return decision({ action: "control", instruction: "Check the helper conversation." });
    leadCalls++;
    if (leadCalls === 1) return decision({ action: "control", instruction: "Check the helper conversation." });
    return decision({ action: "close", text: "The helper did not return the missing fact.", instruction: "Blocked by missing helper evidence." });
  }) });
  assert.equal((await app.patrol(deadline))?.taskId, task.id);
  await app.waitForWork();
  assert.equal(sends.length, 1);
  assert.equal(sends[0]?.conversationId, original.conversationId);
  assert.equal(sends[0]?.replyTo, original.messageId);
  assert.notEqual(sends[0]?.conversationId, helper.conversationId);
});
