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
test("actual SDK Thread Think contributes to Lead reasoning and direct confirmed delivery", { timeout:60000 }, async t=>{
  const original="Add a form field for the requested information.";
  const finding="The information belongs to a canonical record; duplicating it would affect the export that reads the existing source.";
  const final="The implementation uses the canonical source.";
  let leadWorked=false, thinkRead=false, leadUsedFinding=false;
  let independentReady!:()=>void;
  const independent=new Promise<void>(resolve=>{independentReady=resolve;});
  t.signal.addEventListener("abort",()=>independentReady(),{once:true});
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system),current=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    const publication=preparedRouterSend(request,"toolu_think_route");if(publication)return publication;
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
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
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
        return {type:"tool_use",id:"toolu_think_delivery",name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:final,route:"fixture-room",disposition:{action:"reply"},final:true})}};
      }
      if(!all.includes("toolu_think_followup_step"))return {type:"tool_use",id:"toolu_think_followup_step",name:"Bash",input:{command:'node -e "setTimeout(()=>console.log(24680),1500)"',description:"Continue separate fixture work"}};
      assert.fail("Lead did not receive the native Think finding");
    }
    if(system.includes("You are the independent Thread reviewer")||system.includes("You are Goal Review")) assert.fail("Ordinary result must not start a content reviewer");
    if(current.includes("lead-dispatch:"))return {type:"tool_use",id:"toolu_think_remember",name:"StructuredOutput",input:{action:"ignore"}};
    if(current.includes("toolu_think_route"))return {type:"tool_use",id:"toolu_think_route_end",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_think_route_plan",name:"StructuredOutput",input:{action:"lead",title:"Form requirement",operationGoal:"verified",outline:{conclusion:"好，我先看下。"},text:"好，我先看下。",instruction:original}};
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
    assert.equal(task.settlement?.decision?.kind,"complete");
    assert.equal(ledger.receipt(task.delivery!.receiptId)?.final,true,"reuse the confirmed native receipt");
    assert.ok(task.sessions.think&&task.sessions.lead);
    assert.ok(!task.sessions.review&&!task.sessions["goal-review"]);
    assert.notEqual(task.sessions.think,task.sessions.lead);
    assert.equal(delivered.filter(x=>x===final).length,1);
    assert.ok(!delivered.some(x=>x===finding));
  }finally{independentReady();await app.close();ledger.close();store.close();}
});

