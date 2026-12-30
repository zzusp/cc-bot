import { withReplyReview } from "./fixtures/reply-review.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { startService } from "../src/service.ts";
import { TaskLedger } from "../src/ledger/index.ts";

const crashWorker = `
  import { join } from "node:path";
  import { startService } from "./src/service.ts";
  const [stage, dataDir] = process.argv.slice(1);
  const checkpoint = async () => {
    console.log("checkpoint");
    await new Promise(() => {});
  };
  const result = (sessionId, text = "", output) => ({ sessionId, text, output, durationMs: 0 });
  const service = await startService({ dataDir, workspace:join(dataDir,"workspace"), adapters:[{
    id:"fixture", async send(intent) {
      if (intent.id.endsWith(":ack")) return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"early-ack"};
      await checkpoint();
    }
  }], run: async (options, turn, observe) => {
    if (options.replyReview) return result("crash-reply-review", "", {accepted:true,text:turn.message,reason:"Fixture approved"});
    if (options.role === "router") {
      if (turn.objective.startsWith("The attached work")) {
        if (stage === "reviewed") await checkpoint();
        return result("router", "", { action:"reply", text:"Saved result" });
      }
      return result("router", "", {action:"work", title:"Original task", instruction:"Verify exact condition"});
    }
    if (options.role === "work") {
      observe?.({type:"system",subtype:"init",session_id:"sdk-original-work"});
      if (stage === "running") await checkpoint();
      return result("sdk-original-work", stage.startsWith("delivery-") ? "Saved result" : "Saved Work result");
    }
    if (stage === "returned") await checkpoint();
    return result("before-exit-review", "", {accepted:true, ...(stage.startsWith("delivery-") && {finalApproved:true}), reason:"Verified"});
  }});
  if (stage === "delivery-not-started") {
    const send = service.channels.send.bind(service.channels);
    service.channels.send = async intent => intent.id.endsWith(":ack") ? send(intent) : checkpoint();
  }
  service.channels.receive({channel:"fixture",conversationId:"room",messageId:"original",senderId:"user",
    text:"Start",kind:"message",revision:"1",occurredAt:Date.now()});
`;

async function waitUntil(check: () => boolean, message: string) {
  // Runner startup can exceed 5s under CI load; exit as soon as the real checkpoint arrives.
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    if (check()) return;
    await sleep(50);
  }
  assert.fail(message);
}

async function exitAt(stage: string, dataDir: string) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", crashWorker, stage, dataDir]);
  const exit = once(child, "exit");
  let observed = "";
  child.stdout.on("data", chunk => observed += chunk);
  child.stderr.on("data", chunk => observed += chunk);
  try {
    await waitUntil(() => observed.includes("checkpoint") || child.exitCode !== null, "Host never reached its checkpoint");
    assert.match(observed, /checkpoint/);
  } finally {
    child.kill("SIGKILL");
    await exit;
  }
}

test("service restart does not turn an open settlement into unknown-effect", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-settlement-restart-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const ledger = new TaskLedger(join(dataDir, "tasks.sqlite"));
  ledger.createTask({ id: "round-settlement", title: "Autonomous round", source: {
    channel: "fixture", conversationId: "room", messageId: "request"
  } });
  ledger.record("round-settlement", { kind: "start", roundId: "round-1", scheduleId: "autonomous-work" });
  ledger.record("round-settlement", { kind: "settlement", value: {
    roundId: "round-1", inputSeq: 0, attempts: 0, state: "open", sessionId: "work-session",
    decision: { kind: "quiet_close", scope: "round", reason: "Round result recorded." }
  } });
  ledger.close();
  const service = await startService({ dataDir, workspace: join(dataDir, "workspace"), adapters: [], run: async () => {
    throw new Error("No model turn should be started for this restart check");
  } });
  try {
    assert.equal(service.ledger.task("round-settlement")?.interruption, undefined);
  } finally {
    await service.close();
  }
});

