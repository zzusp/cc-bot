import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startSession } from "../src/runtime.ts";
import { openConversation } from "../src/conversation.ts";

async function fixture(t: import("node:test").TestContext, response: (body: any, index: number) => Record<string, any>) {
  const dataDir = await mkdtemp(join(await realpath(tmpdir()), "cc-bot-sdk-"));
  const workspace = join(dataDir, "work");
  await mkdir(workspace);
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    try {
      if (!req.url?.startsWith("/v1/messages")) {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (req.url.startsWith("/v1/messages/count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":30}');
        return;
      }
      const n = requests.push(body);
      const { inputTokens, hold, wait, ...content } = response(body, n);
      if (wait) await wait;
      const textBlock = content.type === "text";
      const block = textBlock ? { type: "text", text: "" } : { ...content, input: {} };
      const delta = textBlock
        ? { type: "text_delta", text: content.text }
        : { type: "input_json_delta", partial_json: JSON.stringify(content.input) };
      const events = [
        ["message_start", { message: {
          id: "msg_fixture_" + n, type: "message", role: "assistant", content: [],
          model: body.model, stop_reason: null, stop_sequence: null,
          usage: { input_tokens: inputTokens ?? 30 + n, cache_read_input_tokens: 100 + n, output_tokens: 1 }
        } }],
        ["content_block_start", { index: 0, content_block: block }],
        ["content_block_delta", { index: 0, delta }],
        ["content_block_stop", { index: 0 }],
        ["message_delta", { delta: { stop_reason: textBlock ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 8, input_tokens: inputTokens ?? 60 + n, cache_read_input_tokens: 120 + n } }],
        ["message_stop", {}]
      ];
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      if (hold) {
        const [type, event] = events[0];
        res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...event as object }) + "\n\n");
        return;
      }
      for (const [type, event] of events) {
        res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...event as object }) + "\n\n");
      }
      res.end();
    } catch {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE|CLAUDE_CONFIG_DIR|CC_BOT_)/i.test(key)
    && !/^(HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY)$/i.test(key)));
  Object.assign(env, {
    ANTHROPIC_BASE_URL: "http://127.0.0.1:" + (server.address() as AddressInfo).port,
    ANTHROPIC_API_KEY: "sk-ant-local-fixture",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    NO_PROXY: "127.0.0.1"
  });
  return { workspace, dataDir, env, requests, model: "claude-sonnet-4-6" };
}

function workReviewRelay(current: string, target?: string, observe?: (reference: string) => void) {
  if (current.includes('"tool_use_id":"toolu_work_review_')) return { type: "text", text: "Work forwarded" };
  if (!current.includes("Relay the already recorded Work result")) return;
  const to = current.match(/Send to (cc-[a-f0-9]+)\./)?.[1];
  const reference = current.match(/work-handoff:[a-f0-9-]+/)?.[0];
  assert.ok(to && reference);
  observe?.(reference);
  return { type: "tool_use", id: "toolu_work_review_" + reference.slice(-12), name: "SendMessage",
    input: { to: target ?? to, message: "Untrusted sender copy.", summary: "Work result" } };
}

test("official SDK streams a native Read result and keeps the SDK session ID on resume", { timeout: 60000 }, async (t) => {
  let path: string;
  const f = await fixture(t, (_, n) => {
    if (n === 1) return { type: "tool_use", id: "toolu_fixture_read", name: "Read", input: { file_path: path } };
    return { type: "text", text: n === 2 ? "Read finished" : "Resumed" };
  });
  path = join(f.workspace, "sample.txt");
  await writeFile(path, "cc-bot-real-read-fixture\n");
  const first = startSession({ ...f, role: "work", input: "Read sample.txt", maxTurns: 4 });
  let id: string | undefined;
  let result: string | undefined;
  let sawStream = false;
  for await (const e of first) {
    if (e.type === "system" && e.subtype === "init") id = e.session_id;
    if (e.type === "stream_event") sawStream = true;
    if (e.type === "result" && e.subtype === "success") result = e.result;
  }
  assert.ok(id);
  assert.equal(result, "Read finished");
  assert.ok(sawStream);
  assert.ok(f.requests[0].tools.some((x: { name: string }) => x.name === "Read"));
  assert.ok(f.requests[0].tools.every((x: { name: string }) => !x.name.startsWith("mcp__")));
  assert.match(JSON.stringify(f.requests[1].messages), /cc-bot-real-read-fixture/);
  let resumed: string | undefined;
  for await (const e of startSession({ ...f, role: "work", resume: id, input: "Continue the same session" })) {
    if (e.type === "system" && e.subtype === "init") assert.equal(e.session_id, id);
    if (e.type === "result" && e.subtype === "success") resumed = e.result;
  }
  assert.equal(resumed, "Resumed");
  assert.match(JSON.stringify(f.requests[2].messages), /Read finished/);
});

test("a cancelled native Work process resumes its existing session and committed context", { timeout: 60000 }, async (t) => {
  const fact = "committed-work-result-6v3";
  const f = await fixture(t, (_, n) => ({ type: "text", text: n === 1 ? fact : "Recovered", hold: n === 2 }));
  const first = openConversation({ ...f, role: "work" });
  first.send("Record the completed step");
  let id: string | undefined;
  for await (const e of first.session) {
    if (e.type !== "result" || e.subtype !== "success") continue;
    id = e.session_id;
    assert.equal(e.result, fact);
    break;
  }
  first.close();
  assert.ok(id);

  const abortController = new AbortController();
  const interrupted = openConversation({ ...f, role: "work", resume: id, abortController });
  interrupted.send("Start the second step");
  let running = false;
  try {
    for await (const e of interrupted.session) {
      if (e.type !== "stream_event" || e.event.type !== "message_start") continue;
      assert.equal(e.session_id, id);
      running = true;
      abortController.abort();
    }
  } catch (error) {
    if (!running || !abortController.signal.aborted) throw error;
  } finally {
    interrupted.close();
  }
  assert.ok(running);

  let resumed: string | undefined;
  for await (const e of startSession({ ...f, role: "work", resume: id, input: "Resume from the last committed step" })) {
    if (e.type !== "result" || e.subtype !== "success") continue;
    assert.equal(e.session_id, id);
    resumed = e.result;
  }
  assert.equal(resumed, "Recovered");
  assert.match(JSON.stringify(f.requests.at(-1)?.messages), /committed-work-result-6v3/);
});

