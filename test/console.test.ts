import assert from "node:assert/strict";
import test from "node:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { eventPageSize, startConsole, summarizeSdkEvent } from "../src/console/index.ts";
import type { ConsoleEvent, ConsoleSnapshot } from "../src/console/index.ts";

const at = "2026-12-01T12:00:00.000Z";

test("web console returns bounded observed facts and only changed snapshots", async t => {
  const events: ConsoleEvent[] = Array.from({ length: 55 }, (_, i) => ({
    id: String(i), at, kind: "model.response", label: "Model response", requestId: "request-" + i,
    timingMs: 17, timingSource: "sdk",
    usage: { source: "provider", inputTokens: 27, cacheReadTokens: 3 }
  }));
  const snapshot = {
    roles: [{ role: "router", status: "running", prompt: "secret transcript" }],
    inbox: { queued: 2, processing: 1, body: "secret message" },
    tasks: [{ id: "task-1", title: "Example", status: "completed", result: "private output" }],
    receipts: [
      { id: "r1", kind: "reply", state: "prepared", at, raw: "private receipt" },
      { id: "r2", kind: "delivery", state: "sent", at }
    ],
    events,
    sdk: { bearer: "secret" }
  } as const;
  let queued = 2;
  const console = await startConsole({ snapshot: (): ConsoleSnapshot => ({ ...snapshot, inbox: { ...snapshot.inbox, queued } }) });
  t.after(() => console.close());

  const shell = await fetch(console.url);
  assert.equal(shell.status, 200);
  assert.match(await shell.text(), /收件箱/);
  const browserCode = await fetch(console.url + "/console.js");
  assert.match(await browserCode.text(), /prepared:"仅已登记",sent:"渠道确认发送"/);

  const response = await fetch(console.url + "/api/snapshot");
  assert.equal(response.status, 200);
  const payload = await response.text();
  assert.doesNotMatch(payload, /secret|private output|private receipt/);
  const view = JSON.parse(payload);
  assert.deepEqual(view.inbox, { queued: 2, processing: 1 });
  assert.deepEqual(view.tasks, [{ id: "task-1", title: "Example", status: "completed" }]);
  assert.deepEqual(view.receipts.map((record: { state: string }) => record.state), ["prepared", "sent"]);
  assert.equal(view.events.length, eventPageSize);
  assert.deepEqual(view.events[0].usage, { source: "provider", inputTokens: 27, cacheReadTokens: 3 });
  assert.equal(view.events[0].timingSource, "sdk");
  assert.equal(view.hasHistory, false);

  const etag = response.headers.get("etag");
  assert.ok(etag);
  const unchanged = await fetch(console.url + "/api/snapshot", { headers: { "If-None-Match": etag } });
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), "");
  queued = 1;
  const changed = await fetch(console.url + "/api/snapshot", { headers: { "If-None-Match": etag } });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("etag"), etag);
  assert.equal(JSON.parse(await changed.text()).inbox.queued, 1);
  const head = await fetch(console.url + "/api/snapshot", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  assert.equal((await fetch(console.url + "/", { method: "POST" })).status, 405);
  assert.equal((await fetch(console.url + "/api/events")).status, 404);
});

test("history requests forward the cursor and fixed page size on demand", async t => {
  const queries: [string | undefined, number][] = [];
  const console = await startConsole({
    snapshot: () => ({ events: [{ id: "recent", at, kind: "session.start", label: "Started" }] }),
    history(before, limit) {
      queries.push([before, limit]);
      if (before !== "recent") return { events: [] };
      const older = { id: "old", at, kind: "tool.call", label: "Read", privatePayload: "raw document" };
      return { events: [older], nextCursor: "old" };
    }
  });
  t.after(() => console.close());
  assert.equal((await (await fetch(console.url + "/api/snapshot")).json()).hasHistory, true);
  assert.deepEqual(queries, []);
  const page = await (await fetch(console.url + "/api/events?before=recent")).json();
  assert.deepEqual(page, { events: [{ id: "old", at, kind: "tool.call", label: "Read" }], nextCursor: "old" });
  const last = await (await fetch(console.url + "/api/events?before=old")).json();
  assert.deepEqual(last, { events: [] });
  assert.deepEqual(queries, [["recent", eventPageSize], ["old", eventPageSize]]);
});

