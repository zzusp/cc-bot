import assert from "node:assert/strict";
import { once } from "node:events";
import fs, { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { openKnowledge, type Knowledge } from "../src/knowledge/index.ts";
import { startSession } from "../src/runtime.ts";

type ToolCall = { tool_name: string; tool_input: Record<string, unknown>; tool_use_id: string };
const call = (name: string, id: string, file: string, input: Record<string, unknown> = {}): ToolCall => ({
  tool_name: name, tool_use_id: id, tool_input: { file_path: file, ...input }
});

async function instance(t: TestContext) {
  const dataDir = await mkdtemp(join(await realpath(tmpdir()), "cc-bot-knowledge-batch-"));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }));
  const workspace = join(dataDir, "work");
  await mkdir(workspace);
  return { dataDir, workspace, knowledge: await openKnowledge(dataDir) };
}

function trackRefreshes(t: TestContext, knowledge: Knowledge) {
  const triggered: string[] = [];
  const rename = fs.rename;
  const mock = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    const to = String(args[1]);
    if (to === knowledge.memoryIndexPath || to === knowledge.contactsIndexPath) triggered.push(to);
    return rename(...args);
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  return triggered;
}

test("batch indexing ignores unrelated files and refreshes contact edits by Router or Lead", async (t) => {
  const { workspace, knowledge: k } = await instance(t);
  const memory = join(k.memoryEntriesDir, "demo.md");
  const contact = join(k.contactsEntriesDir, "person.md");
  await writeFile(memory, "# Memory demo\n\n> Lookup only.\n");
  await writeFile(contact, "# Contact demo\n\n> Lookup only.\n");
  const refreshed = trackRefreshes(t, k);
  const argv = { session_id: "fixture", transcript_path: join(workspace, "fixture.jsonl"), cwd: workspace };
  const submit = async (role: "work" | "router" | "control" | "review", tool_calls: ToolCall[]) => {
    const hook = k.session(role).hooks.PostToolBatch?.[0].hooks[0];
    assert.ok(hook);
    await hook({ ...argv, hook_event_name: "PostToolBatch", tool_calls }, undefined, { signal: new AbortController().signal });
  };
  await submit("work", [call("Read", "read", memory), call("Write", "unrelated", join(workspace, "draft.md"))]);
  assert.deepEqual(refreshed, []);
  await submit("work", [call("Write", "memory", memory), call("Edit", "same-memory", memory), call("Write", "private-contact", contact)]);
  assert.deepEqual([...refreshed].sort(), [k.memoryIndexPath,k.contactsIndexPath].sort());
  refreshed.length=0;
  await writeFile(contact, "# Contact demo\n\n> New Router correction.\n");
  await submit("control",[call("Edit","not-a-contact-owner",contact)]);
  await submit("review",[call("Edit","not-a-review-effect",contact)]);
  assert.deepEqual(refreshed,[]);
  await submit("router", [call("Write", "contact", contact), call("Edit", "same-contact", contact)]);
  assert.deepEqual(refreshed, [k.contactsIndexPath]);
});

