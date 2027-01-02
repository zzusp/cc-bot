import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixture, preparedRouterSend } from "./sdk-fixture.ts";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";
import { startChannelLookup } from "../src/channels/lookup.ts";

test("one native autonomous schedule can collect directions and run separate Lead goals", { timeout: 60000 }, async t => {
  const one = "Autonomously improve knowledge of available tools when idle.";
  const two = "Also investigate useful ways to improve recurring work.";
  const instructions = one + " " + two;
  const at = new Date(Date.now() + 60_000).toISOString();
  const operator = fileURLToPath(new URL("../src/operators/schedules.ts", import.meta.url));
  let occurrences = 0, reviews = 0;
  const goals = ["Verify available tool documentation", "Summarize a useful workflow improvement"];
  const f = await fixture(t, (req, i) => {
    const sys = JSON.stringify(req.system), last = JSON.stringify(req.messages.at(-1)), all = JSON.stringify(req.messages);
    
    const publication = preparedRouterSend(req, "toolu_autonomous_publish_" + i);
    if (publication) return publication;
    if (last.includes("toolu_autonomous_publish_") && !last.includes("<turn>"))
      return { type:"tool_use", name:"StructuredOutput", id:"toolu_autonomous_published_"+i, input:{action:"ignore"} };
    if (last.includes("Structured output provided successfully") && !last.includes("<turn>")) return {type:"text", text:"Recorded."};
    if (sys.includes("You are Goal Review")) {
      reviews++;
      assert.ok(goals.some(goal => all.includes(goal)));
      return {type:"tool_use", name:"StructuredOutput", id:"toolu_autonomous_review_"+i,
        input:{accepted:true,goalStatus:"complete",finalApproved:true,reason:"The selected internal goal is fulfilled with recorded evidence."}};
    }
    if (sys.includes("You are Lead,")) {
      assert.match(all,/router-scheduled:/);
      assert.ok(goals.some(goal=>all.includes(goal)));
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_autonomous_work_"+i,
        input:{decision:{kind:"close",reason:"Selected internal goal verified and result recorded."}}};
    }
    assert.match(sys,/autonomous-work/);
    if (last.includes("<event>scheduled-work</event>")) {
      assert.match(last,/Active task index/);
      assert.match(last,/improve recurring work/);
      const goal = goals[occurrences++];
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_autonomous_route_"+i,input:goal
        ? {action:"lead",title:goal,instruction:goal} : {action:"ignore"}};
    }
    if (last.includes("toolu_autonomous_create") || last.includes("toolu_autonomous_edit")) {
      assert.match(last,/autonomous-work/);
      const text = "Autonomous work schedule saved.";
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_autonomous_ack_"+i,input:{action:"reply",outline:{conclusion:text},text}};
    }
    if (last.includes(two)) return {type:"tool_use",name:"Bash",id:"toolu_autonomous_edit",input:{
      command:"node " + JSON.stringify(operator) + " edit autonomous-work --instruction " + JSON.stringify(instructions),
      description:"Update the existing autonomous schedule"}};
    assert.match(last,/Autonomously improve/);
    return {type:"tool_use",name:"Bash",id:"toolu_autonomous_create",input:{
      command:"node " + JSON.stringify(operator) + " create autonomous-work --instruction " + JSON.stringify(one) + " --at " + at + " --every 30m",
      description:"Create the recurring autonomous schedule"}};
  });
  const ledger = new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const store = new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const replies: string[] = [];
  const channels = new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    replies.push(intent.text);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"fixture-"+replies.length};
  }}]});
  const app = new CCApplication({...f,ledger,channels});
  const receive = (id:string,text:string) => channels.receive({channel:"fixture",conversationId:"requester",messageId:id,senderId:"operator",
    kind:"message",revision:"1",occurredAt:Date.now(),text});
  try {
    await app.startRouter();
    assert.equal(ledger.schedules().length,0);
    receive("autonomous-start",one); await app.poll(); await app.waitForWork();
    assert.equal(ledger.schedules().find(s=>s.id==="autonomous-work")?.instruction,one,JSON.stringify({requests:f.requests.slice(-5).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,1000)),events:app.snapshot().events.filter(e=>e.state==="failed").slice(0,4)}));
    receive("autonomous-add",two); await app.poll(); await app.waitForWork();
    const schedule = ledger.schedules().filter(s=>s.id==="autonomous-work");
    assert.equal(schedule.length,1);
    assert.equal(schedule[0]!.instruction,instructions);
    assert.deepEqual(schedule[0]!.recurrence,{kind:"interval",minutes:30});
    for(let n=0;n<3;n++) {
      const next=ledger.schedules().find(s=>s.id==="autonomous-work")!;
      await app.patrol(next.checkAt); await app.waitForPatrol(); await app.waitForWork();
    }
    assert.equal(occurrences,3);
    assert.equal(reviews,0,"Lead owns closure and does not invoke automatic Goal Review");
    assert.deepEqual(ledger.tasks().map(t=>t.title).sort(),goals.sort());
    for(const task of ledger.tasks()) {
      assert.equal(task.phase,"closed",JSON.stringify(task));
      assert.equal(task.settlement?.state,"passed");
      assert.ok(task.work?.sessionId);
      assert.equal(task.source,undefined);
    }
    assert.equal(replies.length,2,"only the requested schedule acknowledgments; no invented external recipient");
    assert.equal(ledger.schedules().find(s=>s.id==="autonomous-work")?.enabled,true);
  } finally { await app.close(); store.close(); ledger.close(); }
});

