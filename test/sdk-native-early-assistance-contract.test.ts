import assert from "node:assert/strict";
import {join} from "node:path";
import test from "node:test";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import type {SendIntent} from "../src/channels/types.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const early of [false,true])test("quoted assistance reply follows the confirmed original task; early="+early,{timeout:90000},async t=>{
 const source={channel:"fixture",conversationId:"owner-room",messageId:"original"},target={channel:"helper",conversationId:"alice-room",recipientId:"alice"};
 const title="Verify the signed fixture",question="Please confirm signed value",courtesy="I will check later.",answer="The signed fixture value is 37.",final="Confirmed from the supplied signed record: 37.",checkAt="2090-01-01T00:00:00Z";
 let confirmed=!early,initialTurns=0,answerTurns=0,courtesyRoutes=0,answerRoutes=0,taskId="";
 const actual:SendIntent[]=[];
 const f=await fixture(t,r=>{
  const last=JSON.stringify(r.messages.at(-1)),all=JSON.stringify(r.messages);
  const send=(id:string,packet:object)=>({type:"tool_use",name:"mcp__channel_gateway__send",id,input:{packet:JSON.stringify(packet)}});
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   if(all.includes(answer)){
    if(!all.includes("toolu_quote_final")){answerTurns++;assert.ok(all.includes("toolu_quote_assist"),"native continuation retains original Lead conversation");return send("toolu_quote_final",{text:final,route:source.conversationId,replyTo:source.messageId,final:true,disposition:{action:"reply"}});}
    assert.match(last,/owner-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_quote_done",input:{decision:{kind:"complete",reason:final}}};
   }
   if(!all.includes("toolu_quote_assist")){initialTurns++;return send("toolu_quote_assist",{text:question,route:"assist",final:false,disposition:{action:"assist",assistance:{text:question,recipientName:"Alice",channelId:"helper",privateOnly:true,nextStep:"Verify signed value",checkAt}}});}
   const collect=(x:any):string[]=>typeof x==="string"?[x]:Array.isArray(x)?x.flatMap(collect):x&&typeof x==="object"?Object.values(x).flatMap(collect):[];
   const result=JSON.parse(collect(r.messages.at(-1)).find(x=>x.startsWith('{"state":'))!);assert.equal(result.state,early?"pending":"sent");
   return {type:"tool_use",name:"StructuredOutput",id:"toolu_quote_wait",input:{decision:{kind:"wait",reason:"Await fixture confirmation"},update:{action:"follow_up",plan:early?{kind:"time",trigger:"automatic",assignee:"Fixture provider",condition:"The accepted provider operation becomes confirmed",nextStep:"Check original send status and incoming reply",checkAt}:{kind:"person",assignee:"alice",receiptId:result.receiptId,nextStep:"Verify signed value",checkAt}}}};
  }
  const pub=preparedRouterSend(r,"toolu_quote_assign");if(pub)return pub;
  if(last.includes("toolu_quote_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_quote_ignore",input:{action:"ignore"}};
  if(last.includes("<message>"+courtesy+"</message>")){courtesyRoutes++;assert.match(last,/confirmed assistance request for task/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_quote_courtesy",input:{action:"ignore"}};}
  if(last.includes("<message>"+answer+"</message>")){answerRoutes++;assert.match(last,early?/Pending assistance delivery facts/:/confirmed assistance request for task/);if(early){assert.equal(confirmed,false,"Router sees the reply before outbound receipt confirmation");assert.ok(last.includes(taskId));}return {type:"tool_use",name:"StructuredOutput",id:"toolu_quote_continue",input:{action:"lead",...(early&&{taskId}),title:"Do not create a duplicate title",...(!early&&{text:"Do not send an acknowledgement",estimateMinutes:5}),instruction:answer}};}
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_quote_route",input:{action:"lead",title,instruction:"Ask Alice to verify the signed fixture."}};
 });
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
 const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){actual.push(i);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"owner-confirmed"};}},{id:"helper",async resolveDirectAssistanceRecipient(name){return name==="Alice"?target:undefined;},async send(i){actual.push(i);return confirmed?{id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"helper-confirmed"}:{id:i.id,channel:i.channel,conversationId:i.conversationId,state:"pending",providerId:"accepted-help"};},async status(r){return confirmed?{...r,state:"sent",messageId:"helper-confirmed"}:r;}}]});
 const app=new CCApplication({...f,channels,ledger});
 const reply=(id:string,text:string)=>channels.receive({channel:target.channel,conversationId:target.conversationId,messageId:id,replyTo:"helper-confirmed",senderId:target.recipientId,text,kind:"message",revision:"1",occurredAt:Date.now()});
 try{
  await app.startRouter();channels.receive({...source,senderId:"owner",text:"Verify the signed fixture.",kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForWork();
  const first=ledger.tasks()[0]!;taskId=first.id;assert.ok(first.sessions.lead);assert.equal(first.phase,"running");assert.equal(initialTurns,1);assert.equal(actual.filter(i=>i.text===question).length,1);
  const receipt=ledger.assistanceReceipts(first.id)[0]!;assert.ok(receipt);assert.equal(receipt.outcome,early?"unknown":"sent");
  if(early){reply("useful-answer",answer);await app.poll();assert.equal(answerRoutes,1,"early quoted answer is routed before the receipt is confirmed");await app.waitForWork();confirmed=true;await app.reconcileAssistance();assert.equal(ledger.receipt(receipt.id)?.messageId,"helper-confirmed");}
  else{assert.equal(ledger.taskForAssistanceReply({...target,messageId:"helper-confirmed"},"someone-else"),undefined);assert.equal(ledger.taskForAssistanceReply({...target,messageId:"helper-confirmed",conversationId:"another-room"},"alice"),undefined);reply("courtesy-answer",courtesy);await app.poll();await app.waitForWork();assert.equal(courtesyRoutes,1);assert.equal(answerTurns,0);assert.equal(ledger.task(first.id)?.followUp?.plan.kind,"person");assert.equal(actual.length,1);reply("useful-answer",answer);}
  await app.poll();await app.waitForWork();assert.equal(await app.poll(),0);
  const task=ledger.task(first.id)!;assert.equal(ledger.tasks().length,1);assert.equal(task.sessions.lead,first.sessions.lead);assert.equal(task.title,title);assert.equal(answerRoutes,1);assert.equal(answerTurns,1);
  assert.equal(task.phase,"delivered",JSON.stringify({task,actual,errors:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(task.followUp,undefined);assert.equal(task.expectedAt,undefined);assert.ok(task.requirementSources?.some(s=>s.messageId==="useful-answer"));assert.deepEqual(actual.map(i=>[i.channel,i.conversationId,i.text]),[[target.channel,target.conversationId,question],[source.channel,source.conversationId,final]]);assert.equal(ledger.receipt(task.delivery!.receiptId)?.source.messageId,source.messageId);assert.equal(store.pendingCount(),0);
 }finally{await app.close();store.close();ledger.close();}
});

test("historical blocked-report receipt updates task detail without re-opening or re-sending", {timeout:45000}, async t=>{
 let sends=0,statuses=0,turns=0,confirmed=false;
 const f=await fixture(t,()=>{turns++;assert.fail("Historical receipt reconciliation must not wake any model");});
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
 const source={channel:"fixture",conversationId:"owner-room",messageId:"request"},taskId="historical-blocked",receiptId="historical-round:blocked-report";
 const blocker="The producer output was not checked, so the value is unknown.";
 const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sends++;return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"pending",providerId:"accepted-original"};},async status(r){statuses++;assert.equal(r.providerId,"accepted-original");return confirmed?{...r,state:"sent",messageId:"original-blocked-report"}:r;}}]});
 const app=new CCApplication({...f,channels,ledger});
 const {createWebAPI}=await import("../src/console/web-api.ts");
 try{
  ledger.createTask({id:taskId,source,title:"Verify producer output"});ledger.record(taskId,{kind:"start",roundId:"historical-round"});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:"historical-lead"});ledger.record(taskId,{kind:"work-complete",id:"historical-result",sessionId:"historical-lead",result:"One interval observation was verified; current state unknown."});
  ledger.recordReceipt({id:receiptId,taskId,source,purpose:"reply",outcome:"unknown"});
  await channels.send({id:receiptId,channel:source.channel,conversationId:source.conversationId,text:blocker,replyTo:source.messageId});
  ledger.record(taskId,{id:"historical-round:blocked-close",kind:"close",reason:blocker,reportReceiptId:receiptId});
  const {api}=createWebAPI({app,channels,ledger,history:{leadExecutionMilliseconds:()=>null},dataDir:f.dataDir,workspace:f.workspace,knowledge:{skillsDir:f.dataDir},adapters:[],options:{}} as unknown as Parameters<typeof createWebAPI>[0]);
  const detail=async()=>(await api({path:"/tasks/"+taskId,query:new URLSearchParams(),method:"GET",base:"http://127.0.0.1",sessionId:"test",body:async()=>({})}))?.value as {state:string;closeReason:string};
  const before=await detail();assert.equal(before.state,"closed");assert.match(before.closeReason,/\u672a\u786e\u8ba4\u9001\u8fbe/u);assert.equal(ledger.receipt(receiptId)?.outcome,"unknown");
  confirmed=true;await app.reconcileReplies();await app.waitForWork();
  const after=await detail();assert.equal(after.state,"closed");assert.equal(after.closeReason,blocker);assert.equal(ledger.receipt(receiptId)?.outcome,"sent");assert.equal(ledger.receipt(receiptId)?.messageId,"original-blocked-report");assert.equal(store.receipt(receiptId)?.sentText,blocker);assert.equal(sends,1);assert.ok(statuses>0);assert.equal(turns,0);assert.equal(ledger.events(taskId).filter(e=>e.kind==="start").length,1);assert.equal(ledger.events(taskId).filter(e=>e.kind==="close").length,1);assert.equal(ledger.task(taskId)?.delivery,undefined);
 }finally{await app.close();store.close();ledger.close();}
});
