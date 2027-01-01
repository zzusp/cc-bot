import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const mode of ["replace","refused","recall-only","standalone"] as const) test("task-owned correction stays with the original Lead: "+mode,{timeout:90000},async t=>{
 const refusal=mode==="refused",recallOnly=mode==="recall-only",standalone=mode==="standalone";
 const initial="Calculate the provisional total 120 and wait for the requester correction.",updated=standalone?"The task requirement changed: use 102 instead of 120. Send the corrected result once; no need to retract the earlier answer.":recallOnly?"Recall the prior task message from the other conversation. Do not send a replacement; close this task.":"Correct the original total from 120 to 102, retract the old task message and finish.",oldText="Provisional result: 120",newText="Correction: 120 was incorrect. 102 is correct.";
 let priorId="",taskId="",receivedCorrection=false,observedFailure=false;
 const f=await fixture(t,(request,i)=>{
  const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
  const pub=preparedRouterSend(request,"toolu_correction_pub_"+i);if(pub)return pub;
  if(last.includes("toolu_correction_pub_")&&!last.includes("<turn>"))return {type:"tool_use",id:"toolu_correction_idle_"+i,name:"StructuredOutput",input:{action:"ignore"}};
  if(last.includes("Structured output provided successfully")&&!last.includes("<turn>"))return {type:"text",text:"Recorded."};
  if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
   const send=(id:string,text:string,final:boolean,correct=false)=>({type:"tool_use",id,name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text,route:"room",replyTo:final?"corrected":"original",disposition:{action:"reply"},final,...(correct?{correction:{receiptId:priorId,replacement:text}}:{})})}});
   if(all.includes(updated)){
    receivedCorrection=true;
    if(standalone){
     assert.match(all+JSON.stringify(request.system),/only when you choose the combined recall-and-replace operation/);
     assert.match(all+JSON.stringify(request.system),/do not make recall a prerequisite for an independently appropriate reply/);
     if(!all.includes("toolu_correction_standalone"))return send("toolu_correction_standalone",newText,true);
     assert.match(last,/corrected-confirmed/);return {type:"tool_use",id:"toolu_correction_standalone_done",name:"StructuredOutput",input:{decision:{kind:"complete",reason:"Corrected total 102 sent"}}};
    }
    if(recallOnly){
     if(!all.includes("toolu_task_recall_only")){assert.ok(request.tools.some((x:any)=>x.name==="mcp__channel_gateway__recall"));return {type:"tool_use",id:"toolu_task_recall_only",name:"mcp__channel_gateway__recall",input:{receiptId:priorId}};}
     assert.match(last,/recalled/);return {type:"tool_use",id:"toolu_task_recall_finish",name:"StructuredOutput",input:{decision:{kind:"close",reason:"Original message recalled at requester request"}}};
    }
    if(!all.includes("toolu_correction_attempt")){assert.match(all,new RegExp(priorId.replaceAll(":","\\:")));return send("toolu_correction_attempt",newText,true,true);}
    if(refusal&&!all.includes("toolu_correction_notice")){assert.match(last,/correction-recall-unconfirmed/);assert.match(last,/synthetic refused/);observedFailure=true;return send("toolu_correction_notice",newText,true);}
    assert.match(last,/corrected-confirmed/);return {type:"tool_use",id:"toolu_correction_complete",name:"StructuredOutput",input:{decision:{kind:"complete",reason:"Corrected total 102 sent"}}};
   }
   if(!all.includes("toolu_correction_initial"))return send("toolu_correction_initial",oldText,false);
   return {type:"tool_use",id:"toolu_correction_wait",name:"StructuredOutput",input:{decision:{kind:"wait",reason:"Requester will confirm"},update:{action:"follow_up",plan:{kind:"time",trigger:"agreed",condition:"Requester correction",assignee:"requester",nextStep:"Check the agreed confirmation",checkAt:"2090-01-01T01:00:00Z"}}}};
  }
  if(last.includes(updated)&&standalone)return {type:"tool_use",id:"toolu_correction_standalone_route",name:"StructuredOutput",input:{action:"lead",taskId,instruction:updated}};
  if(last.includes(updated))return {type:"tool_use",id:"toolu_correction_router",name:"StructuredOutput",input:{action:"correct",correction:{receiptId:priorId,...(!recallOnly&&{replacement:newText})}}};
  return {type:"tool_use",id:"toolu_correction_route_"+i,name:"StructuredOutput",input:{action:"lead",title:"Original correction fixture",instruction:initial}};
 });
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const sends:any[]=[];const recalls:string[]=[];
 const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){const messageId=sends.length?"corrected-confirmed":"original-confirmed";sends.push({...i,messageId});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId};},async recall(r){recalls.push(r.id);return refusal?{...r,recallFailure:{code:403,reason:"synthetic refused"}}:{...r,state:"recalled"};}}]});const app=new CCApplication({...f,channels,ledger});
 const receive=(messageId:string,text:string,replyTo?:string,conversationId="room")=>channels.receive({channel:"fixture",conversationId,kind:"message",revision:"1",senderId:"requester",occurredAt:Date.now(),messageId,text,...(replyTo?{replyTo}:{})});
 try{await app.startRouter();receive("original",initial);await app.poll();await app.waitForWork();const original=ledger.tasks()[0]!;assert.ok(original.sessions.lead);assert.ok(original.followUp);assert.equal(sends.length,1);priorId=sends[0].id;taskId=original.id;receive("corrected",updated,recallOnly?undefined:"original-confirmed",recallOnly?"other-room":"room");await app.poll();await app.waitForWork();const done=ledger.task(original.id)!;
  assert.ok(receivedCorrection,JSON.stringify({done,recalls,sends}));assert.equal(observedFailure,refusal);assert.equal(done.sessions.lead,original.sessions.lead);assert.equal(ledger.tasks().length,1);assert.ok(["closed","delivered"].includes(done.phase),JSON.stringify(done));assert.deepEqual(recalls,standalone?[]:[priorId]);assert.equal(store.receipt(priorId)?.state,refusal||standalone?"sent":"recalled");assert.deepEqual(sends.map(i=>i.text),recallOnly?[oldText]:[oldText,newText]);if(!recallOnly)assert.equal(ledger.receipt(sends[1].id)?.messageId,"corrected-confirmed");assert.ok(app.snapshot().events.some(e=>e.kind==="lead.channel.send"&&e.taskId===done.id));
 }finally{await app.close();ledger.close();store.close();}
});
