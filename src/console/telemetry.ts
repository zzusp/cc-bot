import type { ConsoleEvent, ConsoleRole, ConsoleUsage } from "./index.ts";

type Datum = { ms: number; source: NonNullable<ConsoleEvent["timingSource"]> };
type Request = {
  requestId: string;
  at: string;
  role?: ConsoleRole;
  taskId?: string;
  traceId?: string;
  firstResponse?: Datum;
  firstContent?: Datum;
  streamEnd?: Datum;
  streamState?: "stopped" | "unknown";
  toolArguments?: { callId: string; timing: Datum }[];
  providerTotalInputTokens?: number;
};

const latency = (event: ConsoleEvent): Datum | undefined =>
  Number.isFinite(event.timingMs) && event.timingMs! >= 0 && event.timingSource
    ? { ms: event.timingMs!, source: event.timingSource }
    : undefined;

const measuredTokens = (events: readonly ConsoleEvent[], source: ConsoleUsage["source"]) => {
  const values: ConsoleUsage = { source };
  for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    const value = events.find(event => event.usage?.source === source && Number.isSafeInteger(event.usage[field]) && event.usage[field]! >= 0)?.usage?.[field];
    if (value !== undefined) values[field] = value;
  }
  return Object.keys(values).length > 1 ? values : undefined;
};

export function projectTiming(events: readonly ConsoleEvent[]) {
  const model = new Map<string, ConsoleEvent[]>();
  const traces = new Map<string, ConsoleEvent[]>();
  const windows = new Map<string, NonNullable<ConsoleEvent["contextWindow"]> & { at: string }>();
  const compactions: (NonNullable<ConsoleEvent["compact"]> & {
    id: string; at: string; role?: ConsoleRole; taskId?: string; traceId?: string; timing?: Datum
  })[] = [];
  for (const event of events) {
    if (event.requestId && ["model.response", "model.first-content", "model.output", "model.end", "model.tool-arguments", "session.result"].includes(event.kind)) {
      const group = model.get(event.requestId) ?? [];
      group.push(event);
      model.set(event.requestId, group);
    }
    if (event.traceId && traceStages.includes(event.kind)) {
      const group = traces.get(event.traceId) ?? [];
      group.push(event);
      traces.set(event.traceId, group);
    }
    if (event.kind === "session.context" && event.contextWindow)
      windows.set(event.contextWindow.compactId, { ...event.contextWindow, at: event.at });
    if (event.kind === "session.compact" && event.compact) {
      compactions.push({
        id: event.id, at: event.at, role: event.role, taskId: event.taskId, traceId: event.traceId,
        timing: latency(event), ...event.compact
      });
    }
  }
  const requests: (Request & { usageBySource: ConsoleUsage[] })[] = [...model].map(([requestId, rows]) => {
    const response = rows.find(event => event.kind === "model.response");
    const sample = response ?? rows.find(event => event.kind !== "session.result") ?? rows[0];
    const firstContent = rows.find(event => event.kind === "model.first-content");
    const streamEnd = rows.find(event => event.kind === "model.end");
    const streamState = rows.some(event => event.kind === "session.result" && event.state === "stopped") ? "stopped"
      : !streamEnd || streamEnd.state === "unknown" ? "unknown" : undefined;
    const toolArguments = rows.flatMap(event => {
      const timing = event.kind === "model.tool-arguments" && latency(event);
      return timing && event.callId ? [{ callId: event.callId, timing }] : [];
    });
    const usageBySource = (["provider", "sdk", "estimated"] as const).flatMap(source => measuredTokens(rows, source) ?? []);
    const provider = usageBySource.find(usage => usage.source === "provider");
    const total = provider?.inputTokens !== undefined && provider.cacheReadTokens !== undefined && provider.cacheWriteTokens !== undefined
      ? provider.inputTokens + provider.cacheReadTokens + provider.cacheWriteTokens : undefined;
    return {
      requestId, at: sample.at, role: sample.role, taskId: sample.taskId, traceId: sample.traceId,
      firstResponse: response && latency(response), firstContent: firstContent && latency(firstContent),
      streamEnd: !streamState && streamEnd ? latency(streamEnd) : undefined, streamState,
      ...(toolArguments.length && { toolArguments }),
      providerTotalInputTokens: Number.isSafeInteger(total) ? total : undefined,
      usageBySource
    };
  });
  return {
    modelRequests: requests,
    compactions: compactions.map(c => ({ ...c, window: windows.get(c.id) })),
    traces: [...traces].map(([traceId, rows]) => {
      const stages = rows.slice().reverse().sort((a, b) => a.at.localeCompare(b.at));
      const inbox = stages.find(event => event.kind === "channel.inbox");
      const confirmed = stages.findLast(event => ["channel.reply", "channel.delivery"].includes(event.kind) && event.state === "completed");
      const elapsed = confirmed && inbox ? Date.parse(confirmed.at) - Date.parse(inbox.at) : undefined;
      return {
        traceId, confirmedAfterInboxMs: elapsed !== undefined && elapsed >= 0 ? elapsed : undefined,
        stages: stages.map(event => ({ kind: event.kind, at: event.at, role: event.role,
          state: event.state, timing: latency(event), channelOrigin: event.channelOrigin }))
      };
    })
  };
}

const traceStages = [
  "channel.received", "channel.inbox", "router.handoff", "router.queue", "router.resources", "role.start", "role.complete",
  "control.handoff", "work.handoff", "work.recorded", "peer.relay", "peer.received", "peer.complete", "review.input.received", "review.rework.received", "review.return.received",
  "model.request", "model.response", "model.first-content", "model.tool-arguments", "model.end", "channel.send", "channel.ack",
  "channel.reply", "channel.delivery", "channel.assistance"
];
