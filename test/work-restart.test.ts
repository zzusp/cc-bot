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
    id:"fixture", async send() { await checkpoint(); }
  }], run: async (options, turn, observe) => {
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
      return result("sdk-original-work", "Saved Work result");
    }
    if (stage === "returned") await checkpoint();
    return result("before-exit-review", "", {accepted:true, reason:"Verified"});
  }});
  if (stage === "delivery-not-started") service.channels.send = checkpoint;
  service.channels.receive({channel:"fixture",conversationId:"room",messageId:"original",senderId:"user",
    text:"Start",kind:"message",revision:"1",occurredAt:Date.now()});
`;

async function waitUntil(check: () => boolean, message: string) {
  for (let i = 0; i < 100; i++) {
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

for (const stage of ["running", "returned", "reviewed", "delivery-not-started", "delivery-started"]) {
  test(`Host restart preserves ${stage} Work without repeating completed or uncertain effects`, async t => {
    const dataDir = await mkdtemp(join(tmpdir(), "cc-work-restart-"));
    t.after(() => rm(dataDir, { recursive:true,force:true }));
    await exitAt(stage, dataDir);
    const before = new TaskLedger(join(dataDir, "tasks.sqlite"));
    const [original] = before.tasks();
    assert.equal(original.sessions.work, "sdk-original-work");
    assert.equal(original.phase, stage === "running" ? "running" : "completed");
    assert.equal(original.review?.accepted, ["reviewed", "delivery-not-started", "delivery-started"].includes(stage) ? true : undefined);
    before.close();

    const calls: string[] = [];
    let resume: string | undefined;
    let sends = 0;
    const service = await startService({ dataDir, workspace:join(dataDir,"workspace"), adapters:[{
      id:"fixture", async send(intent) {
        sends++;
        return { id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"unexpected-send" };
      }
    }], run:async (options, turn) => {
      const result = (sessionId: string, text = "", output?: unknown) => ({sessionId,text,output,durationMs:0});
      if (options.role === "work") {
        calls.push("work");
        resume = options.resume;
        assert.match(turn.evidence?.join("\n") ?? "", /effect is unknown/);
        return result("sdk-original-work", "Resumed from verified state");
      }
      if (options.role === "review") {
        calls.push("review");
        assert.equal(turn.message, "Start");
        assert.ok(turn.evidence?.includes("Assigned Work instruction: " +
          (stage === "running" ? "Inspect prior effects before next step" : "Verify exact condition")));
        return result("after-restart-review", "", {accepted:true,reason:"Verified"});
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
    }});
    try {
      if (stage === "running") {
        assert.equal(service.ledger.task(original.id)?.interruption?.reason, "unknown-effect");
        assert.deepEqual(calls, []);
        service.channels.receive({channel:"fixture",conversationId:"room",messageId:"next",replyTo:"original",
          senderId:"user",text:"Continue original",kind:"message",revision:"1",occurredAt:Date.now()});
      }
      if (stage === "delivery-started") {
        await service.app.reconcileDeliveries();
        await service.app.waitForWork();
        assert.deepEqual(calls, []);
        assert.equal(service.ledger.task(original.id)?.phase, "completed");
        assert.equal(service.ledger.receipt(original.work!.eventId + ":delivery")?.outcome, "unknown");
      } else {
        const phase = stage === "delivery-not-started" ? "delivered" : "closed";
        await waitUntil(() => service.ledger.task(original.id)?.phase === phase, "The task stalled after host restart");
        assert.deepEqual(calls, stage === "running" ? ["work","review","deliver"]
          : stage === "returned" ? ["review","deliver"] : ["deliver"]);
        assert.equal(service.ledger.task(original.id)?.sessions.work, "sdk-original-work");
        assert.equal(resume, stage === "running" ? "sdk-original-work" : undefined);
      }
      assert.equal(sends, stage === "delivery-not-started" ? 1 : 0);
    } finally {
      await service.close();
    }
  });
}
