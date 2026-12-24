import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { nativeSessionPage } from "../src/console/web-sessions.ts";

test("native tool details preserve matching outputs across page refresh and protect credentials", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-native-detail-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const sessionId = "17b397d1-eda5-44ba-912c-e231f2fa678a";
  const dir = join(dataDir, "claude", "projects", "fixture");
  await mkdir(dir, { recursive: true });
  const file = join(dir, sessionId + ".jsonl");
  let entry = 0;
  const row = (type: "assistant" | "user", ...content: unknown[]) =>
    JSON.stringify({ sessionId, uuid: "entry-" + ++entry, type, message: { content } }) + "\n";
  const call = (id: string, name: string, input: unknown) => ({ type: "tool_use", id, name, input });
  const result = (id: string, content?: unknown, isError?: boolean) => ({ type: "tool_result", tool_use_id: id, content, is_error: isError });
  await writeFile(file, row("assistant",
    call("a", "Read", { file_path: "sample.txt" }), call("b", "StructuredOutput", { decision: "look up" }),
    call("c", "Read", { file_path: ".env" }), call("d", "Grep", { pattern: "something" }),
    call("e", "Bash", { command: "example" })));
  const params = { dataDir, sessionId, active: true, role: "router" as const, secrets: ["fixture-sensitive-value"] };
  const initial = await nativeSessionPage({ ...params, query: new URLSearchParams() });
  assert.equal(initial?.items[0]?.toolName, "Read");
  assert.match(initial?.items[0]?.text ?? "", /sample\.txt/);
  assert.ok(initial?.checkpoint);
  await appendFile(file, row("user",
    result("a", "line 1\nline 2\n"),
    result("b", [{ type: "text", text: "first" }, { type: "text", text: "second" }]),
    result("c", "unstructured-private-content"),
    result("d"),
    result("e", "failed fixture-sensitive-value", true),
    result("from-another-page", "not attributable")));
  const page = await nativeSessionPage({ ...params, query: new URLSearchParams({ checkpoint: initial!.checkpoint }) });
  assert.deepEqual(page?.items.map(x => [x.toolName, x.text, x.detailState, x.isError]), [
    ["Read", "line 1\nline 2\n", undefined, false],
    ["StructuredOutput", "first\nsecond", undefined, false],
    ["Read", "", "withheld", false],
    ["Grep", "", "not-recorded", false],
    ["Bash", "failed [已隐藏凭据]", undefined, true],
    [undefined, "", "withheld", false]
  ]);
  assert.ok(initial?.items.every(x => x.nativeTool === true));
  assert.ok(page?.items.every(x => x.nativeTool === true));
  assert.equal(page?.items[0]?.source?.sessionId, sessionId);
  assert.equal(page?.items[0]?.source?.callId, "a");
});