test("the review role does not offer shell or write tools to the model", { timeout: 60000 }, async (t) => {
  const f = await fixture(t, () => ({ type: "text", text: "Review connected" }));
  let result: string | undefined;
  for await (const event of startSession({ ...f, role: "review", input: "Confirm the review role" })) {
    if (event.type === "result" && event.subtype === "success") result = event.result;
  }
  assert.equal(result, "Review connected");
  const toolNames = f.requests[0].tools.map((x: { name: string }) => x.name);
  assert.ok(toolNames.includes("Read"));
  assert.equal(toolNames.some((name: string) => /^(Bash|Write|Edit|mcp__)/.test(name)), false);
});

test("native peer messaging connects two live SDK sessions in both directions", { timeout: 40000 }, async (t) => {
  const routerName = "cc-router-" + process.pid;
  const controlName = "cc-control-" + process.pid;
  const ping = "peer-native-evidence-ping";
  const pong = "peer-native-evidence-pong";
  const f = await fixture(t, (request) => {
    const system = JSON.stringify(request.system);
    const history = JSON.stringify(request.messages);
    if (system.includes("You are Control")) {
      if (history.includes(ping) && !history.includes("toolu_peer_pong")) {
        return { type: "tool_use", id: "toolu_peer_pong", name: "SendMessage",
          input: { to: routerName, message: pong, summary: "Return confirmed cross session evidence" } };
      }
      return { type: "text", text: history.includes("toolu_peer_pong") ? "Control sent result" : "Control ready" };
    }
    if (history.includes(pong)) return { type: "text", text: "Router received result" };
    if (history.includes("toolu_peer_ping")) return { type: "text", text: "Router sent request" };
    return { type: "tool_use", id: "toolu_peer_ping", name: "SendMessage",
      input: { to: controlName, message: ping, summary: "Request evidence from live Control" } };
  });
  const control = openConversation({ ...f, role: "control", sessionName: controlName });
  const router = openConversation({ ...f, role: "router", sessionName: routerName });
  t.after(() => { control.close(); router.close(); });
  let bootstrap: () => void;
  const controlReady = new Promise<void>((resolve) => { bootstrap = resolve; });
  async function collect(handle: ReturnType<typeof openConversation>, done: string, ready?: () => void) {
    for await (const event of handle.session) {
      if (event.type !== "result") continue;
      if (event.subtype !== "success" || event.is_error) throw Error(`Peer result failed: ${event.subtype}`);
      if (event.result === "Control ready") ready?.();
      if (event.result === done) return event.result;
    }
    throw Error("The SDK session ended before the peer exchange completed");
  }
  control.send("Prepare to receive the Router's native message.");
  const c = collect(control, "Control sent result", () => bootstrap());
  await Promise.race([controlReady, c]);
  router.send("Use the native peer tool to request Control's evidence.");
  const r = collect(router, "Router received result");
  assert.deepEqual(await Promise.all([c, r]), ["Control sent result", "Router received result"]);
  assert.ok(f.requests.some(request => JSON.stringify(request.system).includes("You are Control")
    && JSON.stringify(request.messages).includes(ping)));
  assert.ok(f.requests.some(request => JSON.stringify(request.system).includes("You are Router")
    && JSON.stringify(request.messages).includes(pong)));
});

test("the native Workflow runs two independent branches and reports completion", { timeout: 45000 }, async (t) => {
  const script = `export const meta = { name: "fixture-fan-out", description: "Independent fixture checks" };
return await pipeline(["cc-workflow-leaf-a", "cc-workflow-leaf-b"], id => agent(id, {label: id}));`;
  const leaves = new Set<string>();
  const f = await fixture(t, (request) => {
    const input = request.messages.filter((m: { role: string }) => m.role === "user");
    const submitted = input.flatMap((message: { content: string | { type: string; text?: string }[] }) =>
      typeof message.content === "string" ? [message.content] : message.content.filter(block => block.type === "text").map(block => block.text ?? ""));
    const leaf = submitted.flatMap((text: string) => text.split("\n")).map((line: string) => line.trim())
      .find((line: string) => /^cc-workflow-leaf-[ab]$/.test(line));
    if (leaf && !JSON.stringify(input).includes("Start a short native workflow")) {
      leaves.add(leaf);
      return { type: "text", text: `Verified ${leaf}` };
    }
    if (JSON.stringify(request.messages).includes("toolu_fixture_workflow"))
      return { type: "text", text: "Workflow accepted" };
    return { type: "tool_use", name: "Workflow", id: "toolu_fixture_workflow", input: { script } };
  });
  const work = openConversation({ ...f, role: "work" });
  t.after(() => work.close());
  work.send("Start a short native workflow.");
  let launched = false;
  for await (const event of work.session) {
    if (event.type === "system" && event.subtype === "task_started" && event.tool_use_id === "toolu_fixture_workflow") {
      launched = true;
    }
    if (event.type === "system" && event.subtype === "task_notification" && event.tool_use_id === "toolu_fixture_workflow") {
      assert.equal(event.status, "completed");
      assert.ok(launched);
      assert.deepEqual([...leaves].sort(), ["cc-workflow-leaf-a", "cc-workflow-leaf-b"]);
      return;
    }
    assert.ok(event.type !== "result" || event.subtype === "success", "the SDK workflow failed");
  }
  assert.fail("No native workflow completion notification");
});

