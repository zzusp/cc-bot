import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function fixture(t: import("node:test").TestContext, response: (body: any, index: number) => Record<string, any>) {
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
