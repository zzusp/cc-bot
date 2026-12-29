import { query } from "@anthropic-ai/claude-agent-sdk";

import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { startSession } from "../src/runtime.ts";
import { reviewAgents } from "../src/review/roles.ts";

import { fixture, preparedRouterSend, pendingReviewOutput } from "./sdk-fixture.ts";

describe("Native SDK scenarios", { concurrency: 2 }, () => {
describe("Four-role delivery, foreground compaction and review rework", () => {
test("actual SDK Thread Think contributes to Lead reasoning and existing reviewed delivery", { timeout:60000 }, async t=>{
  const original="Add a form field for the requested information.";
  const finding="The information belongs to a canonical record; duplicating it would affect the export that reads the existing source.";
  const final="The implementation uses the canonical source.";
  let leadWorked=false, thinkRead=false, leadUsedFinding=false;
  let independentReady!:()=>void;
  const independent=new Promise<void>(resolve=>{independentReady=resolve;});
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system),current=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    const publication=preparedRouterSend(request,"toolu_think_route");if(publication)return publication;
    if(request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus)) return {type:"tool_use",id:"toolu_think_goal",name:"StructuredOutput",input:{accepted:true,goalStatus:"complete",finalApproved:true,reason:"The integrated result fulfills the fixture goal."}};
    if(system.includes("You are Think, the independent thinking member")){
      assert.ok(all.includes(original),"Think receives the original request, not only a summary");
      for(const phrase of ["actual intent and business need","other issues with the same root cause","potential regressions","actionable recommendations","not the independent completion or authorization reviewer"])
        assert.ok(system.includes(phrase),phrase);
      const to=system.match(/Your current Lead address is (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);
      if(all.includes("toolu_think_finding"))return {type:"text",text:"Reasoning sent"};
      if(!all.includes("toolu_think_source"))return {type:"tool_use",id:"toolu_think_source",name:"Read",input:{file_path:join(f.workspace,"business-context.txt")}};
      assert.ok(all.includes("Canonical record owns this information."));assert.ok(all.includes("Exports use the canonical record."));thinkRead=true;
      return {type:"tool_use",id:"toolu_think_finding",name:"SendMessage",wait:independent,input:{to,message:finding,summary:"Share independent reasoning"}};
    }
    if(system.includes("You are Work")){
      for(const phrase of ["Throughout understanding the goal, shaping a solution, executing or adjusting it and judging the result","proactively consult Think early via native SendMessage","whenever independent reasoning could clarify the real intent, improve a decision or advance the work","continue independent work","not an approval or mandatory step"])
        assert.ok(system.includes(phrase),phrase);
      if(all.includes("toolu_think_delivery"))return {type:"tool_use",id:"toolu_think_complete",name:"StructuredOutput",input:{decision:{kind:"complete",reason:"The integrated result has been delivered."}}};
      if(!all.includes("toolu_ask_think")){
        const to=system.match(/fixed independent thinking member in this Thread at (cc-think-[a-f0-9]+)/)?.[1];assert.ok(to);
        return {type:"tool_use",id:"toolu_ask_think",name:"SendMessage",input:{to,message:"Investigate the reason and alternatives.",summary:"Consult Think"}};
      }
      if(!all.includes("toolu_independent_work")){
        independentReady();
        return {type:"tool_use",id:"toolu_independent_work",name:"Bash",input:{command:'node -e "setTimeout(()=>console.log(13579),2500)"',description:"Perform independent fixture work"}};
      }
      const independentResult=request.messages.flatMap((m:any)=>Array.isArray(m.content)?m.content:[]).find((c:any)=>c.type==="tool_result"&&c.tool_use_id==="toolu_independent_work");
      if(independentResult&&all.includes(finding)){
        assert.match(JSON.stringify(independentResult),/13579/);leadWorked=true;leadUsedFinding=true;
        const to=system.match(/cc-[a-f0-9]{12}/)?.[0]??all.match(/cc-[a-f0-9]{12}/)?.[0],reference=(system+all).match(/lead-dispatch:[a-f0-9-]+/)?.[0];assert.ok(to&&reference);
        const wireReference="lead-dispatch:"+reference.slice("lead-dispatch:".length).replaceAll("-","");
        return {type:"tool_use",id:"toolu_think_delivery",name:"SendMessage",input:{to,message:wireReference+"\n"+JSON.stringify({text:final,route:"fixture-room",disposition:{action:"reply"},final:true}),summary:"Send integrated result"}};
      }
      if(!all.includes("toolu_think_followup_step"))return {type:"tool_use",id:"toolu_think_followup_step",name:"Bash",input:{command:'node -e "setTimeout(()=>console.log(24680),1500)"',description:"Continue separate fixture work"}};
      assert.fail("Lead did not receive the native Think finding");
    }
    if(system.includes("You are the independent Thread reviewer")) assert.fail("Ordinary result must not start a content reviewer");
    if(current.includes("lead-dispatch:"))return {type:"tool_use",id:"toolu_think_remember",name:"StructuredOutput",input:{action:"ignore"}};
    if(current.includes("toolu_think_route"))return {type:"tool_use",id:"toolu_think_route_end",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_think_route_plan",name:"StructuredOutput",input:{action:"work",title:"Form requirement",operationGoal:"verified",outline:{conclusion:"好，我先看下。"},text:"好，我先看下。",instruction:original}};
  });
  await writeFile(join(f.workspace,"business-context.txt"),"Canonical record owns this information. Exports use the canonical record.");
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"think-channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"think-tasks.sqlite"));
  const delivered:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){delivered.push(intent.text);return {id:intent.id,state:"sent",messageId:"receipt-"+delivered.length,channel:intent.channel,conversationId:intent.conversationId};}}]});
  const app=new CCApplication({...f,channels,ledger});
  try{
    await app.startRouter();
    channels.receive({channel:"fixture",conversationId:"fixture-room",messageId:"think-request",senderId:"operator",occurredAt:Date.now(),revision:"1",kind:"message",text:original});
    await app.poll();await app.waitForWork();
    const task=ledger.tasks()[0]!;
    assert.equal(task.phase,"delivered",JSON.stringify({task,delivered,events:app.snapshot().events.filter(e=>e.state==="failed"||e.kind==="router.delivery.received").slice(0,15).map(e=>[e.kind,e.role,e.code,e.label]),requests:f.requests.slice(-8).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,350))}));
    assert.ok(thinkRead&&leadWorked&&leadUsedFinding);
    assert.equal(task.operationGoal,"verified");
    assert.equal(task.work?.operation,undefined,"no synthetic checkpoint is needed");
    assert.equal(task.review?.finalApproved,true,"preserve the independent Review verdict");
    assert.equal(ledger.receipt(task.delivery!.receiptId)?.final,true,"reuse the confirmed native receipt");
    assert.ok(task.sessions.think&&task.sessions.work&&task.sessions["goal-review"]);
    assert.ok(!task.sessions.review);
    assert.notEqual(task.sessions.think,task.sessions.work);assert.notEqual(task.sessions.think,task.sessions["goal-review"]);
    assert.equal(delivered.filter(x=>x===final).length,1);
    assert.ok(!delivered.some(x=>x===finding));
  }finally{await app.close();ledger.close();store.close();}
});

