import type { SDKControlGetContextUsageResponse, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { openConversation } from "./conversation.ts";
import type { SessionOptions } from "./runtime.ts";
import type { InterruptionReason } from "./ledger/types.ts";
import { formatTurn } from "./turn.ts";
import type { Turn } from "./turn.ts";

export type RoleRunOptions = Omit<SessionOptions, "input">;
type Observer = (event: SDKMessage, readContext?: () => Promise<SDKControlGetContextUsageResponse>) => void;

export type PeerPublisherProgress = { ready(): void; submitted(): void };

export interface RoleResult {
  sessionId: string;
  output: unknown;
  text: string;
  durationMs: number;
  firstOutputMs?: number;
  usage: { inputTokens: number; outputTokens: number };
  supplementInterruption?: "unknown-effect" | "refused";
}

export class RoleRunError extends Error {
  readonly code: string;
  readonly availability?: "unavailable" | "quota";
  readonly sessionId?: string;
  readonly previousResult?: RoleResult;

  constructor(code: string, availability?: "unavailable" | "quota", sessionId?: string, previousResult?: RoleResult) {
    super(code);
    this.name = "RoleRunError";
    this.code = code;
    this.availability = availability;
    this.sessionId = sessionId;
    this.previousResult = previousResult;
  }
}

export function roleInterruption(error: unknown): { reason: InterruptionReason; detail?: string } {
  if (!(error instanceof RoleRunError)) return { reason: "disconnected" };
  const reason = error.code === "refusal" ? "refused"
    : error.code === "unknown-effect" ? "unknown-effect"
    : error.availability === "quota" ? "model-quota"
    : error.availability === "unavailable" ? "model-unavailable" : "disconnected";
  return { reason, detail: error.code };
}

const providerAvailability = (error: string | undefined, status?: number | null) => {
  if (status === 402 || status === 429 || error === "rate_limit" || error === "billing_error") return "quota" as const;
  if (status === 400) return;
  if (status === 401 || status === 408 || (status != null && status >= 500) ||
    error === "authentication_failed" || error === "model_not_found" || error === "server_error" || error === "overloaded") return "unavailable" as const;
};

const nativePeerWaitMs = 30_000;

type ActiveSupplement = {
  reference: string;
  received: boolean;
  attempted?: true;
  refused?: true;
  previous?: RoleResult;
  timer?: ReturnType<typeof setTimeout>;
};

interface Pending {
  start: number;
  first?: number;
  error?: string;
  background: Map<string, { runId?: string; parallel: boolean; wakesRole: boolean }>;
  nativeWakePending?: Set<string>;
  supplement?: ActiveSupplement;
  peer?: { reference: string; received: boolean; publisher: AbortController; stopOnReceipt?: symbol; sending?: Promise<void>; timer?: ReturnType<typeof setTimeout> };
  observe?: Observer;
  resolve(result: RoleResult): void;
  reject(error: unknown): void;
}

export function openRoleRunner(options: RoleRunOptions) {
  const handle = openConversation(options);
  const readContext = () => handle.session.getContextUsage({ detail: "summary" });
  let pending: Pending | undefined;
  let closed: RoleRunError | undefined;
  let sessionId = options.resume;

  function take() {
    const turn = pending;
    pending = undefined;
    clearTimeout(turn?.peer?.timer);
    clearTimeout(turn?.supplement?.timer);
    return turn;
  }

  function rejectTurn(turn: Pending, error: unknown) {
    const supplement = turn.supplement;
    if (error instanceof RoleRunError && supplement?.previous) {
      const unknown = supplement.attempted && !supplement.received && !error.availability && error.code !== "refusal";
      error = new RoleRunError(unknown ? "unknown-effect" : error.code, error.availability, error.sessionId, supplement.previous);
    }
    if (!turn.peer) {
      turn.reject(error);
      return;
    }
    turn.peer.publisher.abort();
    void Promise.resolve(turn.peer.sending).catch(() => {}).then(() => turn.reject(error));
  }

  function end(error: RoleRunError) {
    closed = error;
    const turn = take();
    if (turn) rejectTurn(turn, error);
  }

  const consume = async () => {
    try {
      for await (const event of handle.session) {
        const turn = pending;
        if (event.type === "system" && event.subtype === "init") {
          sessionId = event.session_id;
          turn?.nativeWakePending?.clear();
        }
        if (!turn) continue;
        if (turn.peer && !turn.peer.received) {
          if (event.type === "user" && event.origin?.kind === "peer" && event.origin.body?.includes(turn.peer.reference)) {
            turn.peer.received = true;
            clearTimeout(turn.peer.timer);
            if (turn.peer.stopOnReceipt) turn.peer.publisher.abort(turn.peer.stopOnReceipt);
          } else {
            if (event.type === "system" && event.subtype === "init") turn.observe?.(event);
            continue;
          }
        }
        if (turn.nativeWakePending?.size && event.type === "user" && !event.parent_tool_use_id &&
          event.origin?.kind === "task-notification" && !event.origin.subkind) {
          const body = event.message.content;
          const text = typeof body === "string" ? [body] : body.flatMap(block => block.type === "text" ? [block.text] : []);
          for (const block of text) {
            const taskId = /^<task-notification>\s*<task-id>([^<]+)<\/task-id>/.exec(block)?.[1];
            if (taskId) turn.nativeWakePending.delete(taskId);
          }
        }
        const supplement = turn.supplement;
        if (supplement && event.type === "user" && event.origin?.kind === "peer" &&
          event.origin.body?.includes(supplement.reference)) {
          supplement.received = true;
          clearTimeout(supplement.timer);
        }
        if (event.type === "stream_event" && event.event.type === "content_block_delta" && turn.first === undefined) {
          turn.first = performance.now() - turn.start;
        }
        if (event.type === "assistant" && event.error) turn.error = event.error;
        turn.observe?.(event, event.type === "system" && event.subtype === "compact_boundary" ? readContext : undefined);
        const refused = event.type === "stream_event" && !event.parent_tool_use_id &&
          event.event.type === "message_delta" && event.event.delta.stop_reason === "refusal"
          || event.type === "assistant" && !event.parent_tool_use_id && event.message.stop_reason === "refusal"
          || event.type === "result" && event.stop_reason === "refusal";
        if (refused) {
          end(new RoleRunError("refusal", undefined, event.session_id));
          handle.close();
          return;
        }
        if (event.type === "system" && event.subtype === "task_started") {
          const parallel = event.task_type === "local_agent" || event.task_type === "local_workflow";
          turn.background.set(event.task_id, {
            runId: event.run_id, parallel, wakesRole: parallel && event.is_backgrounded !== false
          });
        }
        if (event.type === "system" && event.subtype === "task_notification") {
          const task = turn.background.get(event.task_id);
          if (task && (!task.runId || !event.run_id || task.runId === event.run_id)) {
            turn.background.delete(event.task_id);
            if (event.status !== "completed" && (!task.parallel || event.reason)) {
              take();
              rejectTurn(turn, new RoleRunError("background-" + event.status, undefined, sessionId));
            } else if (task.wakesRole && !event.reason) (turn.nativeWakePending ??= new Set()).add(event.task_id);
          }
        }
        if (event.type !== "result") continue;
        if (event.subtype !== "success" || event.is_error) {
          const status = event.subtype === "success" ? event.api_error_status : undefined;
          const cancelled = event.terminal_reason === "aborted_streaming" || event.terminal_reason === "aborted_tools";
          const availability = cancelled ? undefined : providerAvailability(turn.error, status);
          const code = cancelled ? "session-cancelled" : status === 400 && !availability ? "http-400" : (status != null && (!turn.error || turn.error === "unknown") ? "http-" + status : turn.error ?? event.subtype);
          take();
          rejectTurn(turn, new RoleRunError(code, availability, event.session_id));
          continue;
        }
        if (event.num_turns === 0 && !event.result && event.structured_output === undefined &&
          (options.resume || event.origin?.kind === "task-notification")) continue;
        if (turn.background.size || turn.nativeWakePending?.size) continue;
        const result: RoleResult = {
          sessionId: event.session_id, output: event.structured_output, text: event.result,
          durationMs: performance.now() - turn.start, firstOutputMs: turn.first,
          usage: { inputTokens: event.usage.input_tokens, outputTokens: event.usage.output_tokens }
        };
        if (supplement && !supplement.received && !supplement.refused) {
          supplement.previous = result;
          supplement.timer ??= setTimeout(() => {
            if (pending !== turn || turn.supplement !== supplement || supplement.received) return;
            take();
            closed = new RoleRunError("peer-not-received", undefined, sessionId);
            handle.close();
            turn.resolve(supplement.attempted ? { ...supplement.previous!, supplementInterruption: "unknown-effect" } : supplement.previous!);
          }, nativePeerWaitMs);
          continue;
        }
        take();
        if (turn.peer?.stopOnReceipt) await turn.peer.sending?.catch(() => {});
        turn.resolve(supplement?.refused ? { ...result, supplementInterruption: "refused" } : result);
      }
      if (!closed) end(new RoleRunError("session-ended", providerAvailability(pending?.error), sessionId));
    } catch (error) {
      if (!closed) end(error instanceof RoleRunError ? error : new RoleRunError(
        options.abortController?.signal.aborted ? "session-cancelled" : "session-disconnected",
        options.abortController?.signal.aborted ? undefined : providerAvailability(pending?.error), sessionId
      ));
    }
  };
  const done = consume();

  return {
    run(turn: Turn, observe?: Observer, inputId?: SDKUserMessage["uuid"]): Promise<RoleResult> {
      if (closed) return Promise.reject(closed);
      if (pending) return Promise.reject(new Error("A role turn is still running"));
      return new Promise<RoleResult>((resolve, reject) => {
        pending = { start: performance.now(), background: new Map(), observe, resolve, reject };
        handle.send(formatTurn(turn), false, inputId);
      });
    },
    reserveSupplement(reference: string) {
      const turn = pending;
      if (!turn || turn.supplement || (turn.peer && !turn.peer.received)) return undefined;
      const supplement: ActiveSupplement = turn.supplement = { reference, received: false };
      const waiting = () => pending === turn && turn.supplement === supplement && !supplement.received;
      return {
        beginSend() {
          if (!waiting()) return false;
          supplement.attempted = true;
          return true;
        },
        releaseUnsent() {
          if (!waiting()) return;
          clearTimeout(supplement.timer);
          turn.supplement = undefined;
          if (supplement.previous) {
            take();
            turn.resolve(supplement.previous);
          }
        },
        preserveAfterRefusal() {
          if (!waiting()) return;
          supplement.refused = true;
          if (supplement.previous) {
            take();
            turn.resolve({ ...supplement.previous, supplementInterruption: "refused" });
          }
        }
      };
    },
    receivePeer(reference: string, send: (publisher: AbortController, progress: PeerPublisherProgress) => Promise<void>, observe?: Observer,
      waitMs = nativePeerWaitMs, stopOnReceipt?: symbol): Promise<RoleResult> {
      if (closed) return Promise.reject(closed);
      if (pending) return Promise.reject(new Error("A role turn is still running"));
      return new Promise<RoleResult>((resolve, reject) => {
        const peer: NonNullable<Pending["peer"]> = { reference, received: false, publisher: new AbortController(), stopOnReceipt };
        const turn = pending = { start: performance.now(), peer, background: new Map(), observe, resolve, reject };
        const fail = (error: unknown) => {
          if (pending !== turn || peer.received) return;
          end(error instanceof RoleRunError ? error : new RoleRunError("peer-not-received", undefined, sessionId));
          handle.close();
        };
        let stage: "receiver" | "publisher" | "send" | "receipt" = "receiver";
        const waitFor = () => {
          if (pending !== turn || peer.received) return;
          clearTimeout(peer.timer);
          peer.timer = setTimeout(() => fail(new RoleRunError("peer-not-received", undefined, sessionId)), waitMs);
        };
        waitFor();
        peer.sending = handle.session.initializationResult().then(() => {
          if (pending !== turn) return;
          stage = "publisher";
          waitFor();
          return send(peer.publisher, {
            ready() {
              if (stage !== "publisher") return;
              stage = "send";
              waitFor();
            },
            submitted() {
              if (stage === "receipt") return;
              stage = "receipt";
              waitFor();
            }
          });
        });
        void peer.sending.catch(fail);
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

export async function runRole(options: RoleRunOptions, turn: Turn, onEvent?: Observer,
  publisher?: PeerPublisherProgress): Promise<RoleResult> {
  const runner = openRoleRunner(options);
  try {
    if (!publisher) return await runner.run(turn, onEvent);
    void runner.initialization().then(publisher.ready, () => {});
    let sendId: string | undefined;
    return await runner.run(turn, (event, readContext) => {
      if (!sendId && event.type === "assistant" && !event.parent_tool_use_id) {
        for (const block of event.message.content)
          if (block.type === "tool_use" && block.name === "SendMessage") sendId ??= block.id;
      }
      if (sendId && event.type === "user" && !event.parent_tool_use_id && Array.isArray(event.message.content) &&
        event.message.content.some(block => block.type === "tool_result" && block.tool_use_id === sendId && !block.is_error)) {
        const result = event.tool_use_result;
        if (typeof result === "object" && result !== null && "success" in result && result.success === true) publisher.submitted();
      }
      onEvent?.(event, readContext);
    });
  } finally {
    await runner.close();
  }
}
