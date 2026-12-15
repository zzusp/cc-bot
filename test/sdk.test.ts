import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { buildSessionOptions, startSession } from "../src/runtime.ts";
import { reviewAgents } from "../src/review/roles.ts";
import { openConversation } from "../src/conversation.ts";
import { fixture } from "./sdk-fixture.ts";

test("all four roles use native SDK bypass without widening their tool lists", () => {
  const workspace = tmpdir();
  for (const role of ["router", "control", "review", "work"] as const) {
    const options = buildSessionOptions({ role, workspace, dataDir: workspace, env: {} });
    assert.equal(options.permissionMode, "bypassPermissions");
    assert.equal(options.allowDangerouslySkipPermissions, true);
    assert.equal(Array.isArray(options.tools) && options.tools.includes("Bash"), role === "work");
  }
});

test("official SDK executes the Work Bash call with no interactive approvals", { timeout: 60000 }, async (t) => {
  const f = await fixture(t, (_, n) => n === 1
    ? { type: "tool_use", id: "toolu_fixture_bash", name: "Bash", input: {
        command: "node -e \"process.stdout.write(Buffer.from('63632d626f742d776f726b2d626173682d6f6b','hex'))\"",
        description: "Run a harmless local Node fixture command"
      } }
    : { type: "text", text: "Work checked its result" });
  let result: string | undefined;
  for await (const event of startSession({ ...f, role: "work", input: "Run the requested fixture command", maxTurns: 4 })) {
    if (event.type === "result" && event.subtype === "success") result = event.result;
  }
  assert.equal(result, "Work checked its result");
  assert.match(JSON.stringify(f.requests[1].messages), /cc-bot-work-bash-ok/);
});

test("a completed SDK turn persists its result without joining a background Bash command", { timeout: 25000 }, async (t) => {
  let signalFile: string;
  let markerFile: string;
  const f = await fixture(t, (_, n) => n === 1
    ? { type: "tool_use", id: "toolu_background_bash", name: "Bash", input: {
        command: `cd ../.. && node -e "const fs=require('node:fs'), s=Buffer.from('${Buffer.from(signalFile).toString("hex")}','hex').toString(), m=Buffer.from('${Buffer.from(markerFile).toString("hex")}','hex').toString();const t=setInterval(()=>{if(fs.existsSync(s)){fs.writeFileSync(m,'done');clearInterval(t)}},100);setTimeout(()=>clearInterval(t),12000)"`,
        run_in_background: true,
        description: "Run a harmless background fixture"
      } }
    : { type: "text", text: "Background operation started; confirmation is pending." });
  signalFile = join(f.dataDir, "fixture-confirmed");
  markerFile = join(f.dataDir, "fixture-finished");
  const { runRole } = await import("../src/role-runner.ts");
  const controller = new AbortController();
  t.after(() => controller.abort());
  let shellId: string | undefined;
  let shellFinished = false;
  let persisted: string | undefined;
  const result = await runRole({ ...f, role: "work", abortController: controller }, {
    objective: "Start the operation and report its handoff", message: "Do not wait for the command to finish"
  }, event => {
    if (event.type !== "system") return;
    if (event.subtype === "task_started" && event.task_type === "local_bash" && event.is_backgrounded)
      shellId = event.task_id;
    if (event.subtype === "task_notification" && event.task_id === shellId) shellFinished = true;
  }, undefined, result => {
    assert.ok(shellId, "the real SDK did start a background shell");
    assert.equal(shellFinished, false, "report the model turn before shell completion");
    persisted = result.text;
  });
  assert.equal(result.text, "Background operation started; confirmation is pending.");
  assert.equal(persisted, result.text);
  await writeFile(signalFile, "approved");
  const { setTimeout: delay } = await import("node:timers/promises");
  const until = Date.now() + 2500;
  while (Date.now() < until) {
    if (await readFile(markerFile, "utf8").catch(() => "") === "done") return;
    await delay(50);
  }
  assert.fail("A standalone operation with an actionable handoff must still be able to finish after the model result.");
});