test("actual SDK roles and durable ledger deliver a channel work result end to end", { timeout: 90000 }, async t => {
  const reviewedReply = "Verified fixture: processing finished.", progress = "Checking the fixture now.";
  let sentDuringExecution = false;
  const progressSent=Promise.withResolvers<void>(), continueLead=Promise.withResolvers<void>();
  t.signal.addEventListener("abort",()=>{progressSent.resolve();continueLead.resolve();},{once:true});
  const f = await fixture(t, request => {
    const publication=preparedRouterSend(request,"toolu_route_001");
    if(publication)return publication;
    const system = JSON.stringify(request.system);
    const current = JSON.stringify(request.messages.at(-1));
    const all=JSON.stringify(request.messages);
    if (system.includes("You are the independent Thread reviewer") || system.includes("You are Goal Review"))
      assert.fail("No implicit review or delivery relay for an ordinary Lead result");
    if (request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")) {
      const send=(id:string,text:string,final:boolean)=>({type:"tool_use",id,name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text,route:"fixture-room",replyTo:"fixture-original",disposition:{action:"reply"},final})}});
      if(!all.includes("toolu_work_progress")) return send("toolu_work_progress",progress,false);
      if(!all.includes("toolu_work_intent_001")) {
        assert.match(current,/native-reply-1/);sentDuringExecution=true;progressSent.resolve();
        return {...send("toolu_work_intent_001",reviewedReply,true),wait:continueLead.promise};
      }
      assert.match(all,/native-result/);
      return {type:"tool_use",id:"toolu_work_settlement",name:"StructuredOutput",input:{decision:{kind:"complete",reason:"The fixture result has been delivered."}}};
    }
    if(current.includes("toolu_route_001"))return {type:"tool_use",id:"toolu_route_end",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_route_plan",name:"StructuredOutput",input:{action:"lead",title:"Fixture",instruction:"Verify the fixture"}};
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
    await Promise.race([progressSent.promise,pending.then(()=>assert.fail("Lead ended before the progress send receipt"))]);
    await app.reconcileDeliveries();
    assert.deepEqual(delivered,[progress],"ordinary reply confirmed before final send");
    assert.equal(ledger.tasks()[0]?.phase,"running");
    continueLead.resolve();
    await pending;
    const [task] = ledger.tasks();
    assert.deepEqual(delivered, [progress,reviewedReply], JSON.stringify({interruption:task?.interruption,recent:(app.snapshot().events??[]).slice(-14).map(e=>[e.kind,e.role,e.code,e.state])}));
    assert.equal(task!.phase, "delivered");
    assert.equal(task!.settlement?.decision?.kind,"complete");
    assert.ok(task!.sessions.router && task!.sessions.lead);
    assert.ok(!task!.sessions.review && !task!.sessions["goal-review"], "ordinary completion needs no implicit review");
    assert.ok(ledger.finalReceiptsForWork(task!.work!.eventId).some(receipt => receipt.messageId === "native-result"));
    assert.ok(!ledger.events(task!.id).some(e=>e.kind==="interrupted"),"Direct confirmed delivery should not interrupt the task");
    assert.equal(sentDuringExecution,true,"The active Lead invoked ChannelGateway");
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
    assert.ok(deliveryTrace.stages.some(event => event.kind === "channel.delivery" && event.role === "lead"));
    assert.ok(!observed.some(event=>event.kind==="router.delivery.received" || event.kind==="router.intent.queued"));
    assert.equal(observed.filter(event=>event.kind==="router.ready").length,1);
    assert.ok(observed.filter(event=>event.kind!=="router.opening" && event.kind!=="router.ready")
      .every(event => event.traceId === deliveredStage.traceId));
    const starts = observed.filter(event => event.kind === "model.response");
    assert.ok(starts.filter(event => event.role === "router").length >= 1);
    assert.ok(starts.some(event => event.role === "lead"));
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
    continueLead.resolve();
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
    if(system.includes("You are the independent Thread reviewer")||system.includes("You are the independent authorization operation reviewer")||system.includes("You are Goal Review"))assert.fail("Ordinary requests must not invoke Review");
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")) {
      const send=(id:string,packet:object)=>({type:"tool_use",name:"mcp__channel_gateway__send",id,input:{packet:JSON.stringify(packet)}});
      const n=asks.findIndex((_,i)=>!all.includes("toolu_two_ask_"+i));
      if(n>=0)return send("toolu_two_ask_"+n,{text:asks[n],route:"assist",final:false,disposition:{action:"assist",assistance:{text:asks[n],nextStep:"Verify data source "+n,checkAt:"2090-01-01T00:00:00Z"}}});
      if(!all.includes("toolu_two_final")) {
        assert.match(all,/sent-1/);assert.match(all,/sent-2/);
        return send("toolu_two_final",{text:final,route:"business-room",replyTo:"business-request",disposition:{action:"reply"},final:true});
      }
      assert.match(all,/sent-3/);
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_two_complete",input:{decision:{kind:"complete",reason:final}}};
    }
    if(last.includes("<message>Ledger notice</message>"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_two_settle",input:{decision:{kind:"complete",reason:final}}};
    if(last.includes("toolu_two_assign")||last.includes("lead-dispatch:"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_two_idle",input:{action:"ignore"}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_two_route",input:{action:"lead",title:"Support requests",instruction:goal}};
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
    assert.equal(task.settlement?.decision?.kind,"complete");
    assert.ok(!task.sessions["goal-review"]);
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
  let taskId="";
  const progress="Initial result preserved", final="Full verified result";
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system), last=JSON.stringify(request.messages.at(-1));
    const history=JSON.stringify(request.messages.slice(0,-1)),all=history+last;
    const round=taskId?"second":"first";
    const publication=preparedRouterSend(request,"toolu_busy_publish_"+round);if(publication)return publication;
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      const send=(id:string,text:string,final:boolean)=>({type:"tool_use",id,name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text,route:"work-room",replyTo:"original",disposition:{action:"reply"},final})}});
      assert.match(all,/Complete the original task/);
      assert.doesNotMatch(last,/Unlinked unrelated text/);
      if(!taskId){
        if(!all.includes("toolu_busy_progress"))return send("toolu_busy_progress",progress,false);
        assert.match(all,/delivery-1/);
        return {type:"tool_use",name:"StructuredOutput",id:"toolu_busy_wait",input:{decision:{kind:"wait",reason:"Await the original evidence time window from the requester"},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",condition:"Requester supplies the evidence window",assignee:"requester",nextStep:"Resume the original check",checkAt:"2090-01-01T00:00:00Z"}}}};
      }
      assert.match(all,/Initial result preserved/);assert.match(all,/Keep the original evidence time window/);
      if(!all.includes("toolu_busy_final")) {enteredOriginalWork.resolve();return {...send("toolu_busy_final",final,true),wait:releaseWork.promise};}
      assert.match(last,/delivery-2/);leadSent.resolve();
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_busy_complete",input:{decision:{kind:"complete",reason:final}}};
    }
    if(system.includes("You are the independent Thread reviewer")||system.includes("You are Goal Review"))assert.fail("No automatic Review");
    if(last.includes("Unrelated ordinary question")){
      ordinaryInModel.resolve();
      return {type:"tool_use",id:"toolu_unrelated_ordinary",name:"StructuredOutput",input:{action:"reply",outline:{conclusion:"Unrelated answer"},text:"Unrelated answer"},wait:releaseOrdinary.promise};
    }
    if(last.includes("toolu_busy_publish_"))return {type:"tool_use",id:"toolu_busy_done_"+round,name:"StructuredOutput",input:{action:"ignore"}};
    if(taskId)return {type:"tool_use",id:"toolu_assign_"+round,name:"StructuredOutput",input:{action:"lead",taskId,instruction:"Keep the original evidence time window."}};
    return {type:"tool_use",id:"toolu_assign_"+round,name:"StructuredOutput",input:{action:"lead",title:"Original task",instruction:"Verify independently"}};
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
    const initialId=ledger.tasks()[0]?.sessions.lead;
    assert.ok(initialId);assert.ok(ledger.tasks()[0]?.followUp);assert.equal(ledger.tasks()[0]?.interruption,undefined);
    taskId=ledger.tasks()[0]!.id;
    add("work-room","irrelevant-peer","Unlinked unrelated text.");
    store.acknowledge(store.nextBatch(1).map(entry=>entry.sequence));
    add("work-room","linked-update","Keep the original evidence time window.");
    assert.equal(await app.poll(),1);
    await Promise.race([enteredOriginalWork.promise,app.waitForWork().then(()=>assert.fail("Lead ended before processing the new evidence"))]);
    add("other-room","ordinary","Unrelated ordinary question");
    ordinary=app.poll();
    await ordinaryInModel.promise;
    releaseWork.resolve();
    await leadSent.promise; // ChannelGateway confirmed delivery while Router was still busy.
    assert.equal(ledger.tasks()[0]?.interruption,undefined,"a queued peer handoff is not a failed delivery");
    releaseOrdinary.resolve();
    assert.equal(await ordinary,1);
    await app.waitForWork();
    const task=ledger.tasks()[0]!;
    assert.equal(task.id,taskId);assert.equal(task.sessions.lead,initialId);assert.equal(task.phase,"delivered");
    assert.ok(!task.sessions["goal-review"]);assert.equal(task.settlement?.decision?.kind,"complete");
    assert.deepEqual(sent.filter(item=>item.room==="work-room"),[{room:"work-room",original:"original",text:progress},{room:"work-room",original:"original",text:final}]);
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
  const result=await runRole({...f,role:"lead"},{objective:"Check a result",message:"Report the finding"});
  const page=await nativeSessionPage({dataDir:f.dataDir,sessionId:result.sessionId,active:false,role:"lead",query:new URLSearchParams()});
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

for (const retry of [false,true]) test("a saved Lead result is recovered without redoing work, failed first recovery="+retry, {timeout:60000}, async t => {
  const final="Durable result 42";
  let calculations=0, recovered=false, attempts=0;
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system),all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
    const prepared=preparedRouterSend(request,"toolu_unsent_publish");if(prepared)return prepared;
    if(last.includes("toolu_unsent_publish"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_unsent_done",input:{action:"ignore"}};
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")) {
      if(last.includes("Recorded prior Lead decision") || last.includes("already prepared final result") || all.includes("toolu_unsent_final")) {
        if(!all.includes("toolu_unsent_final")) {
          assert.match(all,/Durable result 42/);assert.match(all,/toolu_unsent_calculate/);recovered=true;
          return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_unsent_final",input:{packet:JSON.stringify({text:final,route:"thread",replyTo:"unsent",disposition:{action:"reply"},final:true})}};
        }
        if(retry && attempts===1) {
          if(last.includes("Recorded prior Lead decision")) {
            assert.match(all,/"(?:state|outcome)"\s*:\s*"failed"|failed/);
            return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_unsent_retry",input:{packet:JSON.stringify({text:final,route:"thread",replyTo:"unsent",disposition:{action:"reply"},final:true})}};
          }
          assert.match(all,/"(?:state|outcome)"\s*:\s*"failed"|failed/);
          return {type:"tool_use",name:"StructuredOutput",id:"toolu_unsent_still_unconfirmed",input:{decision:{kind:"complete",reason:final}}};
        }
        assert.match(last,/receipt-42/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_unsent_completed",input:{decision:{kind:"complete",reason:final}}};
      }
      if(!all.includes("toolu_unsent_calculate")) {calculations++;return {type:"tool_use",name:"Bash",id:"toolu_unsent_calculate",input:{command:"echo 42",description:"Calculate once"}};}
      assert.match(last,/42/);
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_unsent_premature",input:{decision:{kind:"complete",reason:final}}};
    }
    if(system.includes("You are the independent Thread reviewer")||system.includes("You are Goal Review"))assert.fail("No automatic Review");
    return {type:"tool_use",id:"toolu_assign_unsent",name:"StructuredOutput",input:{action:"lead",title:"Unsent fixture",instruction:"Calculate and send the result.",resultDelivery:"text"}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){sent.push(intent.text);attempts++;if(retry&&attempts===1)return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"failed"};return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"receipt-42"};}}]});
  const app=new CCApplication({...f,ledger,channels});
  try{
    channels.receive({channel:"fixture",conversationId:"thread",messageId:"unsent",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Calculate the fixture and send me the result."});
    await app.poll();await app.waitForWork();
    const original=ledger.tasks()[0];assert.ok(original?.sessions.lead);
    assert.equal(original?.work?.result,final);assert.equal(calculations,1);
    if(retry){
      assert.equal(original?.phase,"running","a failed send is not a confirmed delivery");
      await app.patrol();await app.waitForWork();
    } else assert.equal(original?.phase,"delivered","the original turn recovers the explicitly requested final send before stopping");
    const task=ledger.task(original!.id)!;
    assert.equal(task.phase,"delivered",JSON.stringify({task,sent,events:app.snapshot().events.filter(e=>e.state==="failed").map(e=>[e.kind,e.code]),requests:f.requests.slice(-3).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,2500))}));
    assert.ok(recovered);assert.equal(task.sessions.lead,original?.sessions.lead);assert.equal(task.settlement?.decision?.kind,"complete");assert.equal(calculations,1);
    assert.deepEqual(sent,retry?[final,final]:[final]);assert.equal(ledger.events(task.id).filter(e=>e.kind==="work-complete").length,1);assert.ok(!task.review);
  }finally{await app.close();store.close();ledger.close();}
});


