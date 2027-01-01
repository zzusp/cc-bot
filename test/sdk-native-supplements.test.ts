import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {existsSync} from "node:fs";
import {setTimeout as sleep} from "node:timers/promises";
import {DatabaseSync} from "node:sqlite";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway, ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";
import {ConsoleHistory} from "../src/console/history.ts";

test("running Lead receives consecutive native supplements without waiting for the first receipt", {timeout:55000}, async t=>{
 const original="Local original onboarding question";
 const first="Local first build update";
 const second="Local second build update";
 let taskId="", step=0, phase="initial", drain=0; const publications:string[]=[]; const routed:string[]=[];const inlinePublications:string[]=[];
 const reached=Promise.withResolvers<void>(), release=Promise.withResolvers<void>(), noticeSent=Promise.withResolvers<void>();
 const f=await fixture(t,(req,i)=>{
  const sys=JSON.stringify(req.system), last=JSON.stringify(req.messages.at(-1)), all=JSON.stringify(req.messages);
  const pub=preparedRouterSend(req,"toolu_fx_pub_"+i);
  if(pub){publications.push(JSON.parse(pub.input.message.split("\n").slice(1).join("\n")).question);return pub;}
  if((last.includes("toolu_fx_pub_")||last.includes("toolu_fx_inline_"))&&!last.includes("<turn>"))
    return {type:"tool_use",id:"toolu_fx_sent_"+i,name:"StructuredOutput",input:{action:"ignore"}};
  if(last.includes("Structured output provided successfully"))return {type:"text",text:"Recorded."};
  if(sys.includes("internal publisher") && all.includes("ledger-progress:"))assert.fail("A due notice must be delivered directly to the original Lead");
  if(sys.includes("You are Lead")){
   if(all.includes(first)&&all.includes(second)&&all.includes("ledger-progress:"))return {type:"tool_use",id:"toolu_fx_close_"+i,name:"StructuredOutput",input:{decision:{kind:"close",reason:"Applied both updates and the due reminder."}}};
   if((all.includes(first)||all.includes(second)||all.includes("ledger-progress:"))&&drain++<4)return {type:"tool_use",id:"toolu_fx_drain_"+i,name:"Glob",input:{pattern:"*.txt"}};
   if(!all.includes("toolu_fx_glob"))return {type:"tool_use",id:"toolu_fx_glob",name:"Glob",input:{pattern:"*.txt"}};
   if(phase==="initial"){phase="held";reached.resolve();return {type:"tool_use",id:"toolu_fx_held",name:"Glob",input:{pattern:"*.txt"},wait:release.promise};}
   return {type:"tool_use",id:"toolu_fx_end_"+i,name:"StructuredOutput",input:{decision:{kind:"close",reason:"Fixture ended before all updates"}}};
  }
  if(sys.includes("You are Router")){
   const input=all.includes(second)?second:all.includes(first)?first:original;
   routed.push(input);
   const decision={action:taskId?"work":"lead",...(taskId?{taskId}:{title:"Local fixture build"}),instruction:"Check local fixture."};
   const raw=req.messages.slice().reverse().map(m=>typeof m.content==="string"?m.content:Array.isArray(m.content)?m.content.map((block:{text?:string})=>block.text??"").join("\n"):"").find(text=>text.includes("Available native routes:"))??"";
   const inline=raw.match(/Available native routes: (\[[^\n<]+\])/u);
   if(taskId&&inline){
     const routes=JSON.parse(inline[1]!);const target=routes.find((r:{taskId:string})=>r.taskId===taskId);
     assert.ok(target);
     inlinePublications.push(input);publications.push(input);
     return {type:"tool_use",id:"toolu_fx_inline_"+i,name:"SendMessage",input:{to:target.to,message:target.firstLine+"\n"+JSON.stringify(decision),summary:"Steer the original Lead"}};
   }
   return {type:"tool_use",id:"toolu_fx_decision_"+(++step),name:"StructuredOutput",input:taskId?{action:"batch",decisions:[{position:1,decision}],memoryChanges:[]}:decision};
  }
  return {type:"text",text:"Fixture finished."};
 });
 const cfile=join(f.dataDir,"channels.sqlite");
 const store=new ChannelStore(cfile),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
 const channels=new ChannelGateway({store,adapters:["dingtalk","fixer"].map(id=>({id,async send(i){return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"local-"+i.id}}}))});
 const efile=join(f.dataDir,"console.sqlite");
 const eventHistory=new ConsoleHistory(efile);
 const app=new CCApplication({...f,ledger,channels,eventHistory});
 const edb=new DatabaseSync(efile,{readOnly:true});
 const ro=new DatabaseSync(cfile,{readOnly:true});
 const receive=(id:string,text:string,channel="fixer")=>channels.receive({channel,conversationId:channel==="dingtalk"?"local-dm":"local-case",messageId:id,senderId:"local-owner",kind:"message",revision:"1",occurredAt:Date.now(),text});
 t.signal.addEventListener("abort",()=>{release.resolve();reached.resolve();noticeSent.resolve();},{once:true});
 const get=()=>ro.prepare("SELECT message_id,acknowledged FROM channel_inbox WHERE message_id IN ('original','first','second') ORDER BY sequence").all();
 try{
  receive("original",original,"dingtalk");await app.poll();await Promise.race([reached.promise,app.waitForWork().then(()=>assert.fail("Lead did not enter the held fixture turn"))]);
  taskId=ledger.tasks()[0]!.id;
  const originalSource=ledger.task(taskId)!.source!;
  const dueAt=new Date(Date.now()-1000).toISOString();
  ledger.recordReceipt({id:"fixture-promise",taskId,source:originalSource,outcome:"sent",messageId:"promise-confirmed",commitments:{checkInAt:dueAt}});
  assert.equal(ledger.nextEstimateDue()?.taskId,taskId);
  app.dispatchPatrol();
  await app.waitForPatrol(); // direct input was queued while the original SDK turn is held
  receive("first",first);await app.poll();
  const afterFirst=get();
  receive("second",second);await app.poll();
  const beforeRelease=get(), beforePublications=[...publications];
  release.resolve();await app.waitForWork();
  await app.poll();
  await app.waitForPatrol();
  const afterRelease=get();
  assert.equal(ledger.nextEstimateDue(),undefined,"the original running Lead consumed the due public commitment notice");
  assert.ok(f.requests.some(r=>JSON.stringify(r.system).includes("You are Lead")&&JSON.stringify(r.messages).includes("ledger-progress:")),"native reminder reaches the original active Lead instead of starting another Lead");
  const events=edb.prepare("SELECT event FROM console_events ORDER BY seq").all().map(x=>JSON.parse(String(x.event)));
  assert.ok(routed.includes(first)&&routed.includes(second));
  assert.ok(!events.some(e=>e.kind==="inbox.failed" || e.kind==="router.output.incomplete"));
  assert.ok(!ledger.events(taskId).some(e=>e.kind==="interrupted"&&e.reason==="unknown-effect"));
  assert.ok(beforePublications.includes(first),"a busy Lead with a free slot accepts the initial supplement");
  assert.equal(afterFirst.find(e=>e.message_id==="first")?.acknowledged,0,"the first native message is still awaiting Lead receipt when the second is sent");
  assert.equal(beforeRelease.find(e=>e.message_id==="second")?.acknowledged,0,"the second was sent but not acknowledged before the Lead read it");
  assert.deepEqual(beforePublications,[original,first,second],"each source is published exactly once before the held turn continues");
  assert.deepEqual(inlinePublications,[first,second],"both active Lead supplements are sent within the Router routing turn");
  assert.deepEqual(afterRelease.map(e=>e.acknowledged),[1,1,1],"both messages receive independent native Lead receipts");
  assert.equal(ledger.tasks().length,1);
  assert.deepEqual(publications,[original,first,second],"polling after delivery does not resend either source");
  assert.deepEqual(ledger.events(taskId).flatMap(e=>e.kind==="add-source"&&(e.source.messageId==="first"||e.source.messageId==="second")?[e.source.messageId]:[]),["first","second"]);
  assert.ok(f.requests.some(r=>JSON.stringify(r.messages).includes(first)&&JSON.stringify(r.messages).includes(second)&&JSON.stringify(r.system).includes("You are Lead")));
 }finally{release.resolve();await app.close();ro.close();edb.close();eventHistory.close();store.close();ledger.close();}
});
test("a routed supplement waits for the Lead's initial native assignment without routing the source again", {timeout:45000}, async t=>{
 const taskId="native-initial-handoff";
 const first="Initial clarification that starts the existing task";
 const second="Second factual update while initial assignment is pending";
 const classify=Promise.withResolvers<void>(), firstInquiryStarted=Promise.withResolvers<void>(),
   publicationStarted=Promise.withResolvers<void>(), releasePublication=Promise.withResolvers<void>(),
   workStarted=Promise.withResolvers<void>(), releaseWork=Promise.withResolvers<void>();
 let app!:CCApplication;
 let secondRouted=0, secondPublished=0;
 const routedDecision={action:"task_message",taskId,instruction:"Attach the original fact to the existing task."};
 const f=await fixture(t,(req,i)=>{
  const sys=JSON.stringify(req.system),last=JSON.stringify(req.messages.at(-1)),all=JSON.stringify(req.messages);
  const pub=preparedRouterSend(req,"toolu_initial_publish_"+i);
  if(pub){
    const packet=JSON.parse(pub.input.message.split("\n").slice(1).join("\n"));
    if(packet.action==="work" && packet.question===first) {
      publicationStarted.resolve();
      return {...pub,wait:releasePublication.promise};
    }
    if(packet.question===second)secondPublished++;
    return pub;
  }
  if(sys.includes("You are Router")&&last.includes(second)&&last.includes("<turn>")){
      secondRouted++;
      // Complete the previous Lead inquiry while this routing turn is still
      // active. Its next Work receiver is now live but the previous Router
      // publication cannot run until this turn returns.
      classify.resolve();
      const ready=(async()=>{
        for(let j=0;j<1000&&!app.snapshot().events.some(e=>e.kind==="lead.ready"&&e.taskId===taskId&&Date.parse(e.at)>=startSecond);j++)
          await new Promise(r=>setTimeout(r,5));
        assert.ok(app.snapshot().events.some(e=>e.kind==="lead.ready"&&e.taskId===taskId&&Date.parse(e.at)>=startSecond),"previous receiver starts before second routing finishes");
      })();
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_pending_route_"+i,input:routedDecision,wait:ready};
    }
  if(last.includes("toolu_initial_publish_")||last.includes("toolu_pending_inline_"))
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_initial_sent_"+i,input:{action:"ignore"}};
  if(last.includes("Structured output provided successfully"))return {type:"text",text:"Recorded."};
  if(sys.includes("You are the task Lead handling a task message")) {
    if(last.includes(first) && !all.includes(second)){
      firstInquiryStarted.resolve();
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_initial_classify",input:{kind:"request",action:"work",instruction:"Continue the original fixture task."},wait:classify.promise};
    }
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_pending_observe_"+i,input:{kind:"supplement",action:"observe"}};
  }
  if(sys.includes("You are Lead")){
    if(all.includes(second))return {type:"tool_use",name:"StructuredOutput",id:"toolu_initial_close_"+i,input:{decision:{kind:"close",reason:"Received both original facts"}}};
    workStarted.resolve();
    return {type:"tool_use",name:"Glob",id:"toolu_initial_hold_"+i,input:{pattern:"*.txt"},wait:releaseWork.promise};
  }
  if(sys.includes("You are Goal Review"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_goal_"+i,input:{goalStatus:"partial",accepted:true,finalApproved:false,reason:"Fixture facts retained"}};
  if(sys.includes("You are Router")){
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_initial_route_"+i,input:routedDecision};
  }
  return {type:"text",text:"Fixture completed."};
 });
 const cfile=join(f.dataDir,"channels.sqlite"), store=new ChannelStore(cfile), ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
 const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"local-"+i.id}}}]});
 const eventHistory=new ConsoleHistory(join(f.dataDir,"console.sqlite"));
 app=new CCApplication({...f,ledger,channels,eventHistory});
 const source={channel:"fixture",conversationId:"room",messageId:"original"};
 ledger.createTask({id:taskId,title:"Existing native fixture task",source});
 const receive=(id:string,text:string)=>channels.receive({...source,messageId:id,kind:"message",revision:"1",senderId:"owner",occurredAt:Date.now(),text});
 let startSecond=0;
 const ro=new DatabaseSync(cfile,{readOnly:true});
 t.signal.addEventListener("abort",()=>{classify.resolve();releasePublication.resolve();releaseWork.resolve();firstInquiryStarted.resolve();publicationStarted.resolve();workStarted.resolve();},{once:true});
 const ack=()=>ro.prepare("select acknowledged from channel_inbox where message_id='second'").get()?.acknowledged;
 try{
   receive("first",first);await app.poll();await firstInquiryStarted.promise;
   startSecond=Date.now();receive("second",second);await app.poll();await publicationStarted.promise;
   assert.equal(secondRouted,1);
   assert.equal(ack(),0,"deferred native handoff is still a pending inbox entry, not failed");
   assert.equal(store.pendingRouterDecisions().size,1,"the original routing decision is saved");
   assert.ok(!app.snapshot().events.some(e=>e.kind==="inbox.failed"));
   assert.equal(await app.poll(),0,"waiting for the previous native receipt does not dequeue the source");
   releasePublication.resolve();await workStarted.promise;
   await app.poll();
   releaseWork.resolve();
   for(let i=0;i<100&&ack()!==1;i++){await app.poll();await new Promise(r=>setTimeout(r,20));}
   assert.equal(ack(),1,"native receipt retires the original message");
   assert.equal(secondRouted,1,"the Router must not read the original input again");
   assert.equal(secondPublished,0,"the stored choice reaches the live Lead directly without another Router publication");
   await app.waitForWork();
   assert.ok(f.requests.some(r=>JSON.stringify(r.system).includes("You are Lead")&&JSON.stringify(r.messages).includes(second)),"the actual Lead received the routed fact");
   assert.equal(ledger.task(taskId)?.sources.filter(s=>s.messageId==="second").length,1);
   assert.equal(ledger.tasks().length,1);
   assert.equal(store.pendingRouterDecisions().size,0);
   assert.ok(!app.snapshot().events.some(e=>e.kind==="inbox.failed"));
 }finally{classify.resolve();releasePublication.resolve();releaseWork.resolve();await app.close();await app.waitForWork();ro.close();eventHistory.close();store.close();ledger.close();}
});
// Work is an advertised native steer action, not a Router StructuredOutput
// action. Exercise the actual SDK message while the original Lead is busy.
test("a native work steer reaches a busy original Lead without replaying the task", {timeout:90000}, async t=>{
 const first="Steer fact alpha 17",second="Steer fact beta 29",original="Run the isolated native steer fixture";
 let taskId="",startedPath="",observed=false;const routes:string[]=[];const queued:string[]=[];
 const f=await fixture(t,(req,i)=>{
  const all=JSON.stringify(req.messages),last=JSON.stringify(req.messages.at(-1));
  if(req.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
   if(!all.includes("toolu_steer_bash")){
    const script="require('node:fs').writeFileSync("+JSON.stringify(startedPath)+",'started');setTimeout(()=>{},18000)";
    return {type:"tool_use",id:"toolu_steer_bash",name:"Bash",input:{command:"node -e "+JSON.stringify(script),description:"Hold the original execution while the Router steers it",timeout:25000}};
   }
   observed=all.includes(first)&&all.includes(second);
   return {type:"tool_use",id:"toolu_steer_close_"+i,name:"StructuredOutput",input:{decision:{kind:"close",reason:observed?"Both facts received":"Fixture ended before both facts arrived"}}};
  }
  const publication=preparedRouterSend(req,"toolu_steer_assign_"+i);if(publication)return publication;
  if(last.includes("toolu_steer_assign_")||last.includes("toolu_steer_inline_"))return {type:"tool_use",id:"toolu_steer_ignore_"+i,name:"StructuredOutput",input:{action:"ignore"}};
  const current=last.includes(second)?second:last.includes(first)?first:undefined;
  if(current){
   routes.push(current);
   const raw=req.messages.slice().reverse().map(m=>typeof m.content==="string"?m.content:Array.isArray(m.content)?m.content.map((block:{text?:string})=>block.text??"").join("\n"):"").find(text=>text.includes("Available native routes:"))??"";
   const route=JSON.parse(raw.match(/Available native routes: (\[[^\n<]+\])/u)![1]!).find((r:{taskId:string})=>r.taskId===taskId);
   assert.ok(route,"the original running Lead must be available for native steer");queued.push(current);
   return {type:"tool_use",id:"toolu_steer_inline_"+i,name:"SendMessage",input:{to:route.to,message:route.firstLine+"\n"+JSON.stringify({action:"work",taskId,instruction:current}),summary:"Continue the original Lead with the new fact"}};
  }
  return {type:"tool_use",id:"toolu_steer_route_"+i,name:"StructuredOutput",input:{action:"lead",title:"Native steer fixture",instruction:original}};
 });
 startedPath=join(f.dataDir,"steer-started");
 const store=new ChannelStore(join(f.dataDir,"steer-channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"steer-tasks.sqlite"));
 const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"steer-fixture-"+i.id};}}]});
 const app=new CCApplication({...f,channels,ledger});
 const receive=(messageId:string,text:string)=>channels.receive({channel:"fixture",conversationId:"same-room",messageId,kind:"message",revision:"1",senderId:"owner",occurredAt:Date.now(),text});
 try{
  await app.startRouter();receive("original",original);await app.poll();
  for(let i=0;i<200&&!existsSync(startedPath);i++)await sleep(25);assert.ok(existsSync(startedPath));
  const old=ledger.tasks()[0]!;taskId=old.id;const sid=old.sessions.lead;assert.ok(sid);
  receive("first",first);await app.poll();receive("second",second);await app.poll();await app.waitForWork();await app.poll();
  assert.deepEqual(routes,[first,second]);assert.deepEqual(queued,[first,second]);
  assert.ok(observed,"the valid native work decisions must reach the already executing Lead");
  assert.equal(ledger.tasks().length,1);assert.equal(ledger.task(taskId)?.sessions.lead,sid);assert.equal(ledger.task(taskId)?.phase,"closed");
  assert.equal(ledger.task(taskId)?.interruption,undefined);assert.equal(ledger.events(taskId).filter(e=>e.kind==="start").length,1);
  assert.deepEqual(ledger.task(taskId)?.sources.filter(s=>s.messageId==="first"||s.messageId==="second").map(s=>s.messageId),["first","second"]);
 }finally{await app.close();store.close();ledger.close();}
});