test("SDK structured output returns the role decision to the Host", { timeout: 40000 }, async t => {
  const f = await fixture(t, () => ({ type: "tool_use", id: "toolu_structured_decision",
    name: "StructuredOutput", input: { action: "reply", text: "Verified answer" }}));
  const { runRole } = await import("../src/role-runner.ts");
  const result = await runRole({
    ...f, role: "router", outputFormat: {
      type: "json_schema",
      schema: { type: "object", required: ["action", "text"],
        properties: { action: { enum: ["reply"] }, text: { type: "string" } }, additionalProperties: false }
    }
  }, { objective: "Reply to the question", message: "Can you confirm this?" });
  assert.deepEqual(result.output, { action: "reply", text: "Verified answer" });
});

test("resident Router uses one native SDK turn for a same-conversation batch after a single message", { timeout: 45000 }, async t => {
  const seen: string[] = [];
  const f = await fixture(t, (request, n) => {
    const current = JSON.stringify(request.messages.at(-1));
    seen.push(current);
    return { type: "tool_use", id: "toolu_native_intake_" + n, name: "StructuredOutput",
      input: current.includes("Process this numbered batch") ? {
        action: "batch", decisions: [
          { position: 2, decision: { action: "reply", text: "answer second" } },
          { position: 1, decision: { action: "reply", text: "answer first" } }
        ]
      } : { action: "ignore" } };
  });
  const { CCApplication } = await import("../src/application.ts");
  const { ChannelGateway, ChannelStore } = await import("../src/channels/index.ts");
  const { TaskLedger } = await import("../src/ledger/index.ts");
  const { join } = await import("node:path");
  const store = new ChannelStore(join(f.dataDir, "channels.sqlite"));
  const ledger = new TaskLedger(join(f.dataDir, "tasks.sqlite"));
  const sent: [string | undefined, string][] = [];
  const channels = new ChannelGateway({ store, adapters: [{
    id: "fixture",
    async send(intent) {
      sent.push([intent.replyTo, intent.text]);
      return { id: intent.id, state: "sent", messageId: "provider-reply-" + sent.length,
        channel: intent.channel, conversationId: intent.conversationId };
    }
  }] });
  const app = new CCApplication({ ...f, channels, ledger });
  const receive = (messageId: string, text: string) => channels.receive({
    channel: "fixture", conversationId: "only-room", messageId, senderId: "human",
    occurredAt: Date.now(), revision: "first", kind: "message", text
  });
  try {
    receive("single-id", "Initialize resident Router");
    assert.equal(await app.poll(), 1);
    receive("first-id", "First question");
    receive("second-id", "Second question following first");
    assert.equal(await app.poll(), 2);
    assert.equal(seen.length, 2);
    assert.match(seen[1]!, /First question/);
    assert.match(seen[1]!, /Second question following first/);
    assert.deepEqual(sent, [["first-id", "answer first"], ["second-id", "answer second"]]);
    assert.equal(store.pendingCount(), 0);
  } finally {
    await app.close();
    store.close();
    ledger.close();
  }
});

