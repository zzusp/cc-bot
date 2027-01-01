import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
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

test("Router-selected waiting task receives an unquoted cross-conversation reply through its original Lead", {timeout:90000}, async t=>{
  let taskId:string|undefined, resumed=false;
  const answer="cross-room answer", final="cross-room complete";
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      if(all.includes(answer)){
        if(!all.includes("toolu_cross_final"))return {type:"tool_use",id:"toolu_cross_final",name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:final,route:"outside-room",final:true,disposition:{action:"reply"}})}};
        assert.match(all,/actual-final/);resumed=true;return {type:"tool_use",id:"toolu_cross_complete",name:"StructuredOutput",input:{decision:{kind:"complete",reason:final}}};
      }
      return {type:"tool_use",id:"toolu_cross_wait",name:"StructuredOutput",input:{decision:{kind:"wait",reason:"Await a new message"},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",condition:"External input",assignee:"requester",nextStep:"Read the response",checkAt:"2090-01-01T00:00:00Z"}}}};
    }
    const publication=preparedRouterSend(request,"toolu_cross_assign"); if(publication)return publication;
    if(last.includes("toolu_cross_assign"))return {type:"tool_use",id:"toolu_cross_ignore",name:"StructuredOutput",input:{action:"ignore"}};
    if(last.includes(answer)&&taskId)return {type:"tool_use",id:"toolu_cross_route_again",name:"StructuredOutput",input:{action:"task_message",taskId,instruction:answer}};
    return {type:"tool_use",id:"toolu_cross_route",name:"StructuredOutput",input:{action:"lead",title:"Independent external dependency",operationGoal:"verified",instruction:"Wait for a new response",outline:{conclusion:"Waiting"},text:"Waiting"}};
  });
  const store=new ChannelStore(join(f.dataDir,"cross-channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"cross-tasks.sqlite"));
  const sent:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){sent.push(intent.text);return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:intent.text===final?"actual-final":"ack"};}}]});
  const app=new CCApplication({...f,channels,ledger});
  const receive=(room:string,messageId:string,text:string)=>channels.receive({channel:"fixture",conversationId:room,messageId,senderId:"operator",occurredAt:Date.now(),revision:"1",kind:"message",text});
  try{
    await app.startRouter();receive("initial-room","initial","Wait for a new response");await app.poll();await app.waitForWork();
    const first=ledger.tasks()[0]!;taskId=first.id;assert.ok(first.followUp);const lead=first.sessions.lead;assert.ok(lead);
    receive("outside-room","new-unquoted-input",answer);await app.poll();await app.waitForWork();
    const latest=ledger.task(taskId)!;assert.equal(resumed,true,JSON.stringify({latest,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(latest.sessions.lead,lead);assert.equal(latest.phase,"delivered");assert.equal(sent.filter(x=>x===final).length,1);assert.equal(ledger.tasks().length,1);
  }finally{await app.close();ledger.close();store.close();}
});


test("Lead close is recorded in the original turn without a ledger patrol", {timeout:90000}, async t=>{
  const reason="The owner explicitly stopped the task without sending an external message.";
  const f=await fixture(t,request=>{
    const last=JSON.stringify(request.messages.at(-1));
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send"))
      return {type:"tool_use",id:"toolu_close_now",name:"StructuredOutput",input:{decision:{kind:"close",reason}}};
    const publication=preparedRouterSend(request,"toolu_close_assign");if(publication)return publication;
    if(last.includes("toolu_close_assign"))return {type:"tool_use",id:"toolu_close_ignore",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_close_route",name:"StructuredOutput",input:{action:"lead",title:"Close in the original turn",instruction:"Stop without external delivery",outline:{conclusion:"Closing"},text:"Closing"}};
  });
  const store=new ChannelStore(join(f.dataDir,"close-channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"close-tasks.sqlite"));
  const sent:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){sent.push(intent.text);return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"unexpected"};}}]});
  const app=new CCApplication({...f,channels,ledger});
  try{
    await app.startRouter();
    channels.receive({channel:"fixture",conversationId:"close-room",messageId:"close-request",senderId:"operator",occurredAt:Date.now(),revision:"1",kind:"message",text:"Stop without external delivery"});
    await app.poll();await app.waitForWork();
    const task=ledger.tasks()[0]!;
    assert.equal(task.phase,"closed");
    assert.equal(task.closure?.reason,reason);
    assert.equal(task.settlement?.state,"passed");
    assert.deepEqual(sent,["Closing"], "Only the Router intake acknowledgment is sent; Lead does not send a result.");
  }finally{await app.close();ledger.close();store.close();}
});