test("Lead can stop its own non-actionable background attempt and report the missing handoff", { timeout: 25000 }, async (t) => {
  let shellId: string | undefined;
  const f = await fixture(t, (request, n) => {
    assert.ok(request.tools.some((tool: {name: string}) => tool.name === "TaskStop"));
    if (n === 1) return { type: "tool_use", id: "toolu_wait_attempt", name: "Bash", input: {
      command: 'cd ../.. && node -e "setTimeout(() => {}, 12000)"',
      run_in_background: true,
      description: "Run a harmless pending fixture"
    } };
    assert.ok(shellId);
    if (n === 2) return { type: "tool_use", id: "toolu_stop_own_attempt", name: "TaskStop", input: { task_id: shellId } };
    return { type: "text", text: "Stopped the attempt; the person has no usable confirmation surface." };
  });
  const { runRole } = await import("../src/role-runner.ts");
  const { OperationEvidence } = await import("../src/operation-evidence.ts");
  const evidence = new OperationEvidence();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const result = await runRole({ ...f, role: "work", abortController: controller }, {
    objective: "Stop the attempt if the handoff cannot be made", message: "There is no confirmation surface"
  }, event => {
    evidence.observe(event);
    if (event.type === "system" && event.subtype === "task_started" && event.task_type === "local_bash") shellId = event.task_id;
  });
  assert.equal(result.text,"Stopped the attempt; the person has no usable confirmation surface.");
  assert.deepEqual(evidence.snapshot().find(receipt => receipt.tool === "TaskStop"),
    {id:"toolu_stop_own_attempt",tool:"TaskStop",outcome:"tool-returned"});
  assert.equal(f.requests.length,3);
});

