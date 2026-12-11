import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { openConversation } from "./conversation.ts";
import type { SessionOptions } from "./runtime.ts";
import { formatTurn } from "./turn.ts";
import type { Turn } from "./turn.ts";

export type RoleRunOptions = Omit<SessionOptions, "input">;
type Observer = (event: SDKMessage) => void;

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

interface Pending {
  start: number;
  first?: number;
  error?: string;
  background: Set<string>;
  observe?: Observer;
  resolve(result: RoleResult): void;
  reject(error: unknown): void;
}

export function openRoleRunner(options: RoleRunOptions) {
  const handle = openConversation(options);
  let pending: Pending | undefined;
  let closed: RoleRunError | undefined;
  let sessionId = options.resume;

  function end(error: RoleRunError) {
    closed = error;
    pending?.reject(error);
    pending = undefined;
  }

  const consume = async () => {
    try {
      for await (const event of handle.session) {
        if (event.type === "system" && event.subtype === "init") sessionId = event.session_id;
        const turn = pending;
        if (!turn) continue;
        if (event.type === "stream_event" && event.event.type === "content_block_delta" && turn.first === undefined) {
          turn.first = performance.now() - turn.start;
        }
        if (event.type === "assistant" && event.error) turn.error = event.error;
        turn.observe?.(event);
        if (event.type === "system" && event.subtype === "task_started") turn.background.add(event.task_id);
        if (event.type === "system" && event.subtype === "task_notification" && turn.background.delete(event.task_id)) {
          if (event.status !== "completed") {
            pending = undefined;
            turn.reject(new RoleRunError("background-" + event.status, undefined, sessionId));
          }
        }
        if (event.type !== "result") continue;
        if (event.subtype !== "success" || event.is_error) {
          pending = undefined;
          turn.reject(new RoleRunError(turn.error ?? event.subtype, providerAvailability(turn.error), event.session_id));
          continue;
        }
        if (turn.background.size) continue;
        pending = undefined;
        turn.resolve({
          sessionId: event.session_id, output: event.structured_output, text: event.result,
          durationMs: performance.now() - turn.start, firstOutputMs: turn.first,
          usage: { inputTokens: event.usage.input_tokens, outputTokens: event.usage.output_tokens }
        });
      }
      if (!closed) end(new RoleRunError("session-ended", providerAvailability(pending?.error), sessionId));
    } catch (error) {
      if (!closed) end(error instanceof RoleRunError ? error : new RoleRunError(
        options.abortController?.signal.aborted ? "session-cancelled" : "session-disconnected",
        providerAvailability(pending?.error), sessionId
      ));
    }
  };
  const done = consume();

  return {
    run(turn: Turn, observe?: Observer): Promise<RoleResult> {
      if (closed) return Promise.reject(closed);
      if (pending) return Promise.reject(new Error("A role turn is still running"));
      return new Promise<RoleResult>((resolve, reject) => {
        pending = { start: performance.now(), background: new Set(), observe, resolve, reject };
        handle.send(formatTurn(turn));
      });
    },
    initialization: () => handle.session.initializationResult(),
    async close() {
      if (!closed) end(new RoleRunError("session-closed", undefined, sessionId));
      handle.close();
      await done;
    }
  };
}

export async function runRole(options: RoleRunOptions, turn: Turn, onEvent?: Observer): Promise<RoleResult> {
  const runner = openRoleRunner(options);
  try {
    return await runner.run(turn, onEvent);
  } finally {
    await runner.close();
  }
}