test("explicit emergency stop interrupts the live SDK operation and original Lead decides closure", {timeout:90000}, async t=>{
  let taskId:string|undefined,startedPath="",latePath="";
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      if(all.includes("cancel this test")){
        if(!all.includes("toolu_cancel_confirm"))return {type:"tool_use",id:"toolu_cancel_confirm",name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:"Stopped by Lead",route:"cancel-room",final:false,disposition:{action:"reply"}})}};
        return {type:"tool_use",id:"toolu_cancel_close",name:"StructuredOutput",input:{decision:{kind:"close",reason:"Lead honored the emergency stop request."}}};
      }
      if(!all.includes("toolu_cancel_sleep")){
        const code="const fs=require('node:fs');fs.writeFileSync("+JSON.stringify(startedPath)+",'started');setTimeout(()=>fs.writeFileSync("+JSON.stringify(latePath)+",'late'),18000)";
        return {type:"tool_use",id:"toolu_cancel_sleep",name:"Bash",input:{command:"node -e "+JSON.stringify(code),description:"Run cancellable test operation",timeout:25000}};
      }
      return {type:"tool_use",id:"toolu_cancel_stale",name:"StructuredOutput",input:{decision:{kind:"complete",reason:"The old operation returned."}}};
    }
    const publication=preparedRouterSend(request,"toolu_cancel_assign");if(publication)return publication;
    if(last.includes("cancel this test")&&taskId){assert.match(JSON.stringify(request.system),/original Lead still decides settlement/); return {type:"tool_use",id:"toolu_cancel_route",name:"StructuredOutput",input:{action:"close",taskId,instruction:"Stop the explicitly cancelled task",outline:{conclusion:"Stopped"},text:"Stopped"}};}
    if(last.includes("toolu_cancel_assign"))return {type:"tool_use",id:"toolu_cancel_ignore",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_start_cancel",name:"StructuredOutput",input:{action:"lead",title:"Cancellable task",instruction:"Run the cancellable operation",outline:{conclusion:"Starting"},text:"Starting"}};
  });
  startedPath=join(f.workspace,"cancel-started").replaceAll("\\","/");
  latePath=join(f.workspace,"cancel-late-effect").replaceAll("\\","/");
  const store=new ChannelStore(join(f.dataDir,"cancel-channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"cancel-tasks.sqlite"));
  const sent:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){sent.push(intent.text);return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:intent.id};}}]});
  const app=new CCApplication({...f,channels,ledger});
  const receive=(messageId:string,text:string)=>channels.receive({channel:"fixture",conversationId:"cancel-room",messageId,senderId:"operator",occurredAt:Date.now(),revision:"1",kind:"message",text});
  try{
    await app.startRouter();receive("begin-cancel","Start cancellable test");await app.poll();
    const start=Date.now();
    while(!existsSync(startedPath)&&Date.now()-start<15000)await wait(50);
    assert.ok(existsSync(startedPath),"SDK Bash actually began");
    taskId=ledger.tasks()[0]!.id;
    const originalLead=ledger.task(taskId)?.sessions.lead; assert.ok(originalLead);
    receive("cancel-input","cancel this test");try{await app.poll();await app.waitForWork();}catch(error){assert.fail(JSON.stringify({error:String(error),requests:f.requests.slice(-6).map(r=>({last:JSON.stringify(r.messages.at(-1)).slice(0,1600),schema:r.tools?.find((x:any)=>x.name==="StructuredOutput")?.input_schema?.properties?.action?.enum,lead:r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")}))}));}
    assert.equal(ledger.task(taskId)?.phase,"closed");
    assert.equal(ledger.task(taskId)?.sessions.lead,originalLead);
    assert.equal(ledger.task(taskId)?.closure?.reason,"Lead honored the emergency stop request.");
    assert.notEqual(ledger.task(taskId)?.closure?.cancelled,true);
    assert.equal(ledger.events(taskId).filter(e=>e.kind==="close").length,1,"an old result racing interruption cannot close the task before the original Lead handles the new request");
    assert.equal(sent.filter(text=>text==="Stopped by Lead").length,1);
    assert.equal(sent.includes("Stopped"),false,"Router must not send the task closure confirmation");
    await wait(19000);
    assert.equal(existsSync(latePath),false,"Cancelled process must not perform its later effect");
  }finally{await app.close();ledger.close();store.close();}
});

test("definitively failed final send can be corrected to another destination in the same Lead turn", {timeout:90000}, async t=>{
  const resultText="Verified output";
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      const send=(id:string,route:string)=>({type:"tool_use",id,name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:resultText,route,final:true,disposition:{action:"reply"}})}});
      if(!all.includes("toolu_first_failed_final"))return send("toolu_first_failed_final","first-room");
      if(!all.includes("toolu_second_final")){assert.match(last,/failed/);return send("toolu_second_final","alternate-room");}
      assert.match(last,/actual-alternate/);
      return {type:"tool_use",id:"toolu_retry_complete",name:"StructuredOutput",input:{decision:{kind:"complete",reason:resultText}}};
    }
    const pub=preparedRouterSend(request,"toolu_retry_assign");if(pub)return pub;
    if(last.includes("toolu_retry_assign"))return {type:"tool_use",id:"toolu_retry_ignore",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_retry_route",name:"StructuredOutput",input:{action:"lead",title:"Retry confirmed failure",instruction:"Deliver result and use alternate room if the first definitively fails",outline:{conclusion:"Working"},text:"Working"}};
  });
  const store=new ChannelStore(join(f.dataDir,"retry-channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"retry-tasks.sqlite"));
  const actual:{id:string;route:string}[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    if(intent.text!==resultText)return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"ack"};
    actual.push({id:intent.id,route:intent.conversationId});
    return intent.conversationId==="first-room" ? {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"failed",reason:"confirmed-test-failure"}
      : {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"actual-alternate"};
  }}]});
  const msg=(conversationId:string,messageId:string,text:string)=>({channel:"fixture",conversationId,messageId,senderId:"operator",occurredAt:Date.now(),revision:"1",kind:"message" as const,text});
  store.receive(msg("alternate-room","alternate-anchor","Available alternate destination"),Date.now(),true);
  const app=new CCApplication({...f,channels,ledger});
  try{
    await app.startRouter();channels.receive(msg("first-room","first-request","Deliver the output"));await app.poll();await app.waitForWork();
    assert.deepEqual(actual.map(x=>x.route),["first-room","alternate-room"]);
    assert.notEqual(actual[0]!.id,actual[1]!.id);
    const task=ledger.tasks()[0]!;
    assert.equal(task.phase,"delivered");
    assert.equal(task.delivery?.receiptId,actual[1]!.id);
    assert.equal(task.work?.resultRequest?.source.conversationId,"alternate-room");
    assert.equal(ledger.receipt(actual[0]!.id)?.outcome,"failed");
    assert.equal(ledger.receipt(actual[1]!.id)?.outcome,"sent");
  }finally{await app.close();ledger.close();store.close();}
});