test("Router history labels each message from its own trusted envelope", async t => {
  const {formatTurn}=await import("../src/turn.ts");
  const {routerOriginLabel}=await import("../src/console/router-origin.ts");
  const dir=await mkdtemp(join(tmpdir(),"cc-router-origins-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const sessionId="23bbf8a1-3919-4563-b939-1e72f2fa678c";
  const work=join(dir,"claude","projects","fixture");await mkdir(work,{recursive:true});
  const group={channel:"dingtalk",conversationId:"hidden-group-key",messageId:"m1"};
  const direct={channel:"dingtalk",conversationId:"hidden-direct-key",messageId:"m2"};
  const web={channel:"web",conversationId:"primary",messageId:"23bbf8a1-3919-4563-b939-1e72f2fa678c"};
  const due=(kind:string)=>JSON.stringify({id:"due-1",dueAt:"2026-12-14T03:00:00Z",kind,prefix:"system",taskId:"task",scheduleId:"check"});
  const human=(msg:string,source:typeof group)=>({objective:"Understand and process this channel message.",message:msg,
    evidence:["Original channel request: "+JSON.stringify({source})]});
  const cases=[
    {event:"channel-batch" as const,objective:"Process this numbered batch of messages from one conversation.",message:JSON.stringify([
      {position:1,text:"Group original <tag>",source:group},{position:2,text:"Group second",source:{...group,messageId:"m1-b"}}
    ])},
    human("Direct original",direct),human("Web original: "+due("interruption"),web),
    {event:"ledger-notice" as const,objective:"Act on this due item. Choose work.",message:due("schedule")},
    {event:"ledger-notice" as const,objective:"Consider this due item. Decide what remains.",message:due("interruption")},
    {event:"ledger-notice" as const,objective:"Act on this due item. Choose work.",message:due("follow-up")},
    {event:"ledger-notice" as const,objective:"Act on this due item. Choose work.",message:due("follow-up"),evidence:["Facts returned by Control"]},
    {event:"control-result" as const,objective:"Use the completed Control lookup to decide the next action for this same due item.",message:"Decide the next action from Control's recorded findings."},
    {event:"ledger-notice" as const,objective:"Act on this due item. Choose work.",message:due("follow-up").replace("due-1","due-2")},
    {objective:"Unknown source",message:"Still readable"}
  ];
  await writeFile(join(work,sessionId+".jsonl"),cases.map((action,i)=>JSON.stringify({
    type:"user",uuid:"e"+i,sessionId,message:{content:formatTurn({role:"router",...action})}
  })).join("\n")+"\n");
  const names = {
    conversation: ({conversationId}:{conversationId:string}) => conversationId===group.conversationId
      ? {kind:"chat-room" as const,name:"发布协作群"} : {kind:"chat" as const,name:"同事"},
    task: ()=>"原任务",schedule:()=>"构建检查"
  };
  const page=await nativeSessionPage({dataDir:dir,sessionId,query:new URLSearchParams(),active:false,role:"router",
    resolveOrigin:origin=>routerOriginLabel(origin,names)});
  assert.deepEqual(page?.items.map(x=>x.originLabel),[
    "钉钉群聊 · 发布协作群","钉钉群聊 · 发布协作群","钉钉私聊 · 同事","Web","定时任务 · 构建检查","账本断点提醒 · 原任务","账本跟进提醒 · 原任务","账本跟进提醒 · 原任务","来源未记录"
  ]);
  assert.equal(page?.items[0]?.text,"Group original <tag>");
  assert.equal(page?.items[3]?.requestId,web.messageId);
  assert.doesNotMatch(JSON.stringify(page),/hidden-group-key|hidden-direct-key/);
  const workPage=await nativeSessionPage({dataDir:dir,sessionId,query:new URLSearchParams(),active:false,role:"work",
    resolveOrigin:origin=>routerOriginLabel(origin,names)});
  assert.ok(workPage?.items.every(x=>x.originLabel===undefined));
});

test("Work history distinguishes two assignments carrying the same original message", async t => {
  const {formatTurn}=await import("../src/turn.ts");
  const dataDir=await mkdtemp(join(tmpdir(),"cc-work-instructions-"));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const sessionId="23bbf8a1-3919-4563-b939-1e72f2fa678c";
  const dir=join(dataDir,"claude","projects","fixture");
  await mkdir(dir,{recursive:true});
  const message="Investigate the job failure";
  const instructions=["Locate the first failed step","Compare only the new receipt"];
  await writeFile(join(dir,sessionId+".jsonl"),instructions.map((objective,i)=>JSON.stringify({
    type:"user",uuid:"w"+i,sessionId,message:{content:formatTurn({role:"work",objective,message,currentFacts:["not for display"]})}
  })).join("\n")+"\n");
  const page=await nativeSessionPage({dataDir,sessionId,query:new URLSearchParams(),active:false,role:"work"});
  assert.equal(page?.items.length,2);
  instructions.forEach((instruction,i)=>{
    assert.ok(!page?.items[i]?.text.includes(instruction));
    assert.ok(page?.items[i]?.text.includes(message));
    assert.ok(!page?.items[i]?.text.includes("not for display"));
  });
});

test("Work and Router details use wall time between native events in the same turn", async t => {
  const {formatTurn} = await import("../src/turn.ts");
  const {executionTurns} = await import("../packages/web-console/src/execution-turns.ts");
  const dataDir = await mkdtemp(join(tmpdir(),"cc-turn-timing-"));
  t.after(() => rm(dataDir,{recursive:true,force:true}));
  const sessionId = "23bbf8a1-3919-4563-b939-1e72f2fa678c";
  const dir = join(dataDir,"claude","projects","fixture");
  await mkdir(dir,{recursive:true});
  const file = join(dir,sessionId+".jsonl");
  for (const role of ["work","router"] as const) {
    const row = (type:string, time:number, content:unknown, stop_reason?:string) => ({
      type, sessionId, uuid:String(time), timestamp:new Date(time).toISOString(), message:{content,stop_reason}
    });
    const rows = [
      row("user",0,formatTurn({role,objective:"Check",message:"Request"})),
      row("assistant",120,[{type:"tool_use",id:"read",name:"Read",input:{}}]),
      row("user",200,[{type:"tool_result",tool_use_id:"read",content:"Read result"}]),
      ...(role === "work" ? [row("assistant",101000,[{type:"text",text:"Done"}],"end_turn")] : [
        row("assistant",100000,[{type:"tool_use",id:"output",name:"StructuredOutput",input:{action:"ignore"}}]),
        row("user",101000,[{type:"tool_result",tool_use_id:"output",content:"OK"}]),
        row("user",110000,formatTurn({role,event:"reply-revision",objective:"Revise",message:"Request",
          currentFacts:["Rejected draft: private draft","Independent finding: 核实 <图片> & 来源"]})),
        row("assistant",115000,[{type:"tool_use",id:"revision",name:"StructuredOutput",input:{action:"reply"}}]),
        row("user",116000,[{type:"tool_result",tool_use_id:"revision",content:"OK"}])
      ])
    ];
    await writeFile(file,rows.map(r=>JSON.stringify(r)).join("\n")+"\n");
    const page = await nativeSessionPage({role,dataDir,sessionId,active:false,query:new URLSearchParams()});
    const items = page?.items.map(item=>({...item,createdAt:item.createdAt}));
    const [turn] = executionTurns(items ?? []).filter(row=>row.kind==="turn");
    if (role === "router") {
      assert.deepEqual(items?.filter(item=>item.role==="user").map(item=>item.text),["Request"]);
      const revision = items?.find(item=>item.kind==="reply-revision");
      assert.equal(revision?.text,"核实 <图片> & 来源");
      assert.equal(revision?.originLabel,undefined);
      const rendered = executionTurns(items ?? []);
      assert.deepEqual(rendered.map(row=>row.kind),["standalone","turn","standalone","turn"]);
      assert.equal(rendered[3].kind==="turn" && rendered[3].durationMs,6000);
    }
    assert.equal(turn?.durationMs,101000);
    assert.equal(turn?.toolCount,role==="work"?1:2);
    const incomplete = executionTurns((items ?? []).slice(1),true).find(row=>row.kind==="turn");
    assert.equal(incomplete?.durationMs,undefined);
  }
});


test("the saved Lead conclusion is shown once by native entry identity, with a legacy fallback", async t => {
  const {showsTaskConclusion} = await import("../packages/web-console/src/task-conclusion.ts");
  const dataDir = await mkdtemp(join(tmpdir(),"cc-conclusion-display-"));
  t.after(() => rm(dataDir,{recursive:true,force:true}));
  const sessionId = "23bbf8a1-3919-4563-b939-1e72f2fa678c";
  const dir = join(dataDir,"claude","projects","fixture");
  await mkdir(dir,{recursive:true});
  const row = (uuid:string, text:string) => JSON.stringify({type:"assistant",uuid,sessionId,
    timestamp:"2026-12-14T03:00:01Z",message:{stop_reason:"end_turn",content:[{type:"text",text}]}});
  await writeFile(join(dir,sessionId+".jsonl"),[
    row("old","Verified result"),
    row("latest","Verified result\n<review-evidence>Private notes\nSecond line</review-evidence>\n<lead-verified>Internal check</lead-verified>")
  ].join("\n")+"\n");
  const page = await nativeSessionPage({role:"work",dataDir,sessionId,active:false,query:new URLSearchParams()});
  const messages = page?.items ?? [];
  assert.deepEqual(messages.map(m=>m.text),["Verified result","Verified result"]); // identical legitimate turns remain
  assert.equal(showsTaskConclusion(messages,"Verified result","latest:0"),true);
  assert.equal(showsTaskConclusion(messages,"Verified result"),true);
  assert.equal(showsTaskConclusion(messages.slice(0,1),"Verified result","latest:0"),false);
  assert.equal(showsTaskConclusion(messages,"A separate conclusion","latest:0"),false);
  assert.equal(showsTaskConclusion([...messages,{id:"tool",role:"tool",text:"Verified result"}],"Verified result"),false);
});

test("task details use the adopted reviewed text without duplicating the Lead's final message", async t => {
  const { createWebAPI } = await import("../src/console/web-api.ts");
  const { taskConclusion, taskConclusionEntryId, showsTaskConclusion } = await import("../packages/web-console/src/task-conclusion.ts");
  const dataDir = await mkdtemp(join(tmpdir(), "cc-reviewed-conclusion-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const at = "2026-12-17T01:22:50Z";
  const task = {
    id: "fixture", title: "Fixture", phase: "closed", createdAt: at, updatedAt: at,
    closure: { at }, sources: [], sessions: { work: "lead" }, requirementEventId: "requirements",
    work: { eventId: "candidate", result: "Draft result", transcriptEntryId: "draft", at },
    review: { eventId: "review", requirementEventId: "requirements", accepted: true, finalApproved: false },
    reviewDisposition: { workEventId: "candidate", reviewId: "review", nativeReviewedText: "Reviewed result" }
  };
  const { api } = createWebAPI({
    dataDir, workspace: dataDir, adapters: [], options: {}, knowledge: { skillsDir: dataDir },
    ledger: { task: () => task }, history: { leadExecutionMilliseconds: () => null }
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const details = async () => (await api({ path: "/tasks/fixture", query: new URLSearchParams(), method: "GET",
    base: "http://127.0.0.1", sessionId: "test", body: async () => ({}) }))?.value as Parameters<typeof taskConclusion>[0];

  const reviewed = await details();
  const text = taskConclusion(reviewed);
  assert.equal(text, "Reviewed result");
  assert.equal(taskConclusionEntryId(reviewed), undefined); // The old ID belongs to the draft only.
  assert.equal(showsTaskConclusion([{ id: "final", role: "assistant", text: "Reviewed result" }], text), true);
  assert.equal(showsTaskConclusion([{ id: "other", role: "assistant", text: "Different result" }], text), false);
  assert.equal(task.work.result, "Draft result");
  task.reviewDisposition.reviewId = "earlier-review";
  assert.equal(taskConclusion(await details()), "Draft result");
  task.reviewDisposition.reviewId = "review";
  task.requirementEventId = "revised-requirements";
  assert.equal(taskConclusion(await details()), "Draft result");
});

test("Router history keeps native SendMessage but does not display its prepared payload as a user message", async t => {
  const {formatTurn} = await import("../src/turn.ts");
  const {executionTurns} = await import("../packages/web-console/src/execution-turns.ts");
  const dataDir=await mkdtemp(join(tmpdir(),"cc-router-publish-history-"));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const sessionId="23bbf8a1-3919-4563-b939-1e72f2fa678c";
  const dir=join(dataDir,"claude","projects","fixture");await mkdir(dir,{recursive:true});
  const file=join(dir,sessionId+".jsonl");
  const packet={to:"cc-inquiry-fixture",message:"router-inquiry:fixture\\noriginal question"};
  const source={channel:"dingtalk",conversationId:"fixture",messageId:"original"};
  const publish="Publish the already decided task assignment to its ready Lead. Use native SendMessage exactly once.";
  const row=(id:string,type:"user"|"assistant",content:unknown)=>JSON.stringify({type,uuid:id,sessionId,message:{content}})+"\n";
  const inlet=formatTurn({role:"router",objective:"Understand and process this channel message.",message:JSON.stringify(packet),
    evidence:["Original channel request: "+JSON.stringify({source})]});
  await writeFile(file,row("incoming","user",inlet));
  const params={dataDir,sessionId,active:false,role:"router" as const,resolveOrigin:()=>"DingTalk"};
  const initial=await nativeSessionPage({...params,query:new URLSearchParams()});
  await appendFile(file,[
    row("prepare","user",formatTurn({role:"router",event:"assignment-publication",objective:publish,message:JSON.stringify(packet)})),
    row("retry","user",formatTurn({role:"router",event:"assignment-publication",objective:publish+" You have not called SendMessage for this assignment.",message:JSON.stringify(packet)})),
    row("send","assistant",[{type:"tool_use",id:"native-send",name:"SendMessage",input:packet}]),
    row("result","user",[{type:"tool_result",tool_use_id:"native-send",content:"Delivered to Lead"}])
  ].join(""));
  const newest=await nativeSessionPage({...params,query:new URLSearchParams()});
  assert.deepEqual(newest?.items.map(x=>x.id),["incoming","prepare","retry","send:0","result:0"]);
  assert.equal(newest?.items[0]?.text,JSON.stringify(packet),"identical literal text sent by the user is not hidden");
  assert.equal(newest?.items[0]?.originLabel,"DingTalk");
  assert.deepEqual(newest?.items.slice(1,3).map(x=>[x.kind,x.text]),[["router-packet-boundary",""],["router-packet-boundary",""]]);
  assert.equal(newest?.items[3]?.toolName,"SendMessage");
  assert.equal(newest?.items[4]?.text,"Delivered to Lead");
  const more=await nativeSessionPage({...params,query:new URLSearchParams({checkpoint:initial!.checkpoint})});
  assert.deepEqual(more?.items.map(x=>x.id),["prepare","retry","send:0","result:0"]);
  const rendered=executionTurns(newest!.items);
  const bubbles=rendered.flatMap(turn=>turn.kind==="standalone" && turn.row.kind==="message" ? [turn.row.message.id] : []);
  assert.deepEqual(bubbles,["incoming"]);
  assert.equal(rendered.find(turn=>turn.kind==="turn")?.toolCount,1);
});

test("a factual ledger wake does not display a Work execution instruction", async t => {
  const {formatTurn}=await import("../src/turn.ts");
  const dir=await mkdtemp(join(tmpdir(),"cc-work-wake-only-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const sessionId="23bbf8a1-3919-4563-b939-1e72f2fa678c";
  const work=join(dir,"claude","projects","fixture");
  await mkdir(work,{recursive:true});
  const message=JSON.stringify({id:"interruption:one",kind:"interruption",taskId:"task",dueAt:"2026-12-17T16:11:45Z",reason:"review-decision-missing"});
  const requests=[
    formatTurn({role:"work",event:"ledger-notice",objective:"Continue the original task.",message}),
    formatTurn({role:"work",objective:"Prepare the sample",message:"Original user request"})
  ];
  await writeFile(join(work,sessionId+".jsonl"),requests.map((content,i)=>JSON.stringify({
    type:"user",uuid:"wake-"+i,sessionId,message:{content}
  })).join("\n")+"\n");
  const page=await nativeSessionPage({dataDir:dir,sessionId,query:new URLSearchParams(),active:false,role:"work"});
  assert.equal(page?.items[0]?.text,message);
  assert.doesNotMatch(page?.items[0]?.text??"",/本轮执行指令|Continue the original task/);
  assert.equal(page?.items[1]?.text,"Original user request");
});

test("execution history keeps narration outside tool groups in record order", async () => {
  const { executionTurns } = await import("../packages/web-console/src/execution-turns.ts");
  type Message = import("../packages/web-console/src/api.ts").Message;
  const tool = (id: string): Message[] => [
    {id, role:"tool", kind:"tool-call", toolName:"Read", callId:id, text:"{}"},
    {id:id+"-result", role:"tool", kind:"tool-result", toolName:"Read", callId:id, text:"OK", isError:false}
  ];
  const records: Message[] = [
    {id:"request",role:"user",text:"Check"},
    ...tool("first"),
    {id:"narration",role:"assistant",text:"Still checking."},
    ...tool("second"),
    {id:"last",role:"assistant",kind:"message",text:"No response requested."}
  ];
  const visible = executionTurns(records).flatMap(row =>
    row.kind === "turn" ? [{id:"tools",count:row.toolCount,closed:row.complete}] :
      row.row.kind === "message" ? [{id:row.row.message.id}] : []);
  assert.deepEqual(visible,[
    {id:"request"},{id:"tools",count:1,closed:true},{id:"narration"},
    {id:"tools",count:1,closed:true},{id:"last"}
  ]);
});

test("a native mid-turn steer is displayed at its actual consumed time, not the queued time",async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),"cc-native-steer-ui-"));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const sessionId="23bbf8a1-3919-4563-b939-1e72f2fa678c",dir=join(dataDir,"claude","projects","fixture");await mkdir(dir,{recursive:true});
  const question="Please also show the reminder in notifications";
  const packet="router-inquiry:fixture\n"+JSON.stringify({action:"work",question,source:{channel:"dingtalk",conversationId:"room",messageId:"src"}});
  const content="<cross-session-message from-name=\"router\">\n"+packet+"\n</cross-session-message>";
  const at="2026-12-23T09:23:57.443Z",queued="2026-12-23T09:23:53.159Z";
  await writeFile(join(dir,sessionId+".jsonl"),[
    {type:"queue-operation",operation:"enqueue",sessionId,timestamp:queued,content},
    {type:"queue-operation",operation:"remove",reason:"absorbed_mid_turn",sessionId,timestamp:at,content},
    {type:"attachment",sessionId,uuid:"attachment",timestamp:queued,attachment:{type:"queued_command",prompt:content}},
    {type:"queue-operation",operation:"remove",reason:"cancelled",sessionId,timestamp:"2026-12-23T09:24:00Z",content}
  ].map(x=>JSON.stringify(x)).join("\n")+"\n");
  const page=await nativeSessionPage({dataDir,sessionId,query:new URLSearchParams(),active:true,role:"work"});
  assert.deepEqual(page?.items.map(x=>[x.role,x.text,x.createdAt]),[["user",question,at]]);
});

test("Router history displays consumed queue messages", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-router-queue-ui-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const sessionId = "13bbf8a1-3919-4563-b939-1e72f2fa678c";
  const dir = join(dataDir, "claude", "projects", "fixture");
  await mkdir(dir, { recursive: true });
  const { formatTurn } = await import("../src/turn.ts");
  const content = formatTurn({ role: "router", objective: "Process the incoming message", message: "明天 10:00 前给你确定结果：User、Admin 两份构建回执齐则核对并推进。" });
  await writeFile(join(dir, sessionId + ".jsonl"), [
    { type: "queue-operation", operation: "enqueue", sessionId, timestamp: "2026-12-24T13:36:44.770Z", content },
    { type: "queue-operation", operation: "remove", sessionId, timestamp: "2026-12-24T13:36:46.802Z", content },
    { type: "queue-operation", operation: "remove", reason: "cancelled", sessionId, timestamp: "2026-12-24T13:36:47.000Z", content }
  ].map(x => JSON.stringify(x)).join("\n") + "\n");
  const page = await nativeSessionPage({ dataDir, sessionId, query: new URLSearchParams(), active: true, role: "router" });
  assert.deepEqual(page?.items.map(x => [x.role, x.kind, x.text, x.createdAt]), [[
    "user", "router-input", "明天 10:00 前给你确定结果：User、Admin 两份构建回执齐则核对并推进。", "2026-12-24T13:36:46.802Z"
  ]]);
});

test("Router queue messages project channel occurrence time", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-router-queue-origin-ui-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const sessionId = "23bbf8a1-3919-4563-b939-1e72f2fa678c";
  const dir = join(dataDir, "claude", "projects", "fixture");
  await mkdir(dir, { recursive: true });
  const { formatTurn } = await import("../src/turn.ts");
  const occurredAt = Date.parse("2026-12-24T13:36:43.000Z");
  const content = formatTurn({ role: "router", objective: "Process the incoming message", message: "构建回执已更新。", evidence: [
    "Original channel request: " + JSON.stringify({ source: { channel: "dingtalk", conversationId: "room", messageId: "message" }, occurredAt })
  ] });
  await writeFile(join(dir, sessionId + ".jsonl"), [
    { type: "queue-operation", operation: "remove", sessionId, timestamp: "2026-12-24T13:36:46.802Z", content }
  ].map(x => JSON.stringify(x)).join("\n") + "\n");
  const page = await nativeSessionPage({ dataDir, sessionId, query: new URLSearchParams(), active: true, role: "router" });
  assert.equal(page?.items[0]?.originAt, "2026-12-24T13:36:43.000Z");
  assert.equal(page?.items[0]?.originTimeMissing, undefined);
});

test("Router queue messages mark missing channel occurrence time", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-router-queue-origin-missing-ui-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const sessionId = "33bbf8a1-3919-4563-b939-1e72f2fa678c";
  const dir = join(dataDir, "claude", "projects", "fixture");
  await mkdir(dir, { recursive: true });
  const { formatTurn } = await import("../src/turn.ts");
  const content = formatTurn({ role: "router", objective: "Process the incoming message", message: "渠道时间未知。", evidence: [
    "Original channel request: " + JSON.stringify({ source: { channel: "dingtalk", conversationId: "room", messageId: "message" } })
  ] });
  await writeFile(join(dir, sessionId + ".jsonl"), JSON.stringify({ type: "queue-operation", operation: "remove", sessionId, timestamp: "2026-12-24T13:36:46.802Z", content }) + "\n");
  const page = await nativeSessionPage({ dataDir, sessionId, query: new URLSearchParams(), active: true, role: "router" });
  assert.equal(page?.items[0]?.originTimeMissing, true);
  assert.equal(page?.items[0]?.originAt, undefined);
});
