import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {fixture} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";
import {replyTimeLabel} from "../src/reply-time.ts";

for(const mode of ["completion","progress","concurrent-wait","pending"] as const)test("idle promised progress uses original Lead and its direct gateway: "+mode,{timeout:60000},async t=>{
 const source={channel:"fixture",conversationId:"room",messageId:"original"},taskId="idle-estimate",seed="Original Lead retained the verified signed calculation context.";
 const due=new Date(Date.now()-60000).toISOString(),revised=new Date(Date.now()+300000).toISOString();
 const progress=mode==="progress",concurrent=mode==="concurrent-wait",pending=mode==="pending",report=concurrent?"Waiting for the helper; I will report again by "+replyTimeLabel(revised)+".":progress?"Access is restored; the next calculation should be finished by "+replyTimeLabel(revised)+".":"The result is not ready yet; the final comparison is still pending.";
 const commitments=concurrent?{expectedAt:null,checkInAt:revised}:progress?{expectedAt:revised,checkInAt:null}:undefined;
 let ledger!:TaskLedger,dueTurns=0,nativeTurns=0,legacyTurns=0,confirmed=!pending,statusCalls=0;
 const sent:{id:string;text:string;replyTo?:string}[]=[];
 const f=await fixture(t,r=>{
  const last=JSON.stringify(r.messages.at(-1)),all=JSON.stringify(r.messages);
  if(last.includes(seed)&&!last.includes("ledger-notice"))return {type:"text",text:"Saved the original calculation context."};
  const isNative=r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send");
  if(isNative&&all.includes("toolu_due_direct")){assert.match(last,pending?/pending/:/due-confirmed/);return {type:"text",text:report};}
  dueTurns++;
  if(concurrent)ledger.recordReceipt({id:"helper-asked",taskId,source,outcome:"sent",purpose:"assistance",messageId:"assistance-sent",recipientId:"helper",assistance:{channel:source.channel,conversationId:source.conversationId,nextStep:"Check their answer",requestedAt:new Date().toISOString(),checkAt:revised}});
  if(isNative){nativeTurns++;assert.match(all,/Original Lead retained the verified signed calculation context/);assert.match(last,/ledger-notice/);assert.match(last,progress?/checkInAt/:/expectedAt/);return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_due_direct",input:{packet:JSON.stringify({text:report,route:"room",replyTo:"original",final:false,disposition:{action:"reply"},...(commitments&&{commitments})})}};}
  legacyTurns++;return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_legacy",input:{outline:{conclusion:report},text:report,...(commitments&&{commitments})}};
 });
 let originalLead:string|undefined;for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")originalLead=e.session_id;assert.ok(originalLead);
 ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));const store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
 const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({id:i.id,text:i.text,replyTo:i.replyTo});return confirmed?{id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"due-confirmed"}:{id:i.id,channel:i.channel,conversationId:i.conversationId,state:"pending",providerId:"accepted-due"};},async status(r){statusCalls++;assert.equal(r.providerId,"accepted-due");return confirmed?{...r,state:"sent",messageId:"due-confirmed"}:r;}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  const at=Date.now();store.receive({...source,senderId:"owner",text:"Verify the signed calculation.",kind:"message",revision:"1",occurredAt:at},at,true);
  ledger.createTask({id:taskId,source,title:"Check fixture"});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:originalLead});ledger.record(taskId,{kind:"estimate",expectedAt:due,progressOnly:progress});
  const promise={id:"original-promise",taskId,source,outcome:"unknown" as const,promisedAt:due};
  ledger.recordReceipt(promise);await app.patrol();await app.waitForWork();assert.equal(sent.length,0);assert.equal(dueTurns,0);
  ledger.recordReceipt({...promise,outcome:"sent",messageId:"promise-confirmed"});
  const notice=ledger.nextEstimateDue()!;assert.ok(notice);
  await app.patrol();await app.waitForWork();await app.waitForPatrol();await app.patrol();await app.waitForWork();await app.waitForPatrol();
  assert.deepEqual([nativeTurns,legacyTurns,dueTurns],[1,0,1],JSON.stringify({sent,events:app.snapshot().events.filter(e=>e.state==="failed").slice(0,10)}));
  const done=ledger.task(taskId)!;assert.equal(done.sessions.lead,originalLead);assert.equal(done.phase,"queued");assert.equal(done.delivery,undefined);
  assert.deepEqual(sent,[{id:notice.id+":reply",text:report,replyTo:"original"}]);if(pending){assert.equal(ledger.receipt(notice.id+":reply")?.outcome,"unknown");assert.ok(statusCalls>0);assert.equal(ledger.nextEstimateDue()?.id,notice.id,"unconfirmed commitment remains visible to its original Lead");confirmed=true;await app.reconcileReplies();await app.patrol();await app.waitForWork();await app.waitForPatrol();assert.equal(sent.length,1);assert.equal(dueTurns,1);}
  assert.equal(ledger.receipt(notice.id+":reply")?.outcome,"sent");assert.equal(ledger.nextEstimateDue(),undefined);
  if(concurrent){assert.equal(done.followUp?.plan.checkAt,revised);assert.equal(done.expectedAt,undefined);assert.equal(done.checkInAt,revised);}
  else if(progress){assert.equal(done.expectedAt,revised);assert.equal(done.checkInAt,undefined);}
  assert.equal(ledger.events(taskId).filter(e=>e.kind==="start").length,0);
 }finally{await app.close();store.close();ledger.close();}
});

