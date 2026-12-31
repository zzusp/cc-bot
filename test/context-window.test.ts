import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebAPI } from "../src/console/web-api.ts";
import assert from "node:assert/strict";
import test from "node:test";
import type { ConsoleEvent } from "../src/console/index.ts";
import { ConsoleHistory } from "../src/console/history.ts";
import { projectContextWindow, windowCategories } from "../src/console/context-window.ts";
import type { SDKControlGetContextUsageResponse } from "@anthropic-ai/claude-agent-sdk";

test("Context uses SDK session estimates, or actual provider input without inventing a limit", () => {
  const store = new ConsoleHistory(":memory:");
  try {
    const base = { at: "2026-12-14T00:00:00Z", role: "router" as const };
    const provider: ConsoleEvent = {...base, id: "p", kind: "model.output", label: "Input", requestId: "request",
      usage: { source: "provider", inputTokens: 0, cacheReadTokens: 24, cacheWriteTokens: 3 } };
    store.append([provider, ...Array.from({length: 80}, (_, i): ConsoleEvent => ({
      ...base, id: "event" + i, kind: "tool.call", label: "Unrelated" }))]);
    assert.deepEqual(projectContextWindow(store.contextEvents("router")), {
      status: "ready", basis: "last-provider-input", tokens: 27, requestAt: base.at
    });
    const window = { compactId: "sample", estimatedTokens: 30, maxTokens: 100, autoCompactEnabled: true,
      categories: [{key: "messages", tokens: 11}] };
    store.append([
      {...base, id: "auto", kind: "session.compact", label: "Automatic", compact: {trigger: "auto", beforeTokens: 68, afterTokens: 14}},
      {...base, id: "manual", kind: "session.compact", label: "Manual", compact: {trigger: "manual", beforeTokens: 20}},
      { ...base, id: "w", kind: "session.context", label: "SDK", contextWindow: window }
    ]);
    assert.deepEqual(projectContextWindow(store.contextEvents("router")), {
      status: "ready", basis: "sdk-session-estimate", tokens: 30, sdkWindow: 100, categories: window.categories,
      lastAutoCompact: {at: base.at, beforeTokens: 68, afterTokens: 14},
      requestAt: base.at, providerInput: {tokens: 27, at: base.at, sameRequest: false}
    });
    assert.equal(projectContextWindow(store.contextEvents("router"), undefined, "70").configuredSdkWindow, 70);
    const withoutSample = projectContextWindow([provider], undefined, "472000");
    assert.equal(withoutSample.configuredSdkWindow, 472000);
    assert.equal("contextWindow" in withoutSample, false);
    store.append(Array.from({length: 70}, (_, i) => ({ ...provider, id: "usage-" + i })));
    assert.equal(projectContextWindow(store.contextEvents("router")).lastAutoCompact?.beforeTokens, 68);
    store.append([{ ...provider, id: "work-provider", role: "work", taskId: "task-a" }]);
    assert.equal(projectContextWindow(store.contextEvents("work", "task-a")).status, "ready");
    assert.equal(projectContextWindow(store.contextEvents("work", "task-b")).status, "unavailable");
  } finally { store.close(); }
});

test("SDK window sections exclude reserves, free space and deferred tools", () => {
  const usage = { totalTokens: 17, categories: [
    { id: "messages", kind: "used", tokens: 11 },
    { id: "system_tools", kind: "used", tokens: 5 },
    { id: "free_space", kind: "free", tokens: 110 },
    { id: "compact_buffer", kind: "buffer", tokens: 7 },
    { id: "mcp_tools", kind: "deferred", tokens: 20 }
  ] } as SDKControlGetContextUsageResponse;
  assert.deepEqual(windowCategories(usage), [{ key: "messages", tokens: 11 }, { key: "systemTools", tokens: 5 }]);
  assert.deepEqual(windowCategories({...usage, totalTokens: 12}), []);
});

