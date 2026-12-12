import type { SDKAssistantMessageError, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { resolve } from "node:path";
import { startSession } from "./runtime.ts";

const args = process.argv.slice(2);
const prompt = args.join(" ").trim();
if (!prompt || args.includes("--help")) {
  console.log("Usage: npm run probe -- <prompt>");
  process.exitCode = prompt ? 0 : 2;
} else {
  const abortController = new AbortController();
  const cancel = () => abortController.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  let providerError: SDKAssistantMessageError | undefined;
  let result: SDKResultMessage | undefined;
  let sessionFailed = false;
  try {
    const session = startSession({
      role: "work",
      workspace: process.cwd(),
      dataDir: resolve(process.env.CC_BOT_DATA_DIR ?? "data"),
      input: prompt,
      model: process.env.CC_BOT_MODEL,
      maxTurns: 4,
      abortController
    });
    for await (const event of session) {
      if (event.type === "assistant" && event.error) providerError = event.error;
      if (event.type === "result") result = event;
    }
  } catch {
    sessionFailed = true;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
  if (result?.subtype === "success" && !result.is_error) {
    console.log(result.result);
  } else if (abortController.signal.aborted) {
    console.error("SDK session cancelled.");
    process.exitCode = 130;
  } else {
    const errorType = providerError ?? (result?.subtype === "success" ? "provider_error" : result?.subtype);
    console.error(errorType ? `SDK request failed: ${errorType}` :
      sessionFailed ? "SDK session failed." : "SDK session ended without a result.");
    process.exitCode = 1;
  }
}
