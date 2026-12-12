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
  const compactions: (NonNullable<ConsoleEvent["compact"]> & {
    id: string; at: string; role?: ConsoleRole; taskId?: string; traceId?: string; timing?: Datum
  })[] = [];
  for (const event of events) {
    if (event.requestId && ["model.response", "model.first-content", "model.output", "model.end"].includes(event.kind)) {
      const group = model.get(event.requestId) ?? [];
      group.push(event);
      model.set(event.requestId, group);
    }
    if (event.traceId && traceStages.includes(event.kind)) {
      const group = traces.get(event.traceId) ?? [];
      group.push(event);
      traces.set(event.traceId, group);
    }
    if (event.kind === "session.compact" && event.compact) {
      compactions.push({
        id: event.id, at: event.at, role: event.role, taskId: event.taskId, traceId: event.traceId,
        timing: latency(event), ...event.compact
      });
    }
  }
  const requests: (Request & { usageBySource: ConsoleUsage[] })[] = [...model].map(([requestId, rows]) => {
    const response = rows.find(event => event.kind === "model.response");
    const sample = response ?? rows[0];
    const firstContent = rows.find(event => event.kind === "model.first-content");
    const streamEnd = rows.find(event => event.kind === "model.end");
    return {
      requestId, at: sample.at, role: sample.role, taskId: sample.taskId, traceId: sample.traceId,
      firstResponse: response && latency(response), firstContent: firstContent && latency(firstContent),
      streamEnd: streamEnd && latency(streamEnd),
      usageBySource: (["provider", "sdk", "estimated"] as const).flatMap(source => measuredTokens(rows, source) ?? [])
    };
  });
  return {
    modelRequests: requests,
    compactions,
    traces: [...traces].map(([traceId, rows]) => ({
      traceId,
      stages: rows.slice().reverse().map(event => ({ kind: event.kind, at: event.at, role: event.role,
        state: event.state, timing: latency(event) }))
    }))
  };
}

const traceStages = [
  "channel.inbox", "router.queue", "role.start", "role.complete", "channel.reply", "channel.assistance"
];
