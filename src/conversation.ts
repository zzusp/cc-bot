import { Readable } from "node:stream";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { startSession } from "./runtime.ts";
import type { SessionOptions } from "./runtime.ts";

async function* messages(readable: Readable): AsyncGenerator<SDKUserMessage> {
  for await (const message of readable) yield message as SDKUserMessage;
}

export function openConversation(options: Omit<SessionOptions, "input">) {
  const inputs = new Readable({ objectMode: true, read() {} });
  const session = startSession({ ...options, input: messages(inputs) });

  return {
    session,
    send(content: SDKUserMessage["message"]["content"], synthetic = false) {
      inputs.push({
        type: "user",
        message: { role: "user", content },
        parent_tool_use_id: null,
        ...(synthetic && { isSynthetic: true })
      } satisfies SDKUserMessage);
    },
    finishInput() {
      inputs.push(null);
    },
    close() {
      inputs.destroy();
      session.close();
    }
  };
}