test("an interrupted original Lead resumes execution with ChannelGateway instead of a read-only settlement turn", {timeout:90000}, async t=>{
  const {openRoleRunner}=await import("../src/role-runner.ts");
  const {taskWorkspacePath}=await import("../src/task-workspace.ts");
  const taskId="original-restart-task",round="interrupted-original-round";
  const final="Recovered final output";
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),sys=JSON.stringify(request.system),last=JSON.stringify(request.messages.at(-1));
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      assert.match(all,/Original checkpoint 899/);
      if(!all.includes("toolu_recovered_final"))return {type:"tool_use",id:"toolu_recovered_final",name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:final,route:"recovery-room",final:true,disposition:{action:"reply"}})}};
      assert.match(last,/actual-recovery/);
      return {type:"tool_use",id:"toolu_recovered_complete",name:"StructuredOutput",input:{decision:{kind:"complete",reason:final}}};
    }
    if(sys.includes("You are Lead"))return {type:"text",text:"Original checkpoint 899"};
    return {type:"tool_use",id:"toolu_recovery_router_ignore",name:"StructuredOutput",input:{action:"ignore"}};
  });
  const workspace=taskWorkspacePath(f.workspace,taskId);
  mkdirSync(workspace,{recursive:true});
  const seed=openRoleRunner({...f,workspace,role:"lead",sessionName:"cc-interrupted-fixture"});
  const seeded=await seed.run({objective:"Save original checkpoint",message:"Original checkpoint 899"}).finally(()=>seed.close());
  const store=new ChannelStore(join(f.dataDir,"restart-channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"restart-tasks.sqlite"));
  const sent:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){sent.push(intent.text);return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"actual-recovery"};}}]});
  const source={channel:"fixture",conversationId:"recovery-room",messageId:"original-request"};
  store.receive({...source,senderId:"operator",occurredAt:Date.now(),revision:"1",kind:"message",text:"Finish the original checkpoint"},Date.now(),true);
  ledger.createTask({id:taskId,title:"Original interrupted task",source});
  ledger.record(taskId,{kind:"start",roundId:round});
  ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:seeded.sessionId});
  const app=new CCApplication({...f,channels,ledger});
  try{
    await app.startRouter();await app.poll();await app.waitForWork();
    const task=ledger.task(taskId)!;
    assert.equal(task.sessions.lead,seeded.sessionId);
    assert.equal(task.phase,"delivered");
    assert.equal(task.delivery?.receiptId,round+":delivery");
    assert.deepEqual(sent,[final]);
  }finally{await app.close();ledger.close();store.close();}
});
