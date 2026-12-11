import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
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

test("a service restart closes already-confirmed delivery and persists explicit rejection without re-sending", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-delivery-recovery-"));
  const operatorLedger = new TaskLedger(join(dataDir, "tasks.sqlite"));
  const operatorChannels = new ChannelStore(join(dataDir, "channels.sqlite"));
  const source = { channel: "fixture", conversationId: "fixture-room", messageId: "original" };
  for (const id of ["confirmed", "rejected"]) {
    operatorLedger.createTask({ id, title: id, source });
    operatorLedger.record(id, { kind: "link-session", role: "work", sessionId: "work-" + id });
    const task = operatorLedger.record(id, { kind: "work-complete", sessionId: "work-" + id, result: id });
    operatorLedger.recordReceipt({
      id: "op-" + id, taskId: id, source, final: true, workEventId: task.work!.eventId,
      outcome: id === "confirmed" ? "sent" : "unknown", ...(id === "confirmed" && { messageId: "delivered-id" })
    });
  }
  operatorChannels.reserve({ ...source, id: "op-rejected", state: "pending", providerId: "remote-rejected" });
  operatorChannels.close();
  operatorLedger.close();

  const queries: string[] = [];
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
    async run() { return { sessionId: "router", text: "", output: { action: "ignore" }, durationMs: 1 }; }
  });
  try {
    await reached(() => service.ledger.receipt("op-rejected")?.outcome === "failed");
    assert.equal(service.ledger.task("confirmed")?.phase, "delivered");
    assert.equal(service.ledger.task("rejected")?.phase, "completed");
    assert.equal(service.ledger.receipt("op-confirmed")?.messageId, "delivered-id");
    assert.deepEqual(service.ledger.pendingDeliveries(), []);
    assert.deepEqual(queries, ["op-rejected"]);
    assert.equal(sends, 0);
    assert.equal(service.app.snapshot().receipts?.find(r => r.id === "op-rejected")?.state, "failed");
  } finally {
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