test("native Router indexes four writes in one assistant tool batch before the next model request", { timeout: 45000 }, async (t) => {
  const { dataDir, workspace, knowledge: k } = await instance(t);
  const refreshed = trackRefreshes(t, k);
  const markers = ["Memory A", "Memory B", "Contact A", "Contact B"];
  const tools = markers.map((marker, i) => call("Write", "toolu_batch_" + i,
    join(i < 2 ? k.memoryEntriesDir : k.contactsEntriesDir, "fixture-" + i + ".md"),
    { content: "# " + marker + "\n\n> Lookup label.\n\nPRIVATE_BODY_" + i }));
  let requests = 0;
  let snapshot: { memory: string; contacts: string; refreshed: string[] } | undefined;
  let returnedResults = 0;
  const server = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      if (req.url?.startsWith("/v1/messages/count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":30}');
        return;
      }
      if (!req.url?.startsWith("/v1/messages")) { res.writeHead(404).end(); return; }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const n = ++requests;
      if (n === 2) {
        snapshot = {
          memory: await readFile(k.memoryIndexPath, "utf8"),
          contacts: await readFile(k.contactsIndexPath, "utf8"),
          refreshed: [...refreshed]
        };
        const blocks = body.messages.flatMap((item: { content: unknown }) => Array.isArray(item.content) ? item.content : []);
        returnedResults = blocks.filter((item: { type: string; tool_use_id?: string; is_error?: boolean }) =>
          item.type === "tool_result" && item.tool_use_id?.startsWith("toolu_batch_") && !item.is_error).length;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const sse = (type: string, event: Record<string, unknown> = {}) =>
        res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...event }) + "\n\n");
      sse("message_start", { message: {
        id: "msg_batch_" + n, type: "message", role: "assistant", content: [],
        model: body.model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 30, output_tokens: 1 }
      } });
      if (n === 1) {
        tools.forEach(({ tool_name, tool_input, tool_use_id }, index) => {
          sse("content_block_start", { index, content_block: { type: "tool_use", id: tool_use_id, name: tool_name, input: {} } });
          sse("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool_input) } });
          sse("content_block_stop", { index });
        });
      } else {
        sse("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
        sse("content_block_delta", { index: 0, delta: { type: "text_delta", text: "Batch complete." } });
        sse("content_block_stop", { index: 0 });
      }
      sse("message_delta", { delta: { stop_reason: n === 1 ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } });
      sse("message_stop");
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
  const { hooks, additionalDirectories, plugins, skills } = k.session("router");
  let result: string | undefined;
  for await (const event of startSession({
    role: "router", workspace, dataDir, env, hooks,
    resources: { additionalDirectories, plugins, skills },
    input: "Write the four fixture entries as one batch.", model: "claude-sonnet-4-6", maxTurns: 4
  })) {
    if (event.type === "result" && event.subtype === "success") result = event.result;
  }
  assert.equal(result, "Batch complete.");
  assert.equal(requests, 2);
  assert.equal(returnedResults, 4);
  assert.ok(snapshot);
  assert.deepEqual(snapshot.refreshed.sort(), [k.memoryIndexPath, k.contactsIndexPath].sort());
  assert.deepEqual(refreshed.sort(), [k.memoryIndexPath, k.contactsIndexPath].sort());
  assert.match(snapshot.memory, /Memory A[\s\S]*Memory B/);
  assert.match(snapshot.contacts, /Contact A[\s\S]*Contact B/);
  assert.doesNotMatch(snapshot.memory + snapshot.contacts, /PRIVATE_BODY_/);
});

async function categorizedFixture(k: Knowledge) {
  const source = join(k.memoryDir, "categories", "fixture", "entries");
  const sibling = join(k.memoryDir, "categories", "sibling", "entries");
  await Promise.all([mkdir(source, { recursive: true }), mkdir(sibling, { recursive: true })]);
  const entry = join(source, "rule.md"), index = join(k.memoryEntriesDir, "fixture.md");
  const siblingIndex = join(k.memoryEntriesDir, "sibling.md");
  const siblingText = "# Sibling\n\n- [Other rule](<../categories/sibling/entries/other.md>)\n";
  await Promise.all([
    writeFile(entry, "> Old rule\n\nSummary: Old value.\n"),
    writeFile(index, "# Fixture category\n\n- [Old rule](<../categories/fixture/entries/rule.md>)\n"),
    writeFile(join(sibling, "other.md"), "> Other rule\n"),
    writeFile(siblingIndex, siblingText)
  ]);
  await k.refreshIndexes();
  return { entry, index, siblingIndex, siblingText };
}

test("ordinary Router completion writes the correction and updates its original secondary index before the next turn", async t => {
  const { knowledge: k } = await instance(t);
  const f = await categorizedFixture(k);
  const root = await readFile(k.memoryIndexPath, "utf8");
  const contacts = await readFile(k.contactsIndexPath, "utf8");
  await k.stageRouterMemory([{entry:"categories/fixture/entries/rule.md",replace:"Old rule",text:"Updated rule"}]);
  assert.match(root,/entries\/fixture\.md/);
  assert.match(await readFile(f.index,"utf8"),/\[Updated rule\]\(<\.\.\/categories\/fixture\/entries\/rule\.md>\)/);
  assert.match(await readFile(f.entry,"utf8"),/^> Updated rule/);
  assert.equal(await readFile(k.memoryIndexPath,"utf8"),root);
  assert.equal(await readFile(f.siblingIndex,"utf8"),f.siblingText);
  assert.equal(await readFile(k.contactsIndexPath,"utf8"),contacts);
  await k.stageRouterMemory([{entry:"categories/fixture/entries/rule.md",replace:"Obsolete value",text:"Wrong value"}]);
  assert.doesNotMatch(await readFile(f.entry,"utf8"),/Wrong value/);
});

