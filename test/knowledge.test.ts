import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { TestContext } from "node:test";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { openKnowledge } from "../src/knowledge/index.ts";

async function instance(t: TestContext) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "cc-bot-knowledge-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("an empty instance gives contact lookup to Router, Lead and Contact", async (t) => {
  const k = await openKnowledge(await instance(t));
  assert.equal(await readFile(k.memoryIndexPath, "utf8"), "# Shared memory\n\n");
  assert.equal(await readFile(k.contactsIndexPath, "utf8"), "# Contacts\n\n");
  assert.deepEqual(k.session("router").indexPaths, [k.memoryIndexPath, k.contactsIndexPath]);
  assert.match(k.session("router").guidance, /namesakes|same display name/);
  assert.deepEqual(k.session("lead").additionalDirectories,[k.memoryDir,k.contactsDir]);
  assert.match(k.session("lead").guidance,/lasting responsibility is explicitly assigned/);
  const control = k.session("control");
  assert.deepEqual(control.indexPaths, [k.memoryIndexPath]);
  assert.deepEqual(control.additionalDirectories, [k.memoryDir]);
  const reviewer = k.session("review");
  assert.deepEqual(reviewer.indexPaths, [k.memoryIndexPath, k.contactsIndexPath]);
  assert.deepEqual(reviewer.additionalDirectories, [k.memoryDir, k.contactsDir]);
  assert.doesNotMatch(reviewer.guidance, /lasting responsibility is explicitly assigned|update the same verified profile/);
  const contact = k.session("contact");
  assert.deepEqual(contact.indexPaths, [k.memoryIndexPath, k.contactsIndexPath]);
  assert.deepEqual(contact.additionalDirectories, [k.memoryDir, k.contactsDir]);
});

test("maintenance and reopening rediscover the canonical source headers without embedding bodies", async (t) => {
  const dir = await instance(t);
  let k = await openKnowledge(dir);
  const entry = join(k.memoryEntriesDir, "workflow.md");
  const profile = join(k.contactsEntriesDir, "person-a.md");
  await writeFile(entry, "# Build workflow\n\n> A way to build the demo.\n\nDRY_RUN_DETAIL\n");
  await writeFile(profile, "# Person A\n\n> Handles the demo.\n\nPRIVATE_BODY\n");
  await k.refreshIndexes();
  assert.match(await readFile(k.memoryIndexPath, "utf8"), /\[Build workflow\]\(<entries\/workflow.md>\) — A way to build the demo\./);
  assert.match(await readFile(k.contactsIndexPath, "utf8"), /\[Person A\]\(<people\/person-a.md>\) — Handles the demo\./);
  assert.doesNotMatch(await readFile(k.memoryIndexPath, "utf8"), /Person A|DRY_RUN_DETAIL|PRIVATE_BODY/);
  assert.doesNotMatch(await readFile(k.contactsIndexPath, "utf8"), /Build workflow|PRIVATE_BODY/);
  await writeFile(profile, "# Person A\n\n> Handles the draft.\n\nPRIVATE_BODY\n");
  await rm(entry);
  k = await openKnowledge(dir);
  assert.equal(await readFile(k.memoryIndexPath, "utf8"), "# Shared memory\n\n");
  const index = await readFile(k.contactsIndexPath, "utf8");
  assert.match(index, /Handles the draft/);
  assert.doesNotMatch(index, /Handles the demo/);
  assert.equal(index.match(/person-a\.md/g)?.length, 1);
});

test("structured contact corrections update the verified profile and contact index, not shared memory", async (t) => {
  const dir = await instance(t);
  const k = await openKnowledge(dir);
  await writeFile(join(k.contactsEntriesDir, "atuo.md"), "# 阿拓\n\n> 数字员工平台助手。\n\n职责：待补充。\n");
  await k.refreshIndexes();
  const result = await k.saveContacts([{
    entry: "people/atuo.md",
    replace: "职责：待补充。",
    text: "职责：数字员工平台、工具、权限、发版和跨团队协调；FX-1628 提供 User/Admin 构建回执。"
  }]);
  assert.equal(result[0]?.status, "updated");
  assert.match(await readFile(join(k.contactsEntriesDir, "atuo.md"), "utf8"), /FX-1628/);
  assert.match(await readFile(k.contactsIndexPath, "utf8"), /数字员工平台助手/);
  assert.doesNotMatch(await readFile(k.memoryIndexPath, "utf8"), /阿拓|FX-1628/);
  assert.equal((await k.saveContacts([{entry: "people/missing.md", text: "# Missing"}]))[0]?.status, "rejected");
});