test("actual SDK roles and durable ledger deliver a channel work result end to end", { timeout: 90000 }, async t => {
  const reviewedReply = "Verified fixture: processing finished.";
  let sentDuringExecution = false;
  const goalStarted=Promise.withResolvers<void>(), goalProceed=Promise.withResolvers<void>();
  t.signal.addEventListener("abort",()=>{goalStarted.resolve();goalProceed.resolve();},{once:true});
  const f = await fixture(t, request => {
    const publication=preparedRouterSend(request,"toolu_route_001");
    if(publication)return publication;
    const system = JSON.stringify(request.system);
    const current = JSON.stringify(request.messages.at(-1));
    const all=JSON.stringify(request.messages);
    if (request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus)) {
      goalStarted.resolve();
      return {wait:goalProceed.promise,type:"tool_use",id:"toolu_goal_review",name:"StructuredOutput",input:{accepted:true,goalStatus:"complete",finalApproved:true,reason:"The fixture result covers the task goal."}};
    }
    if (system.includes("You are the independent Thread reviewer")) assert.fail("Ordinary result must not start a content reviewer");
    if (current.includes("<message>Ledger notice") || system.includes("Execute the assigned work") && all.includes("toolu_work_intent_001")) {
      return {type:"tool_use",id:"toolu_work_settlement",name:"StructuredOutput",input:{decision:{kind:"complete",reason:"The fixture result is ready for delivery."}}};
    }
    if (current.includes("<role>work") || system.includes("Execute the assigned work")) {
      const to=system.match(/cc-[a-f0-9]{12}/)?.[0] ?? all.match(/cc-[a-f0-9]{12}/)?.[0],
        reference=(system+all).match(/lead-dispatch:[a-f0-9-]+/)?.[0];
      assert.ok(to&&reference);
      sentDuringExecution=true;
      return {type:"tool_use",id:"toolu_work_intent_001",name:"SendMessage",
        input:{to,message:reference+"\n"+JSON.stringify({text:reviewedReply,route:"fixture-room",disposition:{action:"reply"},final:true}),summary:"Fixture task result"}};
    }
    const prepared=preparedRouterSend(request,"toolu_route_001");
    if(prepared)return prepared;
    if(current.includes("toolu_route_001"))return {type:"tool_use",id:"toolu_route_end",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_route_plan",name:"StructuredOutput",input:{action:"work",title:"Fixture", outline:{conclusion:"我来看看"},text:"好，我来看看",instruction:"Verify the fixture"}};
  });
  const { CCApplication } = await import("../src/application.ts");
  const { ChannelGateway, ChannelStore } = await import("../src/channels/index.ts");
  const { TaskLedger } = await import("../src/ledger/index.ts");
  const ledgerDir = await mkdtemp(join(tmpdir(), "cc-app-ledger-"));
  const store = new ChannelStore(join(ledgerDir, "channels.sqlite"));
  const ledger = new TaskLedger(join(ledgerDir, "tasks.sqlite"));
  const { ConsoleHistory } = await import("../src/console/history.ts");
  const history = new ConsoleHistory(join(ledgerDir, "events.sqlite"));
  t.after(async () => { history.close(); store.close(); ledger.close(); await rm(ledgerDir, { recursive: true, force: true }); });
  const delivered: string[] = [];
  const replyTargets: (string | undefined)[] = [];
  const channels = new ChannelGateway({ store, adapters: [{
    id: "fixture",
    async send(intent) {
      delivered.push(intent.text);
      replyTargets.push(intent.replyTo);
      return { id: intent.id, state: "sent", messageId: intent.text === reviewedReply ? "native-result" : "native-reply-" + delivered.length,
        channel: intent.channel, conversationId: intent.conversationId };
    }
  }] });
  const app = new CCApplication({ ...f, channels, ledger, eventHistory: history });
  const { eventPageSize, startConsole } = await import("../src/console/index.ts");
  let dashboard: Awaited<ReturnType<typeof startConsole>> | undefined;
  try {
    await app.startRouter();
    assert.equal(f.requests.length,0,"the resident SDK connects at startup without a model turn");
    channels.receive({
      channel: "fixture", conversationId: "fixture-room", messageId: "fixture-original",
      senderId: "operator", occurredAt: Date.now(), revision: "1", kind: "message",
      text: "Please verify the fixture."
    });
    assert.equal(await app.poll(), 1);
    const pending = app.waitForWork();
    await goalStarted.promise;
    await app.reconcileDeliveries();
    assert.ok(!delivered.includes(reviewedReply),"Final channel send waits for actual Goal Review verdict");
    assert.equal(ledger.tasks()[0]?.phase,"running");
    goalProceed.resolve();
    await pending;
    const [task] = ledger.tasks();
    const acceptance = progressAcceptance(task!.checkInAt);
    assert.deepEqual(delivered, [acceptance,reviewedReply], JSON.stringify({interruption:task?.interruption, recent:(app.snapshot().events??[]).slice(-14).map(e=>[e.kind,e.role,e.code,e.state]), requests:f.requests.slice(-6).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,360))}));
    assert.equal(task!.phase, "delivered");
    assert.ok(task!.sessions["goal-review"], "task result was independently judged by Goal Review");
    assert.equal(task!.review?.sessionId, task!.sessions["goal-review"]);
    assert.ok(task!.sessions.router && task!.sessions.work);
    assert.ok(!task!.sessions.review, "ordinary content Review was not started");
    assert.ok(ledger.finalReceiptsForWork(task!.work!.eventId).some(receipt => receipt.messageId === "native-result"));
    assert.ok(!ledger.events(task!.id).some(e=>e.kind==="interrupted"),"Goal Review completion should not interrupt the task");
    assert.equal(sentDuringExecution,true,"The active Lead emitted a SendMessage call");
    assert.ok(!f.requests.some(request=>JSON.stringify(request.system).includes("Lead's internal publisher")));
    dashboard = await startConsole({ snapshot: () => app.snapshot(), history: (before, _, trace) => history.page(before, trace) });
    const snapshot = await (await fetch(dashboard.url + "/api/snapshot")).json() as ReturnType<typeof app.snapshot>;
    assert.ok((snapshot.events?.length ?? 0) <= eventPageSize);
    const latest = await (await fetch(dashboard.url + "/api/events")).json() as ReturnType<typeof history.page>;
    const earlier = latest.nextCursor
      ? await (await fetch(dashboard.url + "/api/events?before=" + encodeURIComponent(latest.nextCursor))).json() as ReturnType<typeof history.page>
      : { events: [] };
    const observed = [...latest.events, ...earlier.events];
    let cursor = "nextCursor" in earlier ? earlier.nextCursor : undefined;
    while (cursor) {
      const page = await (await fetch(dashboard.url + "/api/events?before=" + encodeURIComponent(cursor))).json() as ReturnType<typeof history.page>;
      observed.push(...page.events);
      cursor = page.nextCursor;
    }
    // 快照只含最近一页，接收和发送事件可能跨页。
    const deliveredStage = observed.find(event => event.kind === "channel.delivery");
    assert.ok(deliveredStage?.traceId && deliveredStage.state === "completed");
    const elapsedStages = (await import("../src/console/telemetry.ts")).projectTiming(observed).traces;
    const deliveryTrace = elapsedStages.find(value => value.traceId === deliveredStage.traceId)!;
    assert.ok(deliveryTrace.confirmedAfterInboxMs !== undefined && deliveryTrace.confirmedAfterInboxMs >= 0);
    assert.deepEqual(deliveryTrace.stages.slice(0, 4).map(event => event.kind),
      ["channel.received", "channel.inbox", "router.handoff", "router.queue"]);
    assert.ok(deliveryTrace.stages.some(event => event.kind === "router.delivery.received" && event.role === "router"));
    assert.equal(observed.filter(event=>event.kind==="router.ready").length,1);
    assert.ok(observed.filter(event=>event.kind!=="router.opening" && event.kind!=="router.ready")
      .every(event => event.traceId === deliveredStage.traceId));
    const starts = observed.filter(event => event.kind === "model.response");
    assert.ok(starts.filter(event => event.role === "router").length >= 1);
    assert.ok(starts.some(event => event.role === "work"));
    assert.equal(new Set(starts.map(event => event.requestId)).size, starts.length);
    for (const start of starts) {
      assert.ok(start.requestId);
      const same = observed.filter(event => event.requestId === start.requestId);
      const first = same.find(event => event.kind === "model.first-content");
      const output = same.find(event => event.kind === "model.output");
      const end = same.find(event => event.kind === "model.end");
      assert.equal(start.usage?.source, "provider");
      assert.ok(start.usage?.inputTokens && start.usage.inputTokens > 30);
      assert.equal(start.usage.cacheReadTokens, start.usage.inputTokens + 70);
      assert.deepEqual(output?.usage, {
        source: "provider", outputTokens: 8,
        inputTokens: start.usage.inputTokens + 30, cacheReadTokens: start.usage.cacheReadTokens + 20
      });
      assert.ok(first?.timingSource === "host" && first.timingMs !== undefined && first.timingMs >= 0);
      assert.ok(end?.timingSource === "host" && end.timingMs !== undefined && end.timingMs >= first.timingMs);
      assert.ok(same.every(event => event.role === start.role));
    }
    assert.ok(!JSON.stringify(snapshot).includes(reviewedReply));
    assert.deepEqual(replyTargets, ["fixture-original","fixture-original"]);
    assert.ok(!ledger.events(task!.id).some(e=>e.kind==="interrupted"));
  } finally {
    goalProceed.resolve();
    try { await dashboard?.close(); }
    finally { await app.close(); }
  }
});
test("two ordinary assistance handoffs and one original-source result use direct native delivery", {timeout:60000}, async t=>{
  const goal="Send both requests to support and report their delivery status to this original conversation.";
  const asks=["Please verify data source A.","Please verify data source B."], final="Both requests were sent to support.";
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system),all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
    const publication=preparedRouterSend(request,"toolu_two_assign");if(publication)return publication;
    if(request.tools?.some((tool:any)=>tool.name==="StructuredOutput"&&tool.input_schema?.properties?.goalStatus))
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_two_goal",input:{accepted:true,goalStatus:"complete",finalApproved:true,reason:"The goal is to deliver the two requests and report their status, not to claim the data were verified."}};
    if(system.includes("You are the independent Thread reviewer")||system.includes("You are the independent authorization operation reviewer"))assert.fail("Ordinary requests must not invoke Review");
    if(system.includes("Execute the assigned work")) {
      const to=system.match(/cc-[a-f0-9]{12}/)?.[0]??all.match(/cc-[a-f0-9]{12}/)?.[0],ref=(system+all).match(/lead-dispatch:[a-f0-9-]+/)?.[0];
      assert.ok(to&&ref);
      const n=asks.findIndex((_,i)=>!all.includes("toolu_two_ask_"+i));
      if(n>=0)return {type:"tool_use",name:"SendMessage",id:"toolu_two_ask_"+n,input:{to,message:ref+"\n"+JSON.stringify({text:asks[n],route:"assist",disposition:{action:"assist",assistance:{text:asks[n],nextStep:"Verify data source "+n,checkAt:"2090-01-01T00:00:00Z"}}}),summary:"Ask support"}};
      if(!all.includes("toolu_two_final")) {
        assert.match(all,/Actual assistance outcome/);
        return {type:"tool_use",name:"SendMessage",id:"toolu_two_final",input:{to,message:ref+"\n"+JSON.stringify({text:final,route:"business-room",replyTo:"business-request",disposition:{action:"reply"},final:true}),summary:"Report to original requester"}};
      }
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_two_complete",input:{decision:{kind:"complete",reason:final}}};
    }
    if(last.includes("<message>Ledger notice</message>"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_two_settle",input:{decision:{kind:"complete",reason:final}}};
    if(last.includes("toolu_two_assign")||last.includes("lead-dispatch:"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_two_idle",input:{action:"ignore"}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_two_route",input:{action:"work",title:"Support requests",instruction:goal}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:{room:string;text:string;replyTo?:string}[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){
    sent.push({room:i.conversationId,text:i.text,replyTo:i.replyTo});
    return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"sent-"+sent.length};
  }}]});
  const app=new CCApplication({...f,channels,ledger});
  try {
    assert.equal(app.setAssistanceFallbackChannel("fixture","helper-room"),true);
    channels.receive({channel:"fixture",conversationId:"business-room",messageId:"business-request",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:goal});
    await app.poll();await app.waitForWork();
    const task=ledger.tasks()[0]!;
    assert.equal(task.phase,"delivered",JSON.stringify({task,sent}));
    assert.deepEqual(sent.filter(x=>x.room==="helper-room").map(x=>x.text),asks);
    assert.deepEqual(sent.filter(x=>x.text===final),[{room:"business-room",text:final,replyTo:"business-request"}]);
    assert.equal(ledger.assistanceReceipts(task.id).filter(x=>x.outcome==="sent").length,2);
    assert.equal(ledger.receipt(task.delivery!.receiptId)?.source.messageId,"business-request");
    assert.equal(task.review?.role,"goal-review");
    assert.ok(!task.sessions.review);
  }finally{await app.close();ledger.close();store.close();}
});

