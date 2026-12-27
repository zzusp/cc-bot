import assert from "node:assert/strict";
import test from "node:test";
import { buildEventIndex } from "../src/event-index.ts";

test("event index exposes every authoritative stream without semantic filtering", () => {
  const index = JSON.parse(buildEventIndex("/data/cc-bot", {
    taskId: "task-1", traceId: "trace-1", role: "work", event: "reviewed-result"
  }, [{ kind: "source", value: "msg-1" }]));
  assert.equal(index.version, 1);
  assert.deepEqual(index.scope, { taskId: "task-1", traceId: "trace-1", role: "work", event: "reviewed-result" });
  assert.deepEqual(index.references, [{ kind: "source", value: "msg-1" }]);
  assert.deepEqual(Object.keys(index.stores).sort(), ["channelInbox", "channelReceipts", "consoleEvents", "receipts", "taskEvents", "tasks"].sort());
  assert.match(index.stores.taskEvents.query, /ORDER BY seq/);
  assert.match(index.stores.consoleEvents.query, /traceId/);
  for (const store of Object.values(index.stores)) assert.match(store.path, /cc-bot/);
});