for (const partial of [false,true]) test("the original Lead and Control exchange a scoped question and answer directly; partial="+partial, {timeout:60000}, async t => {
  const question = "Check the current task source and delivery receipts.";
  const finding = partial ? "One acceptance item passed; the external evidence is missing." : "Control confirmed the recorded source.";
  let controlSawQuestion=false, leadSawFinding=false;
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system), last=JSON.stringify(request.messages.at(-1)), all=JSON.stringify(request.messages);
    const prepared=preparedRouterSend(request,"toolu_facts_publish");if(prepared)return prepared;
    if(last.includes("toolu_facts_publish"))return {type:"tool_use",id:"toolu_facts_sent",name:"StructuredOutput",input:{action:"ignore"}};
    if(system.includes("independent team member")){
      for(const tool of ["Read","Bash","Write","Edit"]) assert.ok(request.tools?.some(x=>x.name===tool),tool);
      assert.ok(!request.tools?.some(x=>x.name==="mcp__channel_gateway__send"));
      assert.match(all,/Check the current task source and delivery receipts/);
      const to=system.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);
      if(all.includes("toolu_control_result"))return {type:"text",text:"Facts returned"};
      if(!all.includes("toolu_direct_control_verify"))return {type:"tool_use",id:"toolu_direct_control_verify",name:"Bash",input:{command:"echo confirmed-control-evidence",description:"Check scoped recorded fixture evidence"}};
      assert.match(all,/confirmed-control-evidence/);controlSawQuestion=true;
      return {type:"tool_use",id:"toolu_control_result",name:"SendMessage",input:{to,message:finding,summary:"Return scoped facts"}};
    }
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")) {
      if(!all.includes("toolu_direct_control_question")) {
        const prefix=system.match(/cc-member-[a-f0-9-]+-/)![0];return {type:"tool_use",id:"toolu_direct_control_question",name:"SendMessage",input:{to:prefix+"control-facts",message:question+" Read-only scope; report facts, not a business decision.",summary:"Read scoped facts"}};
      }
      if(!all.includes(finding))return {type:"text",text:"Continue the original task while the member checks"};
      leadSawFinding=true;
      return {type:"tool_use",id:"toolu_facts_closed",name:"StructuredOutput",input:partial?{decision:{kind:"wait",reason:finding},update:{action:"follow_up",plan:{kind:"time",assignee:"external evidence provider",nextStep:"Verify remaining item",condition:"External evidence becomes available",trigger:"automatic",checkAt:"2090-01-01T00:00:00Z"}}}:{decision:{kind:"complete",reason:finding}}};
    }
    if(system.includes("You are Goal Review")||system.includes("You are the independent Thread reviewer"))assert.fail("No automatic review lifecycle");
    return {type:"tool_use",id:"toolu_direct_control_assign",name:"StructuredOutput",input:{action:"lead",title:"Check fixture status",instruction:"Check the fixture internally."}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(){assert.fail("Internal scoped facts do not need an outward message");}}]});
  const app=new CCApplication({...f,ledger,channels});
  try {
    channels.receive({channel:"fixture",conversationId:"thread",messageId:"scope",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Check the fixture status internally."});
    await app.poll(); await app.waitForWork();
    assert.ok(controlSawQuestion && leadSawFinding);
    const [task]=ledger.tasks();assert.equal(task?.work?.result,finding);
    assert.equal(task?.phase,partial?"running":"closed");assert.equal(task?.settlement?.decision?.kind,partial?"wait":"complete");
    if(partial) assert.equal(task?.followUp?.plan.assignee,"external evidence provider");
    assert.equal(task?.interruption,undefined);assert.ok(!task?.sessions["goal-review"]);
    assert.ok(f.requests.every(r=>!JSON.stringify(r.system).includes("You are Router") || !JSON.stringify(r.messages).includes(question)));
  } finally { await app.close();store.close();ledger.close(); }
});


