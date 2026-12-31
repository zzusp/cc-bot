import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";
import {replyTimeLabel} from "../src/reply-time.ts";

for(const mode of ["explicit","rough","check-in","silent"] as const)test("new Lead chooses a public estimate, progress check or quiet work directly: "+mode,{timeout:60000},async t=>{
 const source={channel:"fixture",conversationId:"room",messageId:"initial"},initial="Handle the fixture: "+mode,update="Add this fact without changing the promise.";
 const checkIn=mode==="check-in",silent=mode==="silent";let deadline="",draft="",acks=0,continued=0,taskId:string|undefined;
 const sent:{text:string;replyTo?:string;id:string}[]=[];
 const f=await fixture(t,r=>{
  const last=JSON.stringify(r.messages.at(-1)),all=JSON.stringify(r.messages);
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   if(all.includes(update)){continued++;assert.ok(all.includes("toolu_initial_commitment"));return {type:"tool_use",name:"StructuredOutput",id:"toolu_new_fact_wait",input:{decision:{kind:"wait",reason:"External evidence is still pending, preserve the existing public promise."},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",assignee:"Fixture provider",condition:"Provider publishes the result",nextStep:"Check the signed publication",checkAt:"2090-01-01T00:00:00Z"}}}};}
   if(!silent&&!all.includes("toolu_initial_commitment")){
    acks++;deadline=new Date(Date.now()+(mode==="rough"?180000:checkIn?420000:3600000)).toISOString();draft=checkIn?"好，我先核对，"+replyTimeLabel(deadline)+" 前跟你说下进展。":"好，我先核对，应该 "+replyTimeLabel(deadline)+" 前处理完。";
    return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_initial_commitment",input:{packet:JSON.stringify({text:draft,route:"room",replyTo:"initial",final:false,commitments:checkIn?{checkInAt:deadline}:{expectedAt:deadline},disposition:{action:"reply"}})}};
   }
   if(!silent)assert.match(last,/estimate-confirmed/);
   return {type:"tool_use",name:"StructuredOutput",id:"toolu_initial_wait",input:{decision:{kind:"wait",reason:"External evidence pending."},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",assignee:"Fixture provider",condition:"Provider publishes the signed result",nextStep:"Check the signed publication",checkAt:"2090-01-01T00:00:00Z"}}}};
  }
  const pub=preparedRouterSend(r,"toolu_initial_commitment_assign");if(pub)return pub;
  if(last.includes("toolu_initial_commitment_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_initial_commitment_idle",input:{action:"ignore"}};
  if(last.includes("<message>"+update+"</message>"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_initial_commitment_continue",input:{action:"lead",taskId,instruction:update}};
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_initial_commitment_route",input:{action:"lead",title:"Handle fixture",instruction:initial}};
 });
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({text:i.text,replyTo:i.replyTo,id:i.id});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"estimate-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
 const before=Date.now();
 try{
  channels.receive({...source,senderId:"owner",text:initial,kind:"message",revision:"1",occurredAt:before});await app.poll();await app.waitForWork();
  const task=ledger.tasks()[0]!;taskId=task.id;assert.ok(task.sessions.lead);assert.equal(task.phase,"running");assert.equal(task.interruption,undefined);assert.equal(acks,silent?0:1);assert.equal(sent.length,silent?0:1);assert.equal(task.delivery,undefined);
  if(silent){assert.equal(task.expectedAt,undefined);assert.equal(task.checkInAt,undefined);}
  else{assert.ok(Date.parse(deadline)>=before+(mode==="rough"?180000:checkIn?420000:3600000));assert.deepEqual(sent.map(x=>[x.text,x.replyTo]),[[draft,"initial"]]);assert.doesNotMatch(draft,/UTC|\d{4}-\d{2}-\d{2}|北京时间|\n/u);assert.match(draft,checkIn?/说下进展/:/处理完/);assert.equal(task.expectedAt,checkIn?undefined:deadline);assert.equal(task.checkInAt,checkIn?deadline:undefined);const receipt=ledger.receipt(sent[0]!.id)!;assert.equal(receipt.outcome,"sent");assert.equal(receipt.final,undefined);assert.deepEqual(receipt.commitments,checkIn?{checkInAt:deadline}:{expectedAt:deadline});}
  if(mode==="explicit"){const sid=task.sessions.lead;channels.receive({...source,messageId:"supplement",replyTo:"initial",senderId:"owner",text:update,kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForWork();assert.equal(continued,1);assert.equal(sent.length,1);assert.equal(ledger.task(taskId)?.sessions.lead,sid);assert.equal(ledger.task(taskId)?.expectedAt,deadline);assert.equal(ledger.tasks().length,1);}
 }finally{await app.close();store.close();ledger.close();}
});

test("late provider receipt records the old message but does not overwrite the newer public commitment",{timeout:90000},async t=>{
 const request="Report the signed fixture progress and revise the time if the dependency changes.";
 const timeA=new Date(Date.now()+60000).toISOString(),timeB=new Date(Date.now()+600000).toISOString();
 const textA="I expect to finish by "+replyTimeLabel(timeA)+".",textB="The outside dependency changed; I will update you by "+replyTimeLabel(timeB)+".";
 let confirmed=false,statusCalls=0;const sent:{id:string;text:string}[]=[];
 const f=await fixture(t,r=>{
  const last=JSON.stringify(r.messages.at(-1)),all=JSON.stringify(r.messages);
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   if(!all.includes("toolu_commit_old"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_commit_old",input:{packet:JSON.stringify({text:textA,route:"room",replyTo:"original",final:false,commitments:{expectedAt:timeA},disposition:{action:"reply"}})}};
   if(!all.includes("toolu_commit_new")){assert.match(last,/pending/);return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_commit_new",input:{packet:JSON.stringify({text:textB,route:"room",replyTo:"original",final:false,commitments:{expectedAt:null,checkInAt:timeB},disposition:{action:"reply"}})}};}
   assert.match(last,/new-commit-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_commit_wait",input:{decision:{kind:"wait",reason:"External result pending."},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",assignee:"Fixture provider",condition:"Signed result becomes available",nextStep:"Check the result",checkAt:"2090-01-01T00:00:00Z"}}}};
  }
  const pub=preparedRouterSend(r,"toolu_commit_assign");if(pub)return pub;
  if(last.includes("toolu_commit_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_commit_idle",input:{action:"ignore"}};
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_commit_route",input:{action:"lead",title:"Signed fixture progress",instruction:request}};
 });
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({id:i.id,text:i.text});return i.text===textA?{id:i.id,channel:i.channel,conversationId:i.conversationId,state:"pending",providerId:"accepted-original"}:{id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"new-commit-confirmed"};},async status(r){statusCalls++;assert.equal(r.providerId,"accepted-original");return confirmed?{...r,state:"sent",messageId:"old-commit-confirmed"}:r;}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  channels.receive({channel:"fixture",conversationId:"room",messageId:"original",senderId:"owner",text:request,kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForWork();
  const before=ledger.tasks()[0]!;assert.equal(before.phase,"running");assert.deepEqual(sent.map(x=>x.text),[textA,textB]);assert.equal(ledger.receipt(sent[0]!.id)?.outcome,"unknown");assert.equal(ledger.receipt(sent[1]!.id)?.outcome,"sent");assert.equal(before.expectedAt,undefined);assert.equal(before.checkInAt,timeB);assert.ok(statusCalls>0);
  confirmed=true;await app.reconcileReplies();
  const after=ledger.task(before.id)!;assert.equal(ledger.receipt(sent[0]!.id)?.messageId,"old-commit-confirmed");assert.equal(ledger.receipt(sent[0]!.id)?.outcome,"sent");assert.equal(after.expectedAt,undefined,"a delayed confirmation of A must not resurrect the explicitly withdrawn completion promise");assert.equal(after.checkInAt,timeB);assert.equal(after.sessions.lead,before.sessions.lead);assert.equal(after.phase,"running");assert.equal(ledger.nextEstimateDue(timeA),undefined,"the old superseded time must not notify the Lead");assert.equal(sent.length,2);
 }finally{await app.close();store.close();ledger.close();}
});
