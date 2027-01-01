import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const scenario of ["confirmed","pending-wait","pending-complete"] as const)test("different required final destinations have independent receipts: "+scenario,{timeout:90000},async t=>{
 const pending=scenario!=="confirmed";
 const request="Return the same synthetic result to both explicitly named recipients.",result="Verified total: 73.";
 const a={channel:"fixture",conversationId:"recipient-a",messageId:"anchor-a"},b={channel:"fixture",conversationId:"recipient-b",messageId:"request-b"};
 const send=(id:string,route:string,replyTo:string)=>({type:"tool_use",name:"mcp__channel_gateway__send",id,input:{packet:JSON.stringify({text:result,route,replyTo,final:true,disposition:{action:"reply"}})}});
 const f=await fixture(t,(r,i)=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1));
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   if(!all.includes("toolu_mf_a"))return send("toolu_mf_a",a.conversationId,a.messageId);
   if(!all.includes("toolu_mf_b")){assert.match(last,pending?/pending|unknown/:/receipt-a/);return send("toolu_mf_b",b.conversationId,b.messageId);}
   assert.match(last,/receipt-b/,"distinct recipient B must have its own provider receipt");
   if(!all.includes("toolu_mf_repeat"))return send("toolu_mf_repeat",b.conversationId,b.messageId);
   assert.match(last,/receipt-b/,"same exact packet retains B's own receipt");
   return {type:"tool_use",name:"StructuredOutput",id:"toolu_mf_settle",input:scenario==="pending-wait"?{decision:{kind:"wait",reason:"A is not confirmed yet."},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",condition:"Confirm pending provider A",assignee:"Provider A",nextStep:"Verify original receipt; no resend",checkAt:"2090-01-01T00:00:00Z"}}}:{decision:{kind:"complete",reason:result}}};
  }
  const publication=preparedRouterSend(r,"toolu_mf_assign_"+i);if(publication)return publication;
  if(last.includes("toolu_mf_assign_"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_mf_ignore_"+i,input:{action:"ignore"}};
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_mf_route",input:{action:"lead",title:"Two required recipients",instruction:request}};
 });
 const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));let confirmed=false;
 const sent:{id:string;conversationId:string;text:string;replyTo?:string}[]=[];
 const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push(i);return {id:i.id,channel:i.channel,conversationId:i.conversationId,...(pending&&i.conversationId===a.conversationId?{state:"pending" as const,providerId:"provider-a"}:{state:"sent" as const,messageId:i.conversationId===a.conversationId?"receipt-a":"receipt-b"})};},async status(r){return confirmed?{...r,state:"sent",messageId:"receipt-a"}:r;}}]});
 const app=new CCApplication({...f,channels,ledger});
 try{
  store.receive({...a,senderId:"a",privateConversation:true,text:"Synthetic recipient A",kind:"message",revision:"1",occurredAt:Date.now()-10000},Date.now()-10000,true);
  await app.startRouter();channels.receive({...b,senderId:"b",privateConversation:true,text:request,kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForWork();const task=ledger.tasks()[0]!;
  assert.equal(sent.length,2);assert.deepEqual(sent.map(i=>i.conversationId),[a.conversationId,b.conversationId]);assert.notEqual(sent[0]!.id,sent[1]!.id);assert.equal(ledger.receipt(sent[0]!.id)?.source.conversationId,a.conversationId);assert.equal(ledger.receipt(sent[1]!.id)?.source.conversationId,b.conversationId);assert.equal(ledger.receipt(sent[1]!.id)?.messageId,"receipt-b");
  if(pending){assert.equal(task.phase,"running");assert.equal(ledger.receipt(sent[0]!.id)?.outcome,"unknown");if(scenario==="pending-wait")assert.ok(task.followUp);else assert.equal(task.interruption,undefined);confirmed=true;await app.reconcileDeliveries();assert.equal(ledger.receipt(sent[0]!.id)?.messageId,"receipt-a");assert.equal(ledger.task(task.id)?.phase,scenario==="pending-wait"?"running":"delivered","complete decision is effective after both receipts; wait remains Lead-owned");}
  else {assert.equal(task.phase,"delivered");assert.equal(ledger.receipt(sent[0]!.id)?.messageId,"receipt-a");}
  assert.equal(sent.length,2);assert.equal(ledger.task(task.id)?.sessions.lead,task.sessions.lead);assert.equal(ledger.tasks().length,1);assert.equal(store.pendingCount(),0);
 }finally{await app.close();store.close();ledger.close();}
});
