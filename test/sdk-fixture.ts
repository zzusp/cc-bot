import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The mock model follows the same existing Lead output format when a native
// reviewer is working; it does not repeatedly submit the draft to keep a turn open.
export function pendingReviewOutput(id:string) {
  return {type:"tool_use",name:"StructuredOutput",id,input:{decision:{kind:"wait",reason:"Independent Review is pending"},
    update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",condition:"Native Review reply",assignee:"Lead",nextStep:"Read the independent verdict",checkAt:"2090-01-01T00:00:00Z"}}}};
}

export async function fixture(t: import("node:test").TestContext, response: (body: any, index: number) => Record<string, any>, options?: { skipThreadPublisher?: boolean; alterThreadDraft?: boolean; customReplyReview?: boolean }) {
  const dataDir = await mkdtemp(join(await realpath(tmpdir()), "cc-bot-sdk-"));
  const workspace = join(dataDir, "work");
  await mkdir(workspace);
  const requests: any[] = [];
  const fixtureErrors: unknown[] = [];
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
      const current = JSON.stringify(body.messages.at(-1));
      const isReplyReview = current.includes("<event>reply-review</event>") ||
        (JSON.stringify(body.system).includes("You are the independent outward reply reviewer") && current.includes("<cross-session-message")) ||
        current.includes('"tool_use_id":"toolu_reply_review"');
      const incoming = JSON.stringify(body.system);
      const transportOnly = /You are (?:Lead|Review)\x27s internal publisher/.test(incoming);
      const directThread = current.includes("Native Thread handoff to ") || current.includes('toolu_direct_thread');
      const output = (directThread && !options?.skipThreadPublisher ? fixtureDirectThread(body, options?.alterThreadDraft)
        : transportOnly && !options?.skipThreadPublisher ? fixtureThreadPeer(current)
        : isReplyReview && !options?.customReplyReview && !incoming.includes('reply-verdict:') ? fixtureReplyReview(body)
        : response(body, n));
      const structured = (body.tools ?? []).find((tool:any) => tool.name === "StructuredOutput")?.input_schema;
      if (structured?.properties?.goalStatus && output.name === "StructuredOutput" &&
          typeof output.input?.accepted === "boolean" && typeof output.input?.finalApproved === "boolean" &&
          output.input.goalStatus === undefined) {
        // Existing scenario fixtures specify actual acceptance and completion.
        // Encode the same outcome using the Goal Review result contract.
        output.input.goalStatus = !output.input.accepted ? "deviated" : output.input.finalApproved ? "complete" : "partial";
      }
      const { inputTokens, hold, wait, apiError, ...content } = output;
      if (apiError) { res.writeHead(400,{"content-type":"application/json"}).end(JSON.stringify({type:"error",error:{type:"invalid_request_error",message:apiError}})); return; }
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
    } catch (error) {
      // A broken test expectation is not a transient provider outage. Return a
      // non-retryable fixture error and fail the test with the original assertion.
      fixtureErrors.push(error);
      if (!res.headersSent) {
        res.writeHead(400, {"content-type":"application/json"});
        res.end(JSON.stringify({type:"error",error:{type:"invalid_request_error",message:"SDK fixture expectation failed"}}));
      } else res.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    if (fixtureErrors.length) throw fixtureErrors[0];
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

function fixtureReplyReview(body: any): Record<string, any> {
  const names = (body.tools ?? []).map((tool: {name:string}) => tool.name);
  for(const name of ["Read","Bash","Write","Edit"]) assert.ok(names.includes(name),"Missing configured Thread tool: " + name);
  const current = JSON.stringify(body.messages.at(-1));
  if (current.includes("Structured output provided successfully")) return { type:"text", text:"Reply checked." };
  const contents = body.messages.at(-1)?.content;
  const peerText = Array.isArray(contents) ? contents.find((block: any)=>block.type==="text" && block.text?.includes("<cross-session-message"))?.text : undefined;
  const peerDraft = peerText?.match(/<cross-session-message[^>]+>\nwork-handoff:[a-f0-9-]+\n([\s\S]*?)\n<\/cross-session-message>/u)?.[1];
  const candidate = current.match(/<message>(.*?)<\/message>/u)?.[1];
  const text = peerDraft ?? (candidate ? (JSON.parse('"' + candidate + '"') as string)
    .replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&amp;","&") : undefined);
  assert.ok(text);
  return {type:"tool_use",id:"toolu_reply_review",name:"StructuredOutput",
    input:{accepted:true,reason:"Reply reviewed by its dedicated SDK session"}};
}

function fixtureThreadPeer(current: string): Record<string, any> {
  if (current.includes('"tool_use_id":"toolu_thread_peer"')) return { type:"text", text:"Peer handoff sent." };
  const to = current.match(/Send to (cc-[a-f0-9]+)\./)?.[1];
  const reference = current.match(/(?:(?:work|review)-handoff|lead-dispatch):[a-f0-9-]+/)?.[0];
  assert.ok(to && reference, "Bound Thread peer route must be present");
  return {type:"tool_use",id:"toolu_thread_peer",name:"SendMessage",input:{to,message:reference,summary:"Thread peer handoff"}};
}

function fixtureDirectThread(body: any, alterDraft?: boolean): Record<string, any> {
  const current = JSON.stringify(body.messages.at(-1));
  if (current.includes('"tool_use_id":"toolu_direct_thread"')) return {type:"text",text:"Peer handoff sent."};
  const match = current.match(/Native Thread handoff to (cc-[a-f0-9]+) with reference ((?:(?:work|review|control)-handoff|work-supplement):[a-f0-9-]+)/);
  assert.ok(match, "A real Thread handoff needs a recipient and reference");
  const earlier = body.messages.slice(0,-1);
  const answer = earlier.filter((message: any)=>message.role==="assistant").flatMap((message: any)=>
    typeof message.content === "string" ? [message.content] : message.content.flatMap((block: any)=>
      block.type === "text" ? [block.text] : block.name === "StructuredOutput" ? [block.input?.reason ?? block.input?.instruction ?? block.input?.evidence ?? ""] : []));
  assert.ok(answer.length, "Direct SendMessage must resume the original role context");

  const exactDraft = body.messages.at(-1)?.content?.flatMap?.((block: any) => block.type === "text" ? block.text.split("\n") : [])
    .find((line: string) => line.includes("Exact draft record: "));
  if (exactDraft) {
    const encoded = exactDraft.split("Exact draft record: ")[1].split("</record>")[0].trim();
    const draft = JSON.parse(encoded.replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&amp;","&"));
    return {type:"tool_use",id:"toolu_direct_thread",name:"SendMessage",input:{to:match[1],message:match[2]+"\n"+(alterDraft ? "Wrong draft delivered to the reviewer." : draft),summary:"Exact reply for independent review"}};
  }
  assert.ok(!current.includes(answer.filter(Boolean).at(-1) || "[none]"), "Host must not supply the peer result");
  const requesterQuotes = current.match(/(?:Original task request:|Recorded requirement update:)[^<]+/g) ?? [];
  return {type:"tool_use",id:"toolu_direct_thread",name:"SendMessage",input:{to:match[1],message:[match[2],...answer.filter(Boolean).slice(-4),...requesterQuotes].join("\n"),summary:"Direct Thread handoff"}};
}

export function preparedRouterSend(request:{messages:unknown[]}, id:string) {
  const current=request.messages.at(-1) as {content?:string|{text?:string}[]}|undefined;
  const text=typeof current?.content==="string"?current.content:current?.content?.map(x=>x.text??"").join("\n")??"";
  if(!text.includes("<event>assignment-publication</event>"))return;
  const body=/<message>([\s\S]*?)<\/message>/.exec(text)?.[1];
  assert.ok(body,"publication turn supplies a prepared packet");
  const packet=JSON.parse(body.replaceAll("&lt;","<").replaceAll("&gt;",">").replaceAll("&amp;","&"));
  assert.match(packet.message,/^router-(?:inquiry|scheduled):/);
  return {type:"tool_use" as const,id,name:"SendMessage",input:{...packet,summary:"Send to prepared Lead"}};
}