test("running Lead receives the original Router supplement in its own SDK session", {timeout:45000}, async t => {
  const {existsSync}=await import("node:fs");
  const {setTimeout:sleep}=await import("node:timers/promises");
  const extra="Please add the signed receipt to this same task.";
  const instruction="Use the signed fixture receipt to complete the report.";
  let taskId="",startedPath="",executions=0,received=false;
  const f=await fixture(t,(request,i)=>{
    const system=JSON.stringify(request.system), all=JSON.stringify(request.messages), last=JSON.stringify(request.messages.at(-1));
    const prepared=preparedRouterSend(request,"toolu_publish_"+i);if(prepared)return prepared;
    if((last.includes("toolu_publish_")||last.includes("toolu_supplement_native_"))&&!last.includes("<turn>"))return {type:"tool_use",id:"toolu_sent_"+i,name:"StructuredOutput",input:{action:"ignore"}};
    if(last.includes("Structured output provided successfully")&&!last.includes("<turn>"))return {type:"text",text:"Recorded."};
    if (system.includes("You are Router") && last.includes(extra)) {
      const raw=request.messages.slice().reverse().map(m=>typeof m.content==="string"?m.content:Array.isArray(m.content)?m.content.map((block:{text?:string})=>block.text??"").join("\n"):"").find(text=>text.includes("Available native routes:"))??"";
      const inline=raw.match(/Available native routes: (\[[^\n<]+\])/u);assert.ok(inline);
      const target=JSON.parse(inline[1]!).find((r:{taskId:string})=>r.taskId===taskId);assert.ok(target);
      return {type:"tool_use",id:"toolu_supplement_native_"+i,name:"SendMessage",input:{to:target.to,message:target.firstLine+"\n"+JSON.stringify({action:"work",taskId,instruction}),summary:"Steer the original Lead"}};
    }
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      if(!all.includes("toolu_supplement_held")){
        executions++;
        const script="require('node:fs').writeFileSync("+JSON.stringify(startedPath)+",'started');setTimeout(()=>{},18000)";
        return {type:"tool_use",id:"toolu_supplement_held",name:"Bash",input:{command:"node -e "+JSON.stringify(script),description:"Hold original execution while Router steers it",timeout:25000}};
      }
      received=all.includes(extra);
      return {type:"tool_use",id:"toolu_supplement_finished",name:"StructuredOutput",input:{decision:{kind:"close",reason:received?"Verified using the signed receipt.":"Fixture ended without the update."}}};
    }
    return {type:"tool_use",id:"toolu_supplement_assign",name:"StructuredOutput",input:{action:"lead",title:"Check fixture receipt",instruction:"Check the fixture status."}};
  });
  startedPath=join(f.dataDir,"original-supplement-started");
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
    await app.startRouter();receive("original","Check the fixture status.");await app.poll();
    for(let i=0;i<200&&!existsSync(startedPath);i++)await sleep(25);assert.ok(existsSync(startedPath));
    taskId=ledger.tasks()[0]!.id;const lead=ledger.task(taskId)?.sessions.lead;assert.ok(lead);
    receive("supplement",extra,"original");await app.poll();await app.waitForWork();await app.poll();
    assert.equal(ledger.task(taskId)?.sessions.lead,lead);assert.equal(ledger.task(taskId)?.sources.filter(x=>x.messageId==="supplement").length,1,JSON.stringify({task:ledger.task(taskId),events:app.snapshot().events.filter(e=>e.state==="failed"||e.kind.includes("supplement")||e.kind.includes("handoff")).map(e=>[e.kind,e.role,e.code,e.label]),router:f.requests.filter(r=>JSON.stringify(r.system).includes("You are Router")).slice(-4).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,1500))}));
    assert.ok(received);
    assert.equal(executions,1);
    const task=ledger.task(taskId)!;assert.equal(task.phase,"closed",JSON.stringify({task,events:app.snapshot().events.filter(e=>e.state==="failed").map(e=>[e.kind,e.role,e.code]),req:f.requests.slice(-6).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,650))}));assert.equal(task.settlement?.decision?.kind,"close");assert.equal(task.interruption,undefined);assert.equal(ledger.events(taskId).filter(e=>e.kind==="start").length,1);
    assert.ok(f.requests.some(r => {
      const last=JSON.stringify(r.messages.at(-1));
      return last.includes("<cross-session-message") && last.includes("router-inquiry:") &&
        last.includes(extra) && JSON.stringify(r.messages.slice(0,-1)).includes("Check the fixture status.");
    }),"the original Lead receives the actual supplemental decision in its existing session");
  } finally { await app.close();store.close();ledger.close(); }
});