test("startup recovers an indexed correction without applying the body twice", async t => {
  const { dataDir, knowledge: k } = await instance(t);
  const f = await categorizedFixture(k);
  const changes = [{entry:"categories/fixture/entries/rule.md",replace:"Old rule",text:"Old rule corrected"}];
  const rename = fs.rename;
  const mock = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    if (String(args[1]) === f.index) throw Error("fixture: index write interrupted");
    return rename(...args);
  });
  syncBuiltinESMExports();
  try {
    await k.stageRouterMemory(changes);
    assert.match(await readFile(f.entry,"utf8"),/^> Old rule corrected/);
    assert.match(await readFile(f.index,"utf8"),/\[Old rule\]/);
    assert.deepEqual(JSON.parse(await readFile(join(k.memoryDir,"router-memory-pending.json"),"utf8")),changes);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
  const reopened = await openKnowledge(dataDir);
  assert.match(await readFile(reopened.memoryIndexPath,"utf8"),/entries\/fixture\.md/);
  assert.match(await readFile(f.index,"utf8"),/\[Old rule corrected\]/);
  assert.equal(await readFile(f.entry,"utf8"),"> Old rule corrected\n\nSummary: Old value.\n");
  assert.equal(await readFile(f.siblingIndex,"utf8"),f.siblingText);
  await assert.rejects(readFile(join(reopened.memoryDir,"router-memory-pending.json")), {code:"ENOENT"});
});

test("categorized native Edit updates that category but never edits the root or sibling", async t => {
  const { workspace, knowledge: k } = await instance(t);
  const f = await categorizedFixture(k);
  const root = await readFile(k.memoryIndexPath,"utf8");
  const hook = k.session("work").hooks.PostToolBatch![0]!.hooks[0]!;
  await writeFile(f.entry,"> Corrected native rule\n\nSummary: Revised fixture.\n");
  await hook({session_id:"fixture",transcript_path:join(workspace,"fixture.jsonl"),cwd:workspace,hook_event_name:"PostToolBatch",tool_calls:[call("Edit","fixture-edit",f.entry)]},undefined,{signal:new AbortController().signal});
  assert.match(await readFile(f.index,"utf8"),/\[Corrected native rule\]/);
  assert.equal(await readFile(k.memoryIndexPath,"utf8"),root);
  assert.equal(await readFile(f.siblingIndex,"utf8"),f.siblingText);
});


test("Router and Lead learn in their current turn, including before task completion", async t => {
  const data = await mkdtemp(join(tmpdir(), "cc-learning-roles-"));
  t.after(()=>rm(data,{recursive:true,force:true}));
  const knowledge = await openKnowledge(data);
  assert.match(knowledge.session("router").guidance,/user corrects a lasting rule/);
  assert.match(knowledge.session("work").guidance,/even while the task is still in progress/);
  assert.match(knowledge.session("router").guidance,/Do not treat a reported factual correction as established merely because it is newer/);
  assert.match(knowledge.session("router").guidance,/If the conflict is unresolved, keep the previous entry/);
  assert.match(knowledge.session("work").guidance,/If the conflict is unresolved, do not replace the durable factual record/);
  for (const role of ["router", "work"] as const) {
    const guidance = knowledge.session(role).guidance;
    assert.match(guidance, /reusable conclusion/);
    assert.match(guidance, /one \*\*Clues:\*\* section when there is a known source/);
    assert.match(guidance, /including for facts the user explicitly asks to remember/);
    assert.match(guidance, /Leave chronology, routine progress, and raw output in the original records/);
  }
  assert.doesNotMatch(knowledge.session("review").guidance,/Learn as you execute|Learn from conversations/);
});

test("a separate lookup finds what an earlier round learned, including categorized records and corrections", async t => {
  const { knowledge:k, dataDir } = await instance(t);
  await k.stageRouterMemory([{entry:"northstar.md",text:"> Northstar is the Mercury approvals service; open when checking approval history.\n\nSummary: PRIVATE_BODY_NORTHSTAR."}]);
  const f = await categorizedFixture(k);
  await k.stageRouterMemory([{entry:"categories/fixture/entries/rule.md",replace:"Old rule",text:"Orchard 发布审批记录 / 开发环境用法"}]);
  const reopened = await openKnowledge(dataDir);
  const direct = (await reopened.findMemoryHints("Mercury 有什么功能")).map(s => JSON.parse(s));
  assert.equal(direct.length, 1);
  assert.match(direct[0].path, /northstar\.md$/);
  assert.doesNotMatch(JSON.stringify(direct), /PRIVATE_BODY/);
  assert.match((await reopened.findMemoryHints("查一下 Orchard 发布审批记录")).join(), /categories.*rule\.md/);
  assert.deepEqual(await reopened.findMemoryHints("今天过得怎么样"), []);
  await reopened.stageRouterMemory([{entry:"northstar.md",replace:"Mercury approvals service",text:"Comet approvals service"}]);
  assert.deepEqual(await reopened.findMemoryHints("Mercury 有什么功能"), []);
  assert.match((await reopened.findMemoryHints("Comet 有什么功能")).join(), /northstar\.md/);
});
