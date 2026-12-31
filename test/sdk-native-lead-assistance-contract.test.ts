import assert from "node:assert/strict";
import {join} from "node:path";
import test from "node:test";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import type {SendIntent} from "../src/channels/types.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const scenario of ["feishu-private-p2p","feishu-private-group","feishu-ref-group","feishu-ref-p2p","feishu-private-unknown","feishu-public-group","feishu-fallback-p2p","feishu-fallback-group","feishu-fallback-unknown"] as const)test("native Lead Feishu assistance audience: "+scenario,{timeout:90000},async t=>{
  const fallback=scenario.includes("fallback"),ref=scenario.includes("-ref-"),privateOnly=scenario!=="feishu-public-group",type=scenario.endsWith("-p2p")?"chat":scenario.endsWith("-group")?"chat-room":undefined;
  const allowed=!privateOnly||type==="chat",ask="Could you confirm the fixture timestamp?",checkAt="2090-01-01T00:00:00Z";
  const room=fallback?"fallback-room":"source-room",source={channel:"feishu",conversationId:"source-room",messageId:"original"};
  let observed:{state:string;receiptId?:string;messageId?:string;reason?:string}|undefined;
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      if(!all.includes("toolu_feishu_assist"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_feishu_assist",input:{packet:JSON.stringify({text:ask,route:fallback?"assist":"source-room",final:false,disposition:{action:"assist",assistance:{text:ask,privateOnly,nextStep:"Verify timestamp",checkAt,...(fallback?{channelId:"feishu"}:{recipientRef:ref?source:"owner"})}}})}};
      const collect=(x:any):string[]=>typeof x==="string"?[x]:Array.isArray(x)?x.flatMap(collect):x&&typeof x==="object"?Object.values(x).flatMap(collect):[];
      const response=collect(request.messages.at(-1)).find(x=>x.startsWith('{"state":'));assert.ok(response);observed=JSON.parse(response);
      assert.equal(observed!.state,allowed?"sent":"failed");
      if(!allowed){assert.equal(observed!.reason,"route-unavailable");assert.equal(observed!.receiptId,undefined);return {type:"tool_use",name:"StructuredOutput",id:"toolu_feishu_stop",input:{decision:{kind:"close",reason:"A genuine private route could not be found."}}};}
      assert.equal(observed!.messageId,"feishu-confirmed");return {type:"tool_use",name:"StructuredOutput",id:"toolu_feishu_wait",input:{decision:{kind:"blocked",reason:"Waiting for the timestamp"},update:{action:"follow_up",plan:{kind:"person",assignee:fallback?room:"owner",receiptId:observed!.receiptId,nextStep:"Verify timestamp",checkAt}}}};
    }
    const pub=preparedRouterSend(request,"toolu_feishu_assign");if(pub)return pub;
    if(last.includes("toolu_feishu_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_feishu_ignore",input:{action:"ignore"}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_feishu_route",input:{action:"lead",title:"Check timestamp",instruction:"Ask the selected audience for the missing fixture timestamp"}};
  });
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const actual:SendIntent[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"feishu",async resolveDirectAssistanceRecipient(){return undefined;},async send(i){actual.push(i);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"feishu-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
  const message=(conversationId:string,messageId:string,conversationType:typeof type)=>({channel:"feishu",conversationId,messageId,senderId:"owner",senderName:"Owner",conversationType,kind:"message" as const,revision:"1",occurredAt:Date.now(),text:"Fixture conversation history"});
  try{
    store.receive(message(room,"previous",type),Date.now(),true);
    if(fallback)assert.equal(app.setAssistanceFallbackChannel("feishu",room,type==="chat"),true);
    await app.startRouter();channels.receive({...message(source.conversationId,source.messageId,type),text:"Check the fixture timestamp"});await app.poll();await app.waitForWork();const task=ledger.tasks()[0]!;
    assert.ok(observed,JSON.stringify({task,actual,errors:app.snapshot().events.filter(e=>e.state==="failed")}));
    const expected=JSON.stringify({conversationType:type??"unknown",privateConversation:type?type==="chat":null}).slice(1,-1);
    for(const [isLead,label] of [[false,"Current message routing evidence:"],[true,"Conversation facts:"]] as const){
      const packets=f.requests.filter(r=>isLead?r.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send"):JSON.stringify(r.system).includes("You are Router")).map(r=>JSON.stringify(r.messages).replaceAll("\\",""));
      assert.ok(packets.some(packet=>packet.includes(label)&&packet.slice(packet.indexOf(label),packet.indexOf(label)+900).includes(expected)),label+" missing the actual source audience");
    }
    const asks=actual.filter(i=>i.text===ask);assert.equal(asks.length,allowed?1:0);assert.ok(!task.sessions.review);assert.ok(!task.sessions["goal-review"]);
    if(!allowed){assert.equal(task.followUp,undefined);assert.equal(task.delivery,undefined);assert.equal(ledger.assistanceReceipts(task.id).length,0);assert.equal(task.phase,"closed");return;}
    const receipt=ledger.receipt(asks[0]!.id)!;assert.equal(asks[0]!.conversationId,room);assert.deepEqual(asks[0]!.mentions,fallback?undefined:["owner"]);assert.equal(receipt.outcome,"sent");assert.equal(receipt.assistance?.conversationId,room);assert.equal(task.followUp?.plan.receiptId,receipt.id);assert.equal(task.phase,"running");assert.equal(task.interruption,undefined);
  }finally{await app.close();store.close();ledger.close();}
});