test("Router gets the index, but not profile bodies, in the first model request and after restart", { timeout: 60000 }, async t => {
  const f = await fixture(t, () => ({ type: "tool_use", id: "toolu_contacts_reply", name: "StructuredOutput",
    input: { action: "reply", outline:{conclusion:"Fixture reply"}, text: "Fixture reply" } }));
  const { openKnowledge } = await import("../src/knowledge/index.ts");
  const { startService } = await import("../src/service.ts");
  const knowledge = await openKnowledge(f.dataDir);
  const summary = "alias-for-contact-index-fixture";
  const fullBody = "full-profile-body-must-not-be-injected";
  await writeFile(join(knowledge.contactsEntriesDir, "contact-fixture.md"), "# Person Fixture\n\n> " + summary + "\n\n" + fullBody);
  let deliveredCount = 0;
  const adapter: import("../src/channels/index.ts").ChannelAdapter = {
    id: "fixture",
    async send(intent) {deliveredCount++; return { id: intent.id, state: "sent", messageId: "reply-" + intent.id, channel: intent.channel, conversationId: intent.conversationId };}
  };
  const start = () => startService({ ...f, adapters: [adapter], console: { port: 0 } });
  let service = await start();
  const send = async (id: string) => {
    const expected = deliveredCount + 1;
    service.channels.receive({ channel: "fixture", conversationId: "index-fixture", messageId: id,
      senderId: "person", kind: "message", text: "Who coordinates reviews?", occurredAt: Date.now(), revision: "1" });
    for (let i = 0; i < 110 && (deliveredCount < expected || service.channels.store.pendingCount()); i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(deliveredCount, expected);
  };
  try {
    await send("initial-request");
    for (let i = 0; i < 50 && !service.app.snapshot().events?.some(event => event.contextWindow); i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const ordinaryWindow = service.app.snapshot().events?.find(event => event.contextWindow)?.contextWindow;
    assert.ok(ordinaryWindow && ordinaryWindow.estimatedTokens > 0 && ordinaryWindow.maxTokens > 0,
      "an ordinary Router turn records a window without waiting for compaction");
    await service.close();
    service = await start();
    await send("resumed-request");
    const requests = f.requests.filter(request => JSON.stringify(request.system).includes("You are Router"));
    assert.equal(requests.filter(request=>JSON.stringify(request.messages.at(-1)).includes("<message>Who coordinates reviews?</message>")).length, 2);
    for (const request of requests) {
      const system = JSON.stringify(request.system);
      assert.match(system, /alias-for-contact-index-fixture/);
      assert.match(system, /do not reread the index/);
      assert.doesNotMatch(system, /for this index: [^"]*contacts[^"]*index\.md/);
      assert.ok(!system.includes(fullBody));
    }
  } finally { await service.close(); }
});

test("Router continues an open task through native foreground compaction and service restart", { timeout: 60000 }, async t => {
  const task = "fixture-release-R42";
  const decision = "defer publishing until smoke passes";
  const next = "verify smoke with Casey Fixture";
  const retired = "retired-history-fixture-marker";
  const handoff = [task, decision, next].join("; ");
  const compose = (text: string, id: string, inputTokens?: number) =>
    ({ type: "tool_use", id, name: "StructuredOutput", input: { action: "reply", outline:{conclusion:text}, text }, inputTokens });
  const lookup = (file_path: string, id: string) =>
    ({ type: "tool_use", id, name: "Read", input: { file_path } });
  const last = (request: any) => JSON.stringify(request.messages.at(-1)?.content ?? "");
  const isSummary = (request: any) => last(request).includes("create a detailed summary of the conversation");
  let memoryIndex: string;
  let contactFile: string;
  const f = await fixture(t, request => {
    const input = last(request);
    if (isSummary(request)) return { type: "text", text: "<summary>" + handoff + "</summary>" };
    const current = /<message>(.*?)<\/message>/s.exec(input)?.[1] ?? "";
    if (current.includes(retired)) return compose("Old work acknowledged.", "toolu_retired");
    if (current.includes("Record the current handoff:")) return compose("Handoff noted.", "toolu_handoff", 194000);
    if (current.includes("Continue after restart.")) return lookup(contactFile, "toolu_latest_contact");
    if (current.includes("What is the next action?")) return lookup(memoryIndex, "toolu_memory_index");
    if (input.includes("toolu_latest_contact")) return compose(next + " using fixture-new-contact.", "toolu_restarted");
    if (input.includes("toolu_memory_index")) return compose(next + ".", "toolu_compacted");
    return compose("Unexpected fixture request.", "toolu_unexpected");
  });
  delete f.env.DISABLE_COMPACT;
  delete f.env.DISABLE_AUTO_COMPACT;
  f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "100000";
  const { startService } = await import("../src/service.ts");
  const { setTimeout: delay } = await import("node:timers/promises");
  const delivered: string[] = [];
  const adapter: import("../src/channels/index.ts").ChannelAdapter = {
    id: "fixture",
    async send(intent) {
      delivered.push(intent.text);
      return { id: intent.id, state: "sent", messageId: "sent-" + delivered.length,
        channel: intent.channel, conversationId: intent.conversationId };
    }
  };
  const start = () => startService({ ...f, adapters: [adapter], console: { port: 0 } });
  const { openKnowledge } = await import("../src/knowledge/index.ts");
  const knowledge = await openKnowledge(f.dataDir);
  memoryIndex = knowledge.memoryIndexPath;
  contactFile = join(knowledge.contactsEntriesDir, "casey-fixture.md");
  const profile = "# Casey Fixture\n\n> Coordinates test reviews.\n\n";
  await writeFile(contactFile, profile + "fixture-old-contact\n");
  await writeFile(join(knowledge.memoryEntriesDir, "smoke.md"),
    "# Smoke check\n\n> Verify the smoke run before publishing.\n");
  let service = await start();
  try {
    service.ledger.createTask({ id: task, title: "Fixture release", source: {
      channel: "fixture", conversationId: "compact-room", messageId: "original-work"
    } });
    service.ledger.record(task, { kind: "follow-up", plan: { kind: "time", nextStep: next,
      assignee: "Casey Fixture", checkAt: new Date(Date.now() + 3600000).toISOString() } });

    const send = async (text: string) => {
      const number = delivered.length + 1;
      service.channels.receive({ channel: "fixture", conversationId: "compact-room", messageId: "incoming-" + number,
        senderId: "fixture-reviewer", occurredAt: Date.now(), revision: "1", kind: "message", text });
      for (let i = 0; i < 150 && (delivered.length < number || service.channels.store.pendingCount()); i++) await delay(100);
      assert.equal(service.channels.store.pendingCount(), 0);
      assert.equal(delivered.length, number);
    };
    await send(retired + " " + "previous closed work ".repeat(2000));
    await send("Record the current handoff: " + handoff);
    // 压缩可能提前发生在送审轮；下一次投递后该事件可能已翻出首屏。
    const before = service.app.snapshot().events ?? [];
    await send("What is the next action?");
    const events = [...new Map([...before,...(service.app.snapshot().events ?? [])].filter(event => event.kind === "session.compact").map(event=>[event.id,event])).values()];
    assert.equal(events.length, 1);
    assert.equal(events[0]?.compact?.trigger, "auto");
    assert.equal(events[0]?.role, "router");
    assert.ok(events[0]?.compact?.beforeTokens && events[0].compact.afterTokens &&
      events[0].compact.afterTokens < events[0].compact.beforeTokens);

    const sessionPath = join(f.dataDir, "router-session");
    const sessionId = await readFile(sessionPath, "utf8");
    await service.close();
    service = await start();
    await writeFile(contactFile, profile + "fixture-new-contact\n");
    await send("Continue after restart.");
    assert.equal(await readFile(sessionPath, "utf8"), sessionId);
    assert.equal(service.ledger.task(task)?.followUp?.plan.nextStep, next);
    assert.deepEqual(delivered, ["Old work acknowledged.", "Handoff noted.", next + ".", next + " using fixture-new-contact."]);

    assert.ok(!service.app.snapshot().events.some(event => event.kind.startsWith("router.shadow.")), "disabled background compaction must leave foreground SDK compaction in control");
    const summarizing = f.requests.filter(isSummary);
    assert.equal(summarizing.length, 1);
    const after = f.requests.slice(f.requests.indexOf(summarizing[0]) + 1)
      .filter(request => !JSON.stringify(request.system).includes("You are the independent outward reply reviewer"));
    for (const request of [summarizing[0], ...after]) {
      const instructions = JSON.stringify(request.system).replaceAll("\\\\", "\\");
      assert.ok(instructions.includes("Own message routing and delivery; the task Lead owns execution") && !instructions.includes("consult Control"));
      assert.ok(instructions.includes("the latest decision and why") && instructions.includes("Only if it was not supplied, read the root index by path") &&
        !instructions.includes(knowledge.contactsIndexPath) && instructions.includes(memoryIndex));
    }
    for (const request of [after[0], after.find(r => last(r).includes("Continue after restart."))]) {
      const history = JSON.stringify(request.messages);
      assert.ok(history.includes(handoff), "open task, decision and next action survive in the native summary");
      assert.ok(!history.includes(retired), "full pre-compaction history should not reappear");
    }
    assert.ok(after.some(r => last(r).includes("[Casey Fixture](<people/casey-fixture.md>)")));
    assert.ok(after.some(r => last(r).includes("[Smoke check](<entries/smoke.md>)")));
    assert.ok(after.some(r => last(r).includes("fixture-new-contact")));
  } finally {
    await service.close();
  }
});


test("the SDK reuses this task Lead, and a busy Router does not block the Lead's native send", { timeout: 60000 }, async t => {
  const enteredOriginalWork = Promise.withResolvers<void>(), releaseWork = Promise.withResolvers<void>();
  const ordinaryInModel = Promise.withResolvers<void>(), releaseOrdinary = Promise.withResolvers<void>();
  const leadSent=Promise.withResolvers<void>();
  t.signal.addEventListener("abort",()=>{releaseWork.resolve();releaseOrdinary.resolve();enteredOriginalWork.resolve();ordinaryInModel.resolve();leadSent.resolve();},{once:true});
  let taskId="",lead="",flow:{deliver:{to:string;firstLine:string}};
  const reviewedWork:string[]=[];
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system), last=JSON.stringify(request.messages.at(-1));
    const history=JSON.stringify(request.messages.slice(0,-1));
    const round=taskId?"second":"first";
    if(request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus)) {
      const candidate=taskId?"Full verified result":"Initial result preserved";
      assert.ok((history+last).includes(candidate));reviewedWork.push(candidate);
      return {type:"tool_use",id:"toolu_busy_goal",name:"StructuredOutput",input:taskId?{accepted:true,goalStatus:"complete",finalApproved:true,reason:"The final fixture result meets the current goal."}:{accepted:false,goalStatus:"deviated",finalApproved:false,reason:"Verify the missing criterion."}};
    }
    const publication=preparedRouterSend(request,"toolu_busy_publish_"+round);
    if(publication){
      lead=publication.input.to;
      flow=JSON.parse(publication.input.message.split("\n")[1]!).workReply;
      return publication;
    }
    const candidate=taskId?"Full verified result":"Initial result preserved";
    if(last.includes("<message>Ledger notice</message>"))return {type:"tool_use",id:"toolu_busy_settlement_"+round,name:"StructuredOutput",input:{decision:{kind:"complete",reason:candidate}}};
    if(system.includes("You are Work")){
      if(last.includes("toolu_busy_dispatch_"+round)){if(taskId)leadSent.resolve();return {type:"tool_use",id:"toolu_busy_complete_"+round,name:"StructuredOutput",input:{decision:{kind:"complete",reason:candidate}}};}
      assert.match(history+last,/Complete the original task/);
      assert.doesNotMatch(last,/Unlinked unrelated text/);
      if(taskId){
        assert.match(history+last,/Initial result preserved/);
        assert.match(history+last,/Keep the original evidence time window/);
        assert.match(last,/Keep the original evidence time window/);
        enteredOriginalWork.resolve();
      }
      return {type:"tool_use",id:"toolu_busy_dispatch_"+round,name:"SendMessage",input:{to:flow.deliver.to,
        message:flow.deliver.firstLine+"\n"+JSON.stringify({text:candidate,route:"work-room",disposition:{action:"reply"},final:true}),summary:"Deliver verified result"},
        ...(taskId && {wait:releaseWork.promise})};
    }
    if(system.includes("You are the independent Thread reviewer")) assert.fail("Ordinary result must not start content Review");
    if(last.includes("Unrelated ordinary question")){
      ordinaryInModel.resolve();
      return {type:"tool_use",id:"toolu_unrelated_ordinary",name:"StructuredOutput",
        input:{action:"reply",outline:{conclusion:"Unrelated answer"},text:"Unrelated answer"},wait:releaseOrdinary.promise};
    }
    if(last.includes("toolu_busy_publish_") || last.includes("lead-dispatch:"))
      return {type:"tool_use",id:"toolu_busy_done_"+round,name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_assign_"+round,name:"StructuredOutput",
      input:{action:"work",...(taskId?{taskId}:{title:"Original task",outline:{conclusion:"我来看看"},text:"好，我来看看"}),instruction:"Verify independently"}};
  });
  const { CCApplication }=await import("../src/application.ts");
  const { ChannelGateway,ChannelStore }=await import("../src/channels/index.ts");
  const { TaskLedger }=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:{room:string;original:string|undefined;text:string}[]=[];
  const channels=new ChannelGateway({store,adapters:[{
    id:"fixture",async send(intent) {
      sent.push({room:intent.conversationId,original:intent.replyTo,text:intent.text});
      return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"delivery-"+sent.length};
    }
  }]});
  const app=new CCApplication({...f,channels,ledger});
  let ordinary: Promise<number>|undefined;
  try {
    const add=(room:string,id:string,text:string)=>channels.receive({channel:"fixture",conversationId:room,messageId:id,
      senderId:"operator",text,kind:"message",revision:"1",occurredAt:Date.now()});
    add("work-room","original","Complete the original task.");
    assert.equal(await app.poll(),1);
    await app.waitForWork();
    const initialId=ledger.tasks()[0]?.sessions.work;
    assert.equal(ledger.tasks()[0]?.interruption?.reason,"goal-review-rejected");
    assert.equal(ledger.tasks()[0]?.interruption?.detail,"Verify the missing criterion.");
    const deniedReview=ledger.tasks()[0]?.sessions["goal-review"];
    assert.ok(initialId && deniedReview,JSON.stringify(ledger.tasks()[0]?.sessions));
    taskId=ledger.tasks()[0]!.id;
    add("work-room","irrelevant-peer","Unlinked unrelated text.");
    store.acknowledge(store.nextBatch(1).map(entry=>entry.sequence));
    add("work-room","linked-update","Keep the original evidence time window.");
    assert.equal(await app.poll(),1);
    await enteredOriginalWork.promise;
    add("other-room","ordinary","Unrelated ordinary question");
    ordinary=app.poll();
    await ordinaryInModel.promise;
    releaseWork.resolve();
    await leadSent.promise; // Native submission succeeded while Router was still busy.
    assert.equal(ledger.tasks()[0]?.interruption,undefined,"a queued peer handoff is not a failed delivery");
    releaseOrdinary.resolve();
    assert.equal(await ordinary,1);
    await app.waitForWork();
    assert.deepEqual(reviewedWork, ["Initial result preserved", "Full verified result"],JSON.stringify({task:ledger.tasks()[0],recent:app.snapshot().events.slice(-15).map(e=>[e.kind,e.role,e.state,e.code]),requests:f.requests.slice(-8).map(r=>JSON.stringify(r.messages.at(-1)).slice(-700))}));
    const task=ledger.tasks()[0]!;
    assert.equal(task.id,taskId);
    assert.equal(task.sessions.work,initialId);
    assert.ok(task.sessions["goal-review"]);
    assert.equal(task.phase,"delivered");
    assert.deepEqual(sent.filter(item=>item.room==="work-room"),[{room:"work-room",original:"original",text:progressAcceptance(ledger.tasks()[0]?.checkInAt)},{room:"work-room",original:"original",text:"Full verified result"}]);
    assert.deepEqual(sent.filter(item=>item.room==="other-room"),[{room:"other-room",original:"ordinary",text:"Unrelated answer"}]);
    await app.close();
    const restarted = new CCApplication({ ...f, channels, ledger });
    try {
      assert.equal(await restarted.poll(), 0);
      await restarted.waitForWork();
      assert.equal(sent.length, 3);
    } finally {
      await restarted.close();
    }
  } finally {
    releaseOrdinary.resolve();releaseWork.resolve();
    await ordinary?.catch(()=>{});
    await app.close();
    ledger.close();store.close();
  }
});


});
});

