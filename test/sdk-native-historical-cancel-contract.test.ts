import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

test("historically unsupported cancellation reply re-enters original Router and actual original Lead verifies provider cancellation",{timeout:90000},async t=>{
 const taskId="booking-task",source={channel:"fixture",conversationId:"room",messageId:"booking-original"},seed="Seed the original booking owner.";
 const original="Coordinate the synthetic appointment.",ask="Please cancel the synthetic appointment as well as closing the task.",wrong="I cancelled the synthetic appointment.",finding="The closed task is not a cancellation receipt.",final="The synthetic provider confirmed cancellation.";
 let path="",routerRevised=0,reads=0;const sent:{text:string;replyTo?:string}[]=[];
 const f=await fixture(t,r=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1));
  if(last.includes(seed)&&!all.includes(ask))return {type:"text",text:"Original appointment task retained."};
  const pub=preparedRouterSend(r,"toolu_cancel_assign");if(pub)return pub;
  if(last.includes("toolu_cancel_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_cancel_idle",input:{action:"ignore"}};
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   assert.ok(all.includes(seed)&&all.includes(ask));
   if(!all.includes("toolu_cancel_provider_read")){reads++;return {type:"tool_use",name:"Read",id:"toolu_cancel_provider_read",input:{file_path:path}};}
   assert.ok(all.includes(final));
   if(!all.includes("toolu_cancel_reply"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_cancel_reply",input:{packet:JSON.stringify({text:final,route:"room",replyTo:"booking-cancel",final:true,disposition:{action:"reply"}})}};
   assert.match(last,/cancel-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_cancel_complete",input:{decision:{kind:"complete",reason:final}}};
  }
  if(last.includes(ask)){
   routerRevised++;assert.ok(last.includes("reply-revision")&&last.includes(finding)&&last.includes(wrong)&&all.includes(original));return {type:"tool_use",name:"StructuredOutput",id:"toolu_cancel_route",input:{action:"lead",taskId,instruction:"Cancel the appointment and verify the actual provider result.",resume:true,resultDelivery:"text"}};
  }
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_cancel_other",input:{action:"ignore"}};
 });
 path=join(f.workspace,"actual-provider-cancellation.txt");await writeFile(path,final);
 let sid:string|undefined;for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({text:i.text,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"cancel-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  channels.receive({...source,senderId:"owner",text:original,kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();ledger.createTask({id:taskId,title:"Coordinate the synthetic appointment",source});ledger.record(taskId,{kind:"start"});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:sid});ledger.record(taskId,{kind:"close",reason:"Requester closed the internal task."});
  channels.receive({...source,messageId:"booking-cancel",replyTo:"booking-original",senderId:"owner",text:ask,kind:"message",revision:"1",occurredAt:Date.now()});const [pending]=channels.nextBatch(1);assert.ok(pending);store.recordFailure([pending.sequence],"failed",{draft:wrong,finding,taskId});assert.equal(ledger.task(taskId)?.phase,"closed");assert.deepEqual(sent,[]);
  app.dispatchPatrol();await app.poll();await app.waitForWork();await app.waitForPatrol();
  const done=ledger.task(taskId)!;assert.equal(routerRevised,1);assert.equal(reads,1);assert.equal(done.sessions.lead,sid);assert.equal(ledger.tasks().length,1);assert.equal(done.phase,"delivered",JSON.stringify({done,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.deepEqual(sent,[{text:final,replyTo:"booking-cancel"}]);assert.ok(!sent.some(i=>i.text===wrong));assert.equal(ledger.receipt(done.delivery!.receiptId)?.messageId,"cancel-confirmed");assert.equal(await app.poll(),0);
 }finally{await app.close();store.close();ledger.close();}
});
