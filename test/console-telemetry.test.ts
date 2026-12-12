import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { observeSdkEvents, startConsole, type ConsoleEvent } from "../src/console/index.ts";

const at = "2026-12-12T01:20:00.000Z";

test("console explains elapsed request stages, sources, and missing data without crossing IDs", async t => {
  const base = { at, role: "router", traceId: "chain-a" } as const;
  const rows = [
    { ...base, id: "end-a", kind: "model.end", label: "end", requestId: "a", timingMs: 280, timingSource: "host" },
    { ...base, id: "usage-a", kind: "model.output", label: "usage", requestId: "a", usage: { source: "provider", outputTokens: 12 } },
    { ...base, id: "estimate-a", kind: "model.output", label: "estimate", requestId: "a", usage: { source: "estimated", inputTokens: 400 } },
    { ...base, id: "old-usage-a", kind: "model.output", label: "old usage", requestId: "a", usage: { source: "provider", outputTokens: 4 } },
    { ...base, id: "end-b", kind: "model.end", label: "response without start", requestId: "b", timingMs: 380, timingSource: "host" },
    { ...base, id: "first-a", kind: "model.first-content", label: "first", requestId: "a", timingMs: 60, timingSource: "host" },
    { ...base, id: "a", kind: "model.response", label: "start", requestId: "a", timingMs: 740, timingSource: "sdk",
      usage: { source: "provider", inputTokens: 23, cacheReadTokens: 100, cacheWriteTokens: 0 }, privatePayload: "hidden" },
    { ...base, id: "compaction", kind: "session.compact", label: "compact", timingMs: 125, timingSource: "sdk", compact: { trigger: "auto", beforeTokens: 900 } },
    { ...base, id: "router-q", kind: "router.queue", label: "queue", timingMs: 52, timingSource: "host" },
    { ...base, id: "channel-a", kind: "channel.inbox", label: "ingress", timingMs: 0, timingSource: "host" },
    { ...base, id: "channel-b", kind: "channel.reply", label: "delivery", traceId: "chain-b", state: "unknown" }
  ] as const satisfies readonly (ConsoleEvent & { privatePayload?: string })[];
  const operator = await startConsole({ snapshot: () => ({ events: rows }) });
  t.after(() => operator.close());
  const response = await fetch(operator.url + "/api/snapshot");
  const body = await response.text();
  assert.doesNotMatch(body, /privatePayload|hidden/);
  const value = JSON.parse(body);
  const [a, b] = value.modelRequests;
  assert.equal(a.requestId, "a");
  assert.deepEqual(a.firstResponse, { ms: 740, source: "sdk" });
  assert.deepEqual(a.firstContent, { ms: 60, source: "host" });
  assert.deepEqual(a.streamEnd, { ms: 280, source: "host" });
  assert.deepEqual(a.usageBySource, [
    { source: "provider", inputTokens: 23, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 12 },
    { source: "estimated", inputTokens: 400 }
  ]);
  assert.equal(b.requestId, "b");
  assert.equal(b.firstResponse, undefined);
  assert.equal(b.firstContent, undefined);
  assert.deepEqual(b.usageBySource, []);
  assert.deepEqual(value.compactions[0], {
    id: "compaction", at, role: "router", traceId: "chain-a", trigger: "auto", beforeTokens: 900, timing: { ms: 125, source: "sdk" }
  });
  assert.deepEqual(value.traces[0].stages.slice(0, 3).map(({ kind }: ConsoleEvent) => kind),
    ["channel.inbox", "router.queue", "model.response"]);
  assert.equal(value.traces[0].stages[0].timing.ms, 0);
  assert.equal(value.traces[1].stages[0].state, "unknown");

  const js = await (await fetch(operator.url + "/console.js")).text();
  const node = (): any => ({
    textContent: "", hidden: false, dataset: {}, children: [],
    append(...items: any[]) { this.children.push(...items); },
    replaceChildren(...items: any[]) { this.children = items; },
    addEventListener() {}
  });
  const nodes = new Map<string, ReturnType<typeof node>>();
  const document = { createElement: node, getElementById: (id: string) => {
    if (!nodes.has(id)) nodes.set(id, node());
    return nodes.get(id);
  } };
  await new Promise<void>(resolve => {
    runInNewContext(js, { document, fetch: async () => ({
      status: 200, ok: true, headers: { get: () => null }, json: async () => value
    }), setTimeout: resolve });
  });
  assert.match(JSON.stringify(nodes.get("model-requests")), /供应商未缓存输入 23 tokens/);
  assert.match(JSON.stringify(nodes.get("model-requests")), /开始至首段 无记录/);
  assert.match(JSON.stringify(nodes.get("compactions")), /SDK 压缩后 无记录/);
  assert.match(JSON.stringify(nodes.get("traces")), /效果未确认|unknown/);
});

test("parallel SDK streams stay on their request, and an ambiguous overlap does not poison later requests", () => {
  const project = observeSdkEvents({ role: "review", taskId: "one", traceId: "trace" });
  const emit = (uuid: string, type: string, parent_tool_use_id: string | null = null, detail = {}) => project({
    type: "stream_event", uuid, session_id: "s", parent_tool_use_id, ttft_ms: 77, event: { type, ...detail }
  } as SDKMessage);
  const start = (id: string, parent?: string) =>
    emit(id, "message_start", parent, { message: { usage: { input_tokens: 3 } } });
  assert.equal(start("root")[0].requestId, "root");
  assert.equal(start("background", "agent")[0].requestId, "background");
  assert.equal(emit("f", "content_block_delta", "agent")[0].requestId, "background");
  assert.equal(emit("e", "message_stop", "agent")[0].requestId, "background");
  const usage = emit("u", "message_delta", null, { usage: { input_tokens: 9, cache_read_input_tokens: 0 } });
  assert.equal(usage[0].requestId, "root");
  assert.equal(usage[0].usage?.inputTokens, 9);
  assert.equal(usage[0].usage?.cacheReadTokens, 0);
  assert.equal(usage[0].traceId, "trace");

  start("overlap");
  assert.equal(emit("ambiguous", "message_stop")[0].requestId, undefined);
  assert.equal(emit("ambiguous-2", "message_stop")[0].requestId, undefined);
  start("clean");
  assert.equal(emit("clean-content", "content_block_delta")[0].requestId, "clean");
  assert.equal(emit("clean-end", "message_stop")[0].requestId, "clean");
});
