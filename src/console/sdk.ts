import { randomUUID } from "node:crypto";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ConsoleEvent } from "./index.ts";

type EventContext = Pick<ConsoleEvent, "at" | "role" | "taskId" | "requestId" | "traceId">;

export function summarizeSdkEvent(message: SDKMessage, context: EventContext): ConsoleEvent[] {
  if (message.type === "assistant") {
    const code = message.message.stop_reason === "refusal" ? "refusal" : message.error;
    const tools = message.message.content.flatMap(block => block.type === "tool_use" ? [{
      ...context, id: message.uuid + ":" + block.id, kind: "tool.call", label: block.name,
      callId: block.id, state: "running" as const
    }] : []);
    if (code) return [{ ...context, id: message.uuid + ":error", kind: "model.error",
      label: code === "refusal" ? "模型拒绝本次请求" : "模型请求出错", state: "failed", code }, ...tools];
    return tools;
  }
  if (message.type === "user" && message.origin?.kind === "peer") return [{
    ...context, id: message.uuid ?? randomUUID(), kind: "peer.received", label: "SDK confirmed native handoff receipt", state: "completed"
  }];
  if (message.type === "user" && Array.isArray(message.message.content)) {
    return message.message.content.flatMap(block => block.type === "tool_result" ? [{
      ...context, id: "result:" + block.tool_use_id, kind: "tool.result", label: "工具结果",
      callId: block.tool_use_id, state: block.is_error ? "failed" as const : "completed" as const
    }] : []);
  }
  if (message.type === "stream_event") {
    const event = message.event;
    if (event.type === "message_start") return [{
      ...context, id: message.uuid, kind: "model.response", label: "模型响应开始",
      timingMs: message.ttft_ms, timingSource: "sdk",
      usage: {
        source: "provider", inputTokens: event.message.usage.input_tokens,
        cacheReadTokens: event.message.usage.cache_read_input_tokens ?? undefined,
        cacheWriteTokens: event.message.usage.cache_creation_input_tokens ?? undefined
      }
    }];
    if (event.type === "message_delta") {
      const rows: ConsoleEvent[] = [];
      if ([event.usage.output_tokens, event.usage.input_tokens,
        event.usage.cache_read_input_tokens, event.usage.cache_creation_input_tokens].some(value => typeof value === "number"))
        rows.push({
          ...context, id: message.uuid, kind: "model.output", label: "本响应累计用量",
          usage: {
            source: "provider", outputTokens: event.usage.output_tokens,
            inputTokens: event.usage.input_tokens ?? undefined,
            cacheReadTokens: event.usage.cache_read_input_tokens ?? undefined,
            cacheWriteTokens: event.usage.cache_creation_input_tokens ?? undefined
          }
        });
      if (event.delta?.stop_reason === "refusal")
        rows.push({ ...context, id: message.uuid + ":refusal", kind: "model.error", label: "模型拒绝本次请求",
          state: "failed", code: "refusal" });
      return rows;
    }
    if (event.type === "message_stop") return [{
      ...context, id: message.uuid, kind: "model.end", label: "模型响应结束"
    }];
    return [];
  }
  if (message.type === "result") {
    const stopped = message.terminal_reason === "aborted_streaming" || message.terminal_reason === "aborted_tools";
    const refused = message.stop_reason === "refusal";
    const completed = !stopped && !refused && message.subtype === "success" && !message.is_error;
    const status = message.subtype === "success" && message.is_error ? message.api_error_status : undefined;
    const reason = message.subtype === "success" ? message.terminal_reason
      : message.startup_failure_reason ?? message.terminal_reason ?? message.subtype;
    return [
      ...(message.subtype === "success" && message.request_sent_wall_ms && completed
        ? [{ ...context, id: message.uuid + ":request-sent", at: new Date(message.request_sent_wall_ms).toISOString(),
          kind: "model.request", label: "SDK recorded first model request sent", timingMs: message.time_to_request_ms,
          timingSource: "sdk" as const }] : []), {
      ...context, id: message.uuid, kind: "session.result",
      label: stopped ? "SDK 回合中断" : status == null ? "SDK 回合结束" : "SDK 回合结束（HTTP " + status + "）",
      state: stopped ? "stopped" : completed ? "completed" : "failed",
      code: refused ? "refusal" : completed ? undefined : reason,
      timingMs: message.duration_ms, timingSource: "sdk"
    }];
  }
  if (message.type !== "system") return [];
  switch (message.subtype) {
    case "init":
      return [{ ...context, id: message.uuid, kind: "session.start", label: "会话已启动" }];
    case "task_started":
    case "task_notification": {
      const state = message.subtype === "task_started" ? "running" : message.status;
      const code = message.subtype === "task_notification" &&
        (message.reason === "worker_restart" || message.reason === "unfinished_at_resume") ? message.reason : undefined;
      const kind = message.task_type === "local_agent" ? "SDK Agent"
        : message.task_type === "local_workflow" ? "SDK Workflow" : "SDK 子任务";
      const mode = message.subtype === "task_started" && message.is_backgrounded !== undefined
        ? message.is_backgrounded ? "（后台）" : "（前台）" : "";
      return [{
        ...context, id: message.uuid, kind: "sdk." + message.subtype, label: kind + mode,
        sdkTaskId: message.task_id, sdkRunId: message.run_id, callId: message.tool_use_id, state, code
      }];
    }
    case "compact_boundary":
      return [{
        ...context, id: message.uuid, kind: "session.compact", label: "SDK 上下文压缩",
        timingMs: message.compact_metadata.duration_ms, timingSource: "sdk",
        compact: {
          trigger: message.compact_metadata.trigger, beforeTokens: message.compact_metadata.pre_tokens,
          afterTokens: message.compact_metadata.post_tokens
        }
      }];
    default:
      return [];
  }
}

