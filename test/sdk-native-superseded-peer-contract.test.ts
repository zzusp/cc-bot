import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const peer of ["goal-review","control-facts"] as const)test("fresh explicitly selected action supersedes a pending native "+peer+" without waiting or stale revival",{timeout:90000},async t=>{
 const first="Use the old fixture outcome.",fresh="Start the new fixture attempt; disregard the old disposition.",finding="Obsolete finding: retry the old attempt.",result="New fixture attempt verified: 47.";
 const ready=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
 t.signal.addEventListener("abort",()=>{ready.resolve();release.resolve();},{once:true});let taskId="",sid="",path="",oldCalls=0,newReads=0,peerCalls=0,lateSeen=false,routerFresh=0,routerPublications=0;
 const sent:{text:string;room:string;replyTo?:string}[]=[];
 const f=await fixture(t,(r,i)=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1)),sys=JSON.stringify(r.system);
  if(sys.includes("independent team member")){
   if(all.includes("toolu_obsolete_result"))return {type:"text",text:"Old finding returned."};
   peerCalls++;assert.ok(all.includes("Old attempt only."));ready.resolve();const to=sys.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to,"actual native Lead address");
   return {type:"tool_use",name:"SendMessage",id:"toolu_obsolete_result",input:{to,message:finding,summary:"Old finding"},wait:release.promise};
  }
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   if(!all.includes("toolu_pending_peer")){oldCalls++;const prefix=sys.match(/cc-member-[a-f0-9-]+-/)?.[0];assert.ok(prefix);return {type:"tool_use",name:"SendMessage",id:"toolu_pending_peer",input:{to:prefix+peer,message:"Old attempt only.",summary:"Check old facts"}};}
   if(!all.includes(fresh))return {type:"tool_use",name:"Bash",id:"toolu_pending_independent_read_"+i,input:{command:"sleep 1; echo independent-read-completed",description:"Independent fixture read while the old peer is busy"}};
   if(all.includes(finding))lateSeen=true;
   if(!all.includes("toolu_new_attempt_read")){newReads++;return {type:"tool_use",name:"Read",id:"toolu_new_attempt_read",input:{file_path:path}};}
   assert.ok(all.includes(result));if(!all.includes("toolu_new_result"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_new_result",input:{packet:JSON.stringify({text:result,route:"primary",replyTo:"fresh",final:true,disposition:{action:"reply"}})}};
   assert.match(all,/new-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_new_complete",input:{decision:{kind:"complete",reason:result}}};
  }
  const pub=preparedRouterSend(r,"toolu_superseded_assign_"+i);if(pub){routerPublications++;return pub;}
  if(last.includes("toolu_superseded_assign_"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_superseded_ignore_"+i,input:{action:"ignore"}};
  if(last.includes(fresh)){routerFresh++;throw Error("An explicitly selected fresh action must not re-enter Router");}
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_old_route",input:{action:"lead",title:"Check fixture operation",instruction:first,operationGoal:"verified"}};
 });
 path=join(f.workspace,"new-attempt.txt");await writeFile(path,result);
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const channels=new ChannelGateway({store,adapters:["fixture","web"].map(id=>({id,async send(i:any){sent.push({text:i.text,room:i.conversationId,replyTo:i.replyTo});return {id:i.id,channel:id,conversationId:i.conversationId,state:"sent" as const,messageId:"new-confirmed"};}}))});const app=new CCApplication({...f,channels,ledger});
 try{
  await app.startRouter();channels.receive({channel:"fixture",conversationId:"owner-room",messageId:"old",senderId:"owner",text:first,kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();
  const initial=app.waitForWork();await Promise.race([ready.promise,initial.then(()=>assert.fail("Native peer did not start"))]);const task=ledger.tasks()[0]!;taskId=task.id;sid=task.sessions.lead!;assert.ok(sid);const initialPublications=routerPublications;
  channels.receive({channel:"web",conversationId:"primary",messageId:"fresh",senderId:"console-operator",text:fresh,operatorTaskInput:{taskId,sessionId:sid},kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();
  // The old finding is deliberately withheld: the new authorized action has to
  // reach the original Lead and send its own result before that finding returns.
  for(let i=0;i<150&&ledger.task(taskId)?.phase!=="delivered"&&!t.signal.aborted;i++){await app.poll();await new Promise(r=>setTimeout(r,100));} assert.equal(sent.length,1,"new result must be sent while the old peer is still pending");assert.equal(ledger.task(taskId)?.phase,"delivered","Lead final decision must settle while the old peer is pending");assert.equal(newReads,1);assert.equal(lateSeen,false);assert.equal(routerFresh,0);assert.equal(routerPublications,initialPublications,"no extra Router publication for a selected active Lead");const startsBeforeLate=ledger.events(taskId).filter(e=>e.kind==="start").length;release.resolve();await initial;await app.waitForWork();await app.poll();await app.waitForWork();
  const done=ledger.task(taskId)!;assert.equal(done.sessions.lead,sid);assert.equal(done.phase,"delivered");assert.equal(done.work?.result,result);assert.equal(done.interruption,undefined);assert.equal(done.followUp,undefined);assert.equal(ledger.tasks().length,1);assert.equal(oldCalls,1);assert.equal(newReads,1);assert.ok(peerCalls>=1,"the actual native peer received the original request");assert.equal(ledger.events(taskId).filter(e=>e.kind==="start").length,startsBeforeLate,"no new execution after the old finding");assert.deepEqual(sent,[{text:result,room:"primary",replyTo:"fresh"}]);assert.equal(store.pendingCount(),0);
 }finally{release.resolve();await app.close();store.close();ledger.close();}
});
