import { Readable } from "node:stream";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { startSession } from "./runtime.ts";
import type { SessionOptions } from "./runtime.ts";

async function* messages(readable: Readable): AsyncGenerator<SDKUserMessage> {
  for await (const message of readable) yield message as SDKUserMessage;
}

export function buildUserMessage(content: SDKUserMessage["message"]["content"], synthetic = false, uuid?: SDKUserMessage["uuid"], shouldQuery = true): SDKUserMessage {
  return { type:"user", message:{role:"user",content}, parent_tool_use_id:null,
    ...(uuid && {uuid}), ...(shouldQuery === false && {shouldQuery:false}), ...(synthetic && {isSynthetic:true}) } satisfies SDKUserMessage;
}

export function openConversation(options: Omit<SessionOptions, "input">) {
  const inputs = new Readable({ objectMode: true, read() {} });
  const parent = options.abortController?.signal;
  const controller = parent && new AbortController();
  const abort = () => controller?.abort(parent?.reason);
  if (parent?.aborted) abort();
  const session = startSession({ ...options, abortController: controller, input: messages(inputs) });
  parent?.addEventListener("abort", abort, { once: true });
  return {
    session,
    send(content: SDKUserMessage["message"]["content"], synthetic = false, uuid?: SDKUserMessage["uuid"], shouldQuery = true) {
      inputs.push(buildUserMessage(content, synthetic, uuid, shouldQuery));
    },
    finishInput() { inputs.push(null); },
    close() { parent?.removeEventListener("abort", abort); inputs.destroy(); session.close(); }
  };
}