test("saved model role reaches the official SDK on the next service start", {timeout:60000}, async t => {
  const f=await fixture(t,()=>({type:"tool_use",id:"toolu_model_settings",name:"StructuredOutput",input:{action:"reply",outline:{conclusion:"Fixture response"},text:"Fixture response"}}));
  const {openModelSettings}=await import("../src/console/model-settings.ts");
  const {startService}=await import("../src/service.ts");
  const cfg=openModelSettings(f.dataDir,f.env,f.model);
  const version=()=>cfg.project().modelVersion;
  await cfg.saveCatalog({provider:"claude",action:"add",model:"fixture-saved-model",expectedVersion:version()});
  await cfg.saveRole({role:"router",provider:"claude",model:"fixture-saved-model",expectedVersion:version()});
  let sent=0;
  const service=await startService({...f,adapters:[{id:"fixture",async send(i){sent++;return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"fixture-ack"};}}]});
  try{
    service.channels.receive({channel:"fixture",conversationId:"fixture-room",messageId:"model-settings-input",senderId:"fixture-author",kind:"message",revision:"1",text:"Test the role model selection.",occurredAt:Date.now()});
    for(let i=0;i<100&&!sent;i++)await new Promise(r=>setTimeout(r,100));
    assert.equal(sent,1);
    const req=f.requests.find(r=>JSON.stringify(r.system).includes("You are Router"));
    assert.equal((req as any)?.model,"fixture-saved-model");
  }finally{await service.close();}
});

