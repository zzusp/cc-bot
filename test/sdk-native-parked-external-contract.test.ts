import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

test("two unchanged actual external checks close quiet, then late cross-conversation evidence resumes the same native Lead",{timeout:90000},async t=>{
 const taskId="parked-external",source={channel:"fixture",conversationId:"owner-room",messageId:"original"},seed="Seed original artifact calculation owner.";
 const old=new Date(Date.now()-120000).toISOString(),initialAt=new Date(Date.now()-60000).toISOString(),latestAt=new Date(Date.now()+120000).toISOString(),ask="Provide the signed artifact.",fresh="The signed build artifact is ready: 73.",final="Artifact verified: 73.";
 const initial={kind:"person" as const,assignee:"alice",receiptId:"help",nextStep:"verify build artifact",checkAt:initialAt},lastPlan={...initial,checkAt:latestAt,lastCheck:true};
 let checks=0,lookups=0,executions=0;const sent:{text:string;room:string;replyTo?:string}[]=[];
 const f=await fixture(t,r=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1)),schema=r.tools?.find((x:any)=>x.name==="StructuredOutput")?.input_schema,action=schema?.properties?.action?.enum;
  if(last.includes(seed)&&!all.includes("Ledger notice")&&!all.includes(fresh))return {type:"text",text:"Original artifact request was retained."};
  const pub=preparedRouterSend(r,"toolu_parked_assign");if(pub)return pub;
  if(last.includes("toolu_parked_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_parked_ignore",input:{action:"ignore"}};
  if(action?.includes("control")&&action?.includes("work")&&last.includes("Recorded request and deadline:"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_parked_lookup_"+(checks+1),input:{action:"control",instruction:"Read the recorded assistance conversation"}};
  if(action?.includes("work")&&last.includes("Recorded request and deadline:")){
   assert.match(last,/Checked the recorded assistance conversation/);checks++;
   return {type:"tool_use",name:"StructuredOutput",id:"toolu_parked_decision_"+checks,input:checks===1?{action:"follow_up",followUp:lastPlan}:{action:"close",waiting:true,instruction:"Artifact still missing after final check."}};
  }
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   if(last.includes("Recorded request and deadline:")&&!all.includes(fresh)){
     assert.match(last,/Checked the recorded assistance conversation/);checks++;
     return {type:"tool_use",name:"StructuredOutput",id:"toolu_parked_decision_"+checks,input:checks===1?{decision:{kind:"wait",reason:"Artifact still missing"},update:{action:"follow_up",plan:lastPlan}}:{decision:{kind:"close",waiting:true,reason:"Artifact still missing after final check."}}};
   }
   assert.ok(all.includes(seed)&&all.includes(fresh));assert.match(all,/Original unresolved waiting condition/);
   if(!all.includes("toolu_parked_final")){executions++;return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_parked_final",input:{packet:JSON.stringify({text:final,route:"owner-room",replyTo:"original",final:true,disposition:{action:"reply"}})}};}
   assert.match(last,/artifact-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_parked_complete",input:{decision:{kind:"complete",reason:final}}};
  }
  if(last.includes("<message>"+fresh+"</message>"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_parked_resume",input:{action:"lead",taskId,resume:true,instruction:"Use the newly available verified artifact."}};
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_parked_other",input:{action:"ignore"}};
 });
 let sid:string|undefined;for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const channels=new ChannelGateway({store,adapters:[{id:"fixture",async history(room){lookups++;assert.equal(room,"helper-room");return [];},async send(i){sent.push({text:i.text,room:i.conversationId,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:i.id==="help"?"help-sent":"artifact-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  store.receive({...source,senderId:"owner",text:"Await the signed build artifact.",kind:"message",revision:"1",occurredAt:Date.parse(old)},Date.parse(old),true);ledger.createTask({id:taskId,title:"Await artifact",source,at:old});ledger.record(taskId,{kind:"start",at:old});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:sid,at:old});
  const out=await channels.send({id:"help",channel:"fixture",conversationId:"helper-room",text:ask});assert.equal(out.state,"sent");
  ledger.recordReceipt({id:"help",taskId,source,outcome:"sent",purpose:"assistance",recipientId:"alice",messageId:"help-sent",at:old,assistance:{channel:"fixture",conversationId:"helper-room",nextStep:initial.nextStep,checkAt:initialAt,requestedAt:old,requestText:ask}});
  await app.patrol(new Date().toISOString());await app.waitForWork();await app.waitForPatrol();assert.equal(checks,1);assert.equal(lookups,1);assert.deepEqual(ledger.task(taskId)?.followUp?.plan,lastPlan);assert.equal(ledger.task(taskId)?.phase,"running");assert.equal(sent.length,1);
  await app.patrol(latestAt);await app.waitForWork();await app.waitForPatrol();const closed=ledger.task(taskId)!;assert.equal(checks,2);assert.equal(lookups,2);assert.equal(closed.phase,"closed");assert.equal(closed.delivery,undefined);assert.equal(closed.followUp,undefined);assert.deepEqual(closed.closure?.waiting,lastPlan);assert.equal(sent.length,1);
  await app.patrol(new Date(Date.parse(latestAt)+600000).toISOString());await app.waitForWork();assert.equal(checks,2);
  channels.receive({channel:"fixture",conversationId:"other-room",messageId:"progress",senderId:"alice",text:fresh,kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForControl();await app.waitForWork();
  const done=ledger.task(taskId)!;assert.equal(executions,1);assert.equal(ledger.tasks().length,1);assert.equal(done.sessions.lead,sid);assert.equal(done.phase,"delivered",JSON.stringify({done,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(done.interruption,undefined);assert.ok(ledger.events(taskId).some(e=>e.kind==="resume"));assert.deepEqual(ledger.events(taskId).find(e=>e.kind==="close"&&e.waiting)?.waiting,lastPlan);assert.deepEqual(sent,[{text:ask,room:"helper-room",replyTo:undefined},{text:final,room:"owner-room",replyTo:"original"}]);assert.equal(store.pendingCount(),0);
 }finally{await app.close();store.close();ledger.close();}
});
