import assert from "node:assert/strict";
import {join} from "node:path";
import {mkdirSync} from "node:fs";
import test from "node:test";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import type {ChannelAdapter,SendIntent} from "../src/channels/types.ts";
import {TaskLedger} from "../src/ledger/index.ts";
import {openRoleRunner} from "../src/role-runner.ts";
import {taskWorkspacePath} from "../src/task-workspace.ts";

test("provider accepted final operation survives restart before terminal receipt and sends once",{timeout:90000},async t=>{
 const taskId="pending-crash-task",round="original-pending-round",op=round+":delivery",text="Recovered result 71";
 const source={channel:"fixture-ding",conversationId:"original-room",messageId:"original-input"};
 const actual:SendIntent[]=[], lookups:string[]=[];
 let online=false, sawConfirmed=false;
 const adapter:ChannelAdapter={id:source.channel,async send(i){actual.push(i);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"pending",providerId:"accepted-operation-71"};},
 async status(r){assert.equal(r.providerId,"accepted-operation-71");lookups.push(r.id);return online?{...r,state:"sent",messageId:"provider-confirmed-71"}:r;}};
 const f=await fixture(t,request=>{
   const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
   if(request.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
     assert.match(all,/Original saved result 71/);
     if(!all.includes("toolu_pending_recovered"))return {type:"tool_use",id:"toolu_pending_recovered",name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text,route:source.conversationId,final:true,disposition:{action:"reply"}})}};
     assert.match(last,/provider-confirmed-71/);sawConfirmed=true;
     return {type:"tool_use",id:"toolu_pending_complete",name:"StructuredOutput",input:{decision:{kind:"complete",reason:text}}};
   }
   if(JSON.stringify(request.system).includes("You are Lead"))return {type:"text",text:"Original saved result 71"};
   return {type:"tool_use",id:"toolu_pending_router_idle",name:"StructuredOutput",input:{action:"ignore"}};
 });
 const workspace=taskWorkspacePath(f.workspace,taskId);mkdirSync(workspace,{recursive:true});
 const seed=openRoleRunner({...f,workspace,role:"lead",sessionName:"cc-pending-restart-fixture"});
 const session=await seed.run({objective:"Save original result",message:"Original saved result 71"}).finally(()=>seed.close());
 const cp=join(f.dataDir,"channels.sqlite"),tp=join(f.dataDir,"tasks.sqlite");
 // Persist the same writes the native final-send path makes before the interrupted receipt poll.
 let store=new ChannelStore(cp),ledger=new TaskLedger(tp);
 let channels=new ChannelGateway({store,adapters:[adapter]});
 store.receive({...source,senderId:"owner",occurredAt:Date.now(),revision:"1",kind:"message",text:"Finish the original result"},Date.now(),true);
 ledger.createTask({id:taskId,title:"Pending accepted result",source});
 ledger.record(taskId,{kind:"start",roundId:round});
 ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:session.sessionId});
 ledger.recordReceipt({id:op,taskId,source,outcome:"unknown",final:true,workEventId:round,fileAttached:false});
 const submitted=await channels.send({id:op,channel:source.channel,conversationId:source.conversationId,text,replyTo:source.messageId});
 assert.equal(submitted.state,"pending");assert.equal(submitted.providerId,"accepted-operation-71");
 assert.equal(ledger.receipt(op)?.outcome,"unknown");assert.equal(actual.length,1);
 store.close();ledger.close();
 // Reopen both persistent stores with a new gateway/application; the provider retains its operation.
 store=new ChannelStore(cp);ledger=new TaskLedger(tp);channels=new ChannelGateway({store,adapters:[adapter]});
 const app=new CCApplication({...f,channels,ledger});
 try{
   await app.reconcileDeliveries();
   assert.equal(ledger.receipt(op)?.outcome,"unknown");
   assert.equal(ledger.task(taskId)?.phase,"running");
   assert.equal(actual.length,1);
   online=true;
   await app.startRouter();await app.poll();await app.waitForWork();
   const latest=ledger.task(taskId)!;
   assert.ok(sawConfirmed,JSON.stringify({latest,events:app.snapshot().events.filter(e=>e.state==="failed")}));
   assert.equal(latest.sessions.lead,session.sessionId);
   assert.equal(latest.phase,"delivered");assert.equal(latest.delivery?.receiptId,op);
   assert.equal(ledger.receipt(op)?.messageId,"provider-confirmed-71");
   assert.equal(actual.length,1);assert.ok(lookups.length>=2);assert.deepEqual([...new Set(lookups)],[op]);
 }finally{await app.close();store.close();ledger.close();}
});

