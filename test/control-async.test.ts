import { withReplyReview } from "./fixtures/reply-review.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CCApplication, type ApplicationOptions } from "../src/application.ts";
import { ChannelGateway, ChannelStore, type SendIntent, type InboundMessage } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";
import { RoleRunError } from "../src/role-runner.ts";

const result = (sessionId: string, text = "", output?: unknown) => ({
  sessionId, text, output, durationMs: 1, usage: { inputTokens: 1, outputTokens: 1 }
});
const incoming = (conversationId: string, text: string, revision = "1"): InboundMessage => ({
  channel: "fixture", conversationId, messageId: "question", revision, kind: "message",
  occurredAt: Date.now(), senderId: "person", text
});
const lookup = result("router", "", { action: "control", instruction: "Look up the original question." });
const reply = (text: string) => result("router", "", { action: "reply", text });

async function fixture(t: import("node:test").TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "cc-control-async-"));
  const sent: SendIntent[] = [];
  const open = (run: NonNullable<ApplicationOptions["run"]>, uncertain = false) => {
    const store = new ChannelStore(join(dir, "channels.sqlite"));
    const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
    const channels = new ChannelGateway({ store, adapters: [{
      id: "fixture",
      async send(intent) {
        sent.push(intent);
        if (uncertain) throw new Error("The transport lost its confirmation");
        return { id: intent.id, state: "sent", messageId: "reply-" + sent.length,
          channel: intent.channel, conversationId: intent.conversationId };
      }
    }] });
    const stop = new AbortController();
    const app = new CCApplication({ channels, ledger, dataDir: dir, workspace: dir, run: withReplyReview(run), abortController: stop });
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      stop.abort();
      await app.close();
      store.close();
      ledger.close();
    };
    return { app, channels, ledger, store, stop, close };
  };
  t.after(async () => rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 80 }));
  return { open, sent };
}