test("native resident Router grounds who-is-this in a contact added after the session opened", { timeout: 60000 }, async t => {
  const question = "现在回答我，翠丝是谁";
  const expected = "翠丝是我在钉钉里收到过消息的联系人，真实姓名和岗位还没确认。";
  const f = await fixture(t, (request, n) => {
    const message = JSON.stringify(request.messages.at(-1)?.content ?? "");
    if (message.includes(question)) {
      assert.match(message, /<current_facts>[\s\S]*Verified contact:[\s\S]*翠丝[\s\S]*钉钉[\s\S]*does not confirm/);
      assert.doesNotMatch(message, /SYNTHETIC_PRIVATE_CONTACT_ACCOUNT|unrelated-profile/);
    }
    if (!message.includes(question) && !message.includes("Open a resident Router session.")) return {type:"text",text:"Final decision."};
    assert.doesNotMatch(message,/<reply_reviewer_prefix>/);
    return { type:"tool_use", id:"toolu_contact_live_"+n, name:"StructuredOutput",
      input:{action:"reply",outline:{conclusion:message.includes(question)?expected:"Fixture first turn."},text:message.includes(question)?expected:"Fixture first turn."} };
  });
  const {startService} = await import("../src/service.ts");
  const delivered: Array<{text:string; replyTo?:string}> = [];
  const service = await startService({...f, adapters:[{id:"fixture",async send(intent){
    delivered.push(intent);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"fixture-out-"+delivered.length};
  }}]});
  const ask = async (id:string,text:string,count:number) => {
    service.channels.receive({channel:"fixture",conversationId:"fixture-room",messageId:id,senderId:"fixture-user",kind:"message",text,occurredAt:Date.now(),revision:"1"});
    for(let n=0;n<150 && (delivered.length<count || service.channels.store.pendingCount());n++)
      await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(delivered.length,count);
  };
  try {
    await ask("before-contact","Open a resident Router session.",1);
    const first = (await readFile(join(f.dataDir,"router-session"),"utf8")).trim();
    assert.ok(first);
    await service.knowledge.observeContactSenders([
      {channel:"dingtalk",id:"SYNTHETIC_PRIVATE_CONTACT_ACCOUNT",name:"翠丝"},
      {channel:"dingtalk",id:"unrelated-profile",name:"无关联系人"}
    ]);
    await ask("ask-contact",question,2);
    assert.deepEqual({text:delivered[1]!.text,replyTo:delivered[1]!.replyTo},{text:expected,replyTo:"ask-contact"});
    assert.equal((await readFile(join(f.dataDir,"router-session"),"utf8")).trim(),first);
    assert.equal(f.requests.filter(request=>JSON.stringify(request.messages.at(-1)).includes("<reply_reviewer_prefix>")).length,0);
  } finally { await service.close(); }
});