test("two people on distinct channels respond out of order to the same original Lead",{timeout:120000},async t=>{
 const a={channel:"fixture-ding",conversationId:"alice-room",senderId:"alice",senderName:"Alice"};
 const b={channel:"fixture-fei",conversationId:"bob-room",senderId:"bob",senderName:"Bob"};
 const origin={channel:"fixture-web",conversationId:"owner-room",senderId:"owner",senderName:"Owner"};
 const askA="Please provide quantity A",askB="Please provide quantity B",replyA="Alice confirmed 17",replyB="Bob confirmed 29",final="Combined confirmed result 46";
 let taskId:string|undefined,leadObservedBoth=false;
 const f=await fixture(t,request=>{
   const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
   if(request.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
     const ask=(id:string,text:string,p:typeof a)=>({type:"tool_use",id,name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({route:p.conversationId,text,final:false,disposition:{action:"assist",assistance:{text,recipientName:p.senderName,recipientRef:p.senderId,privateOnly:true,nextStep:"Read "+p.senderName+" response",checkAt:"2090-01-01T00:00:00Z"}}})}});
     if(!all.includes("toolu_multi_ask_a"))return ask("toolu_multi_ask_a",askA,a);
     if(!all.includes("toolu_multi_ask_b")){assert.match(last,/sent/);return ask("toolu_multi_ask_b",askB,b);}
     const seenA=all.includes(replyA),seenB=all.includes(replyB);
     if(seenA&&seenB){
       if(!all.includes("toolu_multi_final")){leadObservedBoth=true;return {type:"tool_use",id:"toolu_multi_final",name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({route:origin.conversationId,replyTo:"owner-request",text:final,final:true,disposition:{action:"reply"}})}};}
       assert.match(last,/owner-final/);return {type:"tool_use",id:"toolu_multi_complete",name:"StructuredOutput",input:{decision:{kind:"complete",reason:final}}};
     }
     return {type:"tool_use",id:"toolu_multi_wait"+(seenB?"_b":""),name:"StructuredOutput",input:{decision:{kind:"wait",reason:seenB?"Bob replied, waiting for Alice":"Wait for both answers"},update:{action:"follow_up",plan:{kind:"time",trigger:"agreed",assignee:"external contributors",condition:seenB?"Alice response pending":"Both responses pending",nextStep:"Process genuine person replies",checkAt:"2090-01-01T00:00:00Z"}}}};
   }
   const pub=preparedRouterSend(request,"toolu_multi_assign");if(pub)return pub;
   if(last.includes("toolu_multi_assign"))return {type:"tool_use",id:"toolu_multi_idle",name:"StructuredOutput",input:{action:"ignore"}};
   if(taskId&&(last.includes(replyB)||last.includes(replyA))){
     const response=last.includes(replyB)?replyB:replyA;
     return {type:"tool_use",id:"toolu_multi_route_"+(response===replyB?"b":"a"),name:"StructuredOutput",input:{action:"task_message",taskId,instruction:response}};
   }
   return {type:"tool_use",id:"toolu_multi_route",name:"StructuredOutput",input:{action:"lead",title:"Two contributors",instruction:"Ask Alice and Bob separately; combine actual answers and send final to the original owner.",outline:{conclusion:"Working"},text:"Working"}};
 });
 const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
 const sent:{channel:string;room:string;text:string;id:string;mentions?:string[];quote?:string}[]=[];
 const adapter=(id:string):ChannelAdapter=>({id,configuredConversationType:()=> "chat",async send(i){sent.push({channel:i.channel,room:i.conversationId,text:i.text,id:i.id,mentions:i.mentions,quote:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:i.text===final?"owner-final":"sent-"+sent.length};}});
 const channels=new ChannelGateway({store,adapters:[adapter(a.channel),adapter(b.channel),adapter(origin.channel)]});
 const msg=(p:typeof a,messageId:string,text:string)=>({...p,messageId,text,privateConversation:true,conversationType:"chat" as const,occurredAt:Date.now(),revision:"1",kind:"message" as const});
 store.receive(msg(a,"alice-anchor","Alice contact anchor"),Date.now(),true);
 store.receive(msg(b,"bob-anchor","Bob contact anchor"),Date.now(),true);
 const app=new CCApplication({...f,channels,ledger});
 try{
   await app.startRouter();channels.receive(msg(origin,"owner-request","Ask two contributors and combine their results"));
   await app.poll();await app.waitForWork();
   const first=ledger.tasks()[0]!;taskId=first.id;const lead=first.sessions.lead;
   assert.ok(lead&&first.followUp,JSON.stringify(first));
   const asks=sent.filter(x=>[askA,askB].includes(x.text));
   assert.deepEqual(asks.map(x=>[x.channel,x.room,x.text,x.mentions]),[[a.channel,a.conversationId,askA,[a.senderId]],[b.channel,b.conversationId,askB,[b.senderId]]]);
   assert.equal(ledger.assistanceReceipts(taskId).filter(x=>x.outcome==="sent").length,2);
   assert.notEqual(asks[0]!.id,asks[1]!.id);
   channels.receive(msg(b,"bob-answer",replyB));await app.poll();await app.waitForWork();
   const partial=ledger.task(taskId)!;assert.equal(partial.phase,"running");assert.ok(partial.followUp);assert.equal(partial.sessions.lead,lead);assert.equal(sent.filter(x=>x.text===final).length,0);
   channels.receive(msg(a,"alice-answer",replyA));await app.poll();await app.waitForWork();
   const done=ledger.task(taskId)!;assert.ok(leadObservedBoth);assert.equal(done.phase,"delivered");assert.equal(done.sessions.lead,lead);assert.equal(ledger.tasks().length,1);
   assert.ok(done.sources.some(s=>s.channel===a.channel&&s.messageId==="alice-answer"));assert.ok(done.sources.some(s=>s.channel===b.channel&&s.messageId==="bob-answer"));
   assert.deepEqual(sent.filter(x=>[askA,askB].includes(x.text)).map(x=>x.id),asks.map(x=>x.id));
   assert.deepEqual(sent.filter(x=>x.text===final).map(x=>[x.channel,x.room,x.quote]),[[origin.channel,origin.conversationId,"owner-request"]]);
 }finally{await app.close();store.close();ledger.close();}
});
