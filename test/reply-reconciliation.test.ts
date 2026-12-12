import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { test } from "node:test";
import type { ChannelAdapter, InboundMessage, SendIntent } from "../src/channels/index.ts";
import { startService } from "../src/service.ts";
import type { ServiceOptions } from "../src/service.ts";

const source = { channel: "fixture", conversationId: "test-room" };
const incoming = (messageId: string): InboundMessage => ({
  ...source, messageId, senderId: "person", text: messageId, kind: "message",
  occurredAt: Date.now(), revision: "1"
});

async function reached(check: () => boolean) {
  for (let i = 0; !check() && i < 180; ++i) await wait(50);
  assert.ok(check());
}

test("pending Control progress replies reconcile after restart without re-sending or blocking Router", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-reply-recovery-"));
  const sent: SendIntent[] = [];
  const queries: string[] = [];
  let controlRuns = 0, routerRuns = 0, restarted = false;
  const { promise, resolve } = Promise.withResolvers<void>();
  const adapter: ChannelAdapter = {
    id: source.channel,
    async send(intent) {
      sent.push(intent);
      return { ...source, id: intent.id, state: "pending", providerId: intent.text };
    },
    async status(prior) {
      if (!restarted) return prior;
      queries.push(prior.id);
      await promise;
      const checked = { ...source, id: prior.id };
      return prior.providerId === "linked-failure" ? { ...checked, state: "failed" }
        : { ...checked, state: "sent", messageId: prior.providerId + "-sent" };
    }
  };
  const options: ServiceOptions = {
    dataDir, workspace: dataDir, adapters: [adapter], console: {},
    async run(options, turn) {
      if (options.role === "control") {
        controlRuns++;
        return { sessionId: "lookup", text: "Progress was checked", durationMs: 1 };
      }
      routerRuns++;
      const taskId = turn.message.startsWith("linked-") ? "known-task" : undefined;
      const output = turn.message === "new request" ? { action: "ignore" }
        : turn.objective.includes("completed Control lookup") ? { action: "reply", text: turn.message, taskId }
          : { action: "control", taskId };
      return { sessionId: "router", text: "", output, durationMs: 1 };
    }
  };
  let service = await startService(options);
  try {
    service.ledger.createTask({ id: "known-task", title: "A task already recorded", source: { ...source, messageId: "earlier-task" } });
    for (const id of ["standalone", "linked-success", "linked-failure"]) service.channels.receive(incoming(id));
    await reached(() => sent.length === 3 && service.channels.store.pendingCount() === 0);
    const operation = (key: string) => sent.find(intent => intent.text === key)!.id;
    for (const entry of sent) {
      assert.equal(entry.replyTo, entry.text);
      assert.equal(service.channels.store.receipt(entry.id)?.replySourceId, entry.text);
      assert.equal(service.channels.store.receipt(entry.id)?.state, "pending");
    }
    assert.equal(service.ledger.receipt(operation("standalone")), undefined);
    assert.equal(service.ledger.receipt(operation("linked-success"))?.outcome, "unknown");
    assert.equal(service.ledger.receipt(operation("linked-failure"))?.outcome, "unknown");
    const startingEvents = service.app.snapshot().events!;
    const originalSend = startingEvents.find(event => event.id === "send:" + operation("standalone"));
    assert.ok(originalSend?.traceId);
    assert.equal(startingEvents.find(event => event.id === "receipt:" + operation("standalone") + ":prepared")?.state, "unknown");
    const routedBefore = routerRuns;
    assert.equal(controlRuns, 3);

    await service.close();
    restarted = true;
    service = await startService(options);
    await reached(() => queries.length > 0);
    service.channels.receive(incoming("new request"));
    await reached(() => routerRuns === routedBefore + 1 && service.channels.store.pendingCount() === 0);
    assert.equal(queries.length, 1, "only one lookup in flight while the provider waits");
    resolve();
    await reached(() => service.app.snapshot().receipts?.filter(receipt => receipt.state === "sent" || receipt.state === "failed").length === 3);

    const states = new Map(service.app.snapshot().receipts?.map(receipt => [receipt.id, receipt.state]));
    assert.equal(states.get(operation("standalone")), "sent");
    assert.equal(states.get(operation("linked-success")), "sent");
    assert.equal(states.get(operation("linked-failure")), "failed");
    const confirmation = service.app.snapshot().events?.find(event => event.id === "receipt:" + operation("standalone") + ":sent");
    assert.equal(confirmation?.traceId, originalSend.traceId);
    assert.equal(confirmation?.state, "completed");
    assert.ok(confirmation.timingMs !== undefined && confirmation.timingMs >= 0);
    assert.equal(service.channels.store.receipt(operation("standalone"))?.replySourceId, "standalone");
    const successful = service.ledger.receipt(operation("linked-success"));
    assert.equal(successful?.source.messageId, "linked-success");
    assert.equal(successful?.messageId, "linked-success-sent");
    assert.equal(successful?.outcome, "sent");
    assert.equal(service.ledger.receipt(operation("linked-failure"))?.outcome, "failed");
    assert.equal(service.ledger.task("known-task")?.phase, "queued");

    assert.equal(sent.length, 3);
    assert.deepEqual(queries.toSorted(), sent.map(intent => intent.id).toSorted());
    assert.equal(controlRuns, 3, "no restarted Control session");
    assert.equal(routerRuns, routedBefore + 1, "only the new message starts Router again");
  } finally {
    resolve();
    await service.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});
