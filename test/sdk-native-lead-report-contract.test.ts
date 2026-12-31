import assert from "node:assert/strict";
import {join} from "node:path";
import test from "node:test";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import type {SendIntent} from "../src/channels/types.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const scenario of ["blocked","blocked-new-requirement","blocked-cross-route","blocked-denied-route","edited","self-check"] as const)test("native Lead reports from current evidence: "+scenario,{timeout:90000},async t=>{
  const cross=scenario==="blocked-cross-route"||scenario==="blocked-denied-route",denied=scenario==="blocked-denied-route",final=scenario==="self-check";
  const report=scenario==="edited"?"The signed fixture does not confirm the current status.":final?"The signed fixture is green.":"The current status could not be verified from the available signed fixture.";
  const firstDraft="The status is green without evidence.";const actual:SendIntent[]=[];let observed=false;
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      if((scenario==="edited"||final)&&!all.includes("toolu_verify_status"))return {type:"tool_use",name:"Bash",id:"toolu_verify_status",input:{command:"node -e \"console.log('"+(final?"signed fixture is green":"signed fixture does not confirm current status")+"')\"",description:"Check actual signed fixture evidence"}};
      if(scenario==="edited"||final)assert.match(all,final?/signed fixture is green/:/signed fixture does not confirm current status/);
      if(!all.includes("toolu_report_status")){
        if(scenario==="blocked-new-requirement"){const task=ledger.tasks()[0]!;ledger.record(task.id,{id:"new-requirement-during-work",kind:"add-source",source:{...task.source!,messageId:"new-requirement"},requirement:true});}
        return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_report_status",input:{packet:JSON.stringify({text:report,route:cross?"selected-room":"source-room",final,disposition:{action:"reply"}})}};
      }
      assert.match(last,denied?/failed|unavailable/:/actual-report/);observed=true;
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_status_done",input:{decision:{kind:final?"complete":"close",reason:denied?"Selected route unavailable; report was not sent.":report}}};
    }
    const pub=preparedRouterSend(request,"toolu_status_assign");if(pub)return pub;
    if(last.includes("toolu_status_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_status_ignore",input:{action:"ignore"}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_status_route",input:{action:"lead",title:"Check signed result and report",instruction:"Read the actual signed data; report only what is supported.",...(final&&{resultDelivery:"text"})}};
  });
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const adapter=(id:string)=>({id,...(id==="selected"&&{allowsOutboundConversation:()=>!denied}),async send(i:SendIntent){actual.push(i);assert.equal(ledger.tasks()[0]!.phase,"running");return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent" as const,messageId:"actual-report"};}});
  const channels=new ChannelGateway({store,adapters:[adapter("fixture"),...(cross?[adapter("selected")]:[])]});const app=new CCApplication({...f,channels,ledger});
  try{
    if(cross)store.receive({channel:"selected",conversationId:"selected-room",messageId:"selected-anchor",senderId:"other",kind:"message",revision:"1",occurredAt:Date.now(),text:"Existing selected route"},Date.now(),true);
    await app.startRouter();channels.receive({channel:"fixture",conversationId:"source-room",messageId:"original",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Check the signed fixture and report"});await app.poll();await app.waitForWork();
    const task=ledger.tasks()[0]!;assert.ok(observed,JSON.stringify({task,actual,failed:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(ledger.tasks().length,1);assert.ok(!task.sessions["goal-review"]);assert.ok(!app.snapshot().events.some(e=>e.kind==="router.delivery.received"));
    const reports=actual.filter(i=>i.text===report);assert.equal(actual.some(i=>i.text===firstDraft),false);
    if(denied){assert.deepEqual(reports,[]);assert.equal(task.delivery,undefined);assert.equal(task.phase,"closed");return;}
    assert.equal(reports.length,1);assert.equal(reports[0]!.channel,cross?"selected":"fixture");assert.equal(reports[0]!.conversationId,cross?"selected-room":"source-room");assert.equal(reports[0]!.replyTo,cross?undefined:"original");
    if(cross)assert.equal(reports[0]!.replySourceId,undefined);
    if(scenario==="blocked-new-requirement")assert.equal(task.requirementEventId,"new-requirement-during-work");
    const receipt=ledger.receipt(reports[0]!.id)!;assert.equal(receipt.outcome,"sent");assert.equal(receipt.messageId,"actual-report");assert.equal(!!receipt.final,final);
    if(scenario==="blocked-new-requirement"){assert.equal(task.phase,"running","new requirements remain open; the ordinary status was still sent");assert.equal(task.delivery,undefined);return;}
    assert.equal(task.phase,final?"delivered":"closed");if(!final)assert.equal(task.delivery,undefined);assert.equal(task.interruption,undefined);
  }finally{await app.close();store.close();ledger.close();}
});