test("scheduled native lead decisions create and resume the selected closed task", {timeout:120000}, async t=>{
  let selected:string|undefined, routed=0, executed=0;
  const f=await fixture(t, (req,i)=>{
    const sys=JSON.stringify(req.system),last=JSON.stringify(req.messages.at(-1)),all=JSON.stringify(req.messages);
    if(sys.includes("You are Lead,")){
      assert.match(all,/router-scheduled:/);
      executed++;
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_schedule_close_"+i,
        input:{decision:{kind:"close",reason:"Verified the selected scheduled goal."}}};
    }
    const publication=preparedRouterSend(req,"toolu_schedule_publish_"+i);
    if(publication)return publication;
    if(last.includes("toolu_schedule_publish_"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_schedule_idle_"+i,input:{action:"ignore"}};
    if(last.includes("<event>scheduled-work</event>")){
      routed++;
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_schedule_lead_"+i,
        input:{action:"lead",title:"Scheduled verification",instruction:"Verify the selected scheduled goal.",...(selected&&{taskId:selected,resume:true})}};
    }
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_schedule_ignore_"+i,input:{action:"ignore"}};
  });
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const channels=new ChannelGateway({store,adapters:[]});
  const app=new CCApplication({...f,ledger,channels});
  try{
    await app.startRouter();
    const checkAt=new Date(Date.now()+1000).toISOString();
    ledger.saveSchedule({id:"native-lead-schedule",instruction:"Select one scheduled verification goal.",checkAt,recurrence:{kind:"interval",minutes:30}});
    await app.patrol(checkAt);await app.waitForPatrol();await app.waitForWork();
    assert.equal(routed,1);
    assert.equal(executed,1,"Router action lead must start native Lead execution");
    const original=ledger.tasks()[0]!;
    assert.equal(ledger.tasks().length,1);
    assert.equal(original.phase,"closed");
    assert.ok(original.sessions.lead);
    assert.equal(ledger.scheduleOccurrences("native-lead-schedule")[0]?.taskId,original.id);
    assert.equal(ledger.scheduleOccurrences("native-lead-schedule")[0]?.status,"completed");
    selected=original.id;
    const next=ledger.schedules().find(x=>x.id==="native-lead-schedule")!;
    await app.patrol(next.checkAt);await app.waitForPatrol();await app.waitForWork();
    assert.equal(routed,2);
    assert.equal(executed,2);
    const resumed=ledger.task(original.id)!;
    assert.equal(ledger.tasks().length,1);
    assert.equal(resumed.sessions.lead,original.sessions.lead);
    assert.equal(resumed.phase,"closed");
    assert.equal(ledger.events(original.id).filter(x=>x.kind==="resume").length,1);
    assert.equal(ledger.events(original.id).filter(x=>x.kind==="start").length,2);
    assert.deepEqual(ledger.scheduleOccurrences("native-lead-schedule").map(x=>[x.taskId,x.status]),[[original.id,"completed"],[original.id,"completed"]]);
  }finally{await app.close();store.close();ledger.close();}
});