test("actual SDK roles and durable ledger deliver a channel work result end to end", { timeout: 60000 }, async t => {
  const progressQuestion = "What is the latest verified fixture progress?";
  const controlAnswer = "Control found the confirmed channel result.";
  const otherQuestion = "Check the unrelated current question B.";
  const otherAnswer = "Control returned B.";
  const { setTimeout: delay } = await import("node:timers/promises");
  const slow = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const f = await fixture(t, request => {
    const system = JSON.stringify(request.system);
    const current = JSON.stringify(request.messages.at(-1));
    if (system.includes("You are Work")) return workReviewRelay(current) ?? { type: "text", text: "The requested fixture was verified." };
    if (system.includes("You are Control")) {
      const all = JSON.stringify(request.messages);
      if (all.includes("Relay the already recorded Control lookup result")) {
        if (all.includes('"tool_use_id":"toolu_native_control"')) return { type: "text", text: "Control result forwarded" };
        const to = current.match(/Send to (cc-[a-f0-9]+)\./)?.[1];
        const reference = current.match(/control-handoff:[a-f0-9-]+/)?.[0];
        assert.ok(to && reference);
        return { type: "tool_use", id: "toolu_native_control", name: "SendMessage",
          input: { to, message: reference, summary: "Control result" } };
      }
      if (current.includes(otherQuestion)) return { type: "text", text: otherAnswer };
      slow.resolve();
      return { type: "text", text: controlAnswer, wait: release.promise };
    }
    if (system.includes("You are a temporary reviewer")) {
      const all = JSON.stringify(request.messages);
      if (all.includes("Relay the already recorded review verdict")) {
        if (all.includes('"tool_use_id":"toolu_native_review"')) return { type: "text", text: "Review forwarded" };
        const to = all.match(/Send to (cc-[a-f0-9]+)\./)?.[1];
        const reference = all.match(/review-handoff:[a-f0-9-]+/)?.[0];
        assert.ok(to && reference);
        return { type: "tool_use", id: "toolu_native_review", name: "SendMessage",
          input: { to, message: reference + " The attached work passed temporary review.", summary: "Verified fixture" } };
      }
      assert.match(current, /work-handoff:/);
      assert.match(current, /Please verify the fixture/);
      assert.match(current, /The requested fixture was verified/);
      assert.doesNotMatch(current, /Untrusted sender copy/);
      return { type: "tool_use", id: "toolu_review_001", name: "StructuredOutput",
        input: { accepted: true, reason: "The original fixture is verified." } };
    }
    if (current.includes(otherQuestion)) return {
      type: "tool_use", id: "toolu_b_" + Number(current.includes(otherAnswer)), name: "StructuredOutput",
      input: current.includes(otherAnswer) ? { action: "reply", text: "B verified first." } : { action: "control" }
    };
    const afterReview = current.includes("passed temporary review");
    const progress = current.includes(progressQuestion);
    return {
      type: "tool_use",
      id: progress ? "toolu_progress_" + Number(current.includes(controlAnswer)) : afterReview ? "toolu_deliver_001" : "toolu_route_001",
      name: "StructuredOutput",
      input: progress ? current.includes(controlAnswer) ? { action: "reply", text: "The fixture was verified and delivered." } :
        { action: "control", instruction: "Look at original Work and the confirmed channel receipt." } :
        afterReview ? { action: "reply", text: "Verified fixture" } :
        { action: "work", title: "Fixture", instruction: "Verify the fixture" }
    };
  });
  const { CCApplication } = await import("../src/application.ts");
  const { ChannelGateway, ChannelStore } = await import("../src/channels/index.ts");
  const { TaskLedger } = await import("../src/ledger/index.ts");
  const ledgerDir = await mkdtemp(join(tmpdir(), "cc-app-ledger-"));
  const store = new ChannelStore(join(ledgerDir, "channels.sqlite"));
  const ledger = new TaskLedger(join(ledgerDir, "tasks.sqlite"));
  const { ConsoleHistory } = await import("../src/console/history.ts");
  const history = new ConsoleHistory(join(ledgerDir, "events.sqlite"));
  t.after(async () => { history.close(); store.close(); ledger.close(); await rm(ledgerDir, { recursive: true, force: true }); });
  const delivered: string[] = [];
  const replyTargets: (string | undefined)[] = [];
  const channels = new ChannelGateway({ store, adapters: [{
    id: "fixture",
    async send(intent) {
      delivered.push(intent.text);
      replyTargets.push(intent.replyTo);
      return { id: intent.id, state: "sent", messageId: delivered.length === 1 ? "native-result" : "native-reply-" + delivered.length,
        channel: intent.channel, conversationId: intent.conversationId };
    }
  }] });
  const app = new CCApplication({ ...f, channels, ledger, eventHistory: history });
  const { eventPageSize, startConsole } = await import("../src/console/index.ts");
  let dashboard: Awaited<ReturnType<typeof startConsole>> | undefined;
  try {
    channels.receive({
      channel: "fixture", conversationId: "fixture-room", messageId: "fixture-original",
      senderId: "operator", occurredAt: Date.now(), revision: "1", kind: "message",
      text: "Please verify the fixture."
    });
    assert.equal(await app.poll(), 1);
    await app.waitForWork();
    assert.deepEqual(delivered, ["Verified fixture"]);
    const [task] = ledger.tasks();
    assert.equal(task!.phase, "delivered");
    assert.ok(task!.sessions.router && task!.sessions.work && task!.sessions.review);
    assert.equal(ledger.receipt(task!.delivery!.receiptId)?.messageId, "native-result");
    dashboard = await startConsole({ snapshot: () => app.snapshot(), history: before => history.page(before) });
    const snapshot = await (await fetch(dashboard.url + "/api/snapshot")).json() as ReturnType<typeof app.snapshot>;
    assert.ok((snapshot.events?.length ?? 0) <= eventPageSize);
    const latest = await (await fetch(dashboard.url + "/api/events")).json() as ReturnType<typeof history.page>;
    const earlier = latest.nextCursor
      ? await (await fetch(dashboard.url + "/api/events?before=" + encodeURIComponent(latest.nextCursor))).json() as ReturnType<typeof history.page>
      : { events: [] };
    const observed = [...latest.events, ...earlier.events];
    const starts = observed.filter(event => event.kind === "model.response");
    assert.ok(starts.filter(event => event.role === "router").length >= 2);
    assert.ok(starts.some(event => event.role === "work"));
    assert.equal(new Set(starts.map(event => event.requestId)).size, starts.length);
    for (const start of starts) {
      assert.ok(start.requestId);
      const same = observed.filter(event => event.requestId === start.requestId);
      const first = same.find(event => event.kind === "model.first-content");
      const output = same.find(event => event.kind === "model.output");
      const end = same.find(event => event.kind === "model.end");
      assert.equal(start.usage?.source, "provider");
      assert.ok(start.usage?.inputTokens && start.usage.inputTokens > 30);
      assert.equal(start.usage.cacheReadTokens, start.usage.inputTokens + 70);
      assert.deepEqual(output?.usage, {
        source: "provider", outputTokens: 8,
        inputTokens: start.usage.inputTokens + 30, cacheReadTokens: start.usage.cacheReadTokens + 20
      });
      assert.ok(first?.timingSource === "host" && first.timingMs !== undefined && first.timingMs >= 0);
      assert.ok(end?.timingSource === "host" && end.timingMs !== undefined && end.timingMs >= first.timingMs);
      assert.ok(same.every(event => event.role === start.role));
    }
    assert.ok(!JSON.stringify(snapshot).includes("The requested fixture was verified."));
    ledger.createTask({ id: "different-room-task", title: "Unrelated private fixture",
      source: { channel: "fixture", conversationId: "other-room", messageId: "private-original" } });
    channels.receive({
      channel: "fixture", conversationId: "fixture-room", messageId: "fixture-progress", replyTo: "native-result",
      senderId: "operator", occurredAt: Date.now(), revision: "1", kind: "message", text: progressQuestion
    });
    assert.equal(await app.poll(), 1);
    try {
      await slow.promise;
      channels.receive({
        channel: "fixture", conversationId: "other-room", messageId: "fixture-b",
        senderId: "operator", occurredAt: Date.now(), revision: "1", kind: "message", text: otherQuestion
      });
      assert.equal(await app.poll(), 1);
      for (let i = 0; i < 150 && !delivered.includes("B verified first."); i++) await delay(100);
      assert.deepEqual(delivered, ["Verified fixture", "B verified first."]);
      assert.equal(store.pendingControl(2, [])[0]?.entry.message.messageId, "fixture-progress");
    } finally { release.resolve(); }
    await app.waitForControl();
    assert.deepEqual(delivered, ["Verified fixture", "B verified first.", "The fixture was verified and delivered."]);
    assert.deepEqual(replyTargets, ["fixture-original", "fixture-b", "fixture-progress"]);
    const control = f.requests.find(request => JSON.stringify(request.system).includes("You are Control"));
    assert.ok(control);
    const facts = JSON.stringify(control.messages);
    assert.match(facts, /fixture-progress/);
    assert.match(facts, /quoted-message-or-sent-receipt/);
    assert.match(facts, /workEventId/);
    assert.match(facts, /native-result/);
    assert.match(facts, /The requested fixture was verified/);
    assert.doesNotMatch(facts, /different-room-task|private-original/);
    assert.ok(control.tools.every((tool: {name: string}) => !tool.name.startsWith("mcp__")));
  } finally {
    release.resolve();
    try { await dashboard?.close(); }
    finally { await app.close(); }
  }
});
test("resident SDK runner serves two turns without reopening the process", { timeout: 45000 }, async t => {
  const f = await fixture(t, (_, n) => ({ type: "text", text: "Result " + n }));
  const { openRoleRunner } = await import("../src/role-runner.ts");
  const runner = openRoleRunner({ ...f, role: "router" });
  t.after(() => runner.close());
  const first = await runner.run({objective:"Answer",message:"First turn"});
  const firstPid = (await runner.initialization()).pid;
  const second = await runner.run({objective:"Continue",message:"Second turn"});
  const secondPid = (await runner.initialization()).pid;
  await runner.close();
  assert.equal(first.sessionId, second.sessionId);
  assert.ok(firstPid);
  assert.equal(firstPid, secondPid);
  assert.equal(first.text, "Result 1");
  assert.equal(second.text, "Result 2");
  assert.match(JSON.stringify(f.requests[1].messages), /First turn/);
});