test("browser authentication covers both the page and the read API", async t => {
  await assert.rejects(startConsole({ host: "0.0.0.0", snapshot: () => ({}) }), /token is required/);
  const console = await startConsole({
    host: "0.0.0.0", token: "demo-only", snapshot: () => { throw new Error("private context"); }
  });
  t.after(() => console.close());
  const url = console.url.replace("0.0.0.0", "127.0.0.1");
  const anonymous = await fetch(url);
  assert.equal(anonymous.status, 401);
  assert.match(anonymous.headers.get("www-authenticate") ?? "", /^Basic/);
  assert.equal((await fetch(url + "/api/snapshot")).status, 401);
  const headers = { Authorization: "Basic " + Buffer.from("operator:demo-only").toString("base64") };
  assert.equal((await fetch(url, { headers })).status, 200);
  const failure = await fetch(url + "/api/snapshot", { headers });
  assert.equal(failure.status, 503);
  assert.deepEqual(await failure.json(), { error: "Console data unavailable" });
});

test("SDK event projection preserves call outcomes, background completion and observed metrics", () => {
  const context = { at, role: "work", taskId: "task-1", requestId: "request-1" } as const;
  const observe = (event: unknown) => summarizeSdkEvent(event as SDKMessage, context);
  const rows = [
    ...observe({ type: "assistant", uuid: "u1", message: { content: [
      { type: "tool_use", id: "tool-1", name: "Read", input: { file_path: "private-path" } },
      { type: "text", text: "private-answer" }
    ] } }),
    ...observe({ type: "user", message: { content: [
      { type: "tool_result", tool_use_id: "tool-1", is_error: true, content: "private-error" },
      { type: "tool_result", tool_use_id: "tool-2", is_error: false, content: "private-document" }
    ] } }),
    ...observe({ type: "system", subtype: "task_started", uuid: "u2", tool_use_id: "workflow-1", description: "private-description" }),
    ...observe({ type: "system", subtype: "task_notification", uuid: "u3", tool_use_id: "workflow-1", status: "completed", summary: "private-summary" }),
    ...observe({ type: "stream_event", uuid: "u4", ttft_ms: 117, event: {
      type: "message_start", message: { usage: { input_tokens: 120, cache_read_input_tokens: 80 } }
    } }),
    ...observe({ type: "stream_event", uuid: "u5", event: { type: "message_delta", usage: { output_tokens: 12 } } }),
    ...observe({ type: "stream_event", uuid: "u6", event: { type: "message_stop" } }),
    ...observe({ type: "system", subtype: "compact_boundary", uuid: "u7", compact_metadata: {
      trigger: "auto", pre_tokens: 180, post_tokens: 70, duration_ms: 453
    } }),
    ...observe({ type: "result", subtype: "error_max_turns", uuid: "u8", duration_ms: 1430, errors: ["private-errors"] }),
  ];
  assert.deepEqual(rows.slice(0, 5).map(row => [row.callId, row.state]), [
    ["tool-1", "running"], ["tool-1", "failed"], ["tool-2", "completed"],
    ["workflow-1", "running"], ["workflow-1", "completed"]
  ]);
  assert.deepEqual(rows[5].usage, { source: "provider", inputTokens: 120, cacheReadTokens: 80, cacheWriteTokens: undefined });
  assert.equal(rows[5].timingMs, 117);
  assert.equal(rows[6].usage?.outputTokens, 12);
  assert.equal(rows[7].kind, "model.end");
  assert.deepEqual(rows[8].compact, { trigger: "auto", beforeTokens: 180, afterTokens: 70 });
  assert.equal(rows[9].code, "error_max_turns");
  assert.ok(rows.every(row => row.requestId === "request-1"));
  assert.doesNotMatch(JSON.stringify(rows), /private-/);
});