for (const stage of ["running", "returned", "reviewed", "delivery-not-started", "delivery-started"]) {
  test(`Host restart preserves ${stage} Work without repeating completed or uncertain effects`, async t => {
    const dataDir = await mkdtemp(join(tmpdir(), "cc-work-restart-"));
    t.after(() => rm(dataDir, { recursive:true,force:true }));
    await exitAt(stage, dataDir);
    const before = new TaskLedger(join(dataDir, "tasks.sqlite"));
    const [original] = before.tasks();
    assert.equal(original.sessions.work, "sdk-original-work");
    assert.equal(original.phase, "running");
    assert.equal(original.review?.accepted, ["reviewed", "delivery-not-started", "delivery-started"].includes(stage) ? true : undefined);
    if (stage === "delivery-not-started" || stage === "delivery-started")
      assert.equal(original.review?.finalApproved, true);
    before.close();

    const calls: string[] = [];
    let resume: string | undefined;
    let sends = 0;
    const sentTexts:string[] = [];
    const service = await startService({ dataDir, workspace:join(dataDir,"workspace"), adapters:[{
      id:"fixture", async send(intent) {
        sends++;
        sentTexts.push(intent.text);
        return { id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"unexpected-send" };
      }
    }], run:withReplyReview(async (options, turn) => {
      const result = (sessionId: string, text = "", output?: unknown) => ({sessionId,text,output,durationMs:0});
      if (options.role === "work" && options.readOnlyProgress) {
        assert.equal(stage, "running");
        assert.equal(options.resume, "sdk-original-work");
        assert.equal(JSON.parse(turn.message).reason, "unknown-effect");
        assert.equal(turn.task, original.id);
        calls.push("lead-patrol");
        return result("sdk-original-work", "", {action:"ignore"});
      }
      if (options.role === "work") {
        calls.push("work");
        resume = options.resume;
        assert.match(turn.evidence?.join("\n") ?? "", /unknown-effect/);
        return result("sdk-original-work", "Resumed from verified state");
      }
      if ((options.role === "review" || options.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"The fixture internal result is fully verified."});
      if ((options.role === "review" || options.role === "goal-review")) {
        calls.push("review");
        assert.equal(turn.message, "Start");
        assert.ok(!turn.evidence?.some(e=>e.includes("Assigned Work instruction:")));
        return result("after-restart-review", "", {accepted:true,reason:"Verified internal result, pending ending decision"});
      }
      if (turn.objective.startsWith("The attached work")) {
        calls.push("deliver");
        return result("router", "", stage === "delivery-not-started"
          ? {action:"reply",text:"One verified result"} : {action:"close",instruction:"Internal result verified"});
      }
      if (turn.message === "Continue original") {
        return result("router", "", {action:"work",taskId:original.id,instruction:"Inspect prior effects before next step"});
      }
      return result("router", "", {action:"ignore"});
    })});
    try {
      if (stage === "running") {
        assert.equal(service.ledger.task(original.id)?.interruption?.reason, "unknown-effect");
        await waitUntil(() => calls.includes("lead-patrol"), "The original Lead did not inspect the restart notice");
        assert.deepEqual(calls, ["lead-patrol"]);
        assert.equal(sends, 0);
        service.channels.receive({channel:"fixture",conversationId:"room",messageId:"next",replyTo:"original",
          senderId:"user",text:"Continue original",kind:"message",revision:"1",occurredAt:Date.now()});
      }
      if (stage === "delivery-started") {
        await service.app.reconcileDeliveries();
        await service.app.waitForWork();
        assert.deepEqual(calls, []);
        assert.equal(service.ledger.task(original.id)?.phase, "running");
        assert.equal(service.ledger.receipt(original.work!.eventId + ":delivery")?.outcome, "unknown");
      } else {
        const phase = stage === "delivery-not-started" ? "delivered" : "closed";
        await waitUntil(() => service.ledger.task(original.id)?.phase === phase, "The task stalled after host restart");
        assert.deepEqual(calls, stage === "running" ? ["lead-patrol","work","review","deliver"]
          : stage === "returned" ? ["review","deliver"] : stage === "delivery-not-started" ? [] : ["deliver"]);
        assert.equal(service.ledger.task(original.id)?.sessions.work, "sdk-original-work");
        assert.equal(resume, stage === "running" ? "sdk-original-work" : undefined);
      }
      assert.equal(sends, stage === "delivery-not-started" ? 1 : 0);
      if (stage === "delivery-not-started") assert.deepEqual(sentTexts, ["Saved result"]);
    } finally {
      await service.close();
    }
  });
}
