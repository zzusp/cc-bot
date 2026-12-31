import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway, ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

const report = (status:string, finding:string) => ({status,conclusion:finding,findings:[finding],actions:[],verification:["Observed ledger evidence"]});

test("native Watch report reaches Router and its assistance decision becomes a confirmed fallback receipt", {timeout:45000}, async t => {
  const incident="Local Watch incident: receipt needs provider verification";
  let routed=0;
  const f=await fixture(t,(req,i)=>{
    const sys=JSON.stringify(req.system),last=JSON.stringify(req.messages.at(-1));
    if(last.includes("Structured output provided successfully")&&!last.includes("<turn>"))return {type:"text",text:"Recorded."};
    if(sys.includes("You are Watch")){
      assert.doesNotMatch(last,/routerAddress/);
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_watch_"+i,input:report("needs_router",incident)};
    }
    if(sys.includes("You are Router")){
      assert.match(last,/<event>watch-check<\/event>/);
      assert.match(last,/Local Watch incident/);
      routed++;
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_watch_route_"+i,input:{
        action:"assist",assistance:{text:"Please verify the local provider receipt.",nextStep:"Check provider evidence",checkAt:"2090-01-01T00:00:00Z"}}};
    }
    return {type:"text",text:"Initialized."};
  });
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:{id:string;text:string;conversationId:string}[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    sent.push(intent);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"watch-fixture-msg"};
  }}]});
  const app=new CCApplication({...f,ledger,channels});
  try {
    app.setAssistanceFallbackChannel("fixture","fallback");
    ledger.saveSchedule({id:"watch-self-check",instruction:"Wake Watch",checkAt:new Date(Date.now()-1000).toISOString(),recurrence:{kind:"interval",minutes:240},taskId:null});
    await app.patrol();await app.waitForPatrol();
    assert.equal(routed,1);
    assert.equal(sent.length,1);
    assert.equal(sent[0]?.conversationId,"fallback");
    assert.equal(sent[0]?.text,"Please verify the local provider receipt.");
    assert.equal(store.receipt(sent[0]!.id)?.messageId,"watch-fixture-msg");
    assert.match(JSON.stringify(ledger.watchRuns()[0]!.verification),/watch-fixture-msg/);
    assert.equal(ledger.tasks().length,0);
  }finally{await app.close();store.close();ledger.close();}
});