test("a failed due report is presented to the original Lead, which chooses a new send",{timeout:90000},async t=>{
 const taskId="failed-estimate",source={channel:"fixture",conversationId:"room",messageId:"original"},seed="Remember the original due-report task.",report="The comparison is still being verified.";
 const due=new Date(Date.now()-60000).toISOString();const sent:string[]=[];
 const f=await fixture(t,r=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1));
  if(last.includes(seed)&&!last.includes("ledger-notice"))return {type:"text",text:"Original task remembered."};
  const send=(id:string)=>({type:"tool_use",name:"mcp__channel_gateway__send",id,input:{packet:JSON.stringify({text:report,route:"room",replyTo:"original",final:false,disposition:{action:"reply"}})}});
  assert.ok(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send"));
  if(!all.includes("toolu_failed_estimate_first"))return send("toolu_failed_estimate_first");
  if(last.includes("Earlier send attempts for this promise:")&&!all.includes("toolu_failed_estimate_retry")){assert.match(last,/failed/);return send("toolu_failed_estimate_retry");}
  return {type:"text",text:"I have the actual attempt result."};
 });
 let sid:string|undefined;for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push(i.id);return {id:i.id,channel:i.channel,conversationId:i.conversationId,...(sent.length===1?{state:"failed" as const,reason:"fixture unavailable"}:{state:"sent" as const,messageId:"retry-confirmed"})};}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  const at=Date.now();store.receive({...source,senderId:"owner",text:"Original task.",kind:"message",revision:"1",occurredAt:at},at,true);ledger.createTask({id:taskId,source,title:seed});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:sid});ledger.record(taskId,{kind:"estimate",expectedAt:due});ledger.recordReceipt({id:"promise",taskId,source,outcome:"sent",messageId:"promise-confirmed",promisedAt:due});
  const notice=ledger.nextEstimateDue()!;assert.ok(notice);await app.patrol();await app.waitForWork();await app.waitForPatrol();assert.equal(sent.length,1);assert.equal(ledger.receipt(sent[0]!)?.outcome,"failed");assert.equal(ledger.nextEstimateDue()?.id,notice.id);
  await app.patrol();await app.waitForWork();await app.waitForPatrol();assert.equal(sent.length,2);assert.notEqual(sent[0],sent[1]);assert.equal(ledger.receipt(sent[1]!)?.messageId,"retry-confirmed");assert.equal(ledger.nextEstimateDue(),undefined);assert.equal(ledger.task(taskId)?.sessions.lead,sid);assert.equal(ledger.task(taskId)?.phase,"queued");
 }finally{await app.close();store.close();ledger.close();}
});
