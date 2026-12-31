import assert from "node:assert/strict";
import {join} from "node:path";
import test from "node:test";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

test("native Think remains attached to the same Lead but is optional on continuation",{timeout:90000},async t=>{
 const first="Add the requested field",next="Also clarify how to populate the field",finding="Use the existing canonical field",final1="The canonical field is used.",final2="Populate the field from the original source.";
 let taskId:string|undefined,address:string|undefined,secondAddress:string|undefined,thinkCalls=0,firstReceipt=false,secondReceipt=false;const sent:string[]=[];
 const f=await fixture(t,(req,i)=>{
  const sys=JSON.stringify(req.system),all=JSON.stringify(req.messages),last=JSON.stringify(req.messages.at(-1));
  if(sys.includes("You are Think, the independent thinking member")){
   if(all.includes("toolu_think_identity_finding"))return {type:"text",text:"Finding returned"};thinkCalls++;const to=sys.match(/Your current Lead address is (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);return {type:"tool_use",name:"SendMessage",id:"toolu_think_identity_finding",input:{to,message:finding,summary:"Give independent advice"}};
  }
  if(req.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   const to=sys.match(/fixed independent thinking member in this Thread at (cc-think-[a-f0-9]+)/)?.[1];assert.ok(to);
   if(all.includes(next)){
    secondAddress=to;
    if(!all.includes("toolu_optional_second"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_optional_second",input:{packet:JSON.stringify({text:final2,route:"think-room",final:true,disposition:{action:"reply"}})}};
    assert.match(last,/actual-think-2/);secondReceipt=true;return {type:"tool_use",name:"StructuredOutput",id:"toolu_optional_final_2",input:{decision:{kind:"complete",reason:final2}}};
   }
   address=to;if(!all.includes("toolu_optional_ask"))return {type:"tool_use",name:"SendMessage",id:"toolu_optional_ask",input:{to,message:"Consult on the canonical field",summary:"Independent thinking"}};
   if(!all.includes(finding))return {type:"text",text:"Continue independent work in this turn."};
   if(!all.includes("toolu_optional_first"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_optional_first",input:{packet:JSON.stringify({text:final1,route:"think-room",final:true,disposition:{action:"reply"}})}};
   assert.match(last,/actual-think-1/);firstReceipt=true;return {type:"tool_use",name:"StructuredOutput",id:"toolu_optional_final_1",input:{decision:{kind:"complete",reason:final1}}};
  }
  const pub=preparedRouterSend(req,"toolu_optional_assign_"+i);if(pub)return pub;
  if(last.includes("toolu_optional_assign_"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_optional_ignore_"+i,input:{action:"ignore"}};
  if(taskId&&last.includes(next))return {type:"tool_use",name:"StructuredOutput",id:"toolu_optional_resume",input:{action:"lead",taskId,instruction:next}};
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_optional_route",input:{action:"lead",title:"Form field",instruction:first}};
 });
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push(i.text);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"actual-think-"+sent.length};}}]});const app=new CCApplication({...f,channels,ledger});
 const receive=(messageId:string,text:string)=>channels.receive({channel:"fixture",conversationId:"think-room",messageId,senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text});
 try{await app.startRouter();receive("first",first);await app.poll();await app.waitForWork();const task=ledger.tasks()[0]!;taskId=task.id;assert.equal(task.phase,"delivered");assert.ok(firstReceipt&&task.sessions.think&&task.sessions.lead);assert.equal(thinkCalls,1);receive("next",next);await app.poll();await app.waitForWork();const latest=ledger.task(taskId)!;assert.ok(secondReceipt);assert.equal(latest.phase,"delivered");assert.equal(latest.sessions.think,task.sessions.think);assert.equal(latest.sessions.lead,task.sessions.lead);assert.equal(secondAddress,address);assert.equal(thinkCalls,1,"the second turn did not have to use Think");assert.deepEqual(sent,[final1,final2]);assert.equal(ledger.tasks().length,1);assert.equal(ledger.events(taskId).filter(e=>e.kind==="link-session"&&e.role==="think").length,1);}
 finally{await app.close();store.close();ledger.close();}
});