function progressAcceptance(at: string | undefined) {
  if (!at) return "好，我来看看";
  const dt=new Date(at), opts={timeZone:"Asia/Shanghai"};
  const day=new Intl.DateTimeFormat("en-CA",{...opts,year:"numeric",month:"2-digit",day:"2-digit"});
  const time=new Intl.DateTimeFormat("zh-CN",{...opts,hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).format(dt).replace(/^0(?=\d:)/u,"");
  const when=(day.format(dt)===day.format(Date.now())?"":"明天 ")+time;
  return "好，我来看看，"+when+" 前跟你说下进展。";
}

for (const specialist of Object.keys(reviewAgents))
test("native Review specialist inherits available SDK tools: "+specialist, {timeout:60000}, async t=>{
  const marker=reviewAgents[specialist]!.prompt.split("\n")[0]!.slice(0,60);
  let examined=false, returned=false;
  const f=await fixture(t,(body,n)=>{
    const system=JSON.stringify(body.system), messages=JSON.stringify(body.messages);
    if(system.includes(marker)){
      examined=true;
      assert.doesNotMatch(system,/git diff|logForDebugging|constants\/errorIds|refining code immediately/);
      for(const tool of ["Read","Bash","Write","Edit"])
        assert.ok(body.tools.some((x:{name:string})=>x.name===tool),tool+" in "+specialist);
      assert.match(system,/never edit, commit, send, or update task state/);
      return {type:"text",text:"Actionable missing work: read the existing fixture record before asking the requester."};
    }
    if(n===1)return {type:"tool_use",id:"toolu_fixture_ownership",name:"Agent",input:{
      description:"Check ownership and missing evidence",subagent_type:specialist,
      prompt:"Review this fixture result with the recorded observation that an authorized local read is still available: 原因无法确定."
    }};
    returned=messages.includes("Actionable missing work: read the existing fixture record");
    return {type:"text",text:"Return one specific next check to this task's Lead."};
  });
  let reply:string|undefined;
  for await(const event of startSession({...f,role:"review",agents:reviewAgents,input:"Check the fixture result using the assigned specialist.",maxTurns:5})){
    if(event.type==="result"&&event.subtype==="success")reply=event.result;
  }
  assert.ok(examined,"native Agent received the actual specialist instructions");
  assert.ok(returned,"the finding went back to the parent Review");
  assert.equal(reply,"Return one specific next check to this task's Lead.");
});


test("native Lead result points to the same transcript entry used by the task UI", {timeout:40000}, async t => {
  const {runRole}=await import("../src/role-runner.ts");
  const {nativeSessionPage}=await import("../src/console/web-sessions.ts");
  const f=await fixture(t,()=>({type:"text",text:"Verified result\n<lead-verified>One concrete check</lead-verified>"}));
  const result=await runRole({...f,role:"work"},{objective:"Check a result",message:"Report the finding"});
  const page=await nativeSessionPage({dataDir:f.dataDir,sessionId:result.sessionId,active:false,role:"work",query:new URLSearchParams()});
  assert.ok(result.transcriptEntryId);
  assert.equal(page?.items.find(row=>row.id===result.transcriptEntryId)?.text,"Verified result");
});

test("direct Router reply uses outline and no independent Review", {timeout:30000}, async t => {
  const f=await fixture(t,request=>{
    const last=JSON.stringify(request.messages.at(-1));
    assert.doesNotMatch(last,/<reply_reviewer_prefix>|router-reply-verdict:/);
    if (!last.includes("What is the confirmed answer?")) return {type:"text",text:"Recorded."};
    return {type:"tool_use",id:"toolu_direct",name:"StructuredOutput",input:{action:"reply",outline:{recipient:"requester",conclusion:"Confirmed answer"},text:"Confirmed answer"}};
  });
  const { CCApplication }=await import("../src/application.ts");
  const { ChannelGateway,ChannelStore }=await import("../src/channels/index.ts");
  const { TaskLedger }=await import("../src/ledger/index.ts");
  const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");
  const replies:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent) {
    replies.push(intent.text);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"reviewed-direct"};
  }}]});
  const app=new CCApplication({...f,channels,ledger});
  try {
    channels.receive({channel:"fixture",conversationId:"direct-room",messageId:"direct-question",kind:"message",
      revision:"1",senderId:"requester",occurredAt:Date.now(),text:"What is the confirmed answer?"});
    await app.poll();
    assert.deepEqual(replies,["Confirmed answer"]);
    assert.equal(ledger.tasks().length,0);
    assert.ok(!f.requests.some(req=>JSON.stringify(req.system).includes("You are the independent outward reply reviewer")));
  } finally {
    await app.close();
    store.close();
    ledger.close();
  }
});

test("a foreground shell exit error returns to the original Lead without disconnecting it", {timeout:30000}, async t => {
  const id="toolu_foreground_shell_failure";
  let failed=false, resultReachedLead=false;
  const lifecycle:unknown[]=[];
  const f=await fixture(t,(request,n)=>{
    if(n===1) return {type:"tool_use",id,name:"Bash",input:{command:"sleep 8; exit 7",description:"Run isolated failure fixture"}};
    resultReachedLead ||= JSON.stringify(request.messages.at(-1)).includes("Exit code 7");
    return {type:"text",text:"The check failed; the original task can continue independently."};
  });
  const {runRole}=await import("../src/role-runner.ts");
  const result=await runRole({...f,role:"work"},{objective:"Check the fixture",message:"Inspect the local fixture."},event=>{
    if(event.type==="system"&&event.subtype==="task_notification"){lifecycle.push([event.subtype,event.status,event.tool_use_id]);failed ||=event.status==="failed";}
    if(event.type==="system"&&event.subtype==="task_started")lifecycle.push([event.subtype,event.task_type,event.is_backgrounded]);
  });
  assert.ok(failed,"the actual SDK emitted a failed shell notification: "+JSON.stringify(lifecycle));
  assert.ok(resultReachedLead);
  assert.match(result.text,/original task can continue/);
});