test("negative native Goal Review finding makes Lead continue instead of sending incomplete work", {timeout:60000}, async t => {
  const incomplete="The intended exact result, not yet verified.", missing="Missing requested evidence.", final="Verified fixture: original evidence confirms the result.";
  let reviewed=false, corrected=false;
  const evidence=Promise.withResolvers<void>(), allowCorrection=Promise.withResolvers<void>();
  t.signal.addEventListener("abort",()=>{evidence.resolve();allowCorrection.resolve();},{once:true});
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system),last=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    const prepared=preparedRouterSend(request,"toolu_wrong_publish");if(prepared)return prepared;
    if(last.includes("toolu_wrong_publish"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_wrong_done",input:{action:"ignore"}};
    if(system.includes("independent team member")) {
      assert.match(all,/Goal Review/);assert.match(all,/not yet verified/);
      assert.ok(!request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send"));
      if(all.includes("toolu_wrong_finding"))return {type:"text",text:"Finding returned"};
      const to=system.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);
      reviewed=true;
      return {type:"tool_use",name:"SendMessage",id:"toolu_wrong_finding",input:{to,message:missing,summary:"Return evidence gap"}};
    }
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")) {
      if(!all.includes("toolu_wrong_ask")) {
        const prefix=system.match(/cc-member-[a-f0-9-]+-/)![0];
        return {type:"tool_use",name:"SendMessage",id:"toolu_wrong_ask",input:{to:prefix+"goal-review",message:"Goal Review: verify the effective goal and this draft. "+incomplete,summary:"Review goal evidence"}};
      }
      if(!all.includes(missing))return {type:"text",text:"Continue checking; await internal evidence in this turn"};
      if(!all.includes("toolu_wrong_evidence")) {evidence.resolve();return {type:"tool_use",name:"Read",id:"toolu_wrong_evidence",input:{file_path:join(f.workspace,"goal-evidence.txt")},wait:allowCorrection.promise};}
      if(!all.includes("toolu_wrong_final")) {assert.match(all,/original evidence confirms the result/);corrected=true;return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_wrong_final",input:{packet:JSON.stringify({text:final,route:"room",disposition:{action:"reply"},final:true})}};}
      assert.match(all,/actual-final/);
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_wrong_complete",input:{decision:{kind:"complete",reason:final}}};
    }
    if(system.includes("You are Goal Review")||system.includes("You are the independent Thread reviewer"))assert.fail("No automatic review lifecycle");
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_exact_review_assign",input:{action:"lead",title:"Verify fixture",instruction:"Check the fixture record."}};
  });
  await writeFile(join(f.workspace,"goal-evidence.txt"),"The original evidence confirms the result.");
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){
    sent.push(i.text);return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"actual-final"};
  }}]});
  const app=new CCApplication({...f,ledger,channels});
  let running:Promise<void>|undefined;
  try {
    channels.receive({channel:"fixture",conversationId:"room",messageId:"exact",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Verify the fixture."});
    await app.poll();running=app.waitForWork();
    await Promise.race([evidence.promise,running.then(()=>assert.fail("Lead ended without correcting the evidence"))]);
    assert.ok(reviewed);assert.equal(ledger.tasks()[0]?.phase,"running");assert.deepEqual(sent,[]);assert.equal(ledger.tasks()[0]?.followUp,undefined);
    allowCorrection.resolve();await running;
    const [task]=ledger.tasks();assert.ok(corrected);assert.equal(task?.phase,"delivered",JSON.stringify({task,sent,errors:app.snapshot().events.filter(e=>e.state==="failed").map(e=>[e.kind,e.role,e.code])}));assert.equal(task?.settlement?.decision?.kind,"complete");assert.equal(task?.work?.result,final);
    assert.deepEqual(sent,[final]);assert.equal(ledger.events(task!.id).filter(e=>e.kind==="start").length,1);assert.equal(task?.interruption,undefined);
    assert.ok(!task?.sessions.review&&!task?.sessions["goal-review"],"The native finding is not a mandatory ledger Review event");
  } finally {allowCorrection.resolve();await running?.catch(()=>{});await app.close();store.close();ledger.close();}
});

