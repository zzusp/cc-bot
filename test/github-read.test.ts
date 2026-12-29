import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { buildSessionOptions } from "../src/runtime.ts";
import type { Role } from "../src/runtime.ts";
import { fixture } from "./sdk-fixture.ts";

const paths = { workspace: resolve("test-work"), dataDir: resolve("test-data") };
const token = "synthetic-mcp-token-do-not-use";
const names = ["get_file_contents", "issue_read", "pull_request_read", "actions_list"];

test("GitHub reads are disabled without the dedicated deployment token", () => {
  const options = buildSessionOptions({ ...paths, role: "control", env: {
    GITHUB_TOKEN: "generic", GH_TOKEN: "generic"
  } });
  assert.equal(options.mcpServers, undefined);
  assert.equal(options.allowedTools?.some(name => name.startsWith("mcp__github-read__")), false);
});

test("an empty or missing Secret disables the optional connector, not Control", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-bot-github-read-empty-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const empty = join(dir, "empty");
  await writeFile(empty, "\n");
  const warning = t.mock.method(process, "emitWarning", () => {});
  for (const file of [empty, join(dir, "missing")]) {
    const options = buildSessionOptions({ ...paths, role: "control", env: { CC_BOT_GITHUB_READ_TOKEN_FILE: file } });
    assert.equal(options.mcpServers, undefined);
    assert.ok(options.allowedTools?.includes("Read"));
  }
  assert.equal(warning.mock.callCount(), 1);
  assert.equal(JSON.stringify(warning.mock.calls[0]?.arguments).includes(dir), false);
});

test("ordinary Control, Work and Review get the fixed read-only GitHub connector", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-bot-github-read-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const credentialFile = join(dir, "credential");
  await writeFile(credentialFile, token + "\n");
  const env = {
    CC_BOT_GITHUB_READ_TOKEN_FILE: credentialFile,
    CC_BOT_GITHUB_MCP_URL: "https://example.invalid",
    APP_SETTING: "preserved"
  };
  for (const role of ["control", "router", "work", "review"] satisfies Role[]) {
    for (const relayOnly of [false, true]) {
      const options = buildSessionOptions({ ...paths, role, relayOnly, env });
      assert.equal(options.env?.CC_BOT_GITHUB_READ_TOKEN_FILE, undefined);
      assert.equal(options.env?.APP_SETTING, "preserved");
      const visible = options.allowedTools?.filter(name => name.startsWith("mcp__github-read__"));
      if (role === "router" || relayOnly) {
        assert.equal(options.mcpServers, undefined);
        assert.deepEqual(visible, []);
        continue;
      }
      assert.deepEqual(visible, names.map(name => "mcp__github-read__" + name));
      assert.equal(options.mcpServersDelivery, "initialize");
      assert.deepEqual(options.mcpServers, { "github-read": {
        type: "http", url: "https://api.githubcopilot.com/mcp/readonly",
        headers: { Authorization: "Bearer " + token, "X-MCP-Tools": names.join(",") }
      } });
      assert.equal(JSON.stringify(options.systemPrompt).includes(token), false);
    }
  }
  const lead=buildSessionOptions({...paths,role:"work",env});
  for(const mode of [{readOnlyProgress:true},{readOnlyProgress:true,readTaskEvidence:true},{readOnlyProgress:true,liveVerification:true}]) {
    const turn=buildSessionOptions({...paths,role:"work",env,...mode});
    assert.deepEqual(turn.mcpServers,lead.mcpServers);
    assert.deepEqual(turn.allowedTools,lead.allowedTools);
    assert.equal(JSON.stringify(turn.systemPrompt).includes(token),false);
  }
  for(const role of ["control","review","goal-review"] as const){
    const options=buildSessionOptions({...paths,role,env,...(role==="review"&&{reviewScope:"outward" as const})});
    assert.deepEqual(options.mcpServers,lead.mcpServers);
    assert.deepEqual(options.allowedTools,lead.allowedTools);
  }
  assert.equal(env.CC_BOT_GITHUB_READ_TOKEN_FILE, credentialFile);
});

for (const role of ["control", "work", "review"] as const) test(role + " native SDK calls the authenticated MCP read without exposing the connector token",
  { timeout: 45000 }, async t => {
    const marker = "fixture GitHub record";
    const toolName = role === "work" ? "get_file_contents" : "issue_read";
    const called: string[] = [];
    const credentialsMatched: boolean[] = [];
    const server = createServer(async (req, res) => {
      if (req.method !== "POST") { res.writeHead(405).end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      credentialsMatched.push(req.headers.authorization === "Bearer " + token
        && req.headers["x-mcp-tools"] === names.join(","));
      if (rpc.id === undefined) { res.writeHead(202).end(); return; }
      let result: unknown;
      if (rpc.method === "initialize") {
        result = { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: "GitHub read fixture", version: "1" } };
      } else if (rpc.method === "tools/list") {
        result = { tools: names.map(name => ({ name, description: "Read fixture records",
          inputSchema: { type: "object", properties: {} } })) };
      } else if (rpc.method === "tools/call") {
        called.push(rpc.params.name);
        result = { content: [{ type: "text", text: marker }] };
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" }
        }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        jsonrpc: "2.0", id: rpc.id, result
      }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
      server.closeAllConnections();
      await new Promise<void>(close => server.close(() => close()));
    });
    const model = await fixture(t, (_request, index) => index === 1
      ? { type: "tool_use", name: "mcp__github-read__" + toolName, id: "toolu_read_fixture_issue", input: {} }
      : { type: "text", text: "Issue read by Control" });
    const credentialFile = join(model.dataDir, "credential");
    await writeFile(credentialFile, token);
    const options = buildSessionOptions({ ...model, role, env: {
      ...model.env, CC_BOT_GITHUB_READ_TOKEN_FILE: credentialFile, ENABLE_TOOL_SEARCH: "false"
    } });
    const mcp = options.mcpServers?.["github-read"];
    assert.ok(mcp?.type === "http");
    // Redirect only this test SDK instance. Production URL cannot be overridden.
    mcp.url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/mcp";
    let spawnChecked = false;
    options.spawnClaudeCodeProcess = ({ command, args, cwd, env }) => {
      assert.equal(args.some(arg => arg.includes(token)), false);
      assert.equal(Object.values(env).some(value => value?.includes(token)), false);
      assert.equal(env.CC_BOT_GITHUB_READ_TOKEN_FILE, undefined);
      spawnChecked = true;
      return spawn(command, args, { cwd, env, stdio: "pipe" });
    };
    let result: string | undefined;
    for await (const event of query({ prompt: "Read the fixture GitHub evidence with the native MCP tool.", options })) {
      assert.equal(JSON.stringify(event).includes(token), false);
      if (event.type === "result" && event.subtype === "success") result = event.result;
    }
    assert.ok(spawnChecked);
    assert.ok(credentialsMatched.length >= 3 && credentialsMatched.every(Boolean));
    assert.deepEqual(called, [toolName]);
    assert.equal(result, "Issue read by Control");
    assert.match(JSON.stringify(model.requests), new RegExp(marker));
    assert.equal(JSON.stringify(model.requests).includes(token), false);
  });