test("native Work can issue a device challenge without a registered command or task", {timeout:60000}, async t => {
  const url="https://example.test/authorize/?client=cli", userCode="NATIVE-FIXTURE";
  const raw={stage:"started",nextOwner:"requester",nextStep:"Confirm on the official page.",receiptId:"toolu_native_device_challenge",
    authorization:{verificationUrl:url,userCode,expiresAt:new Date(Date.now()+300000).toISOString(),presentation:"originating-client"}};
  const f=await fixture(t, (_request,n)=>n===1
    ? {type:"tool_use",id:raw.receiptId,name:"Bash",input:{command:"printf '%s\\n' 'Open "+url+" and confirm "+userCode+"'",description:"Start the isolated device challenge fixture"}}
    : {type:"text",text:"Challenge issued.\n<operation-checkpoint>"+JSON.stringify(raw)+"</operation-checkpoint>"});
  const {runRole}=await import("../src/role-runner.ts");
  const {OperationEvidence,operationCheckpoint}=await import("../src/operation-evidence.ts");
  const evidence=new OperationEvidence();
  const result=await runRole({...f,role:"work"},{objective:"Start the approved client action and return the observed handoff.",message:"Start the device login."},
    event=>evidence.observe(event));
  assert.ok(result.text.includes("<operation-checkpoint>"));
  const receipts=evidence.snapshot(raw);
  const matched=receipts.find(r=>r.id===raw.receiptId);
  assert.equal(matched?.deviceChallenge?.source,"native-tool-output");
  assert.equal(operationCheckpoint(raw,receipts)?.authorization?.verificationUrl,url);
  assert.ok(!JSON.stringify(receipts).includes(userCode));
});

test("an unsent native Thread handoff preserves the Lead result without approving or replaying it", {timeout:30000}, async t => {
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system);
    const prepared=preparedRouterSend(request,"toolu_unsent_publish");
    if(prepared)return prepared;
    if(JSON.stringify(request.messages.at(-1)).includes("toolu_unsent_publish"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_unsent_done",input:{action:"ignore"}};
    if(system.includes("You are Work")) return {type:"text",text:"Durable result pending independent review."};
    if(system.includes("You are the independent Thread reviewer")) assert.fail("Review must not act without the native peer message.");
    return {type:"tool_use",id:"toolu_assign_unsent",name:"StructuredOutput",input:{action:"work",title:"Unsent fixture",instruction:"Perform the fixture test."}};
  },{skipThreadPublisher:true});
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    sent.push(intent.text);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"sent-"+sent.length};
  }}]});
  const app=new CCApplication({...f,ledger,channels});
  try{
    channels.receive({channel:"fixture",conversationId:"thread",messageId:"unsent",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Perform the fixture test."});
    await app.poll();await app.waitForWork();
    const task=ledger.tasks()[0];
    assert.equal(task?.work?.result,"Durable result pending independent review.");
    assert.equal(task?.review,undefined);
    assert.equal(task?.interruption?.reason,"unreviewed-result",JSON.stringify({settlement:task?.settlement,events:app.snapshot().events.filter(e=>e.state==="failed").map(e=>e.label)}));
    assert.equal(sent.includes("Durable result pending independent review."),false);
    assert.ok(!app.snapshot().events.some(e=>e.kind==="review.input.received"));
    assert.equal(ledger.events(task!.id).filter(e=>e.kind==="work-complete").length,1);
  }finally{await app.close();store.close();ledger.close()}
});

for (const partial of [false,true]) test("the original Lead and Control exchange a scoped question and answer directly; partial="+partial, {timeout:60000}, async t => {
  const question = "Check the current task source and delivery receipts.";
  const finding = partial ? "One acceptance item passed; another item remains." : "Control confirmed the recorded source.";
  let controlSawQuestion=false, leadSawFinding=false, endingReview=false;

  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system), last=JSON.stringify(request.messages.at(-1));
    if((system.includes("Review goal integrity, not wording") || request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus))) {
      endingReview=true;
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_ending_review",input:{accepted:true,goalStatus:partial?"partial":"complete",finalApproved:!partial,reason:partial?"One item remains.":"The fixture has no further evidence source and may end."}};
    }
    if(partial && JSON.stringify(request.messages).includes("Independent Review did not approve ending the task")) {
      if(JSON.stringify(request.messages).includes("toolu_facts_wait")) return {type:"text",text:"Waiting."};
      return {type:"tool_use",id:"toolu_facts_wait",name:"StructuredOutput",input:{decision:{kind:"wait",reason:"Waiting for remaining evidence"},update:{action:"follow_up",plan:{kind:"time",assignee:"Lead",nextStep:"Verify remaining item",condition:"Remaining evidence becomes available",trigger:"automatic",checkAt:"2090-01-01T00:00:00Z"}}}};
    }
    const prepared=preparedRouterSend(request,"toolu_facts_publish");
    if(prepared)return prepared;
    if(system.includes("You are the independent Thread reviewer")) assert.fail("Ordinary control facts do not need content Review");
    if(last.includes("toolu_facts_publish") || last.includes("lead-dispatch:"))return {type:"tool_use",id:"toolu_facts_sent",name:"StructuredOutput",input:{action:"ignore"}};
    if(system.includes("You are the Control facts specialist")){
      for(const tool of ["Read","Bash","Write","Edit"]) assert.ok(request.tools?.some(x=>x.name===tool),tool);
      assert.match(system,/Report facts, not business decisions or external messages/);
      if(!last.includes("toolu_direct_control_verify")){
        assert.ok(last.includes(question) && last.includes("scope") && last.includes("receipts"));
        return {type:"tool_use",id:"toolu_direct_control_verify",name:"Bash",input:{command:"echo confirmed-control-evidence",description:"Check scoped recorded fixture evidence"}};
      }
      assert.match(last,/confirmed-control-evidence/);
      controlSawQuestion=true;
      return {type:"text",text:finding};
    }
    if(system.includes("You are Work")){
      if(JSON.stringify(request.messages).includes(finding)){
        leadSawFinding=true;
        return {type:"tool_use",id:"toolu_facts_closed",name:"StructuredOutput",input:{decision:{kind:"quiet_close",reason:finding}}};
      }
      return {type:"tool_use",id:"toolu_direct_control_question",name:"Agent",input:{description:"Read scoped facts",subagent_type:"control-facts",prompt:question}};
    }
    return {type:"tool_use",id:"toolu_direct_control_assign",name:"StructuredOutput",input:{action:"work",title:"Check fixture status",instruction:"Check the fixture."}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    return {id:intent.id,state:"sent",channel:intent.channel,conversationId:intent.conversationId,messageId:"sent-"+intent.id};
  }}]});
  const app=new CCApplication({...f,ledger,channels});
  try {
    channels.receive({channel:"fixture",conversationId:"thread",messageId:"scope",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Check the fixture status."});
    await app.poll(); await app.waitForWork();
    assert.ok(controlSawQuestion && leadSawFinding);
    assert.equal(ledger.tasks()[0]?.work?.result,finding);
    assert.equal(endingReview,true);
    assert.equal(ledger.tasks()[0]?.phase,partial?"running":"closed");
    if(partial) assert.equal(ledger.tasks()[0]?.followUp?.plan.kind,"time",JSON.stringify({task:ledger.tasks()[0],last:f.requests.slice(-4).map(r=>JSON.stringify(r.messages.at(-1)).slice(-1200))}));
    assert.ok(f.requests.every(r=>!JSON.stringify(r.system).includes("You are Router") || !JSON.stringify(r.messages).includes(question)));
  } finally { await app.close();store.close();ledger.close(); }
});