test("native SDK updates both indexes after writing and reuses the same contact file after editing", { timeout: 45000 }, async (t) => {
  const data = await instance(t);
  const k = await openKnowledge(data);
  const workspace = join(data, "work");
  const skillDir = join(k.skillsDir, "fixture-preview");
  const bodyMarker = "instance-skill-body-5a42";
  const metaMarker = "instance skill metadata ccf5";
  await mkdir(workspace);
  await mkdir(skillDir);
  await writeFile(join(skillDir, "SKILL.md"), "---\nname: fixture-preview\ndescription: " + metaMarker + "\n---\n\n" + bodyMarker + "\n");

  const memory = join(k.memoryEntriesDir, "native-entry.md");
  const person = join(k.contactsEntriesDir, "native-person.md");
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    if (!req.url?.startsWith("/v1/messages")) {
      res.writeHead(404).end();
      return;
    }
    if (req.url.startsWith("/v1/messages/count_tokens")) {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" }).end('{"input_tokens":30}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const turn = requests.push(raw);
    const operations = [
      { name: "Skill", input: { skill: "cc-bot-knowledge:fixture-preview" } },
      { name: "Write", input: { file_path: memory, content: "# Native entry\n\n> Demo memory\n\nLong note." } },
      { name: "Write", input: { file_path: person, content: "# Native person\n\n> Demo contact\n\nPRIVATE_PERSON_BODY" } },
      { name: "Read", input: { file_path: k.contactsIndexPath } },
      { name: "Read", input: { file_path: person } },
      { name: "Edit", input: { file_path: person, old_string: "Demo contact", new_string: "Updated Verified Role" } },
      { name: "Read", input: { file_path: k.contactsIndexPath } }
    ];
    const op = operations[turn - 1];
    const block = op
      ? { type: "tool_use", id: "toolu_fixture_" + turn, name: op.name, input: {} }
      : { type: "text", text: "" };
    const delta = op
      ? { type: "input_json_delta", partial_json: JSON.stringify(op.input) }
      : { type: "text_delta", text: "Skill loaded and records written." };
    const events = [
      ["message_start", { message: {
        id: "msg_instance_skill_" + requests.length, type: "message", role: "assistant", content: [],
        model: JSON.parse(raw).model, stop_reason: null, stop_sequence: null,
        usage: { input_tokens: 30, output_tokens: 1 }
      } }],
      ["content_block_start", { index: 0, content_block: block }],
      ["content_block_delta", { index: 0, delta }],
      ["content_block_stop", { index: 0 }],
      ["message_delta", { delta: { stop_reason: op ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 8 } }],
      ["message_stop", {}]
    ] as const;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    for (const [type, event] of events) {
      res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...event }) + "\n\n");
    }
    res.end();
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
    CLAUDE_CONFIG_DIR: join(data, "claude"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    NO_PROXY: "127.0.0.1"
  });

  const { indexPaths: _, guidance, ...options } = k.session("router");
  let result: string | undefined;
  for await (const event of query({
    prompt: "Invoke the fixture-preview skill and write the two demo records.",
    options: {
      ...options, env, cwd: workspace, settingSources: [], tools: ["Skill", "Write", "Edit", "Read"],
      allowedTools: ["Write", "Edit", "Read"], permissionMode: "default", systemPrompt: guidance,
      permissionPrompts: "none", model: "claude-sonnet-4-6", maxTurns: 9
    }
  })) {
    if (event.type === "result" && event.subtype === "success") result = event.result;
  }
  assert.equal(result, "Skill loaded and records written.");
  assert.ok(requests[0].includes(metaMarker));
  assert.ok(!requests[0].includes(bodyMarker));
  assert.ok(requests[1].includes(bodyMarker));
  assert.ok(!requests[0].includes("mcp__"));
  const blocks = JSON.parse(requests.at(-1)!).messages.flatMap((message: { content: unknown }) =>
    Array.isArray(message.content) ? message.content : []);
  const resultFor = (turn: number) => {
    const block = blocks.find((block: { type: string; tool_use_id?: string }) =>
      block.type === "tool_result" && block.tool_use_id === "toolu_fixture_" + turn);
    assert.ok(block, "missing native result for turn " + turn);
    assert.notEqual(block.is_error, true, JSON.stringify(block.content));
    return JSON.stringify(block.content);
  };
  assert.match(resultFor(4), /Native person.*Demo contact/);
  assert.match(resultFor(5), /PRIVATE_PERSON_BODY/);
  assert.match(resultFor(7), /Native person.*Updated Verified Role/);
  assert.doesNotMatch(resultFor(7), /PRIVATE_PERSON_BODY|Demo contact/);
  assert.match(await readFile(k.memoryIndexPath, "utf8"), /Native entry.*Demo memory/);
  const restarted = await openKnowledge(data);
  const index = await readFile(restarted.contactsIndexPath, "utf8");
  assert.match(index, /Native person.*Updated Verified Role/);
  assert.doesNotMatch(index, /PRIVATE_PERSON_BODY|Demo contact/);
  assert.equal(index.match(/native-person\.md/g)?.length, 1);
});
