import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import type { PostToolUseFailureHookInput, SDKMessage, StopFailureHookInput } from "@anthropic-ai/claude-agent-sdk";
import { createSdkFailureDiagnostics, nativeToolResultId } from "../src/console/failures.ts";
import { observeSdkEvents, projectEvent, type ConsoleEvent } from "../src/console/index.ts";
import { openConversation } from "../src/conversation.ts";
import { fixture } from "./sdk-fixture.ts";
import { openRoleRunner } from "../src/role-runner.ts";

test("hook diagnostics join the original result by session and call, with redacted detail", async () => {
  const d = createSdkFailureDiagnostics({ API_KEY: "fixture-opaque-secret" });
  await d.hooks.PostToolUseFailure[0]!.hooks[0]!({
    hook_event_name: "PostToolUseFailure", session_id: "correct", tool_use_id: "same-id", tool_name: "Read",
    error: "Read failed: fixture-opaque-secret", duration_ms: 12
  } as PostToolUseFailureHookInput);
  const toolResult = (session_id: string) => ({ type: "user", session_id,
    message: { content: [{ type: "tool_result", tool_use_id: "same-id", is_error: true }] }
  }) as SDKMessage;
  const emit = observeSdkEvents({ role: "router", traceId: "trace" }, d);
  assert.equal(emit(toolResult("other"))[0]?.failure, undefined);
  const [result] = emit(toolResult("correct"));
  assert.equal(result?.id, nativeToolResultId("correct", "same-id"));
  assert.deepEqual(result?.failure, { reason: "Read failed: [已隐藏凭据]", code: undefined, toolName: "Read" });
  assert.equal(result?.timingMs, 12);
  assert.equal(result?.timingSource, "sdk");
  assert.equal(projectEvent(result!).failure?.toolName, "Read");
  assert.equal(emit(toolResult("correct"))[0]?.failure, undefined);
  await d.hooks.StopFailure[0]!.hooks[0]!({ hook_event_name: "StopFailure", session_id: "correct",
    error: "rate_limit", error_details: "provider rate limited" } as StopFailureHookInput);
  const rows = emit({ type: "result", subtype: "error_during_execution", session_id: "correct",
    uuid: "result-id", is_error: true } as SDKMessage);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.kind, "session.result");
  assert.equal(rows[0]?.failure?.code, "rate_limit");
});

test("native SDK records a real tool failure on its original result", { timeout: 25000 }, async t => {
  let missing: string;
  const f = await fixture(t, (_, n) => n === 1
    ? { type: "tool_use", name: "Read", id: "toolu_missing", input: { file_path: missing } }
    : { type: "text", text: "Exit fixture." });
  missing = join(f.workspace, "missing-fixture-file.txt");
  const d = createSdkFailureDiagnostics(f.env);
  const emit = observeSdkEvents({ role: "router", traceId: "native-tool-fixture" }, d);
  const handle = openConversation({ ...f, role: "router", hooks: d.hooks });
  const seen: ConsoleEvent[] = [];
  try {
    handle.send("Use Read on the missing file.");
    for await (const event of handle.session) {
      seen.push(...emit(event));
      if (event.type === "result") break;
    }
  } finally { await handle.close(); }
  const results = seen.filter(row => row.kind === "tool.result" && row.callId === "toolu_missing");
  assert.equal(results.length, 1);
  assert.equal(results[0]?.state, "failed");
  assert.equal(results[0]?.failure?.toolName, "Read");
  assert.match(results[0]?.failure?.reason ?? "", /exist|found|missing/i);
});

test("native SDK attaches an API failure to its one terminal result", { timeout: 25000 }, async t => {
  const f = await fixture(t, () => ({ type: "text", text: "Not used" }));
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "Fixture upstream rejected the request" } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {server.closeAllConnections(); server.close();});
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const env = { ...f.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:" + address.port };
  const d = createSdkFailureDiagnostics(env);
  const emit = observeSdkEvents({ role: "router", traceId: "native-provider-fixture" }, d);
  const handle = openConversation({ ...f, env, role: "router", hooks: d.hooks });
  const seen: ConsoleEvent[] = [];
  try {
    handle.send("Perform this fixture call.");
    for await (const event of handle.session) {
      seen.push(...emit(event));
      if (event.type === "result") break;
    }
  } finally { await handle.close(); }
  const results = seen.filter(row => row.kind === "session.result");
  assert.equal(results.length, 1);
  assert.equal(results[0]?.state, "failed");
  assert.ok(results[0]?.failure?.code, "SDK StopFailure attached its real API error category");
});

test("Lead retains one explicit SDK denial without keeping its arguments", { timeout: 25000 }, async t => {
  const f = await fixture(t, (_, n) => n === 1
    ? { type: "tool_use", name: "Bash", id: "toolu_permission_fixture", input: { command: "node -e \"process.stdout.write('harmless_fixture')\"" } }
    : { type: "text", text: "Exit fixture." });
  const lead = openRoleRunner({ ...f, role: "lead", hooks: {PreToolUse:[{matcher:"Bash", hooks:[async () => ({
    hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:"Explicit fixture denial"}
  })]}]} });
  try {
    const result = await lead.run({ objective: "Try the harmless fixture command.", message: "Permission fixture" });
    assert.deepEqual(result.permissionDenials, [{ tool: "Bash", count: 1 }]);
    assert.doesNotMatch(JSON.stringify(result.permissionDenials), /harmless_fixture|toolu_permission_fixture/);
  } finally { await lead.close(); }
});