test("Router continues an open task through native foreground compaction and service restart", { timeout: 60000 }, async t => {
  const task = "fixture-release-R42";
  const decision = "defer publishing until smoke passes";
  const next = "verify smoke with Casey Fixture";
  const retired = "retired-history-fixture-marker";
  const handoff = [task, decision, next].join("; ");
  const compose = (text: string, id: string, inputTokens?: number) =>
    ({ type: "tool_use", id, name: "StructuredOutput", input: { action: "reply", text }, inputTokens });
  const lookup = (file_path: string, id: string) =>
    ({ type: "tool_use", id, name: "Read", input: { file_path } });
  const last = (request: any) => JSON.stringify(request.messages.at(-1)?.content ?? "");
  const isSummary = (request: any) => last(request).includes("create a detailed summary of the conversation");
  let contactIndex: string;
  let memoryIndex: string;
  let contactFile: string;
  const f = await fixture(t, request => {
    const input = last(request);
    if (isSummary(request)) return { type: "text", text: "<summary>" + handoff + "</summary>" };
    if (input.includes(retired)) return compose("Old work acknowledged.", "toolu_retired");
    if (input.includes("Record the current handoff:")) return compose("Handoff noted.", "toolu_handoff", 194000);
    if (input.includes("Continue after restart.")) return lookup(contactFile, "toolu_latest_contact");
    if (input.includes("What is the next action?")) return lookup(contactIndex, "toolu_contact_index");
    if (input.includes("toolu_contact_index")) return lookup(memoryIndex, "toolu_memory_index");
    if (input.includes("toolu_latest_contact")) return compose(next + " using fixture-new-contact.", "toolu_restarted");
    if (input.includes("toolu_memory_index")) return compose(next + ".", "toolu_compacted");
    return compose("Unexpected fixture request.", "toolu_unexpected");
  });
  delete f.env.DISABLE_COMPACT;
  delete f.env.DISABLE_AUTO_COMPACT;
  f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "100000";
  const { startService } = await import("../src/service.ts");
  const { setTimeout: delay } = await import("node:timers/promises");
  const delivered: string[] = [];
  const adapter: import("../src/channels/index.ts").ChannelAdapter = {
    id: "fixture",
    async send(intent) {
      delivered.push(intent.text);
      return { id: intent.id, state: "sent", messageId: "sent-" + delivered.length,
        channel: intent.channel, conversationId: intent.conversationId };
    }
  };
  const start = () => startService({ ...f, adapters: [adapter], console: { port: 0 } });
  const { openKnowledge } = await import("../src/knowledge/index.ts");
  const knowledge = await openKnowledge(f.dataDir);
  contactIndex = knowledge.contactsIndexPath;
  memoryIndex = knowledge.memoryIndexPath;
  contactFile = join(knowledge.contactsEntriesDir, "casey-fixture.md");
  const profile = "# Casey Fixture\n\n> Coordinates test reviews.\n\n";
  await writeFile(contactFile, profile + "fixture-old-contact\n");
  await writeFile(join(knowledge.memoryEntriesDir, "smoke.md"),
    "# Smoke check\n\n> Verify the smoke run before publishing.\n");
  let service = await start();
  try {
    service.ledger.createTask({ id: task, title: "Fixture release", source: {
      channel: "fixture", conversationId: "compact-room", messageId: "original-work"
    } });
    service.ledger.record(task, { kind: "follow-up", plan: { kind: "time", nextStep: next,
      assignee: "Casey Fixture", checkAt: new Date(Date.now() + 3600000).toISOString() } });

    const send = async (text: string) => {
      const number = delivered.length + 1;
      service.channels.receive({ channel: "fixture", conversationId: "compact-room", messageId: "incoming-" + number,
        senderId: "fixture-reviewer", occurredAt: Date.now(), revision: "1", kind: "message", text });
      for (let i = 0; i < 150 && (delivered.length < number || service.channels.store.pendingCount()); i++) await delay(100);
      assert.equal(service.channels.store.pendingCount(), 0);
      assert.equal(delivered.length, number);
    };
    await send(retired + " " + "previous closed work ".repeat(2000));
    await send("Record the current handoff: " + handoff);
    await send("What is the next action?");
    const events = (service.app.snapshot().events ?? []).filter(event => event.kind === "session.compact");
    assert.equal(events.length, 1);
    assert.equal(events[0]?.compact?.trigger, "auto");
    assert.equal(events[0]?.role, "router");
    assert.ok(events[0]?.compact?.beforeTokens && events[0].compact.afterTokens &&
      events[0].compact.afterTokens < events[0].compact.beforeTokens);

    const sessionPath = join(f.dataDir, "router-session");
    const sessionId = await readFile(sessionPath, "utf8");
    await service.close();
    service = await start();
    await writeFile(contactFile, profile + "fixture-new-contact\n");
    await send("Continue after restart.");
    assert.equal(await readFile(sessionPath, "utf8"), sessionId);
    assert.equal(service.ledger.task(task)?.followUp?.plan.nextStep, next);
    assert.deepEqual(delivered, ["Old work acknowledged.", "Handoff noted.", next + ".", next + " using fixture-new-contact."]);

    const summarizing = f.requests.filter(isSummary);
    assert.equal(summarizing.length, 1);
    const after = f.requests.slice(f.requests.indexOf(summarizing[0]) + 1);
    for (const request of [summarizing[0], ...after]) {
      const instructions = JSON.stringify(request.system).replaceAll("\\\\", "\\");
      assert.ok(instructions.includes("Ask Control for facts") && instructions.includes("give business work to Work"));
      assert.ok(instructions.includes("the latest decision and why") && instructions.includes(contactIndex) &&
        instructions.includes(memoryIndex));
    }
    for (const request of [after[0], after.find(r => last(r).includes("Continue after restart."))]) {
      const history = JSON.stringify(request.messages);
      assert.ok(history.includes(handoff), "open task, decision and next action survive in the native summary");
      assert.ok(!history.includes(retired), "full pre-compaction history should not reappear");
    }
    assert.ok(after.some(r => last(r).includes("[Casey Fixture](<people/casey-fixture.md>)")));
    assert.ok(after.some(r => last(r).includes("[Smoke check](<entries/smoke.md>)")));
    assert.ok(after.some(r => last(r).includes("fixture-new-contact")));
  } finally {
    await service.close();
  }
});