describe("Native SDK scenarios", { concurrency: 2 }, () => {
describe("Native protocol, resident session and Control resumption", () => {
test("natural chat guidance reaches Router but not Work", { timeout: 60000 }, async (t) => {
  const guidance = "For everyday chat, respond like a colleague";
  const f = await fixture(t, () => ({ type: "text", text: "Fixture response" }));
  const send = async (role: "router" | "work", resume?: string) => {
    for await (const event of startSession({ ...f, role, resume, input: "Just an update; this can wait." })) {
      if (event.type === "result" && event.subtype === "success") return event.session_id;
    }
    throw Error("The SDK did not complete the test turn");
  };
  const routerSession = await send("router");
  assert.equal(await send("router", routerSession), routerSession);
  await send("work");
  assert.equal(f.requests.length, 3);
  for (const req of f.requests.slice(0, 2)) {
    const system = JSON.stringify(req.system);
    assert.ok(system.includes(guidance));
    assert.ok(system.includes("when custom Router work principles do not specify a style"));
  }
  assert.ok(!JSON.stringify(f.requests[2].system).includes(guidance));
});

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

test("saved read-only Control result resumes on Router after restart without a second Control turn or mixed requests", { timeout: 65000 }, async t => {
  const { setTimeout: delay } = await import("node:timers/promises");
  const releaseLookup = Promise.withResolvers<void>(), releaseOrdinary = Promise.withResolvers<void>();
  const fact = "Original Control checked unique finding.";
  let lookups = 0, received = 0, ordinaryRequests = 0;
  const f = await fixture(t, request => {
    const system = JSON.stringify(request.system), current = JSON.stringify(request.messages.at(-1));
    if (system.includes("You are Control")) {
      assert.match(current, /Check original release evidence/);
      lookups++;
      return { type: "text", text: fact, wait: releaseLookup.promise };
    }
    if (current.includes("Use the completed Control lookup")) {
      assert.doesNotMatch(current, /control-handoff:/);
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
    assert.deepEqual([lookups, received, sent.length], [1, 0, 0]);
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
    assert.deepEqual([lookups, received], [1, 1]);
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
});});
describe("Four-role delivery, foreground compaction and review rework", () => {
test("actual SDK roles and durable ledger deliver a channel work result end to end", { timeout: 60000 }, async t => {
  const progressQuestion = "What is the latest verified fixture progress?";
  const controlAnswer = "Control found the confirmed channel result.";
  const otherQuestion = "Check the unrelated current question B.";
  const otherAnswer = "Control returned B.";
  const { setTimeout: delay } = await import("node:timers/promises");
  const slow = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let sentDuringExecution = false, repeatedDispatch = 0;
  const f = await fixture(t, request => {
    const system = JSON.stringify(request.system);
    const current = JSON.stringify(request.messages.at(-1));
    if (current.includes("Relay the already recorded Lead delivery instruction")) repeatedDispatch++;
    if (system.includes("You are Work")) {
      assert.doesNotMatch(current, /Relay the already recorded Work result/);
      const all = JSON.stringify(request.messages);
      const intent = current.match(/call SendMessage to (cc-intake-[a-f0-9]+) with message (lead-intent:[a-f0-9-]+)/);
      if (intent && !all.includes('toolu_work_intent_001')) {
        sentDuringExecution = true;
        return { type:"tool_use", id:"toolu_work_intent_001",name:"SendMessage",
          input:{to:intent[1],message:intent[2],summary:"Lead delivery intent"} };
      }
      if (all.includes('toolu_work_intent_001')) assert.match(all,/sent|reach|unavailable/i);
      return { type: "text", text: "The requested fixture was verified." };
    }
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
      assert.doesNotMatch(all, /Relay the already recorded review verdict/);
      assert.match(current, /work-handoff:[a-f0-9-]+/);
      assert.match(current, /Please verify the fixture/);
      assert.match(current, /The requested fixture was verified/);
      assert.doesNotMatch(current, /Untrusted sender copy/);
      return { type: "tool_use", id: "toolu_review_001", name: "StructuredOutput",
        input: { accepted: true, finalApproved: true, reason: "The original fixture is verified." } };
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
        afterReview ? { action: "reply", text: "The requested fixture was verified." } :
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
      return { id: intent.id, state: "sent", messageId: intent.text === "The requested fixture was verified." ? "native-result" : "native-reply-" + delivered.length,
        channel: intent.channel, conversationId: intent.conversationId };
    }
  }] });
  let routerResourceCalls = 0;
  const app = new CCApplication({ ...f, channels, ledger, eventHistory: history, resources: async role => {
    // Prepare the optimistic Router inbox slower than the old five-second startup deadline.
    // The already-running Lead should still send on its own turn, without a fallback publisher.
    if (role === "router" && ++routerResourceCalls === 2) await delay(5_350);
    return {sdk:undefined};
  } });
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
    const [task] = ledger.tasks();
    const acceptance = progressAcceptance(task!.checkInAt);
    assert.deepEqual(delivered, [acceptance,"The requested fixture was verified."]);
    assert.equal(task!.phase, "delivered");
    assert.ok(task!.sessions.router && task!.sessions.work && task!.sessions.review);
    assert.equal(ledger.receipt(task!.delivery!.receiptId)?.messageId, "native-result");
    const dispatchEvents = app.snapshot().events ?? [];
    const received = dispatchEvents.find(event => event.id === "lead-to-router:" + task!.delivery!.receiptId);
    const sent = dispatchEvents.find(event => event.id === "send:" + task!.delivery!.receiptId);
    assert.equal(received?.kind, "router.delivery.received");
    assert.equal(sentDuringExecution,true,"The active Lead emitted a SendMessage call");
    assert.equal(repeatedDispatch,0,"The successful in-turn peer message removes the separate delivery relay");
    const intent = history.event("lead-intent:"+task!.work!.eventId);
    assert.ok(intent && intent.at <= received.at, "The active Lead sent its native intent before approved delivery: "+JSON.stringify(dispatchEvents.filter(e=>/intent|peer|tool/.test(e.kind)).map(e=>[e.kind,e.label,e.role,e.code])));
    assert.ok(sent && received.at <= sent.at, "Router must receive the exact delivery before external send");
    dashboard = await startConsole({ snapshot: () => app.snapshot(), history: (before, _, trace) => history.page(before, trace) });
    const snapshot = await (await fetch(dashboard.url + "/api/snapshot")).json() as ReturnType<typeof app.snapshot>;
    assert.ok((snapshot.events?.length ?? 0) <= eventPageSize);
    const latest = await (await fetch(dashboard.url + "/api/events")).json() as ReturnType<typeof history.page>;
    const earlier = latest.nextCursor
      ? await (await fetch(dashboard.url + "/api/events?before=" + encodeURIComponent(latest.nextCursor))).json() as ReturnType<typeof history.page>
      : { events: [] };
    const observed = [...latest.events, ...earlier.events];
    let cursor = "nextCursor" in earlier ? earlier.nextCursor : undefined;
    while (cursor) {
      const page = await (await fetch(dashboard.url + "/api/events?before=" + encodeURIComponent(cursor))).json() as ReturnType<typeof history.page>;
      observed.push(...page.events);
      cursor = page.nextCursor;
    }
    const deliveredStage = observed.find(event => event.kind === "channel.delivery");
    assert.ok(deliveredStage?.traceId && deliveredStage.state === "completed");
    const elapsedStages = (await import("../src/console/telemetry.ts")).projectTiming(observed).traces;
    const deliveryTrace = elapsedStages.find(value => value.traceId === deliveredStage.traceId)!;
    assert.ok(deliveryTrace.confirmedAfterInboxMs !== undefined && deliveryTrace.confirmedAfterInboxMs >= 0);
    assert.deepEqual(deliveryTrace.stages.slice(0, 4).map(event => event.kind),
      ["channel.received", "channel.inbox", "router.handoff", "router.queue"]);
    assert.ok(deliveryTrace.stages.some(event => event.kind === "review.input.received" && event.role === "review"));
    assert.ok(!deliveryTrace.stages.some(event => event.kind === "review.return.received" && event.role === "router"));
    assert.ok(deliveryTrace.stages.some(event => event.kind === "router.delivery.received" && event.role === "router"));
    assert.ok(observed.every(event => event.traceId === deliveredStage.traceId));
    const starts = observed.filter(event => event.kind === "model.response");
    assert.equal(starts.filter(event => event.role === "router").length, 1);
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
      assert.deepEqual(delivered, [acceptance, "The requested fixture was verified.", "B verified first."]);
      assert.equal(store.pendingControl(2, [])[0]?.entry.message.messageId, "fixture-progress");
    } finally { release.resolve(); }
    await app.waitForControl();
    assert.deepEqual(delivered, [acceptance, "The requested fixture was verified.", "B verified first.", "The fixture was verified and delivered."]);
    assert.deepEqual(replyTargets, ["fixture-original", "fixture-original", "fixture-b", "fixture-progress"]);
    const progressTrace = history.page().events.find(event => event.kind === "control.result.ready" && event.role === "control")?.traceId;
    assert.ok(progressTrace && progressTrace !== deliveredStage.traceId);
    const progressEvents = history.page(undefined, progressTrace).events;
    assert.ok(progressEvents.some(event => event.kind === "control.handoff"));
    assert.ok(!progressEvents.some(event => event.kind === "peer.relay"), "read-only result returns without a separate model relay");
    assert.ok(progressEvents.some(event => event.kind === "role.complete" && event.role === "control"));
    assert.ok(progressEvents.some(event => event.kind === "channel.reply" && event.state === "completed"));
    assert.doesNotMatch(JSON.stringify(progressEvents), /fixture-progress|fixture-room|Control found/);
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
test("Router gets the index, but not profile bodies, in the first model request and after restart", { timeout: 60000 }, async t => {
  const f = await fixture(t, () => ({ type: "tool_use", id: "toolu_contacts_reply", name: "StructuredOutput",
    input: { action: "reply", text: "Fixture reply" } }));
  const { openKnowledge } = await import("../src/knowledge/index.ts");
  const { startService } = await import("../src/service.ts");
  const knowledge = await openKnowledge(f.dataDir);
  const summary = "alias-for-contact-index-fixture";
  const fullBody = "full-profile-body-must-not-be-injected";
  await writeFile(join(knowledge.contactsEntriesDir, "contact-fixture.md"), "# Person Fixture\n\n> " + summary + "\n\n" + fullBody);
  let deliveredCount = 0;
  const adapter: import("../src/channels/index.ts").ChannelAdapter = {
    id: "fixture",
    async send(intent) {deliveredCount++; return { id: intent.id, state: "sent", messageId: "reply-" + intent.id, channel: intent.channel, conversationId: intent.conversationId };}
  };
  const start = () => startService({ ...f, adapters: [adapter], console: { port: 0 } });
  let service = await start();
  const send = async (id: string) => {
    const expected = deliveredCount + 1;
    service.channels.receive({ channel: "fixture", conversationId: "index-fixture", messageId: id,
      senderId: "person", kind: "message", text: "Who coordinates reviews?", occurredAt: Date.now(), revision: "1" });
    for (let i = 0; i < 110 && (deliveredCount < expected || service.channels.store.pendingCount()); i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(deliveredCount, expected);
  };
  try {
    await send("initial-request");
    for (let i = 0; i < 50 && !service.app.snapshot().events?.some(event => event.contextWindow); i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const ordinaryWindow = service.app.snapshot().events?.find(event => event.contextWindow)?.contextWindow;
    assert.ok(ordinaryWindow && ordinaryWindow.estimatedTokens > 0 && ordinaryWindow.maxTokens > 0,
      "an ordinary Router turn records a window without waiting for compaction");
    await service.close();
    service = await start();
    await send("resumed-request");
    const requests = f.requests.filter(request => JSON.stringify(request.system).includes("You are Router"));
    assert.equal(requests.length, 2);
    for (const request of requests) {
      const system = JSON.stringify(request.system);
      assert.match(system, /alias-for-contact-index-fixture/);
      assert.match(system, /do not reread the index/);
      assert.doesNotMatch(system, /for this index: [^"]*contacts[^"]*index\.md/);
      assert.ok(!system.includes(fullBody));
    }
  } finally { await service.close(); }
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
  let memoryIndex: string;
  let contactFile: string;
  const f = await fixture(t, request => {
    const input = last(request);
    if (isSummary(request)) return { type: "text", text: "<summary>" + handoff + "</summary>" };
    const current = /<message>(.*?)<\/message>/s.exec(input)?.[1] ?? "";
    if (current.includes(retired)) return compose("Old work acknowledged.", "toolu_retired");
    if (current.includes("Record the current handoff:")) return compose("Handoff noted.", "toolu_handoff", 194000);
    if (current.includes("Continue after restart.")) return lookup(contactFile, "toolu_latest_contact");
    if (current.includes("What is the next action?")) return lookup(memoryIndex, "toolu_memory_index");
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
    const after = f.requests.slice(f.requests.indexOf(summarizing[0]) + 1)
      .filter(request => !JSON.stringify(request.system).includes("You are the independent outward reply reviewer"));
    for (const request of [summarizing[0], ...after]) {
      const instructions = JSON.stringify(request.system).replaceAll("\\\\", "\\");
      assert.ok(instructions.includes("Ask Control for facts") && instructions.includes("give business work to Work"));
      assert.ok(instructions.includes("the latest decision and why") && instructions.includes("do not reread the index") &&
        !instructions.includes(knowledge.contactsIndexPath) && instructions.includes(memoryIndex));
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


test("the SDK reuses this task Lead and Review and delivers without waiting for a busy Router", { timeout: 60000 }, async t => {
  const enteredOriginalWork = Promise.withResolvers<void>(), releaseWork = Promise.withResolvers<void>();
  const ordinaryInModel = Promise.withResolvers<void>(), releaseOrdinary = Promise.withResolvers<void>();
  const approvedReview = Promise.withResolvers<void>();
  let reviewForRouter = 0;
  const reviewedWork: string[] = [];
  const f = await fixture(t, request => {
    const system = JSON.stringify(request.system);
    const all = JSON.stringify(request.messages);
    const current = JSON.stringify(request.messages.at(-1));
    if (system.includes("You are Work")) {
      assert.doesNotMatch(current, /Relay the already recorded Work result/);
      if (current.includes("Address this review in the original task Lead")) {
        assert.match(current, /review-handoff:[a-f0-9-]+/);
        assert.match(all, /Initial result preserved/);
        assert.match(current, /Prior Work report[^<]+Initial result preserved/);
        assert.match(current, /Complete the original task/);
        assert.match(current, /Recorded requirement update: Keep the original evidence time window/);
        assert.doesNotMatch(current, /Unlinked unrelated text/);
        assert.match(current, /Verify the missing criterion/);
        assert.doesNotMatch(current, /decoy payload/);
        enteredOriginalWork.resolve();
        return { type:"text",text:"Full verified result",wait:releaseWork.promise };
      }
      return { type:"text",text:"Initial result preserved" };
    }
    if (system.includes("You are a temporary reviewer")) {
      assert.doesNotMatch(all, /Relay the already recorded review verdict/);
      assert.match(current, /work-handoff:[a-f0-9-]+/);
      assert.match(current, /Complete the original task/);
      assert.doesNotMatch(current, /Untrusted sender copy/);
      const approved=current.includes("Full verified result");
      assert.ok(approved || current.includes("Initial result preserved"));
      reviewedWork.push(approved ? "Full verified result" : "Initial result preserved");
      if (approved) approvedReview.resolve();
      else {
        const task = ledger.tasks()[0]!;
        for (const [messageId, text] of [
          ["linked-update", "Keep the original evidence time window."],
          ["irrelevant-peer", "Unlinked unrelated text."]
        ] as const) {
          const source = {channel:"fixture",conversationId:"work-room",messageId};
          channels.receive({...source, senderId:"operator", text, kind:"message", revision:"1", occurredAt:Date.now()});
          if (messageId === "linked-update") ledger.record(task.id,{kind:"add-source",source,requirement:true});
        }
        store.acknowledge(store.nextBatch(2).map(entry => entry.sequence));
      }
      return {type:"tool_use",id:"toolu_recorded_review",name:"StructuredOutput",
        input:{accepted:approved,finalApproved:approved,reason:approved?"Verified":"Verify the missing criterion."}};
    }
    if (current.includes("Unrelated ordinary question")) {
      assert.doesNotMatch(current,/review-handoff:/);
      ordinaryInModel.resolve();
      return {type:"tool_use",id:"toolu_unrelated_ordinary",name:"StructuredOutput",
        input:{action:"reply",text:"Unrelated answer"},wait:releaseOrdinary.promise};
    }
    const approved=current.includes("passed temporary review");
    if (approved) {
      reviewForRouter++;
      assert.doesNotMatch(current, /review-handoff:/);
      assert.match(current, /Verified/);
    }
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
  let ordinary: Promise<number>|undefined;
  try {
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
    await app.waitForWork();
    assert.deepEqual(sent,[{room:"work-room",original:"original",text:progressAcceptance(ledger.tasks()[0]?.checkInAt)},{room:"work-room",original:"original",text:"Full verified result"}]);
    releaseOrdinary.resolve();
    assert.equal(await ordinary,1);
    await app.waitForWork();
    assert.equal(reviewForRouter,0);
    assert.deepEqual(reviewedWork, ["Initial result preserved", "Full verified result"]);
    const task=ledger.tasks()[0]!;
    assert.equal(task.sessions.work,initialId);
    assert.equal(task.sessions.review,deniedReview);
    assert.equal(task.phase,"delivered");
    assert.deepEqual(sent,[{room:"work-room",original:"original",text:progressAcceptance(ledger.tasks()[0]?.checkInAt)},{room:"work-room",original:"original",text:"Full verified result"},
      {room:"other-room",original:"ordinary",text:"Unrelated answer"}]);
    await app.close();
    const restarted = new CCApplication({ ...f, channels, ledger });
    try {
      assert.equal(await restarted.poll(), 0);
      await restarted.waitForWork();
      assert.equal(sent.length, 3);
    } finally {
      await restarted.close();
    }
  } finally {
    releaseOrdinary.resolve();releaseWork.resolve();
    await ordinary?.catch(()=>{});
    await app.close();
    ledger.close();store.close();
  }
});


});
});

test("saved model role reaches the official SDK on the next service start", {timeout:60000}, async t => {
  const f=await fixture(t,()=>({type:"tool_use",id:"toolu_model_settings",name:"StructuredOutput",input:{action:"reply",text:"Fixture response"}}));
  const {openModelSettings}=await import("../src/console/model-settings.ts");
  const {startService}=await import("../src/service.ts");
  const cfg=openModelSettings(f.dataDir,f.env,f.model);
  const version=()=>cfg.project().modelVersion;
  await cfg.saveCatalog({provider:"claude",action:"add",model:"fixture-saved-model",expectedVersion:version()});
  await cfg.saveRole({role:"router",provider:"claude",model:"fixture-saved-model",expectedVersion:version()});
  let sent=0;
  const service=await startService({...f,adapters:[{id:"fixture",async send(i){sent++;return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"fixture-ack"};}}]});
  try{
    service.channels.receive({channel:"fixture",conversationId:"fixture-room",messageId:"model-settings-input",senderId:"fixture-author",kind:"message",revision:"1",text:"Test the role model selection.",occurredAt:Date.now()});
    for(let i=0;i<100&&!sent;i++)await new Promise(r=>setTimeout(r,100));
    assert.equal(sent,1);
    const req=f.requests.find(r=>JSON.stringify(r.system).includes("You are Router"));
    assert.equal((req as any)?.model,"fixture-saved-model");
  }finally{await service.close();}
});

test("native resident Router grounds who-is-this in a contact added after the session opened", { timeout: 60000 }, async t => {
  const question = "现在回答我，翠丝是谁";
  const expected = "翠丝是我在钉钉里收到过消息的联系人，真实姓名和岗位还没确认。";
  const f = await fixture(t, (request, n) => {
    const message = JSON.stringify(request.messages.at(-1)?.content ?? "");
    if (message.includes(question)) {
      assert.match(message, /<current_facts>[\s\S]*Verified contact:[\s\S]*翠丝[\s\S]*钉钉[\s\S]*does not confirm/);
      assert.doesNotMatch(message, /SYNTHETIC_PRIVATE_CONTACT_ACCOUNT|unrelated-profile/);
    }
    return { type:"tool_use", id:"toolu_contact_live_"+n, name:"StructuredOutput",
      input:{action:"reply",text:message.includes(question)?expected:"Fixture first turn."} };
  });
  const {startService} = await import("../src/service.ts");
  const delivered: Array<{text:string; replyTo?:string}> = [];
  const service = await startService({...f, adapters:[{id:"fixture",async send(intent){
    delivered.push(intent);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"fixture-out-"+delivered.length};
  }}]});
  const ask = async (id:string,text:string,count:number) => {
    service.channels.receive({channel:"fixture",conversationId:"fixture-room",messageId:id,senderId:"fixture-user",kind:"message",text,occurredAt:Date.now(),revision:"1"});
    for(let n=0;n<150 && (delivered.length<count || service.channels.store.pendingCount());n++)
      await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(delivered.length,count);
  };
  try {
    await ask("before-contact","Open a resident Router session.",1);
    const first = (await readFile(join(f.dataDir,"router-session"),"utf8")).trim();
    assert.ok(first);
    await service.knowledge.observeContactSenders([
      {channel:"dingtalk",id:"SYNTHETIC_PRIVATE_CONTACT_ACCOUNT",name:"翠丝"},
      {channel:"dingtalk",id:"unrelated-profile",name:"无关联系人"}
    ]);
    await ask("ask-contact",question,2);
    assert.deepEqual({text:delivered[1]!.text,replyTo:delivered[1]!.replyTo},{text:expected,replyTo:"ask-contact"});
    assert.equal((await readFile(join(f.dataDir,"router-session"),"utf8")).trim(),first);
    const review = f.requests.filter(request => JSON.stringify(request.system).includes("You are the independent outward reply reviewer"));
    const router = f.requests.filter(request => !review.includes(request));
    assert.equal(router.length,2,"the two Router turns are sufficient; no lookup or outreach turn");
    assert.equal(review.length,2,"each direct draft receives one independent review");
  } finally { await service.close(); }
});

function progressAcceptance(at: string | undefined) {
  assert.ok(at, "acceptance is tied to a recorded progress check");
  const dt=new Date(at), opts={timeZone:"Asia/Shanghai"};
  const day=new Intl.DateTimeFormat("en-CA",{...opts,year:"numeric",month:"2-digit",day:"2-digit"});
  const time=new Intl.DateTimeFormat("zh-CN",{...opts,hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).format(dt);
  const when=(day.format(dt)===day.format(Date.now())?"":"明天 ")+time;
  return "好，我来看看，"+when+" 前跟你说下进展。";
}

test("native Review invokes the read-only result ownership specialist", {timeout:60000}, async t=>{
  const marker="what Work will do with it";
  let examined=false, returned=false;
  const f=await fixture(t,(body,n)=>{
    const system=JSON.stringify(body.system), messages=JSON.stringify(body.messages);
    if(system.includes(marker)){
      examined=true;
      assert.ok(body.tools.every((x:{name:string})=>!(/^(Bash|Write|Edit|SendMessage|mcp__)/u.test(x.name))));
      return {type:"text",text:"Actionable missing work: read the existing fixture record before asking the requester."};
    }
    if(n===1)return {type:"tool_use",id:"toolu_fixture_ownership",name:"Agent",input:{
      description:"Check ownership and missing evidence",subagent_type:"result-ownership-reviewer",
      prompt:"Review this fixture result with the recorded observation that an authorized local read is still available: 原因无法确定."
    }};
    returned=messages.includes("Actionable missing work: read the existing fixture record");
    return {type:"text",text:"Return one specific next check to this task's Lead."};
  });
  let reply:string|undefined;
  for await(const event of startSession({...f,role:"review",agents:reviewAgents,input:"Check the fixture result using the assigned specialist.",maxTurns:5})){
    if(event.type==="result"&&event.subtype==="success")reply=event.result;
  }
  assert.ok(examined,"native Agent received the actual specialist instructions");
  assert.ok(returned,"the finding went back to the parent Review");
  assert.equal(reply,"Return one specific next check to this task's Lead.");
});


test("native Lead result points to the same transcript entry used by the task UI", {timeout:40000}, async t => {
  const {runRole}=await import("../src/role-runner.ts");
  const {nativeSessionPage}=await import("../src/console/web-sessions.ts");
  const f=await fixture(t,()=>({type:"text",text:"Verified result\n<lead-verified>One concrete check</lead-verified>"}));
  const result=await runRole({...f,role:"work"},{objective:"Check a result",message:"Report the finding"});
  const page=await nativeSessionPage({dataDir:f.dataDir,sessionId:result.sessionId,active:false,role:"work",query:new URLSearchParams()});
  assert.ok(result.transcriptEntryId);
  assert.equal(page?.items.find(row=>row.id===result.transcriptEntryId)?.text,"Verified result");
});

test("direct Router reply is reviewed by a separate native SDK session", {timeout:30000}, async t => {
  const f=await fixture(t,request=>JSON.stringify(request.messages.at(-1)).includes("Structured output provided successfully")
    ? {type:"text",text:"Router draft returned."}
    : {type:"tool_use",id:"toolu_direct",name:"StructuredOutput",input:{action:"reply",text:"Confirmed answer"}});
  const { CCApplication }=await import("../src/application.ts");
  const { ChannelGateway,ChannelStore }=await import("../src/channels/index.ts");
  const { TaskLedger }=await import("../src/ledger/index.ts");
  const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");
  const replies:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent) {
    replies.push(intent.text);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"reviewed-direct"};
  }}]});
  const app=new CCApplication({...f,channels,ledger});
  try {
    channels.receive({channel:"fixture",conversationId:"direct-room",messageId:"direct-question",kind:"message",
      revision:"1",senderId:"requester",occurredAt:Date.now(),text:"What is the confirmed answer?"});
    await app.poll();
    assert.deepEqual(replies,["Confirmed answer"]);
    assert.equal(ledger.tasks().length,0);
    const reviewer=f.requests.find(req=>JSON.stringify(req.system).includes("You are the independent outward reply reviewer"));
    assert.ok(reviewer);
    assert.match(JSON.stringify(reviewer.messages),/<message>Confirmed answer<\/message>/);
  } finally {
    await app.close();
    store.close();
    ledger.close();
  }
});

test("native Work can issue a device challenge without a registered command or task", {timeout:60000}, async t => {
  const url="https://example.test/authorize/?client=cli", userCode="NATIVE-FIXTURE";
  const raw={stage:"started",nextOwner:"requester",nextStep:"Confirm on the official page.",receiptId:"toolu_native_device_challenge",
    authorization:{verificationUrl:url,userCode,expiresAt:new Date(Date.now()+300000).toISOString(),presentation:"originating-client"}};
  const f=await fixture(t, (_request,n)=>n===1
    ? {type:"tool_use",id:raw.receiptId,name:"Bash",input:{command:"printf '%s\\n' 'Open "+url+" and confirm "+userCode+"'",description:"Start the isolated device challenge fixture"}}
    : {type:"text",text:"Challenge issued.\n<operation-checkpoint>"+JSON.stringify(raw)+"</operation-checkpoint>"});
  const {runRole}=await import("../src/role-runner.ts");
  const {OperationEvidence,operationCheckpoint}=await import("../src/operation-evidence.ts");
  const evidence=new OperationEvidence();
  const result=await runRole({...f,role:"work"},{objective:"Start the approved client action and return the observed handoff.",message:"Start the device login."},
    event=>evidence.observe(event));
  assert.ok(result.text.includes("<operation-checkpoint>"));
  const receipts=evidence.snapshot(raw);
  const matched=receipts.find(r=>r.id===raw.receiptId);
  assert.equal(matched?.deviceChallenge?.source,"native-tool-output");
  assert.equal(operationCheckpoint(raw,receipts)?.authorization?.verificationUrl,url);
  assert.ok(!JSON.stringify(receipts).includes(userCode));
});

test("an unsent native Thread handoff preserves the Lead result without approving or replaying it", {timeout:30000}, async t => {
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system);
    if(system.includes("Lead's internal publisher")) return {type:"text",text:"I did not send the handoff."};
    if(system.includes("You are Work")) return {type:"text",text:"Durable result pending independent review."};
    if(system.includes("You are a temporary reviewer")) assert.fail("Review must not act without the native peer message.");
    return {type:"tool_use",id:"toolu_assign_unsent",name:"StructuredOutput",input:{action:"work",title:"Unsent fixture",instruction:"Perform the fixture test."}};
  },{skipThreadPublisher:true});
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    sent.push(intent.text);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"sent-"+sent.length};
  }}]});
  const app=new CCApplication({...f,ledger,channels});
  try{
    channels.receive({channel:"fixture",conversationId:"thread",messageId:"unsent",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Perform the fixture test."});
    await app.poll();await app.waitForWork();
    const task=ledger.tasks()[0];
    assert.equal(task?.work?.result,"Durable result pending independent review.");
    assert.equal(task?.review,undefined);
    assert.equal(task?.interruption?.reason,"disconnected");
    assert.equal(sent.includes("Durable result pending independent review."),false);
    assert.ok(app.snapshot().events?.some(e=>e.code==="peer-not-sent"));
  }finally{await app.close();store.close();ledger.close()}
});
