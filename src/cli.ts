import type { SDKAssistantMessageError, SDKResultMessage } from "@anthropic-ai/claude-agent-sdk";
import { resolve } from "node:path";
import { openModelSettings } from "./console/model-settings.ts";
import { startSession } from "./runtime.ts";
import { ChatGPTAuth } from "./models/chatgpt-auth.ts";
import { startChatGPTBridge } from "./models/chatgpt-responses.ts";

function explainGatewayFailure(errorType: string | undefined) {
  const base = process.env.ANTHROPIC_BASE_URL;
  if (!base || !["model_not_found", "unknown", "empty_result"].includes(errorType ?? "")) return;
  const path = URL.parse(base)?.pathname.replace(/\/+$/, "");
  if (path && /\/v1\/(?:chat\/completions|responses|messages)$/.test(path)) {
    console.error("ANTHROPIC_BASE_URL takes a gateway base, not a full API path. The SDK appends /v1/messages.");
  } else if (errorType === "model_not_found") {
    console.error("A 404 can be an absent gateway route or an unavailable model. Check both the Anthropic Messages route and the configured model in the gateway request record.");
  } else {
    console.error("Check the gateway's Anthropic Messages response and stream format. An OpenAI-format response or empty result does not verify compatibility.");
  }
}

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
  let closeBridge: (()=>Promise<void>)|undefined;
  try {
    const dataDir = resolve(process.env.CC_BOT_DATA_DIR ?? "data");
    const auth=new ChatGPTAuth(dataDir),bridge=await startChatGPTBridge(auth);
    closeBridge=bridge.close;
    const session = startSession({
      role: "work",
      workspace: process.cwd(),
      dataDir,
      input: prompt,
      ...openModelSettings(dataDir,process.env,undefined,{auth,...bridge}).forRole("work"),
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
    await closeBridge?.();
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
  if (result?.subtype === "success" && !result.is_error && result.result.trim()) {
    console.log(result.result);
  } else if (abortController.signal.aborted) {
    console.error("SDK session cancelled.");
    process.exitCode = 130;
  } else {
    const errorType = providerError ?? (result?.subtype === "success"
      ? (result.is_error ? "provider_error" : "empty_result") : result?.subtype);
    console.error(errorType ? `SDK request failed: ${errorType}` :
      sessionFailed ? "SDK session failed." : "SDK session ended without a result.");
    explainGatewayFailure(errorType);
    process.exitCode = 1;
  }
}
