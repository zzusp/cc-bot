import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { openConversation } from "./conversation.ts";
import type { SessionOptions } from "./runtime.ts";
import { formatTurn } from "./turn.ts";
import type { Turn } from "./turn.ts";

export type RoleRunOptions = Omit<SessionOptions, "input">;

export interface RoleResult {
  sessionId: string;
  output: unknown;
  text: string;
  durationMs: number;
  firstOutputMs?: number;
  usage: { inputTokens: number; outputTokens: number };
}

export class RoleRunError extends Error {
  readonly code: string;
  readonly availability?: "unavailable" | "quota";
  readonly sessionId?: string;

  constructor(code: string, availability?: "unavailable" | "quota", sessionId?: string) {
    super(code);
    this.name = "RoleRunError";
    this.code = code;
    this.availability = availability;
    this.sessionId = sessionId;
  }
}

const providerAvailability = (error: string | undefined) => {
  if (error === "rate_limit" || error === "billing_error") return "quota" as const;
  if (error === "authentication_failed" || error === "server_error" || error === "unknown") return "unavailable" as const;
};

export async function runRole(
  options: RoleRunOptions,
  turn: Turn,
  onEvent?: (event: SDKMessage) => void
): Promise<RoleResult> {
  const startedAt = performance.now();
  const handle = openConversation(options);
  handle.send(formatTurn(turn));
  const background = new Set<string>();
  let firstOutputMs: number | undefined;
  let modelError: string | undefined;
  let result: RoleResult | undefined;
  let sessionId: string | undefined = options.resume;
  try {
    for await (const event of handle.session) {
      if (event.type === "system" && event.subtype === "init") sessionId = event.session_id;
      if (event.type === "stream_event" && event.event.type === "content_block_delta" && firstOutputMs === undefined) {
        firstOutputMs = performance.now() - startedAt;
      }
      if (event.type === "assistant" && event.error) modelError = event.error;
      onEvent?.(event);
      if (event.type === "system" && event.subtype === "task_started") background.add(event.task_id);
      if (event.type === "system" && event.subtype === "task_notification" && background.delete(event.task_id)) {
        if (event.status !== "completed") throw new RoleRunError("background-" + event.status, undefined, sessionId);
      }
      if (event.type !== "result") continue;
      if (event.subtype !== "success" || event.is_error) {
        throw new RoleRunError(modelError ?? event.subtype, providerAvailability(modelError), event.session_id);
      }
      result = {
        sessionId: event.session_id, output: event.structured_output, text: event.result,
        durationMs: performance.now() - startedAt, firstOutputMs,
        usage: { inputTokens: event.usage.input_tokens, outputTokens: event.usage.output_tokens }
      };
      if (!background.size) break;
    }
  } finally {
    handle.close();
  }
  if (!result) throw new RoleRunError("session-ended", providerAvailability(modelError), sessionId);
  return result;
}