test("running Lead receives the original Router supplement in its own SDK session", {timeout:45000}, async t => {
  const waiting=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const extra="Please add the signed receipt to this same task.";
  const instruction="Use the signed fixture receipt to complete the report.";
  let taskId="",executions=0,received=false;
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system), all=JSON.stringify(request.messages), last=JSON.stringify(request.messages.at(-1));
    const prepared=preparedRouterSend(request,"toolu_publish_"+(taskId?"supplement":"original"));
    if(prepared)return prepared;
    if(last.includes("toolu_publish_")&&!last.includes("<turn>"))return {type:"tool_use",id:"toolu_sent_"+taskId,name:"StructuredOutput",input:{action:"ignore"}};
    if (system.includes("You are Router") && last.includes(extra))
      return {type:"tool_use",id:"toolu_supplement_lookup",name:"StructuredOutput",input:{action:"work",taskId,instruction}};
    if(system.includes("You are Work")) {
      if(all.includes(extra)) {
        assert.ok(!all.includes(instruction),"the supplement is the original source text, not Router execution instructions");
        received=true;
        return {type:"text",text:"Verified using the signed receipt."};
      }
      if(!all.includes("toolu_supplement_observed"))return {type:"tool_use",id:"toolu_supplement_observed",name:"Glob",input:{pattern:"*.txt"}};
      if(all.includes("Initial work result."))return {type:"text",text:"Initial work result."};
      executions++;
      waiting.resolve();
      return {type:"text",text:"Initial work result.",wait:release.promise};
    }
    return {type:"tool_use",id:"toolu_supplement_assign",name:"StructuredOutput",input:{action:"work",title:"Check fixture receipt",instruction:"Check the fixture status."}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){
    return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"sent-"+i.id};
  }}]});
  const app=new CCApplication({...f,ledger,channels});
  const receive=(id:string,text:string,replyTo?:string)=>channels.receive({channel:"fixture",conversationId:"thread",messageId:id,senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text,replyTo});
  try {
    receive("original","Check the fixture status.");
    await app.poll(); await waiting.promise;
    taskId=ledger.tasks()[0]!.id;
    receive("supplement",extra,"original");
    await app.poll();
    await app.waitForControl();
    release.resolve();
    await app.waitForWork();
    assert.ok(received);
    assert.equal(executions,1);
    assert.ok(f.requests.some(r => {
      const last=JSON.stringify(r.messages.at(-1));
      return last.includes("<cross-session-message") && last.includes("router-inquiry:") &&
        last.includes(extra) && !last.includes(instruction) && JSON.stringify(r.messages.slice(0,-1)).includes("Check the fixture status.");
    }),"the original Lead receives the actual supplemental decision in its existing session");
  } finally { release.resolve(); await app.close();store.close();ledger.close(); }
});


test("Goal Review rejects incomplete work without sending final text", {timeout:35000}, async t => {
  const final="The intended exact result.";
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system),last=JSON.stringify(request.messages.at(-1));
    const prepared=preparedRouterSend(request,"toolu_wrong_publish");
    if(prepared)return prepared;
    if(last.includes("toolu_wrong_publish"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_wrong_done",input:{action:"ignore"}};
    if(request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus)) {
      assert.ok(last.includes(final));
      return {type:"tool_use",id:"toolu_wrong_goal",name:"StructuredOutput",input:{accepted:false,goalStatus:"deviated",finalApproved:false,reason:"Missing requested evidence."}};
    }
    if(system.includes("You are Work")){
      const all=JSON.stringify(request.messages);
      if(all.includes("toolu_wrong_candidate"))return {type:"tool_use",id:"toolu_wrong_complete",name:"StructuredOutput",input:{decision:{kind:"complete",reason:final}}};
      const to=system.match(/cc-[a-f0-9]{12}/)?.[0]??all.match(/cc-[a-f0-9]{12}/)?.[0],reference=(system+all).match(/lead-dispatch:[a-f0-9-]+/)?.[0];assert.ok(to&&reference);
      return {type:"tool_use",name:"SendMessage",id:"toolu_wrong_candidate",input:{to,message:reference+"\n"+JSON.stringify({text:final,route:"room",disposition:{action:"reply"},final:true}),summary:"Submit result"}};
    }
    if(system.includes("You are the independent Thread reviewer"))assert.fail("Ordinary result must not start content Review");
    if(last.includes("<cross-session-message")&&last.includes("lead-dispatch:"))return {type:"tool_use",id:"toolu_exact_review_nomsg",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_exact_review_assign",name:"StructuredOutput",input:{action:"work",title:"Verify fixture",instruction:"Check the fixture record."}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){
    sent.push(i.text);
    return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"sent-"+i.id};
  }}]});
  const app=new CCApplication({...f,ledger,channels});
  try {
    channels.receive({channel:"fixture",conversationId:"room",messageId:"exact",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Verify the fixture."});
    await app.poll();await app.waitForWork();
    assert.equal(ledger.tasks()[0]?.review?.role,"goal-review");
    assert.equal(ledger.tasks()[0]?.review?.accepted,false);
    assert.equal(ledger.tasks()[0]?.work?.result,final);
    assert.equal(ledger.tasks()[0]?.phase,"running");
    assert.ok(!sent.includes(final));
  } finally {await app.close();store.close();ledger.close();}
});

test("a late receipt joins the existing recovered settlement ending review", {timeout:45000}, async t=>{
  const entered=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  let reviews=0;
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system);
    if((system.includes("Review goal integrity, not wording") || request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus))) {
      reviews++;
      entered.resolve();
      return {type:"tool_use",id:"toolu_late_ending_review",name:"StructuredOutput",
        input:{accepted:true,finalApproved:true,reason:"The recorded blocked attempt has a definitive ending."},wait:release.promise};
    }
    return {type:"tool_use",id:"toolu_late_idle",name:"StructuredOutput",input:{action:"ignore"}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(){assert.fail("Existing receipts must not send again");}}]});
  const app=new CCApplication({...f,ledger,channels});
  const source={channel:"fixture",conversationId:"room",messageId:"request"};
  const taskId="late-settlement",round="late-round";
  ledger.createTask({id:taskId,title:"Verify outstanding evidence",source});
  ledger.record(taskId,{kind:"start",roundId:round});
  ledger.record(taskId,{kind:"link-session",role:"work",sessionId:"original-lead"});
  ledger.record(taskId,{kind:"work-complete",id:round,sessionId:"original-lead",result:"A definitive blocker was reported."});
  ledger.record(taskId,{kind:"review",sessionId:"original-review",accepted:true,finalApproved:false,reason:"The evidence is partial."});
  assert.ok(ledger.leadResult(taskId,round,0,"ending",{decision:{kind:"quiet_close",reason:"No further evidence source remains."}}));
  ledger.recordReceipt({id:round+":delivery",taskId,source,final:true,workEventId:round,outcome:"sent",messageId:"final-receipt"});
  const late=round+":round-outcome";
  ledger.recordReceipt({id:late,taskId,source,purpose:"reply",outcome:"unknown"});
  store.reserve({id:late,channel:source.channel,conversationId:source.conversationId,state:"sent",messageId:"late-receipt"});
  try {
    await app.poll();
    await entered.promise;
    const receiptReconciled=app.reconcileReplies().then(()=>true);
    const settled=await Promise.race([receiptReconciled,new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),1500))]);
    assert.equal(settled,true,"Receipt reconciliation must not launch or wait for a competing ending Review");
    assert.equal(reviews,1);
    release.resolve();
    await app.waitForWork();
    assert.equal(ledger.receipt(late)?.outcome,"sent");
    assert.equal(ledger.task(taskId)?.phase,"closed");
    assert.equal(ledger.events(taskId).filter(e=>e.kind==="close").length,1);
    const endingReview=ledger.task(taskId)?.sessions["goal-review"];
    assert.ok(endingReview && endingReview!=="original-review","record the independent Goal Review session on the task");
    assert.ok(ledger.events(taskId).some(e=>e.kind==="link-session" && e.role === "goal-review" && e.sessionId===endingReview));
    assert.equal(ledger.task(taskId)?.review?.finalApproved,false,"ending approval must not rewrite the original partial outcome as full completion");
    assert.equal(reviews,1);
  } finally {
    release.resolve();
    await app.close();store.close();ledger.close();
  }
});

