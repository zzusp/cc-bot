import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

test("native Lead preserves the explicitly selected channel when conversation IDs collide",{timeout:90000},async t=>{
 const initial="Ask me for a number and return three times the number in the original channel.";
 const update="The answer is 23; return the final result to the original fixture-alt channel.";
 let taskId="";
 const f=await fixture(t,(request,i)=>{
  const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
  const pub=preparedRouterSend(request,"toolu_collision_pub_"+i);if(pub)return pub;
  if(last.includes("toolu_collision_pub_")&&!last.includes("<turn>"))return {type:"tool_use",id:"toolu_collision_idle_"+i,name:"StructuredOutput",input:{action:"ignore"}};
  if(last.includes("Structured output provided successfully")&&!last.includes("<turn>"))return {type:"text",text:"Recorded."};
  if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
   if(all.includes(update)){
    if(!all.includes("toolu_collision_final"))return {type:"tool_use",id:"toolu_collision_final",name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:"23 × 3 = 69",deliveryTarget:{channel:"fixture-alt",conversationId:"same-room",conversationKind:"private",replyTo:{messageId:"original"}},disposition:{action:"reply"},final:true})}};
    assert.match(last,/result-confirmed/);return {type:"tool_use",id:"toolu_collision_complete",name:"StructuredOutput",input:{decision:{kind:"complete",reason:"Verified 69 sent to original explicit channel"}}};
   }
   if(!all.includes("toolu_collision_ask"))return {type:"tool_use",id:"toolu_collision_ask",name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:"What is the number?",deliveryTarget:{channel:"fixture-alt",conversationId:"same-room",conversationKind:"private",replyTo:{messageId:"original"}},disposition:{action:"reply"},final:false})}};
   return {type:"tool_use",id:"toolu_collision_wait",name:"StructuredOutput",input:{decision:{kind:"wait",reason:"Await input"},update:{action:"follow_up",plan:{kind:"time",trigger:"agreed",condition:"Requester input",assignee:"requester",nextStep:"Check answer",checkAt:"2090-01-01T01:00:00Z"}}}};
  }
  if(last.includes(update))return {type:"tool_use",id:"toolu_collision_route_update",name:"StructuredOutput",input:{action:"lead",taskId,instruction:update}};
  return {type:"tool_use",id:"toolu_collision_route_"+i,name:"StructuredOutput",input:{action:"lead",title:"Cross-channel collision fixture",instruction:initial}};
 });
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
 const sends:any[]=[];
 const channels=new ChannelGateway({store,adapters:["fixture-alt","fixture-web"].map(id=>({id,configuredConversationType:()=>"chat" as const,async send(i){const messageId=sends.length?"result-confirmed":"ask-confirmed";sends.push({...i,messageId});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent" as const,messageId};}}))});
 const app=new CCApplication({...f,channels,ledger});
 const receive=(channel:string,messageId:string,text:string)=>channels.receive({channel,conversationId:"same-room",kind:"message",revision:"1",senderId:"requester",privateConversation:true,verifiedInbound:true,occurredAt:Date.now(),messageId,text});
 try{
  await app.startRouter();receive("fixture-alt","original",initial);await app.poll();await app.waitForWork();
  const original=ledger.tasks()[0]!;taskId=original.id;assert.ok(original.sessions.lead);assert.equal(sends.length,1);
  receive("fixture-web","update",update);await app.poll();await app.waitForWork();await app.waitForControl();
  const done=ledger.task(taskId)!;
  assert.equal(done.sessions.lead,original.sessions.lead);assert.equal(ledger.tasks().length,1);assert.equal(done.phase,"delivered");
  assert.deepEqual(sends.map(i=>[i.channel,i.conversationId,i.replyTo]),[["fixture-alt","same-room","original"],["fixture-alt","same-room","original"]]);
  const receipt=ledger.receipt(sends[1].id)!;assert.equal(receipt.source.channel,"fixture-alt");assert.equal(receipt.messageId,"result-confirmed");assert.equal(receipt.outcome,"sent");
 }finally{await app.close();ledger.close();store.close();}
});
