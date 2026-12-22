import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function fixture(t: import("node:test").TestContext, response: (body: any, index: number) => Record<string, any>, options?: { skipThreadPublisher?: boolean; alterThreadDraft?: boolean; customReplyReview?: boolean; routerReviewFinish?: Promise<void> }) {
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
      const current = JSON.stringify(body.messages.at(-1));
      const isReplyReview = current.includes("<event>reply-review</event>") ||
        (JSON.stringify(body.system).includes("You are the independent outward reply reviewer") && current.includes("<cross-session-message")) ||
        current.includes('"tool_use_id":"toolu_reply_review"');
      const incoming = JSON.stringify(body.system);
      const transportOnly = /You are (?:Lead|Review)\x27s internal publisher/.test(incoming);
      const directThread = current.includes("Native Thread handoff to ") || current.includes('toolu_direct_thread');
      const routerReviewDraft = routerReviewPacket(body);
      const routerReviewPublisher = fixtureRouterReviewPublisher(body, options?.routerReviewFinish);
      const output = routerReviewPublisher ?? (routerReviewDraft && !options?.customReplyReview
        ? fixtureRouterReviewVerdict(routerReviewDraft, body.system)
        : directThread && !options?.skipThreadPublisher ? fixtureDirectThread(body, options?.alterThreadDraft)
        : transportOnly && !options?.skipThreadPublisher ? fixtureThreadPeer(current)
        : isReplyReview && !options?.customReplyReview && !incoming.includes('reply-verdict:') ? fixtureReplyReview(body)
        : response(body, n));
      const { inputTokens, hold, wait, ...content } = output;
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
      console.error("SDK fixture request failed:", error);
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

type RouterReviewPacket = {draft:string; context:{event?:string;currentFacts?:string[];history?:string[];evidence?:string[]};verdict:{to:string;reference:string}};
export function routerReviewPacket(body: {messages:any[]}): RouterReviewPacket | undefined {
  const contents=body.messages.at(-1)?.content;
  const text=typeof contents==="string"?contents:contents?.find((block:any)=>block.type==="text"&&block.text?.includes("<cross-session-message"))?.text;
  const payload=typeof text==="string"? /^router-reply-draft:[^\n]+\r?\n(\{[^\n]*\})/m.exec(text)?.[1] : undefined;
  return payload ? JSON.parse(payload) as RouterReviewPacket : undefined;
}

// A fake Router model explicitly decides to consult Review in its own turn.
export function submitRouterReview(body:{messages:any[];system:unknown}, draft:string, suffix:string, evidence:object={}) {
  const contents=body.messages.flatMap(item=>typeof item.content==="string" ? [item.content]
    : item.content?.flatMap((part:any)=>part.type==="text"?[part.text]:[]) ?? []);
  const configured=contents.map(text=>/<reply_reviewer_prefix>(cc-reply-review-[a-z0-9-]+)<\/reply_reviewer_prefix>/.exec(text)?.[1]).filter(Boolean).at(-1);
  assert.ok(configured);
  const to=configured+suffix, ref=to.slice("cc-reply-review-".length);
  return {type:"tool_use",id:"toolu_router_draft_"+suffix,name:"SendMessage",input:{to,
    message:"router-reply-draft:"+ref+"\n"+JSON.stringify({draft,context:evidence,
      verdict:{reference:"router-reply-verdict:"+ref}}),summary:"Ask the independent reviewer"}};
}

function fixtureRouterReviewVerdict(packet: RouterReviewPacket, system:unknown) {
  const to=packet.verdict.to ?? /SendMessage to (cc-[a-z0-9-]+)/.exec(JSON.stringify(system))?.[1];
  assert.ok(to);
  return {type:"tool_use",id:"toolu_router_review_verdict",name:"SendMessage",
    input:{to,message:packet.verdict.reference+"\n"+JSON.stringify({accepted:true,reason:"The exact Router draft is supported."}),summary:"Return the independent Router verdict"}};
}

function fixtureRouterReviewPublisher(body: {messages:any[];system:unknown}, finish?: Promise<void>) {
  const messages=body.messages.map(item=>JSON.stringify(item));
  const current=messages.at(-1)??"";
  if (current.includes('toolu_router_review_verdict') && current.includes('tool_result'))
    return {type:"text",text:"Verdict sent.",wait:finish};

}
function fixtureReplyReview(body: any): Record<string, any> {
  const names = (body.tools ?? []).map((tool: {name:string}) => tool.name);
  assert.ok(!names.some((name: string) => ["Bash","Write","Edit"].includes(name)), "Unexpected reply-review tools: " + names.join(", "));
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