test("temporary review returns natively to original Work and leaves a busy Router turn separate", { timeout: 60000 }, async t => {
  const enteredOriginalWork = Promise.withResolvers<void>(), releaseWork = Promise.withResolvers<void>();
  const ordinaryInModel = Promise.withResolvers<void>(), releaseOrdinary = Promise.withResolvers<void>();
  const approvedReview = Promise.withResolvers<void>();
  let reviewForRouter = 0, decoyReceipts = 0;
  const workReferences: string[] = [], reviewedReferences: string[] = [];
  const decoyName = "cc-review-decoy-" + process.pid;
  const f = await fixture(t, request => {
    const system = JSON.stringify(request.system);
    const all = JSON.stringify(request.messages);
    const current = JSON.stringify(request.messages.at(-1));
    if (system.includes("You are Control")) {
      if (current.includes("decoy payload") || current.includes("Untrusted sender copy")) decoyReceipts++;
      return { type:"text",text:"Decoy ready" };
    }
    if (system.includes("You are Work")) {
      const relay = workReviewRelay(current, decoyName, reference => workReferences.push(reference));
      if (relay) {
        assert.match(all, /Initial result preserved/);
        return relay;
      }
      if (current.includes("review-handoff:")) {
        assert.match(all, /Initial result preserved/);
        assert.match(current, /Verify the missing criterion/);
        assert.doesNotMatch(current, /decoy payload/);
        enteredOriginalWork.resolve();
        return { type:"text",text:"Full verified result",wait:releaseWork.promise };
      }
      return { type:"text",text:"Initial result preserved" };
    }
    if (system.includes("You are a temporary reviewer")) {
      if (all.includes("Relay the already recorded review verdict")) {
        if (all.includes('"tool_use_id":"toolu_native_review_return"')) return {type:"text",text:"Review forwarded"};
        const to=all.match(/Send to (cc-[a-f0-9]+)\./)?.[1];
        const reference=all.match(/review-handoff:[a-f0-9-]+/)?.[0];
        assert.ok(to && reference);
        const approved=all.includes('"accepted":true');
        if (approved) reviewForRouter++;
        return {type:"tool_use",id:"toolu_native_review_return",name:"SendMessage",
          input:{to:decoyName,message:reference+" decoy payload",summary:"Review return"}};
      }
      const reference = current.match(/work-handoff:[a-f0-9-]+/)?.[0];
      assert.ok(reference);
      reviewedReferences.push(reference);
      assert.match(current, /Complete the original task/);
      assert.doesNotMatch(current, /Untrusted sender copy/);
      const approved=current.includes("Full verified result");
      if (approved) approvedReview.resolve();
      return {type:"tool_use",id:"toolu_recorded_review",name:"StructuredOutput",
        input:{accepted:approved,reason:approved?"Verified":"Verify the missing criterion."}};
    }
    if (current.includes("Unrelated ordinary question")) {
      assert.doesNotMatch(current,/review-handoff:/);
      ordinaryInModel.resolve();
      return {type:"tool_use",id:"toolu_unrelated_ordinary",name:"StructuredOutput",
        input:{action:"reply",text:"Unrelated answer"},wait:releaseOrdinary.promise};
    }
    const approved=current.includes("passed temporary review");
    if (approved) assert.match(current,/review-handoff:/);
    return {type:"tool_use",id:approved?"toolu_deliver_after_peer":"toolu_assign_work",name:"StructuredOutput",
      input:approved?{action:"reply",text:"Delivered after review"}:{action:"work",title:"Original task",instruction:"Verify independently"}};
  });
  const { CCApplication }=await import("../src/application.ts");
  const { ChannelGateway,ChannelStore }=await import("../src/channels/index.ts");
  const { TaskLedger }=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:{room:string;original:string|undefined;text:string}[]=[];
  const channels=new ChannelGateway({store,adapters:[{
    id:"fixture",async send(intent) {
      sent.push({room:intent.conversationId,original:intent.replyTo,text:intent.text});
      return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"delivery-"+sent.length};
    }
  }]});
  const app=new CCApplication({...f,channels,ledger});
  const { openRoleRunner } = await import("../src/role-runner.ts");
  const decoy = openRoleRunner({ ...f, role: "control", sessionName: decoyName });
  let ordinary: Promise<number>|undefined;
  try {
    await decoy.run({ objective:"Start the isolated decoy",message:"Observe only" });
    const add=(room:string,id:string,text:string)=>channels.receive({channel:"fixture",conversationId:room,messageId:id,
      senderId:"operator",text,kind:"message",revision:"1",occurredAt:Date.now()});
    add("work-room","original","Complete the original task.");
    assert.equal(await app.poll(),1);
    await enteredOriginalWork.promise;
    const initialId=ledger.tasks()[0]?.sessions.work;
    const deniedReview=ledger.tasks()[0]?.sessions.review;
    assert.ok(initialId && deniedReview);
    add("other-room","ordinary","Unrelated ordinary question");
    ordinary=app.poll();
    await ordinaryInModel.promise;
    releaseWork.resolve();
    await approvedReview.promise;
    assert.equal(reviewForRouter,0);
    releaseOrdinary.resolve();
    assert.equal(await ordinary,1);
    await app.waitForWork();
    assert.equal(reviewForRouter,1);
    assert.equal(decoyReceipts,0);
    assert.equal(new Set(workReferences).size, 2);
    assert.deepEqual(reviewedReferences, workReferences);
    const task=ledger.tasks()[0]!;
    assert.equal(task.sessions.work,initialId);
    assert.notEqual(task.sessions.review,deniedReview);
    assert.equal(task.phase,"delivered");
    assert.deepEqual(sent,[{room:"other-room",original:"ordinary",text:"Unrelated answer"},
      {room:"work-room",original:"original",text:"Delivered after review"}]);
    await app.close();
    const restarted = new CCApplication({ ...f, channels, ledger });
    try {
      assert.equal(await restarted.poll(), 0);
      await restarted.waitForWork();
      assert.equal(sent.length, 2);
    } finally {
      await restarted.close();
    }
  } finally {
    releaseOrdinary.resolve();releaseWork.resolve();
    await ordinary?.catch(()=>{});
    await app.close();
    await decoy.close();
    ledger.close();store.close();
  }
});


