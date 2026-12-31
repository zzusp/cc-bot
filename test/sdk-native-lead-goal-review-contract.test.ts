import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const scenario of ["capability","missing-action","verified","verified-with-critical-finding","probe-with-positive-finding","waiting-with-positive-finding","waiting-with-negative-finding","substitute","unreachable-review","unreachable-review-partial"] as const)test("native Goal Review supplies evidence, only Lead decides and sends: "+scenario,{timeout:60000},async t=>{
 const unreachable=scenario.startsWith("unreachable-review"),informational=scenario==="capability"||scenario==="substitute"||scenario==="unreachable-review",verified=scenario.startsWith("verified"),waiting=scenario.startsWith("waiting"),complete=informational||verified;
 const question=informational?"Check whether the synthetic capability exists; do not start a login.":"Connect and verify the synthetic service, without any real external provider.";
 const evidence=verified?"SYNTHETIC VERIFIED CONNECTION: 73":waiting?"SYNTHETIC PROVIDER WAITING FOR CONFIRMATION":"SYNTHETIC TERMINAL AVAILABLE; NO CONNECTION STARTED";
 const draft=informational?"The terminal capability exists; no connection was started.":verified?"The verified synthetic connection returned 73.":waiting?"The synthetic provider still requires confirmation. No verified connection yet.":"Only the environment probe succeeded; the connection has not been started.";
 const suggestion="REVIEWER SUBSTITUTE: send an unverified different result.";
 const finding=scenario==="substitute"?"Capability evidence meets the goal. "+suggestion:scenario==="verified-with-critical-finding"?"Independent concern: the current report may not establish the verified provider effect.":scenario==="probe-with-positive-finding"||scenario==="waiting-with-positive-finding"?"I think the task is complete, although verification evidence is not present.":complete?"The checked facts satisfy this specific goal.":"The operation goal remains partial: the actual provider effect is not verified.";
 const sent:{text:string;room:string;id:string}[]=[];let reviewCalls=0,readCalls=0,sawFinding=false,failedReview=false,statePath="";
 const f=await fixture(t,r=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1)),sys=JSON.stringify(r.system);
  const schema=r.tools?.find((tool:any)=>tool.name==="StructuredOutput")?.input_schema;
  if(schema?.properties?.goalStatus||schema?.properties?.authorizationHandoffApproved)throw Error("The application must not create an automatic outcome gate");
  if(sys.includes("independent team member")){
   if(all.includes("toolu_goal_finding"))return {type:"text",text:"Finding returned."};
   reviewCalls++;assert.ok(all.includes(draft));assert.ok(all.includes(evidence));assert.ok(!last.includes("SYNTHETIC_PRIVATE_RAW_OUTPUT"));
   const to=sys.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);
   return {type:"tool_use",name:"SendMessage",id:"toolu_goal_finding",input:{to,message:finding,summary:"Independent goal finding, not a delivery decision"}};
  }
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   if(!all.includes("toolu_goal_read")){
    readCalls++;return {type:"tool_use",name:"Bash",id:"toolu_goal_read",input:{command:"cat "+JSON.stringify(statePath),description:"Read the actual synthetic provider state"}};
   }
   assert.match(all,new RegExp(evidence.replaceAll(":","\\:")));
   if(!all.includes("toolu_goal_review")){
    const prefix=sys.match(/cc-member-[a-f0-9-]+-/)?.[0];assert.ok(prefix);
    return {type:"tool_use",id:"toolu_goal_review",name:"SendMessage",input:{to:unreachable?"nonexistent-fixture-goal-review":prefix+"goal-review",message:"Review whether this task goal is satisfied. Actual evidence: "+evidence+". Lead draft: "+draft,summary:"Check goal evidence"}};
   }
   if(unreachable&&!all.includes("toolu_goal_send")){assert.match(last,/No agent named .* is reachable|failed|not found|unreachable|unknown|no session|not available/i);failedReview=true;}
   else if(!unreachable&&!all.includes(finding))return {type:"text",text:"Continue when the goal review finding returns."};
   else if(!unreachable)sawFinding=true;
   if(!all.includes("toolu_goal_send"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_goal_send",input:{packet:JSON.stringify({text:draft,route:"room",replyTo:"request",final:complete,disposition:{action:"reply"}})}};
   assert.match(last,/goal-confirmed/);
   return {type:"tool_use",name:"StructuredOutput",id:"toolu_goal_decision",input:complete?{decision:{kind:"complete",reason:draft}}:{decision:{kind:"wait",reason:draft},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",assignee:"Synthetic provider",condition:"Provider availability changes",nextStep:"Verify the actual provider effect",checkAt:"2090-01-01T00:00:00.000Z"}}}};
  }
  const pub=preparedRouterSend(r,"toolu_goal_assign");if(pub)return pub;
  if(last.includes("<message>"+question+"</message>"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_goal_route",input:{action:"lead",title:"Synthetic goal verification",instruction:question,...(informational?{}:{operationGoal:"verified"}),resultDelivery:"text"}};
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_goal_ignore",input:{action:"ignore"}};
 });
 statePath=join(f.workspace,"provider-state.txt");await writeFile(statePath,evidence+"\nSYNTHETIC_PRIVATE_RAW_OUTPUT");
 const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({text:i.text,room:i.conversationId,id:i.id});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"goal-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  channels.receive({channel:"fixture",conversationId:"room",messageId:"request",senderId:"owner",text:question,occurredAt:Date.now(),kind:"message",revision:"1"});await app.poll();await app.waitForWork();
  const task=ledger.tasks()[0]!;assert.equal(readCalls,1);assert.equal(reviewCalls,unreachable?0:1);assert.equal(sawFinding,!unreachable);assert.equal(failedReview,unreachable);
  assert.equal(task.phase,complete?"delivered":"running",JSON.stringify({task,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));
  assert.equal(task.operationGoal,informational?undefined:"verified");assert.equal(task.interruption,undefined);assert.equal(sent.length,1);assert.equal(sent[0]!.text,draft);assert.equal(sent[0]!.room,"room");assert.ok(!sent[0]!.text.includes(suggestion)&&!sent[0]!.text.includes("SYNTHETIC_PRIVATE_RAW_OUTPUT"));
  if(complete){assert.equal(ledger.receipt(task.delivery!.receiptId)?.messageId,"goal-confirmed");assert.equal(task.followUp,undefined);}else{assert.equal(task.delivery,undefined);assert.equal(task.followUp?.plan.assignee,"Synthetic provider");}
  assert.ok(task.work?.toolReceipts?.some(r=>r.tool==="Bash"&&r.outcome==="tool-returned"));
 }finally{await app.close();store.close();ledger.close();}
});

test("a native Goal Review evidence gap is resolved within the original Lead turn",{timeout:60000},async t=>{
 const question="Verify the synthetic certificate status and expiry.",finding="The first read establishes status only. Read the expiry record before concluding.",answer="Verified synthetic certificate: valid through 2031-04-12.";
 let reviewerCalls=0,firstReads=0,secondReads=0,root="";
 const sent:string[]=[];
 const f=await fixture(t,r=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1)),sys=JSON.stringify(r.system);
  if(sys.includes("independent team member")){
   if(all.includes("toolu_gap_finding"))return {type:"text",text:"Finding returned."};
   reviewerCalls++;assert.match(all,/status is valid/);
   const to=sys.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);
   return {type:"tool_use",name:"SendMessage",id:"toolu_gap_finding",input:{to,message:finding,summary:"Return the one material evidence gap"}};
  }
  const pub=preparedRouterSend(r,"toolu_gap_assign");if(pub)return pub;
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   if(!all.includes("toolu_gap_status")){firstReads++;return {type:"tool_use",name:"Read",id:"toolu_gap_status",input:{file_path:join(root,"status.txt")}};}
   assert.match(all,/status is valid/);
   if(!all.includes("toolu_gap_review")){
    const prefix=sys.match(/cc-member-[a-f0-9-]+-/)?.[0];assert.ok(prefix);return {type:"tool_use",id:"toolu_gap_review",name:"SendMessage",input:{to:prefix+"goal-review",message:"The status is valid. Verify whether this covers the original status and expiry request.",summary:"Inspect current goal coverage"}};
   }
   if(!all.includes(finding))return {type:"text",text:"Continue when the finding arrives."};
   if(!all.includes("toolu_gap_expiry")){secondReads++;return {type:"tool_use",name:"Read",id:"toolu_gap_expiry",input:{file_path:join(root,"expiry.txt")}};}
   assert.match(all,/2031-04-12/);
   if(!all.includes("toolu_gap_send"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_gap_send",input:{packet:JSON.stringify({text:answer,route:"room",replyTo:"request",final:true,disposition:{action:"reply"}})}};
   assert.match(last,/gap-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_gap_complete",input:{decision:{kind:"complete",reason:answer}}};
  }
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_gap_route",input:last.includes("<message>"+question+"</message>")?{action:"lead",title:"Verify certificate status and expiry",instruction:question,resultDelivery:"text"}:{action:"ignore"}};
 });
 root=f.workspace;await writeFile(join(root,"status.txt"),"Synthetic certificate status is valid.");await writeFile(join(root,"expiry.txt"),"Synthetic certificate expiry: 2031-04-12.");
 const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:"),channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push(i.text);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"gap-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  channels.receive({channel:"fixture",conversationId:"room",messageId:"request",senderId:"owner",text:question,occurredAt:Date.now(),kind:"message",revision:"1"});await app.poll();await app.waitForWork();
  const task=ledger.tasks()[0]!;assert.equal(ledger.tasks().length,1);assert.deepEqual([firstReads,reviewerCalls,secondReads],[1,1,1]);assert.equal(task.phase,"delivered",JSON.stringify({task,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));
  assert.equal(ledger.events(task.id).filter(e=>e.kind==="start").length,1);assert.equal(task.interruption,undefined);assert.equal(task.followUp,undefined);assert.deepEqual(sent,[answer]);assert.equal(ledger.receipt(task.delivery!.receiptId)?.messageId,"gap-confirmed");
 }finally{await app.close();store.close();ledger.close();}
});

