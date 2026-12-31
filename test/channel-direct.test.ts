import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { fixture, preparedRouterSend } from "./sdk-fixture.ts";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";

test("Lead's direct ChannelGateway tool returns the provider receipt without Router relay", {timeout:90000}, async t=>{
  const ordinary="Direct progress test", final="Direct final test";
  let observed=false;
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages), last=JSON.stringify(request.messages.at(-1));
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      const send=(id:string,text:string,final:boolean)=>({type:"tool_use" as const,id,name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text,route:"direct-room",final,disposition:{action:"reply"}})}});
      if(!all.includes("toolu_direct_progress")) return send("toolu_direct_progress",ordinary,false);
      if(!all.includes("toolu_direct_final")) {assert.match(last,/provider-1/);return send("toolu_direct_final",final,true);}
      assert.match(all,/provider-2/);observed=true;
      return {type:"tool_use",id:"toolu_direct_complete",name:"StructuredOutput",input:{decision:{kind:"complete",reason:final}}};
    }
    const publication=preparedRouterSend(request,"toolu_direct_assign");if(publication)return publication;
    if(request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus))return {type:"tool_use",id:"toolu_direct_review",name:"StructuredOutput",input:{accepted:true,goalStatus:"complete",finalApproved:true,reason:final}};
    if(last.includes("toolu_direct_assign"))return {type:"tool_use",id:"toolu_direct_ignore",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_direct_route",name:"StructuredOutput",input:{action:"lead",title:"Direct channel check",instruction:"Perform the direct channel check",outline:{conclusion:"Checking now"},text:"Checking now"}};
  });
  const store=new ChannelStore(join(f.dataDir,"direct-channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"direct-tasks.sqlite"));
  const sent:string[]=[]; let statusCalls=0;
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){sent.push(intent.text);return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,...(intent.text===ordinary?{state:"pending" as const,providerId:"pending-1"}:{state:"sent" as const,messageId:intent.text===final?"provider-2":"provider-ack"})};},async status(receipt){statusCalls++;return {...receipt,state:"sent",messageId:"provider-1"};}}]});
  const app=new CCApplication({...f,channels,ledger});
  try{
    await app.startRouter();
    channels.receive({channel:"fixture",conversationId:"direct-room",messageId:"direct-request",senderId:"operator",occurredAt:Date.now(),revision:"1",kind:"message",text:"Perform the direct channel check"});
    await app.poll();await app.waitForWork();
    assert.equal(observed,true,JSON.stringify({sent,tasks:ledger.tasks(),events:app.snapshot().events.filter(e=>e.state==="failed")}));
    assert.deepEqual(sent.filter(x=>[ordinary,final].includes(x)),[ordinary,final]);
    assert.ok(ledger.tasks()[0]?.work);
    assert.equal(ledger.tasks()[0]?.phase,"delivered");
    assert.ok(statusCalls>=1,"accepted provider operation was checked directly before Lead settlement");
    assert.ok(!app.snapshot().events.some(e=>e.kind==="router.delivery.received" || e.kind==="router.intent.queued"));
  }finally{await app.close();ledger.close();store.close();}
});