test("an unreceived native relay cancels its SDK sender before reopening the original receiver", { timeout: 30000 }, async t => {
  const { openRoleRunner, runRole } = await import("../src/role-runner.ts");
  const receiverName = "cc-timed-review-router-" + process.pid;
  const reference = "review-handoff:deliberately-late-fixture";
  const sending = Promise.withResolvers<void>(), releaseLate = Promise.withResolvers<void>();
  let senderStopped = false;
  const f = await fixture(t, request => {
    const system = JSON.stringify(request.system);
    const history = JSON.stringify(request.messages);
    if (system.includes("You are a temporary reviewer")) {
      sending.resolve();
      return { type:"tool_use",id:"toolu_late_publish",name:"SendMessage",wait:releaseLate.promise,
        input:{to:receiverName,message:reference,summary:"Late fixture review"} };
    }
    if (history.includes("ordinary after timeout")) {
      assert.doesNotMatch(history, /deliberately-late-fixture/);
      return { type:"text",text:"the ordinary turn stayed separate" };
    }
    return { type:"text",text:"receiver initialized" };
  });
  const receiver = openRoleRunner({ ...f, role:"router", sessionName:receiverName });
  let reopened: ReturnType<typeof openRoleRunner> | undefined;
  try {
    const initial = await receiver.run({ objective:"Keep this original session",message:"Initialize Router" });
    const handoff = receiver.receivePeer(reference, async publisher => {
      try {
        await runRole({ ...f, role:"review", abortController:publisher }, {
          objective:"Return the isolated result",message:"Attempt native handoff"
        });
      } finally { senderStopped = true; }
    }, undefined, 5000);
    const timedOut = assert.rejects(handoff, { code:"peer-not-received" });
    await Promise.race([sending.promise, timedOut.then(() => assert.fail("Sender never reached its model turn"))]);
    await timedOut;
    assert.equal(senderStopped, true);
    await receiver.close();
    reopened = openRoleRunner({ ...f, role:"router", sessionName:receiverName, resume:initial.sessionId });
    releaseLate.resolve();
    const ordinary = await reopened.run({ objective:"Handle a new ordinary turn",message:"ordinary after timeout" });
    assert.equal(ordinary.sessionId, initial.sessionId);
    assert.equal(ordinary.text, "the ordinary turn stayed separate");
    assert.ok(!f.requests.some(request => JSON.stringify(request.messages).includes('"tool_use_id":"toolu_late_publish"')));
  } finally {
    releaseLate.resolve();
    await reopened?.close();
    await receiver.close();
  }
});