test("due native Lead can schedule its next check without external input or another Router assignment", {timeout:90000}, async t=>{
  let routerSelections=0;
  const base=Date.now(), initialAt=new Date(base+60_000).toISOString(), nextAt=new Date(base+120_000).toISOString();
  const laterAt=new Date(base+180_000).toISOString();
  const plan=(checkAt:string,condition:string,nextStep:string)=>({kind:"time",trigger:"agreed",assignee:"test timer",checkAt,condition,nextStep});
  const first=plan(nextAt,"Initial evidence checkpoint elapsed","Check current evidence");
  const second=plan(laterAt,"Next evidence checkpoint elapsed","Check again");
  const f=await fixture(t,(req,i)=>{
    const sys=JSON.stringify(req.system),all=JSON.stringify(req.messages),last=JSON.stringify(req.messages.at(-1));
    if(sys.includes("You are Lead,")){
      if(!all.includes("toolu_due_wait_one"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_wait_one",input:{decision:{kind:"wait",reason:"First check not yet due."},update:{action:"follow_up",plan:first}}};
      if(!all.includes("toolu_due_wait_two"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_wait_two",input:{decision:{kind:"wait",reason:"Evidence is still missing."},update:{action:"follow_up",plan:second}}};
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_close",input:{decision:{kind:"close",reason:"Verification ended."}}};
    }
    const pub=preparedRouterSend(req,"toolu_due_publish_"+i);if(pub)return pub;
    if(last.includes("<event>scheduled-work</event>")){routerSelections++;return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_route_"+i,input:{action:"lead",title:"Evidence checkpoints",instruction:"Verify current evidence after each independent timed checkpoint."}};}
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_idle_"+i,input:{action:"ignore"}};
  });
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const app=new CCApplication({...f,ledger,channels:new ChannelGateway({store,adapters:[]})});
  try{
    await app.startRouter();
    ledger.saveSchedule({id:"native-evidence-schedule",instruction:"Start one evidence-check task.",checkAt:initialAt});
    await app.patrol(initialAt);await app.waitForPatrol();await app.waitForWork();
    const task=ledger.tasks()[0]!;
    assert.ok(task.sessions.lead);assert.deepEqual(task.followUp?.plan,first);
    await app.patrol(nextAt);await app.waitForPatrol();await app.waitForWork();
    const resumed=ledger.task(task.id)!;
    assert.equal(resumed.sessions.lead,task.sessions.lead);assert.deepEqual(resumed.followUp?.plan,second);assert.equal(routerSelections,1);
    await app.patrol(laterAt);await app.waitForPatrol();await app.waitForWork();
    assert.equal(ledger.task(task.id)?.phase,"closed");assert.equal(ledger.task(task.id)?.followUp,undefined);assert.equal(ledger.tasks().length,1);assert.equal(routerSelections,1);
  }finally{await app.close();store.close();ledger.close();}
});

// A real scheduled decision can refer to the current task while it is executing.
// The native Lead must receive the new scheduled input, not an extra execution.
test("scheduled choice of a live task reaches the original Lead instead of being dropped", {timeout:90000}, async t=>{
 const holding=Promise.withResolvers<void>();
 const due1=new Date(Date.now()+1000).toISOString(),due2=new Date(Date.now()+2000).toISOString();
 const nextFact="Second scheduled evidence: use quantity 19";
 let taskId:string|undefined,observed=0,routerChoices=0;
 const f=await fixture(t,(req,i)=>{
  const sys=JSON.stringify(req.system),all=JSON.stringify(req.messages),last=JSON.stringify(req.messages.at(-1));
  const pub=preparedRouterSend(req,"toolu_active_schedule_pub_"+i);if(pub)return pub;
  if(last.includes("toolu_active_schedule_pub_")&&!last.includes("<turn>"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_active_schedule_idle_"+i,input:{action:"ignore"}};
  if(last.includes("Structured output provided successfully")&&!last.includes("<turn>"))return {type:"text",text:"Recorded."};
  if(sys.includes("You are Lead,")){
   if(all.includes(nextFact)){observed++;return {type:"tool_use",name:"StructuredOutput",id:"toolu_active_schedule_close_"+i,input:{decision:{kind:"close",reason:"Both scheduled inputs processed"}}};}
   if(!all.includes("toolu_active_schedule_hold")){holding.resolve();return {type:"tool_use",name:"Bash",id:"toolu_active_schedule_hold",input:{command:"sleep 8",description:"Keep the original fixture execution active"}};}
   return {type:"text",text:"Original scheduled task still processing."};
  }
  if(last.includes("<event>scheduled-work</event>")){routerChoices++;return {type:"tool_use",name:"StructuredOutput",id:"toolu_active_schedule_route_"+i,input:taskId?{action:"lead",taskId,instruction:nextFact}:{action:"lead",title:"Original scheduled evidence",instruction:"Start checking evidence"}};}
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_active_schedule_ignore_"+i,input:{action:"ignore"}};
 });
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
 const app=new CCApplication({...f,ledger,channels:new ChannelGateway({store,adapters:[]})});
 try{
  await app.startRouter();ledger.saveSchedule({id:"first-live",instruction:"Start original check",checkAt:due1});
  await app.patrol(due1);await holding.promise;for(let i=0;i<200&&!app.snapshot().events.some(e=>e.kind==="peer.received"&&e.role==="lead");i++)await new Promise(r=>setTimeout(r,10));assert.ok(app.snapshot().events.some(e=>e.kind==="peer.received"&&e.role==="lead"));const original=ledger.tasks()[0]!;taskId=original.id;assert.ok(original.sessions.lead);
  ledger.saveSchedule({id:"second-live",instruction:nextFact,checkAt:due2});await app.patrol(due2);
  await app.waitForWork();await app.waitForPatrol();
  assert.equal(routerChoices,2);assert.equal(observed,1,JSON.stringify({occ:ledger.scheduleOccurrences("second-live"),task:ledger.task(taskId),events:app.snapshot().events.slice(0,30).map(e=>[e.kind,e.role,e.state,e.label,e.traceId]),requests:f.requests.slice(-10).map(r=>({lead:JSON.stringify(r.system).includes("You are Lead,"),last:JSON.stringify(r.messages.at(-1)).slice(0,1000),contains:JSON.stringify(r.messages).includes(nextFact)}))}));assert.equal(ledger.tasks().length,1);assert.equal(ledger.task(taskId)?.sessions.lead,original.sessions.lead);assert.equal(ledger.task(taskId)?.phase,"closed");
  assert.equal(ledger.events(taskId).filter(e=>e.kind==="start").length,1);assert.equal(ledger.scheduleOccurrences("second-live")[0]?.taskId,taskId);assert.equal(ledger.scheduleOccurrences("second-live")[0]?.status,"completed");
 }finally{await app.close();store.close();ledger.close();}
});

test("source-less scheduled Lead can send directly to a known authorized conversation", {timeout:90000}, async t=>{
  const sent: Array<{text:string;conversationId:string;replyTo?:string}> = [];
  const f=await fixture(t,(req,i)=>{
    const sys=JSON.stringify(req.system),all=JSON.stringify(req.messages),last=JSON.stringify(req.messages.at(-1));
    if(sys.includes("You are Lead,")){
      assert.ok(req.tools?.some(tool=>tool.name==="mcp__channel_gateway__send"));
      assert.ok(req.tools?.some(tool=>tool.name==="mcp__channel_gateway__recall"));
      if(!all.includes("toolu_autonomous_direct_send"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_autonomous_direct_send",input:{packet:JSON.stringify({text:"Scheduled check: 47",deliveryTarget:{channel:"fixture",conversationId:"report-room"},disposition:{action:"reply"},final:true})}};
      assert.match(all,/autonomous-direct-receipt/);
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_autonomous_direct_complete",input:{decision:{kind:"complete",reason:"Scheduled report delivered."}}};
    }
    const pub=preparedRouterSend(req,"toolu_autonomous_direct_publish_"+i);if(pub)return pub;
    if(last.includes("<event>scheduled-work</event>"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_autonomous_direct_route_"+i,input:{action:"lead",title:"Scheduled report",instruction:"Report the result to fixture report-room."}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_autonomous_direct_ignore_"+i,input:{action:"ignore"}};
  });
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){sent.push({text:intent.text,conversationId:intent.conversationId,replyTo:intent.replyTo});return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"autonomous-direct-receipt"};}}]});
  const app=new CCApplication({...f,ledger,channels});
  try{
    await app.startRouter();
    channels.receive({channel:"fixture",conversationId:"report-room",messageId:"historic-anchor",senderId:"owner",senderName:"Operator",occurredAt:Date.now(),revision:"1",kind:"message",text:"This is my report conversation."});
    await app.poll();await app.waitForWork();
    assert.equal(ledger.tasks().length,0);
    const due=new Date(Date.now()+1000).toISOString();
    ledger.saveSchedule({id:"autonomous-direct",instruction:"Report 47 to fixture report-room.",checkAt:due});
    await app.patrol(due);await app.waitForPatrol();await app.waitForWork();
    const task=ledger.tasks()[0]!;
    assert.ok(task);assert.equal(task.source,undefined);assert.deepEqual(task.sources,[]);
    assert.deepEqual(sent,[{text:"Scheduled check: 47",conversationId:"report-room",replyTo:undefined}]);
    assert.equal(ledger.finalReceiptsForWork(task.work!.eventId).filter(r=>r.outcome==="sent").length,1);
    assert.ok(["closed","delivered"].includes(task.phase));
    assert.equal(task.followUp,undefined);assert.equal(task.interruption,undefined);
  }finally{await app.close();store.close();ledger.close();}
});
for (const mode of ["reply","assist"] as const) test("source-less scheduled Lead first contact uses the exact provider address without ingress: "+mode,{timeout:90000},async t=>{
  const target={channel:"fixture",conversationId:"new-private",recipientId:"new-person"};
  const operator=fileURLToPath(new URL("../src/operators/channels.ts",import.meta.url)).replaceAll("\\","/");
  const sent:Array<{id:string;text:string;conversationId:string;replyTo?:string}>=[];let lookedUp=0;
  const checkAt=new Date(Date.now()+3600000).toISOString();
  const f=await fixture(t,(req,i)=>{
    const sys=JSON.stringify(req.system),all=JSON.stringify(req.messages),last=JSON.stringify(req.messages.at(-1));
    if(sys.includes("You are Lead,")){
      if(!all.includes("toolu_first_contact_lookup"))return {type:"tool_use",name:"Bash",id:"toolu_first_contact_lookup",input:{command:"node "+JSON.stringify(operator)+" lookup fixture Alice",description:"Find the selected new recipient"}};
      if(!all.includes("toolu_first_contact_send")){
        assert.match(all,/new-private/);
        const text=mode==="reply"?"Total: 60":"Please confirm the quantity.";
        const disposition=mode==="reply"?{action:"reply"}:{action:"assist",assistance:{recipientName:"Alice",recipientRef:"new-person",text,nextStep:"Confirm quantity",expectedReply:"Quantity",checkAt}};
        return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_first_contact_send",input:{packet:JSON.stringify({text,deliveryTarget:{...target,conversationKind:"private"},disposition,final:mode==="reply"})}};
      }
      assert.match(all,/first-contact-receipt/);
      if(mode==="reply")return {type:"tool_use",name:"StructuredOutput",id:"toolu_first_contact_complete",input:{decision:{kind:"complete",reason:"Sent."}}};
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_first_contact_wait",input:{decision:{kind:"blocked",reason:"Await Alice's quantity."},update:{action:"follow_up",plan:{kind:"person",assignee:"new-person",receiptId:sent[0]?.id,nextStep:"Confirm quantity",checkAt}}}};
    }
    const pub=preparedRouterSend(req,"toolu_first_contact_publish_"+i);if(pub)return pub;
    if(last.includes("<event>scheduled-work</event>"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_first_contact_route_"+i,input:{action:"lead",title:"First contact",instruction:"Look up Alice through the live channel and send the selected message."}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_first_contact_idle_"+i,input:{action:"ignore"}};
  });
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",allowsOutboundConversation:id=>id===target.conversationId,async resolveDirectAssistanceRecipient(name){assert.equal(name,"Alice");lookedUp++;return target;},async send(intent){sent.push({id:intent.id,text:intent.text,conversationId:intent.conversationId,replyTo:intent.replyTo});return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"first-contact-receipt"};}}]});
  const lookup=await startChannelLookup(f.dataDir,channels);
  const app=new CCApplication({...f,ledger,channels});
  try{
    await app.startRouter();
    assert.equal(store.conversationAnchor(target.channel,target.conversationId),undefined);
    const due=new Date(Date.now()+1000).toISOString();ledger.saveSchedule({id:"first-contact",instruction:"Contact Alice for the selected task.",checkAt:due});
    await app.patrol(due);await app.waitForPatrol();await app.waitForWork();
    const task=ledger.tasks()[0]!;
    assert.equal(lookedUp,1);assert.equal(sent.length,1);assert.equal(sent[0]!.conversationId,target.conversationId);assert.equal(sent[0]!.replyTo,undefined);
    assert.equal(task.source,undefined);assert.deepEqual(task.sources,[]);
    const receipt=ledger.receipt(sent[0]!.id)!;assert.equal(receipt.outcome,"sent");assert.equal(receipt.source.messageId,undefined);assert.equal(receipt.messageId,"first-contact-receipt");
    if(mode==="reply")assert.ok(["closed","delivered"].includes(task.phase));else {assert.equal(task.phase,"running");assert.equal(task.followUp?.plan.kind,"person",JSON.stringify({task,receipt,events:ledger.events(task.id).slice(-6)}));assert.equal(receipt.purpose,"assistance");}
    assert.equal(task.interruption,undefined);
  }finally{await app.close();await lookup.close();store.close();ledger.close();}
});