test("a late receipt reconciles an already closed Lead decision without a new turn", {timeout:45000}, async t=>{
  let modelTurns=0;
  const f=await fixture(t,request=>{
    modelTurns++;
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
  ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:"original-lead"});
  ledger.record(taskId,{kind:"work-complete",id:round,sessionId:"original-lead",result:"A definitive blocker was reported."});
  ledger.record(taskId,{kind:"review",sessionId:"original-review",accepted:true,finalApproved:false,reason:"The evidence is partial."});
  assert.ok(ledger.leadResult(taskId,round,0,"ending",{decision:{kind:"close",reason:"No further evidence source remains."}}));
  ledger.recordReceipt({id:round+":delivery",taskId,source,final:true,workEventId:round,outcome:"sent",messageId:"final-receipt"});
  const late=round+":round-outcome";
  ledger.recordReceipt({id:late,taskId,source,purpose:"reply",outcome:"unknown"});
  store.reserve({id:late,channel:source.channel,conversationId:source.conversationId,state:"sent",messageId:"late-receipt"});
  try {
    await app.poll();await app.waitForWork();
    const before=ledger.task(taskId)!;assert.equal(before.phase,"closed",JSON.stringify(before));
    await app.reconcileReplies();await app.waitForWork();
    const after=ledger.task(taskId)!;
    assert.equal(ledger.receipt(late)?.outcome,"sent");assert.equal(after.phase,"closed");
    assert.equal(after.closure?.eventId,before.closure?.eventId);assert.equal(after.settlement?.decision?.kind,"close");
    assert.equal(ledger.events(taskId).filter(e=>e.kind==="close").length,1);
    assert.equal(ledger.events(taskId).filter(e=>e.kind==="start").length,1);
    assert.equal(after.review?.finalApproved,false,"the original partial outcome remains partial");
    assert.equal(modelTurns,0,"receipt reconciliation cannot revive the closed task or start a review");
  } finally {await app.close();store.close();ledger.close();}
});