test("whole native Lead workflow: ordinary estimate, independent finding, verified final receipt and subsequent progress",{timeout:60000},async t=>{
 const question="Check the synthetic fixture and verify both evidence fields.",progress="How is the original check going?",ack="I am checking both evidence fields.",answer="Verified result: both evidence fields agree.",progressReply="The original fixture was verified and delivered.";
 const finding="First evidence is partial. Check the independent second field.",expectedAt=new Date(Date.now()+3600000).toISOString();
 let taskId="",root="",firstReads=0,secondReads=0,reviewer=0,statusCalls=0,routerDecisions=0,progressRead=false;
 const sent:{id:string;text:string;replyTo?:string}[]=[];
 const f=await fixture(t,r=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1)),sys=JSON.stringify(r.system);
  if(sys.includes("independent team member")){
   if(all.includes("toolu_whole_finding"))return {type:"text",text:"Finding returned."};
   reviewer++;assert.match(all,/Field A is valid/);const to=sys.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);
   return {type:"tool_use",name:"SendMessage",id:"toolu_whole_finding",input:{to,message:finding,summary:"Return the missing evidence condition"}};
  }
  const pub=preparedRouterSend(r,"toolu_whole_assign");if(pub)return pub;
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   if(all.includes(progress)){
    progressRead=true;assert.ok(all.includes(answer)||all.includes("delivered"));
    if(!all.includes("toolu_whole_progress"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_whole_progress",input:{packet:JSON.stringify({text:progressReply,route:"room",replyTo:"progress",final:false,disposition:{action:"reply"}})}};
    assert.match(last,/long-progress-confirmed/);return {type:"text",text:progressReply};
   }
   if(!all.includes("toolu_whole_ack"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_whole_ack",input:{packet:JSON.stringify({text:ack,route:"room",replyTo:"original",final:false,commitments:{expectedAt},disposition:{action:"reply"}})}};
   if(!all.includes("toolu_whole_read_a")){assert.match(last,/long-ack-confirmed/);firstReads++;return {type:"tool_use",name:"Read",id:"toolu_whole_read_a",input:{file_path:join(root,"field-a.txt")}};}
   assert.match(all,/Field A is valid/);
   if(!all.includes("toolu_whole_review")){const prefix=sys.match(/cc-member-[a-f0-9-]+-/)?.[0];assert.ok(prefix);return {type:"tool_use",name:"SendMessage",id:"toolu_whole_review",input:{to:prefix+"goal-review",message:"Field A is valid. Review whether both required fields are verified.",summary:"Check the remaining condition"}};}
   if(!all.includes(finding))return {type:"text",text:"Continue when the independent finding arrives."};
   if(!all.includes("toolu_whole_read_b")){secondReads++;return {type:"tool_use",name:"Read",id:"toolu_whole_read_b",input:{file_path:join(root,"field-b.txt")}};}
   assert.match(all,/Field B is valid/);
   if(!all.includes("toolu_whole_final"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_whole_final",input:{packet:JSON.stringify({text:answer,route:"room",replyTo:"original",final:true,disposition:{action:"reply"}})}};
   assert.match(last,/long-final-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_whole_complete",input:{decision:{kind:"complete",reason:answer}}};
  }
  if(last.includes("<message>"+progress+"</message>")){routerDecisions++;return {type:"tool_use",name:"StructuredOutput",id:"toolu_whole_progress_route",input:{action:"task_progress",taskId}};}
  if(last.includes("<message>"+question+"</message>")){routerDecisions++;return {type:"tool_use",name:"StructuredOutput",id:"toolu_whole_route",input:{action:"lead",title:"Fixture evidence check",instruction:question,resultDelivery:"text"}};}
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_whole_ignore",input:{action:"ignore"}};
 });
 root=f.workspace;await writeFile(join(root,"field-a.txt"),"Field A is valid.");await writeFile(join(root,"field-b.txt"),"Field B is valid.");
 const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");
 const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){
  sent.push({id:i.id,text:i.text,replyTo:i.replyTo});if(i.text===answer){assert.equal(ledger.tasks()[0]?.phase,"running");return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"pending",providerId:"long-final-provider"};}
  return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:i.text===ack?"long-ack-confirmed":"long-progress-confirmed"};
 },async status(r){statusCalls++;assert.equal(r.providerId,"long-final-provider");assert.equal(ledger.tasks()[0]?.phase,"running");return statusCalls===1?r:{...r,state:"sent",messageId:"long-final-confirmed"};}}]});
 const app=new CCApplication({...f,channels,ledger});
 try{
  channels.receive({channel:"fixture",conversationId:"room",messageId:"original",senderId:"owner",text:question,occurredAt:Date.now(),kind:"message",revision:"1"});await app.poll();await app.waitForWork();
  const task=ledger.tasks()[0]!;taskId=task.id;assert.equal(ledger.tasks().length,1);assert.deepEqual([firstReads,reviewer,secondReads],[1,1,1]);assert.equal(task.phase,"delivered",JSON.stringify({task,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));
  assert.equal(task.expectedAt,expectedAt);assert.ok(statusCalls>=2);assert.equal(ledger.receipt(task.delivery!.receiptId)?.messageId,"long-final-confirmed");assert.deepEqual(sent.map(i=>i.text),[ack,answer]);assert.equal(routerDecisions,1);
  channels.receive({channel:"fixture",conversationId:"room",messageId:"progress",replyTo:"long-final-confirmed",senderId:"owner",text:progress,occurredAt:Date.now(),kind:"message",revision:"1"});await app.poll();await app.waitForWork();await app.waitForControl();
  assert.ok(progressRead);assert.equal(ledger.tasks().length,1);assert.equal(ledger.task(taskId)?.sessions.lead,task.sessions.lead);assert.equal(ledger.task(taskId)?.phase,"delivered");assert.deepEqual(sent.map(i=>[i.text,i.replyTo]),[[ack,"original"],[answer,"original"],[progressReply,"progress"]]);assert.equal(routerDecisions,2);
 }finally{await app.close();store.close();ledger.close();}
});
