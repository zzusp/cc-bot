import assert from "node:assert/strict";
import {join} from "node:path";
import test from "node:test";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

// Router decides the meaning of a reaction; transport must not compare its
// inbox sequence to a different kind of event (the reacted-to message).
test("native handoff of a reaction selected by Router resumes the original Lead",{timeout:90000},async t=>{
  const question="Confirm the fixture with THUMBSUP", result="Verified total: 47";
  let taskId="", reactionReceived=false;const sent:string[]=[];
  const f=await fixture(t,(r,i)=>{
    const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1));
    if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
      if(!all.includes("toolu_reaction_ask"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_reaction_ask",input:{packet:JSON.stringify({text:question,route:"reaction-room",final:false,disposition:{action:"reply"}})}};
      if(all.includes("unique-reaction-event") && all.includes("THUMBSUP")){
        reactionReceived=true;
        if(!all.includes("toolu_reaction_final"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_reaction_final",input:{packet:JSON.stringify({text:result,route:"reaction-room",final:true,disposition:{action:"reply"}})}};
        assert.match(last,/reaction-confirmed-final/);
        return {type:"tool_use",name:"StructuredOutput",id:"toolu_reaction_complete",input:{decision:{kind:"complete",reason:result}}};
      }
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_reaction_wait",input:{decision:{kind:"wait",reason:"Await the agreed reaction"},update:{action:"follow_up",plan:{kind:"time",trigger:"agreed",condition:"Requester’s THUMBSUP on the question",assignee:"owner",nextStep:"Check for their confirmation",checkAt:"2090-01-01T00:00:00Z"}}}};
    }
    const pub=preparedRouterSend(r,"toolu_reaction_assign_"+i);if(pub)return pub;
    if(last.includes("toolu_reaction_assign_"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_reaction_ignore_"+i,input:{action:"ignore"}};
    if(taskId&&last.includes("THUMBSUP"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_reaction_resume",input:{action:"lead",taskId,instruction:"Confirmed by the requester’s THUMBSUP. Deliver the existing result.",resume:true}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_reaction_route",input:{action:"lead",title:"Confirm calculated total",instruction:"Ask requester to confirm the total"}};
  });
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",configuredConversationType:()=> "chat" as const,async send(i){sent.push(i.text);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:sent.length===1?"reaction-confirmed-question":"reaction-confirmed-final"};}}]});
  const app=new CCApplication({...f,channels,ledger});
  try{
    await app.startRouter();
    const origin={channel:"fixture",conversationId:"reaction-room",senderId:"owner",occurredAt:Date.now()};
    channels.receive({...origin,messageId:"request",kind:"message",revision:"original",text:"Ask for my confirmation and then deliver the computed total"});
    await app.poll();await app.waitForWork();const original=ledger.tasks()[0]!;taskId=original.id;
    assert.equal(original.phase,"running");assert.deepEqual(sent,[question]);
    // Provider reactions refer to a sent channel message, not a new ordinary message.
    const reaction={...origin,messageId:"reaction-confirmed-question",kind:"reaction" as const,revision:"unique-reaction-event",text:"",reaction:{name:"THUMBSUP",operation:"add"}};
    channels.receive(reaction);await app.poll();await app.waitForWork();const done=ledger.task(taskId)!;
    assert.equal(reactionReceived,true,"the selected original Lead must receive the real reaction handoff");
    assert.equal(done.phase,"delivered");assert.equal(done.sessions.lead,original.sessions.lead);assert.deepEqual(sent,[question,result]);
    channels.receive(reaction);await app.poll();await app.waitForWork();assert.deepEqual(sent,[question,result]);assert.equal(ledger.tasks().length,1);assert.equal(store.pendingCount(),0);
  }finally{await app.close();store.close();ledger.close();}
});