import { withReplyReview } from "./fixtures/reply-review.ts";
import { fixture } from "./sdk-fixture.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { ChannelStore } from "../src/channels/index.ts";
import type { ChannelAdapter, InboundMessage } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";
import { startService } from "../src/service.ts";
import type { ServiceOptions } from "../src/service.ts";

const cli = fileURLToPath(new URL("../src/operators/channels.ts", import.meta.url));
const exec = promisify(execFile);
const incoming = (messageId: string, channel = "first"): InboundMessage => ({
  messageId, channel, conversationId: "fixture-room", senderId: "human",
  text: messageId, kind: "message", revision: "original", occurredAt: Date.now()
});

async function reached(condition: () => boolean) {
  for (let attempts = 0; !condition() && attempts < 120; attempts++) await wait(50);
  assert.ok(condition());
}

test("the operator CLI drains existing work, preserves new ingress and resumes without replay after restart", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-channel-operator-"));
  const routed: string[] = [];
  const options: ServiceOptions = {
    dataDir, workspace: dataDir, adapters: [],
    async run(_options, turn) {
      if (turn.objective.startsWith("Process this numbered batch")) {
        const batch: { position: number; text: string }[] = JSON.parse(turn.message);
        routed.push(...batch.map(entry => entry.text));
        return { sessionId: "router", text: "", durationMs: 1, output: {
          action: "batch", decisions: batch.map(({ position }) => ({ position, decision: { action: "ignore" } }))
        } };
      }
      routed.push(turn.message);
      return { sessionId: "router", text: "", output: { action: "ignore" }, durationMs: 1 };
    }
  };
  let service = await startService(options);
  try {
    const run = async (action: string) => JSON.parse((await exec(process.execPath,
      ["--disable-warning=ExperimentalWarning", cli, action, "first"],
      { env: { ...process.env, CC_BOT_DATA_DIR: dataDir } })).stdout);
    service.channels.receive(incoming("already queued"));
    const pause = await run("pause");
    assert.equal(pause.paused, true);
    service.channels.receive(incoming("held first"));
    service.channels.receive(incoming("other channel", "second"));
    service.channels.receive(incoming("held second"));
    await reached(() => routed.length === 2);
    assert.deepEqual(routed, ["already queued", "other channel"]);
    assert.equal(service.channels.store.pendingCount(), 2);

    await service.close();
    service = await startService(options);
    assert.deepEqual(await run("status"), pause);
    assert.equal(service.channels.receive(incoming("held first")), false);
    assert.equal(service.channels.store.pendingCount(), 2);
    assert.equal((await run("resume")).paused, false);
    service.channels.receive(incoming("after resume"));
    await reached(() => routed.length === 5);
    assert.deepEqual(routed, ["already queued", "other channel", "held first", "held second", "after resume"]);
    assert.equal(service.channels.store.pendingCount(), 0);
  } finally {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("the channel lookup operator follows the running service across restart", async () => {
  const dataDir=await mkdtemp(join(tmpdir(),"cc-channel-live-operator-"));
  const adapter=(id:string):ChannelAdapter=>({id,
    async resolveDirectAssistanceRecipient(name){return {channel:id,conversationId:id+"-room",recipientId:name};},
    async send(intent){return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent"};}
  });
  const options:ServiceOptions={dataDir,workspace:dataDir,adapters:[adapter("first")],
    async run(){return {sessionId:"router",text:"",output:{action:"ignore"},durationMs:0};}
  };
  const run=(...args:string[])=>exec(process.execPath,["--disable-warning=ExperimentalWarning",cli,...args],
    {env:{...process.env,CC_BOT_DATA_DIR:dataDir}});
  let service:Awaited<ReturnType<typeof startService>>|undefined;
  try {
    service=await startService(options);
    assert.deepEqual(JSON.parse((await run("list")).stdout),{channels:["first"]});
    assert.deepEqual(JSON.parse((await run("lookup","first","Alice")).stdout),
      {status:"resolved",name:"Alice",channel:"first",conversationId:"first-room",recipientId:"Alice"});
    await service.close(); service=undefined;
    await assert.rejects(run("list"),(error:any)=>{
      assert.equal(error.code,1);
      assert.equal(JSON.parse(error.stderr).status,"unavailable");
      return true;
    });
    service=await startService({...options,adapters:[adapter("second")]});
    assert.deepEqual(JSON.parse((await run("list")).stdout),{channels:["second"]});
    assert.equal(JSON.parse((await run("lookup","first","Alice")).stdout).status,"unavailable");
    assert.equal(JSON.parse((await run("lookup","second","Alice")).stdout).channel,"second");
  } finally{
    await service?.close();
    await rm(dataDir,{recursive:true,force:true});
  }
});

test("a service restart retains confirmed delivery and explicit rejection without inventing a Lead decision", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-delivery-recovery-"));
  const operatorLedger = new TaskLedger(join(dataDir, "tasks.sqlite"));
  const operatorChannels = new ChannelStore(join(dataDir, "channels.sqlite"));
  const source = { channel: "fixture", conversationId: "fixture-room", messageId: "original" };
  for (const id of ["confirmed", "rejected"]) {
    operatorLedger.createTask({ id, title: id, source });
    operatorLedger.record(id, { kind: "link-session", role: "lead", sessionId: "work-" + id });
    const task = operatorLedger.record(id, { kind: "work-complete", sessionId: "work-" + id, result: id });
    operatorLedger.record(id, { kind: "review", role: "goal-review", sessionId: "review-" + id, workEventId: task.work!.eventId, accepted: true, finalApproved: true });
    operatorLedger.recordReceipt({
      id: "op-" + id, taskId: id, source, final: true, workEventId: task.work!.eventId,
      outcome: id === "confirmed" ? "sent" : "unknown", ...(id === "confirmed" && { messageId: "delivered-id" })
    });
  }
  operatorChannels.reserve({ ...source, id: "op-rejected", state: "pending", providerId: "remote-rejected" });
  operatorChannels.close();
  operatorLedger.close();

  const queries: string[] = [], notices: string[] = [];
  let sends = 0;
  const adapter: ChannelAdapter = {
    id: "fixture",
    async send() { sends++; throw new Error("duplicate send"); },
    async status(receipt) {
      queries.push(receipt.id);
      return { ...receipt, state: "failed" };
    }
  };
  const service = await startService({
    dataDir, workspace: dataDir, adapters: [adapter],
    run: withReplyReview(async (options, turn ) => {
      assert.notEqual(options.role, "goal-review", "the restart reuses the durable Goal Review verdict");
      if (turn.objective === "Continue the original task." && turn.message.includes('"kind":"interruption"')) {
        assert.equal(options.role, "lead");
        if(options.resume === "work-rejected") notices.push(JSON.parse(turn.message).reason);
      }
      return { sessionId: "router", text: "", output: { action: "ignore" }, durationMs: 1 };
    })
  });
  try {
    await reached(() => service.ledger.receipt("op-rejected")?.outcome === "failed");
    await reached(() => notices.length > 0);
    assert.deepEqual(notices, ["delivery-failed"]);
    assert.equal(service.ledger.task("confirmed")?.phase, "running");
    assert.equal(service.ledger.task("rejected")?.phase, "running");
    assert.equal(service.ledger.task("rejected")?.interruption?.reason, "delivery-failed");
    assert.equal(service.ledger.receipt("op-confirmed")?.messageId, "delivered-id");
    assert.deepEqual(service.ledger.pendingDeliveries().map(r=>r.id), ["op-confirmed"], "the receipt is confirmed but the Lead decision remains outstanding");
    assert.deepEqual(queries, ["op-rejected"]);
    assert.equal(sends, 0);
    assert.equal(service.app.snapshot().receipts?.find(r => r.id === "op-rejected")?.state, "failed");
  } finally {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("operator resume retrieves missed callbacks only for configured Feishu rooms and keeps their cursors", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-channel-recover-"));
  const store = new ChannelStore(join(dataDir, "channels.sqlite"));
  const fixture = join(dataDir, "feishu-fixture.mjs");
  const calls = join(dataDir, "feishu-calls.jsonl");
  try {
    await writeFile(fixture, [
      'import { appendFileSync } from "node:fs";',
      'globalThis.fetch = async (url, init) => {',
      '  const request = new URL(url);',
      '  if (request.pathname.endsWith("/tenant_access_token/internal")) {',
      '    return Response.json({ code: 0, tenant_access_token: "fixture-token", expire: 3600 });',
      '  }',
      '  if (!request.pathname.endsWith("/im/v1/messages") || init?.method === "POST") throw Error("unexpected provider call");',
      '  const room = request.searchParams.get("container_id");',
      '  appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify(room) + "\\n");',
      '  if (room === "room-b" && process.env.FIXTURE_FAILURE === "1") return Response.json({ code: 502 }, { status: 502 });',
      '  return Response.json({ code: 0, data: { items: [',
      '    { chat_id: room, message_id: "delivered-in-" + room, create_time: process.env.FIXTURE_TIME,',
      '      sender: { id: "human", sender_type: "user" }, body: { content: JSON.stringify({text:"reply"}) } }',
      '  ] } });',
      '};'
    ].join("\n"), "utf8");
    const run = async (action: string, { failure = false, enabled = true } = {}) => JSON.parse((await exec(process.execPath,
      ["--disable-warning=ExperimentalWarning", "--import", pathToFileURL(fixture).href, cli, action, "feishu"], {
        env: { ...process.env, CC_BOT_DATA_DIR: dataDir, CC_FEISHU_APP_ID: enabled ? "test-app" : "",
          CC_FEISHU_APP_SECRET: "test-secret", CC_FEISHU_VERIFICATION_TOKEN: "test-token",
          CC_FEISHU_RECOVERY_ROOMS: "room-a, room-b,room-a",
          FIXTURE_TIME: String(Date.now() - 1), FIXTURE_CALLS: calls, FIXTURE_FAILURE: failure ? "1" : "" }
      })).stdout);

    store.receive({ ...incoming("unrelated-live", "feishu"), conversationId: "unconfigured" });
    const pause = await run("pause");
    const live = { ...incoming("delivered-in-room-a", "feishu"), conversationId: "room-a", occurredAt: pause.pausedAt + 1 };
    store.receive(live);
    await assert.rejects(run("resume", { failure: true }), /Intake resumed; history recovery failed/);
    assert.equal(store.intake("feishu").paused, false);
    assert.ok((store.recoveredThrough("feishu", "room-a") ?? 0) >= pause.pausedAt);
    assert.equal(store.recoveredThrough("feishu", "room-b"), pause.pausedAt);

    assert.equal((await run("resume")).paused, false);
    assert.equal(store.message("feishu", "room-a", "delivered-in-room-a")?.message.occurredAt, live.occurredAt);
    assert.equal(store.message("feishu-room-b", "room-b", "delivered-in-room-b")?.message.origin, "history");
    assert.equal(store.pendingCount(), 3);
    const calledRooms = () => readFile(calls, "utf8").then(raw => raw.trim().split("\n").map(line => JSON.parse(line) as string).sort());
    assert.deepEqual(await calledRooms(), ["room-a", "room-a", "room-b", "room-b"]);

    await run("pause", { enabled: false });
    await run("resume", { enabled: false });
    assert.deepEqual(await calledRooms(), ["room-a", "room-a", "room-b", "room-b"]);
  } finally {
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("the shared Bot profile reaches the direct Router author", {timeout:30000}, async t => {
  const profile="The outward speaker is Fixture Agent.";
  const seen=new Set<string>(), outbound:string[]=[];
  const text="I'm back!";
  const f=await fixture(t,(body,n)=>{
    const sys=JSON.stringify(body.system), last=JSON.stringify(body.messages.at(-1));
    assert.doesNotMatch(sys+last,/Retired setting must not reach the model/);
    if (last.includes("Fixture Agent is back!") && !last.includes("Structured output provided successfully")) {
      assert.match(sys,/The outward speaker is Fixture Agent\./);
      assert.doesNotMatch(last,/<reply_reviewer_prefix>/);
      seen.add("router");
      return {type:"tool_use",id:"toolu_profile_reply_"+n,name:"StructuredOutput",input:{action:"reply",outline:{conclusion:text},text}};
    }
    return {type:"text",text:"Done."};
  },{customReplyReview:true});
  const {openOperatorPrinciples}=await import("../src/knowledge/operator-principles.ts");
  const store=openOperatorPrinciples(f.dataDir);
  await store.save("bot",{text:profile,expectedVersion:(await store.read("bot")).version});
  for(const role of ["router","execution"]) {
    const dir=join(f.dataDir,"config",role);
    await mkdir(dir,{recursive:true});
    await writeFile(join(dir,"AGENTS.md"),"Retired setting must not reach the model.");
  }
  const service=await startService({...f,adapters:[{id:"first",async send(intent){
    outbound.push(intent.text);
    return {...intent,state:"sent",messageId:"confirmed-reply"};
  }}]});
  try {
    service.channels.receive({...incoming("return"),text:"Fixture Agent is back!"});
    for(let i=0;i<160 && !outbound.length;i++) await wait(100);
    assert.deepEqual(outbound,[text]);
    assert.deepEqual([...seen],["router"]);
  } finally { await service.close(); }
});