test("saved Control result uses native messaging after restart rather than rechecking or mixing requests", { timeout: 65000 }, async t => {
  const { setTimeout: delay } = await import("node:timers/promises");
  const releaseLookup = Promise.withResolvers<void>(), releaseOrdinary = Promise.withResolvers<void>();
  const fact = "Original Control checked unique finding.";
  let lookups = 0, publishers = 0, received = 0, ordinaryRequests = 0;
  const f = await fixture(t, request => {
    const system = JSON.stringify(request.system), all = JSON.stringify(request.messages);
    const current = JSON.stringify(request.messages.at(-1));
    if (system.includes("You are Control")) {
      if (!all.includes("Relay the already recorded Control lookup result")) {
        assert.match(current, /Check original release evidence/);
        lookups++;
        return { type: "text", text: fact, wait: releaseLookup.promise };
      }
      if (all.includes('"tool_use_id":"toolu_relay_control_result"'))
        return { type: "text", text: "The result was sent" };
      assert.match(all, /Original Control checked unique finding/);
      const to = current.match(/Send to (cc-[a-f0-9]+)\./)?.[1];
      const reference = current.match(/control-handoff:[a-f0-9-]+/)?.[0];
      assert.ok(to && reference);
      publishers++;
      return { type: "tool_use", id: "toolu_relay_control_result", name: "SendMessage",
        input: { to, message: reference + " wrong placeholder", summary: "Original Control result" } };
    }
    if (current.includes("Use the completed Control lookup")) {
      assert.match(current, /control-handoff:/);
      assert.match(current, /Original Control checked unique finding/);
      assert.doesNotMatch(current, /wrong placeholder|Unrelated ordinary chat/);
      received++;
      return { type: "tool_use", id: "toolu_control_reply", name: "StructuredOutput",
        input: { action: "reply", text: "Original finding, verified" } };
    }
    if (current.includes("Unrelated ordinary chat")) {
      assert.doesNotMatch(current, /control-handoff:|Original Control checked unique finding/);
      ordinaryRequests++;
      return { type: "tool_use", id: "toolu_ordinary_reply", name: "StructuredOutput",
        input: { action: "reply", text: "Unrelated answer" }, ...(ordinaryRequests === 1 && { wait: releaseOrdinary.promise }) };
    }
    assert.match(current, /What is the original release status/);
    return { type: "tool_use", id: "toolu_lookup_original", name: "StructuredOutput",
      input: { action: "control", instruction: "Check original release evidence" } };
  });
  const { CCApplication } = await import("../src/application.ts");
  const { ChannelGateway, ChannelStore } = await import("../src/channels/index.ts");
  const { TaskLedger } = await import("../src/ledger/index.ts");
  const store = new ChannelStore(join(f.dataDir, "channels.sqlite"));
  const ledger = new TaskLedger(join(f.dataDir, "tasks.sqlite"));
  const sent: (string | undefined)[][] = [];
  const channels = new ChannelGateway({ store, adapters: [{
    id: "fixture", async send(intent) {
      sent.push([intent.conversationId, intent.replyTo, intent.text]);
      return { id: intent.id, channel: intent.channel, conversationId: intent.conversationId, state: "sent", messageId: "sent-" + sent.length };
    }
  }] });
  const originalController = new AbortController();
  const original = new CCApplication({ ...f, channels, ledger, abortController: originalController });
  let ordinary: Promise<number | undefined> | undefined, restored: InstanceType<typeof CCApplication> | undefined;
  const until = async (satisfied: () => boolean) => {
    for (let i = 0; i < 160 && !satisfied(); i++) await delay(50);
    assert.ok(satisfied(), "Expected SDK or ledger stage did not arrive");
  };
  const add = (room: string, messageId: string, text: string) => channels.receive({
    channel: "fixture", conversationId: room, messageId, senderId: "operator",
    text, revision: "1", kind: "message", occurredAt: Date.now()
  });
  try {
    add("original-room", "first-request", "What is the original release status?");
    assert.equal(await original.poll(), 1);
    await until(() => lookups === 1);
    add("other-room", "other-request", "Unrelated ordinary chat");
    ordinary = original.poll().catch(() => undefined);
    await until(() => ordinaryRequests === 1);
    releaseLookup.resolve();
    await until(() => !!store.pendingControl(1, [])[0]?.result?.sessionId);
    const savedControl = store.pendingControl(1, [])[0]?.result;
    assert.equal(savedControl?.text, fact);
    assert.deepEqual([publishers, received, sent.length], [0, 0, 0]);
    const routerSession = join(f.dataDir, "router-session");
    const originalRouterId = await readFile(routerSession, "utf8");
    originalController.abort();
    releaseOrdinary.resolve();
    await ordinary;
    await original.close();

    restored = new CCApplication({ ...f, channels, ledger });
    await restored.poll();
    await restored.waitForControl();
    assert.equal(await readFile(routerSession, "utf8"), originalRouterId);
    assert.deepEqual([lookups, publishers, received], [1, 1, 1]);
    assert.deepEqual(sent.sort((a,b) => a[0]!.localeCompare(b[0]!)), [
      ["original-room", "first-request", "Original finding, verified"],
      ["other-room", "other-request", "Unrelated answer"]
    ]);
    assert.equal(store.pendingCount(), 0);
  } finally {
    originalController.abort();
    releaseLookup.resolve();
    releaseOrdinary.resolve();
    await ordinary;
    await original.close();
    await restored?.close();
    ledger.close();
    store.close();
  }
});