for (const edit of ["none", "lookup", "callback"] as const) test(edit === "none" ?
  "B can finish before A and both replies stay with their original conversation" :
  "an edit arriving during " + edit + " supersedes only its own query revision", async t => {
  const { open, sent } = await fixture(t);
  const slowStarted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const callbackStarted = Promise.withResolvers<void>(), callbackRelease = Promise.withResolvers<void>();
  const completed: string[] = [];
  const f = open(async (opts, turn) => {
    if (opts.role === "control") {
      if (turn.message === "A") { slowStarted.resolve(); await release.promise; }
      return result("control-" + turn.message, "Evidence for " + turn.message);
    }
    if (turn.message === "A revision 2") return reply("latest revision");
    if (turn.evidence?.includes("Evidence for " + turn.message)) {
      completed.push(turn.message);
      const reference = turn.evidence.find(line => line.startsWith("Original channel request: "))!;
      assert.match(reference, turn.message === "A" ? /room-a/ : /room-b/);
      if (turn.message === "A" && edit === "callback") { callbackStarted.resolve(); await callbackRelease.promise; }
      return reply("Confirmed " + turn.message);
    }
    return lookup;
  });
  try {
    f.channels.receive(incoming("room-a", "A"));
    assert.equal(await f.app.poll(), 1);
    await slowStarted.promise;
    assert.equal(f.store.pendingCount(), 1);
    f.channels.receive(incoming("room-b", "B"));
    assert.equal(await f.app.poll(), 1);
    for (let i = 0; i < 20 && sent.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(sent.map(({ conversationId, replyTo, text }) => [conversationId, replyTo, text]),
      [["room-b", "question", "Confirmed B"]]);
    assert.equal(f.store.pendingCount(), 1, "B must not acknowledge A's pending original");
    if (edit === "lookup") {
      f.channels.receive(incoming("room-a", "A revision 2", "2"));
      assert.equal(await f.app.poll(), 1);
      assert.equal(f.store.pendingCount(), 1, "only the old deferred revision is still pending");
    }
    release.resolve();
    if (edit === "callback") {
      await callbackStarted.promise;
      f.channels.receive(incoming("room-a", "A revision 2", "2"));
      callbackRelease.resolve();
      await f.app.waitForControl();
      assert.equal(f.store.pendingCount(), 1, "the stale callback must not acknowledge the new revision");
      assert.equal(await f.app.poll(), 1);
    }
    await f.app.waitForControl();
    assert.deepEqual(completed, edit === "lookup" ? ["B"] : ["B", "A"]);
    assert.deepEqual(sent.map(({ conversationId, replyTo, text }) => [conversationId, replyTo, text]),
      [["room-b", "question", "Confirmed B"], ["room-a", "question", edit === "none" ? "Confirmed A" : "latest revision"]]);
    assert.equal(f.store.pendingCount(), 0);
  } finally {
    release.resolve();
    callbackRelease.resolve();
    await f.close();
  }
});

test("a durable result resumes after restart without another Control query", async t => {
  const { open, sent } = await fixture(t);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let lookups = 0;
  const first = open(async (opts, turn) => {
    if (opts.role === "control") { lookups++; return result("control", "Durable A evidence"); }
    if (!turn.evidence?.includes("Durable A evidence")) return lookup;
    entered.resolve();
    await release.promise;
    return reply("Should not send once shutdown starts");
  });
  try {
    first.channels.receive(incoming("room-a", "A"));
    assert.equal(await first.app.poll(), 1);
    await entered.promise;
    assert.equal(first.store.pendingControl(1, [])[0]?.result?.text, "Durable A evidence");
  } finally {
    first.stop.abort();
    release.resolve();
    await first.close();
  }
  assert.equal(sent.length, 0);

  const restored = open(async (opts, turn) => {
    assert.equal(opts.role, "router");
    assert.ok(turn.evidence?.includes("Durable A evidence"));
    return reply("Confirmed A after restart");
  });
  try {
    assert.equal(await restored.app.poll(), 0, "deferred original does not become a fresh message");
    await restored.app.waitForControl();
    assert.equal(lookups, 1);
    assert.equal(restored.store.pendingCount(), 0);
    assert.deepEqual(sent.map(({ conversationId, replyTo }) => [conversationId, replyTo]), [["room-a", "question"]]);
  } finally { await restored.close(); }
});

test("an uncertain send is not repeated when the original lookup acknowledgement is lost", async t => {
  const { open, sent } = await fixture(t);
  const first = open(async (opts, turn) => opts.role === "control" ? result("control", "A facts") :
    turn.evidence?.includes("A facts") ? reply("A answer") : lookup, true);
  first.store.acknowledge = () => { throw new Error("Process stopped before inbox acknowledgement"); };
  first.store.delayControl = () => {};
  try {
    first.channels.receive(incoming("room-a", "A"));
    assert.equal(await first.app.poll(), 1);
    await first.app.waitForControl();
    assert.equal(sent.length, 1);
    assert.equal(first.store.receipt(sent[0]!.id)?.state, "unknown");
    assert.equal(first.store.pendingCount(), 1);
  } finally { await first.close(); }

  const restored = open(async () => { throw new Error("Must not rerun the model for a reserved reply"); });
  try {
    assert.equal(await restored.app.poll(), 0);
    await restored.app.waitForControl();
    assert.equal(sent.length, 1);
    assert.equal(restored.store.pendingCount(), 0);
    assert.equal(restored.store.receipt(sent[0]!.id)?.state, "unknown");
  } finally { await restored.close(); }
});

test("provider quota preserves both deferred and new original messages without a lookup loop", async t => {
  const { open } = await fixture(t);
  let calls = 0;
  const f = open(async opts => {
    if (opts.role === "control") { calls++; throw new RoleRunError("rate_limit", "quota"); }
    return lookup;
  });
  try {
    f.channels.receive(incoming("room-a", "A"));
    assert.equal(await f.app.poll(), 1);
    await f.app.waitForControl();
    f.channels.receive(incoming("room-b", "B"));
    assert.equal(await f.app.poll(), 0);
    assert.equal(await f.app.poll(), 0);
    assert.equal(calls, 1);
    assert.equal(f.store.pendingCount(), 2);
    assert.equal(f.store.pendingControl(2, [])[0]?.result, undefined);
  } finally { await f.close(); }
});

test("an empty callback reply does not acknowledge the original or rerun the lookup", async t => {
  const { open, sent } = await fixture(t);
  let lookups = 0, callbacks = 0;
  const f = open(async (opts, turn) => {
    if (opts.role === "control") { lookups++; return result("control", "A facts"); }
    if (!turn.evidence?.includes("A facts")) return lookup;
    callbacks++;
    return result("router", "", { action: "reply" });
  });
  try {
    f.channels.receive(incoming("room-a", "A"));
    assert.equal(await f.app.poll(), 1);
    await f.app.waitForControl();
    assert.equal(f.store.pendingCount(), 1);
    assert.deepEqual(sent, []);
    assert.equal(await f.app.poll(), 0);
    await f.app.waitForControl();
    assert.deepEqual([lookups, callbacks], [1, 1]);
  } finally { await f.close(); }
});

test("slow Control lookup can send one meaningful interim reply; a direct no-change question still gets the result", async t => {
  const { open, sent } = await fixture(t);
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let lookups = 0;
  const f = open(async (options, turn) => {
    if (options.role === "control") {
      lookups++;
      started.resolve();
      await release.promise;
      return result("control", "No change; the release is still waiting on acceptance.");
    }
    assert.match(options.guidance ?? "", /direct question/);
    assert.match(turn.evidence?.join("\n") ?? "", /Reply clues for this source/);
    return turn.evidence?.includes("No change; the release is still waiting on acceptance.")
      ? reply("No change yet. Acceptance is still pending.")
      : result("router", "", { action: "control", instruction: "Check recorded release acceptance.", progressText: "I’m checking whether release acceptance has changed." });
  });
  try {
    f.channels.receive(incoming("room", "Bot, any update on release acceptance?"));
    await f.app.poll();
    await started.promise;
    assert.deepEqual(sent.map(x => [x.replyTo, x.text]), [["question", "I’m checking whether release acceptance has changed."]]);
    await f.app.poll();
    assert.equal(lookups, 1);
    assert.equal(sent.length, 1);
    release.resolve();
    await f.app.waitForControl();
    assert.deepEqual(sent.map(x => [x.replyTo, x.text]), [
      ["question", "I’m checking whether release acceptance has changed."],
      ["question", "No change yet. Acceptance is still pending."]
    ]);
    assert.equal(f.store.pendingCount(), 0);
  } finally { release.resolve(); await f.close(); }
});

test("same-room batch keeps ordinary conversation silent while replying to the adjacent direct question", async t => {
  const { open, sent } = await fixture(t);
  const f = open(async (options, turn) => {
    assert.equal(options.role, "router");
    assert.match(turn.objective, /Assess each batch item separately/);
    assert.match(turn.evidence?.join("\n") ?? "", /Position 2: Reply clues/);
    return result("router", "", { action: "batch", decisions: [
      {position: 1, decision: {action: "ignore"}},
      {position: 2, decision: {action: "reply", text: "The current candidate has not passed acceptance yet."}}
    ] });
  });
  try {
    f.channels.receive({...incoming("room", "Thanks for the update, everyone."), messageId: "chatter"});
    f.channels.receive(incoming("room", "Bot, did the current candidate pass acceptance?"));
    await f.app.poll();
    assert.deepEqual(sent.map(x => [x.replyTo, x.text]), [["question", "The current candidate has not passed acceptance yet."]]);
    assert.equal(f.store.pendingCount(), 0);
  } finally { await f.close(); }
});

// A deferred lookup is another Router entry point. Its current `lead`
// assignment must not disappear merely because evidence came from Control.
test("a completed Control lookup can route the original question to Lead exactly once", async t=>{
 const {open}=await fixture(t);let lookups=0,starts=0;
 const f=open(async (options,turn)=>{
  if(options.role==="control"){lookups++;return result("control","The missing source is now available");}
  if(options.role==="lead"){
   starts++;return result("lead","The fixture operation is complete",{decision:{kind:"close",reason:"No other work is required"}});
  }
  if(options.role==="review"||options.role==="goal-review")return result("review","",{accepted:true,finalApproved:true,reason:"Fixture result verified"});
  if(turn.evidence?.includes("The missing source is now available"))return result("router","",{action:"lead",title:"Complete the verified source request",instruction:"Complete the verified source request"});
  return lookup;
 });
 try{
  f.channels.receive(incoming("original-room","Complete the verified source request"));
  await f.app.poll();await f.app.waitForControl();await f.app.waitForWork();
  assert.equal(lookups,1);assert.equal(starts,1,"Router's valid Lead selection must start the task");assert.equal(f.ledger.tasks().length,1);
  const task=f.ledger.tasks()[0]!;assert.equal(task.source?.conversationId,"original-room");assert.equal(task.source?.messageId,"question");
  assert.equal(f.ledger.events(task.id).filter(e=>e.kind==="start").length,1);assert.equal(f.store.pendingCount(),0);
 }finally{await f.close();}
});
