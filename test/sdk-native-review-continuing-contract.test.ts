import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const mode of ["control-reuse","two-findings"] as const)test("native Goal Review findings return to Lead, not a re-execution gate: "+mode,{timeout:90000},async t=>{
 const control=mode==="control-reuse",report="The current client answers, but it does not show which account signed in.",evidence="Provider output: no account identity.";
 const firstQ="Check recorded owner scope FIRST.",secondQ="Check whether the recorded owner has a reachable channel SECOND.",controlFirst="Control confirms the owner record exists.",controlSecond="Control found no reachable person.";
 const reviewOne="Review the first provider evidence.",reviewTwo="Review the same evidence after the scoped readback.",findingOne="Independent finding: the account identity is not established.",findingTwo="Independent finding: the repeated readback still lacks identity.";
 let path="",leadReads=0,peerReads=0,reviews=0,controlFirstSeen=false,controlSecondSeen=false;const controlTargets:string[]=[],reviewTargets:string[]=[],sent:string[]=[];
 const f=await fixture(t,r=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1)),sys=JSON.stringify(r.system);
  const pub=preparedRouterSend(r,"toolu_reviewflow_assign");if(pub)return pub;
  if(last.includes("toolu_reviewflow_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_reviewflow_idle",input:{action:"ignore"}};
  if(sys.includes("independent team member")){
   const to=sys.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);assert.ok(!r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send"));
   const isControl=all.includes(firstQ)||all.includes(secondQ);
   if(isControl){const second=all.includes(secondQ),id=second?"second":"first",rd="toolu_control_read_"+id,reply="toolu_control_result_"+id;
    if(all.includes(reply))return {type:"text",text:"Scoped fact returned"};
    if(!all.includes(rd)){peerReads++;if(second)controlSecondSeen=all.includes(firstQ)&&all.includes(controlFirst);else controlFirstSeen=true;return {type:"tool_use",name:"Read",id:rd,input:{file_path:path}};}
    assert.ok(all.includes(evidence));return {type:"tool_use",name:"SendMessage",id:reply,input:{to,message:second?controlSecond:controlFirst,summary:"Scoped facts"}};
   }
   const second=all.includes(reviewTwo),reply="toolu_review_finding_"+(second?"second":"first");
   if(all.includes(reply))return {type:"text",text:"Finding returned"};reviews++;assert.ok(all.includes(evidence));return {type:"tool_use",name:"SendMessage",id:reply,input:{to,message:second?findingTwo:findingOne,summary:"Independent finding only"}};
  }
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   const prefix=sys.match(/cc-member-[a-f0-9-]+-/)?.[0];assert.ok(prefix);
   if(!all.includes("toolu_lead_first_read")){leadReads++;return {type:"tool_use",name:"Read",id:"toolu_lead_first_read",input:{file_path:path}};}
   assert.ok(all.includes(evidence));
   if(control&&!all.includes("toolu_lead_control_first")){const to=prefix+"control-facts";controlTargets.push(to);return {type:"tool_use",name:"SendMessage",id:"toolu_lead_control_first",input:{to,message:firstQ,summary:"Read scoped facts"}};}
   if(control&&!all.includes(controlFirst))return {type:"text",text:"Continue when facts return."};
   if(!all.includes("toolu_lead_review_first")){const to=prefix+"goal-review";reviewTargets.push(to);return {type:"tool_use",name:"SendMessage",id:"toolu_lead_review_first",input:{to,message:reviewOne+" "+evidence,summary:"Review scoped evidence"}};}
   if(!all.includes(findingOne))return {type:"text",text:"Continue when finding arrives."};
   if(control&&!all.includes("toolu_lead_control_second")){const to=prefix+"control-facts";controlTargets.push(to);return {type:"tool_use",name:"SendMessage",id:"toolu_lead_control_second",input:{to,message:secondQ,summary:"Ask the same Control member"}};}
   if(control&&!all.includes(controlSecond))return {type:"text",text:"Continue after scoped fact."};
   if(!control&&!all.includes("toolu_lead_second_read")){leadReads++;return {type:"tool_use",name:"Read",id:"toolu_lead_second_read",input:{file_path:path}};}
   if(!control&&!all.includes("toolu_lead_review_second")){const to=prefix+"goal-review";reviewTargets.push(to);return {type:"tool_use",name:"SendMessage",id:"toolu_lead_review_second",input:{to,message:reviewTwo+" "+evidence,summary:"Recheck existing evidence, not operation"}};}
   if(!control&&!all.includes(findingTwo))return {type:"text",text:"Continue after second finding."};
   if(!all.includes("toolu_reviewflow_report"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_reviewflow_report",input:{packet:JSON.stringify({text:report,route:"room",replyTo:"request",final:false,disposition:{action:"reply"}})}};
   assert.match(last,/reviewflow-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_reviewflow_close",input:{decision:{kind:"close",reason:report}}};
  }
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_reviewflow_route",input:{action:"lead",title:"Verify client account",instruction:"Check the account and report the observed result.",operationGoal:"verified"}};
 });
 path=join(f.workspace,"provider.txt");await writeFile(path,evidence);
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push(i.text);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"reviewflow-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  channels.receive({channel:"fixture",conversationId:"room",messageId:"request",senderId:"owner",text:"Verify the current client account.",kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForWork();
  const task=ledger.tasks()[0]!;assert.equal(task.phase,"closed",JSON.stringify({task,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(task.delivery,undefined);assert.deepEqual(sent,[report]);assert.equal(ledger.events(task.id).filter(e=>e.kind==="start").length,1);assert.equal(leadReads,control?1:2);assert.equal(reviews,control?1:2);
  if(control){assert.equal(peerReads,2);assert.ok(controlFirstSeen&&controlSecondSeen);assert.equal(controlTargets.length,2);assert.equal(controlTargets[0],controlTargets[1]);}else{assert.equal(reviewTargets.length,2);assert.equal(reviewTargets[0],reviewTargets[1]);}
  await app.patrol(new Date(Date.now()+60000).toISOString());await app.waitForWork();assert.equal(sent.length,1);assert.equal(ledger.events(task.id).filter(e=>e.kind==="start").length,1);assert.equal(task.interruption,undefined);
 }finally{await app.close();store.close();ledger.close();}
});