test("a task context window reads the latest saved Lead input after console history rotates", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-context-history-"));
  const history = new ConsoleHistory(":memory:");
  t.after(async () => { history.close(); await rm(dataDir, { recursive: true, force: true }); });
  const sessionId = "17b397d1-eda5-44ba-912c-e231f2fa678a";
  const foreignId = "17b397d1-eda5-44ba-912c-e231f2fa678b";
  const taskRows = new Map([
    ["old", {id: "old", sessions: {lead: sessionId}}],
    ["missing", {id: "missing", sessions: {lead: foreignId}}],
    ["never-started", {id: "never-started", sessions: {lead: undefined}}]
  ]);
  const dir = join(dataDir, "claude", "projects", "fixture");
  await mkdir(dir, { recursive: true });
  const base = { id: "before-trim", at: "2026-12-14T01:00:00.000Z", kind: "session.context",
    label: "SDK", role: "lead" as const, taskId: "old",
    contextWindow: { compactId: "latest", estimatedTokens: 222, maxTokens: 1000, autoCompactEnabled: true,
      categories: [{ key: "messages", tokens: 222 }] } };
  history.append([base, ...Array.from({length: 2_000}, (_, i) => ({
    at: base.at, id: "other-" + i, role: "router" as const, kind: "tool.call", label: "Other"
  }))]);
  assert.equal(history.contextEvents("lead", "old").length, 0);

  const row = (id: string, timestamp: string, values: object, attrs: object = {}, model = "fixture") =>
    JSON.stringify({type: "assistant", sessionId, timestamp, ...attrs, message:{id,model,usage:values,content:[{type:"text",text:"never projected"}]}}) + "\n";
  const requestAt = "2026-12-14T00:59:00.000Z";
  const recorded = {input_tokens: 12, cache_read_input_tokens: 34, cache_creation_input_tokens: 5, output_tokens: 99};
  const later = "2026-12-14T01:00:00.000Z";
  await writeFile(join(dir, sessionId + ".jsonl"), row("old-request", base.at, {...recorded,input_tokens: 10}) +
    row("current-request", requestAt, recorded) +
    row("foreign", later, recorded, {sessionId: foreignId}) + row("side", later, recorded, {isSidechain: true}) +
    row("synthetic", later, recorded, {}, "<synthetic>") +
    row("incomplete-counts", later, {input_tokens: 150}) + row("uncommitted", later, recorded).trimEnd());

  const {api} = createWebAPI({ dataDir, workspace: dataDir, knowledge: { skillsDir: dataDir }, options: {env: {CLAUDE_CODE_AUTO_COMPACT_WINDOW: "1000"}},
    adapters: [], ledger: {task: (id: string) => taskRows.get(id)}, history,
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const get = async (path: string) => (await api({
    method:"GET", path, query:new URLSearchParams(), base:"http://localhost", sessionId:"test", body:async()=>null,
  }))?.value;
  assert.deepEqual(await get("/tasks/old/context-window"), {
    status:"ready", reason:undefined, basis:"last-provider-input", configuredSdkWindow:1000, tokens:51, requestAt
  });
  assert.deepEqual(await get("/tasks/missing/context-window"), {status:"unavailable", reason:undefined, configuredSdkWindow:1000});
  assert.deepEqual(await get("/tasks/never-started/context-window"), {status:"unavailable", reason:"task-not-started", configuredSdkWindow:1000});
  assert.deepEqual(await get("/router/context-window"), {status:"unavailable", reason:undefined, configuredSdkWindow:1000});
  history.append([{...base, id:"after-trim"},
    {...base, id:"team-different-window", role:"work", contextWindow:{...base.contextWindow, estimatedTokens:999}}]);
  assert.deepEqual(await get("/tasks/old/context-window"), {
    status:"ready", basis:"sdk-session-estimate", tokens:222, configuredSdkWindow:1000, sdkWindow:1000,
    requestAt:base.at, categories:base.contextWindow.categories
  });
});