function responseIdentifier(value: unknown, invalid: RegExp): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= 160 &&
    !invalid.test(value) && !/^sk[-_]/iu.test(value) ? value : undefined;
}

export function observeSdkEvents(scope: Pick<EventContext, "role" | "taskId" | "traceId">) {
  const streams = new Map<string, {
    id: string; started: number; firstContent?: true; depth: number; ambiguous?: true; finalDelta?: true;
    apiMessageId?: string; upstreamRequestId?: string; responseModel?: string;
    usage?: ConsoleEvent["usage"];
    tools?: Map<number, { callId: string; firstAt?: number }>;
  }>();
  const unfinishedMain = new Map<string, string>();
  return (message: SDKMessage): ConsoleEvent[] => {
    const context = { ...scope, at: new Date().toISOString() };
    if (message.type === "result") {
      const requestId = unfinishedMain.get(message.session_id);
      unfinishedMain.delete(message.session_id);
      return summarizeSdkEvent(message, message.terminal_reason === "aborted_streaming" && requestId
        ? { ...context, requestId } : context);
    }
    if (message.type !== "stream_event" && message.type !== "assistant") return summarizeSdkEvent(message, context);

    const { session_id, parent_tool_use_id } = message;
    const main = parent_tool_use_id == null;
    const lane = JSON.stringify([session_id, parent_tool_use_id]);
    if (message.type === "assistant") {
      const stream = streams.get(lane);
      if (stream?.apiMessageId && !stream.ambiguous && stream.apiMessageId === message.message.id) {
        stream.upstreamRequestId ??= responseIdentifier(message.request_id, /[^a-z0-9_.:-]/iu);
        stream.responseModel ??= responseIdentifier(message.message.model, /[^a-z0-9_.:/@-]/iu);
      }
      return summarizeSdkEvent(message, context);
    }

    const { event } = message;
    const now = performance.now();
    if (event.type === "message_start") {
      const rows = summarizeSdkEvent(message, { ...context, requestId: message.uuid });
      const active = streams.get(lane);
      if (active) {
        active.depth++;
        active.ambiguous = true;
        if (main) unfinishedMain.delete(session_id);
      } else {
        if (main) unfinishedMain.set(session_id, message.uuid);
        const usage = rows[0]?.usage;
        streams.set(lane, {
          id: message.uuid, started: now, depth: 1, usage: usage && { ...usage },
          apiMessageId: event.message.id, responseModel: responseIdentifier(event.message.model, /[^a-z0-9_.:/@-]/iu)
        });
      }
      return rows;
    }
    const stream = streams.get(lane);
    if (!stream) return summarizeSdkEvent(message, context);
    if (stream.ambiguous) {
      if (event.type === "message_stop" && --stream.depth === 0) streams.delete(lane);
      return summarizeSdkEvent(message, context);
    }
    const scoped = { ...context, requestId: stream.id };
    const elapsed = { timingMs: Math.round(now - stream.started), timingSource: "host" as const };
    if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
      (stream.tools ??= new Map()).set(event.index, { callId: event.content_block.id });
    }
    if (event.type === "content_block_delta") {
      const tool = event.delta?.type === "input_json_delta" ? stream.tools?.get(event.index) : undefined;
      if (tool) tool.firstAt ??= now;
      if (!stream.firstContent) {
        stream.firstContent = true;
        return [{ ...scoped, ...elapsed, id: message.uuid, kind: "model.first-content", label: "流开始至首个内容增量" }];
      }
    }
    if (event.type === "content_block_stop") {
      const tool = stream.tools?.get(event.index);
      stream.tools?.delete(event.index);
      if (tool?.firstAt !== undefined) return [{
        ...scoped, id: message.uuid, kind: "model.tool-arguments", label: "工具参数首段至参数块结束",
        callId: tool.callId, timingMs: Math.round(now - tool.firstAt), timingSource: "host"
      }];
    }
    const rows = summarizeSdkEvent(message, scoped);
    if (event.type === "message_delta" && event.delta?.stop_reason != null) stream.finalDelta = true;
    if (event.type === "message_delta" && stream.usage) {
      const update = rows.find(row => row.kind === "model.output")?.usage;
      for (const field of ["inputTokens", "cacheReadTokens", "cacheWriteTokens", "outputTokens"] as const) {
        const value = update?.[field];
        if (value !== undefined && Number.isSafeInteger(value) && value >= 0) stream.usage[field] = value;
      }
    }
    if (event.type !== "message_stop") return rows;
    streams.delete(lane);
    const metadata = {
      ...(stream.upstreamRequestId && { upstreamRequestId: stream.upstreamRequestId }),
      ...(stream.responseModel && { responseModel: stream.responseModel })
    };
    if (stream.finalDelta) {
      if (main) unfinishedMain.delete(session_id);
      return rows.map(row => ({ ...row, ...elapsed, ...metadata, usage: stream.usage, label: "流开始至结束" }));
    }
    return rows.map(row => ({ ...row, ...metadata, usage: stream.usage, label: "流完成未确认", state: "unknown" }));
  };
}