test("native Watch recovery sends the existing task Lead the new fact without creating a schedule task", {timeout:60000}, async t => {
  const original="Local original goal: verify the scheduled status.";
  const finding="Local Watch recovered the scheduled status source.";
  let taskId="", observedOriginal=0, observedContinuation=0;
  const preparing=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  let blockedPreparation=false;
  const f=await fixture(t,(req,i)=>{
    const sys=JSON.stringify(req.system),last=JSON.stringify(req.messages.at(-1)),all=JSON.stringify(req.messages);
    const pub=preparedRouterSend(req,"toolu_watch_pub_"+i);
    if(pub)return pub;
    if(last.includes("toolu_watch_pub_")&&!last.includes("<turn>"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_watch_pub_done_"+i,input:{action:"ignore"}};
    if(last.includes("Structured output provided successfully")&&!last.includes("<turn>"))return {type:"text",text:"Recorded."};
    if(sys.includes("You are Watch")){
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_watch_"+i,input:report("needs_lead",finding+" Task "+taskId)};
    }
    if(sys.includes("You are Router")){
      const decision = last.includes("<event>watch-check</event>") ?
        {action:"lead",taskId,instruction:"Verify the recovered scheduled status source."} :
        {action:"lead",title:"Local original scheduled status goal",instruction:"Observe and wait for scheduled status."};
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_watch_route_"+i,input:decision};
    }
    if(sys.includes("You are Lead")){
      if(all.includes(finding)){
        observedContinuation++;
        assert.match(last,/<cross-session-message/);
        assert.match(last,/router-scheduled:/);
        assert.match(all,new RegExp(taskId));
      } else {
        observedOriginal++;
        assert.match(all,/Local original goal/);
      }
      const plan={kind:"time",trigger:"automatic",condition:"Next signed status publication",assignee:"status-provider",nextStep:"Check publication",checkAt:new Date(Date.now()+7200000).toISOString()};
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_watch_work_"+i,input:{decision:{kind:"wait",reason:"Await scheduled publication"},update:{action:"follow_up",plan}}};
    }
    return {type:"text",text:"Initialized."};
  });
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"fixture-reply"};
  }}]});
  const app=new CCApplication({...f,ledger,channels,async findMemoryHints(query){
    if(!blockedPreparation && query.includes(finding) && query.includes("Verify the recovered scheduled status source.")){
      blockedPreparation=true;preparing.resolve();await release.promise;
    }
    return [];
  }});
  let watch:Promise<unknown>|undefined;
  try {
    channels.receive({channel:"fixture",conversationId:"original-room",messageId:"original",senderId:"owner",text:original,kind:"message",revision:"1",occurredAt:Date.now()});
    await app.poll(); await app.waitForWork();
    assert.equal(ledger.tasks().length,1);
    const before=ledger.tasks()[0]!;
    taskId=before.id;
    const previousLead=before.sessions.lead;
    assert.ok(previousLead);
    assert.ok(observedOriginal);
    assert.ok(before.followUp);
    const now=Date.now();
    // Make the normal Lead timer due just after the Watch occurrence. Hold the
    // Watch's dispatch preparation so the normal patrol competes for that task.
    ledger.record(taskId,{kind:"follow-up",plan:{...before.followUp.plan,checkAt:new Date(now-1000).toISOString()}});
    ledger.saveSchedule({id:"watch-self-check",instruction:"Wake Watch",checkAt:new Date(now-2000).toISOString(),recurrence:{kind:"interval",minutes:240},taskId:null});
    watch=app.patrol();
    await Promise.race([preparing.promise,watch.then(()=>assert.fail("Watch did not reach the selected Lead dispatch"))]);
    assert.equal(app.ownsTaskExecution(taskId),true,"Watch now owns the same task before async dispatch preparation finishes");
    app.dispatchPatrol();
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(ledger.events(taskId).filter(e=>e.kind==="start").length,1,"the competing due patrol did not start a second Lead");
    release.resolve();
    await watch;await app.waitForPatrol();await app.waitForWork();
    assert.ok(observedContinuation,JSON.stringify(ledger.watchRuns()));
    assert.equal(ledger.tasks().length,1);
    assert.equal(ledger.task(taskId)?.sessions.lead,previousLead);
    assert.equal(ledger.events(taskId).filter(e=>e.kind==="start").length,2);
    assert.equal(ledger.events(taskId).filter(e=>e.kind==="work-complete"&&e.sessionId===previousLead).length,2);
    assert.match(JSON.stringify(ledger.watchRuns()[0]!.verification),/Original task assignment submitted/);
  }finally{release.resolve();await watch?.catch(()=>{});await app.close();store.close();ledger.close();}
});


test("Router-selected recovery starts a Lead when the interrupted schedule never reached one", {timeout:60000}, async t=>{
  const taskId="interrupted-without-lead", instruction="Continue the original isolated calculation.";
  let routed=0,executed=0;
  const f=await fixture(t,(req,i)=>{
    const sys=JSON.stringify(req.system),last=JSON.stringify(req.messages.at(-1));
    const pub=preparedRouterSend(req,"toolu_recovery_pub_"+i);
    if(pub)return pub;
    if(last.includes("toolu_recovery_pub_")&&!last.includes("<turn>"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_recovery_done_"+i,input:{action:"ignore"}};
    if(last.includes("Structured output provided successfully")&&!last.includes("<turn>"))return {type:"text",text:"Recorded."};
    if(sys.includes("You are Router")){
      routed++;
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_recovery_route_"+i,input:{action:"lead",taskId,instruction}};
    }
    if(sys.includes("You are Lead")){
      assert.match(last,/<cross-session-message/);
      assert.match(JSON.stringify(req.messages),/Continue the original isolated calculation/);
      executed++;
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_recovery_result_"+i,input:{decision:{kind:"complete",reason:"Calculated 2 + 3 = 5; no outward delivery required."}}};
    }
    return {type:"text",text:"Initialized."};
  });
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[]});
  const app=new CCApplication({...f,ledger,channels});
  try {
    ledger.createTask({id:taskId,title:"Isolated scheduled calculation"});
    ledger.record(taskId,{kind:"start",roundId:"initial-schedule-round"});
    ledger.record(taskId,{kind:"interrupted",reason:"disconnected",detail:"peer-send-failed"});
    await app.patrol();await app.waitForPatrol();await app.waitForWork();
    assert.equal(routed,1);assert.equal(executed,1,"Router assigned a new native Lead to the saved task");
    assert.equal(ledger.tasks().length,1); const done=ledger.task(taskId)!;
    assert.ok(done.sessions.lead);assert.equal(done.phase,"closed");assert.equal(done.settlement?.decision?.kind,"complete");assert.equal(done.interruption,undefined);
    assert.equal(ledger.events(taskId).filter(e=>e.kind==="start").length,2);
  }finally{await app.close();store.close();ledger.close();}
});
