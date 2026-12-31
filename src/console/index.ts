import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { script, page, style } from "./page.ts";
import { consoleAssets, openLegacyConsole } from "./web.ts";
import { projectTiming } from "./telemetry.ts";
import type { RecordedFollowUp } from "../ledger/types.ts";
import type { TaskLedger } from "../ledger/index.ts";

export { observeSdkEvents, summarizeSdkEvent } from "./sdk.ts";

export const eventPageSize = 50;

export type ConsoleRole = "router" | "control" | "lead" | "work" | "review" | "goal-review" | "watch" | "contact";

export interface ConsoleUsage {
  source: "provider" | "sdk" | "estimated";
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface ConsoleEvent {
  id: string;
  kind: string;
  label: string;
  at: string;
  timingMs?: number;
  timingSource?: "provider" | "sdk" | "host" | "estimated";
  role?: ConsoleRole;
  leadExecution?: boolean;
  taskId?: string;
  requestId?: string;
  upstreamRequestId?: string;
  responseModel?: string;
  traceId?: string;
  sharedRouterTraceId?: string;
  channelOrigin?: "live" | "history";
  callId?: string;
  sdkTaskId?: string;
  sdkRunId?: string;
  state?: "running" | "completed" | "failed" | "stopped" | "unknown";
  code?: string;
  failure?: { reason: string; code?: string; toolName?: string };
  usage?: ConsoleUsage;
  compact?: { trigger: "auto" | "manual"; beforeTokens: number; afterTokens?: number };
  contextWindow?: { compactId: string; estimatedTokens: number; maxTokens: number; thresholdTokens?: number; autoCompactEnabled: boolean; categories?: {key: string; tokens: number}[] };
}

export interface ConsoleSnapshot {
  roles?: readonly { role: ConsoleRole; status: string; since?: string }[];
  inbox?: { queued: number; processing: number };
  tasks?: readonly {
    id: string; title: string; status: string; updatedAt?: string; createdAt?: string; endedAt?: string;
    waiting?: RecordedFollowUp["kind"];
    interrupted?: boolean;
  }[];
  receipts?: readonly {
    id: string;
    kind: "reply" | "assistance" | "delivery";
    state: "prepared" | "sent" | "failed" | "unknown";
    at: string;
  }[];
  events?: readonly ConsoleEvent[];
}

export interface ConsoleHistoryPage {
  events: readonly ConsoleEvent[];
  nextCursor?: string;
  cursorUnavailable?: true;
}

type ConsoleReviewPage = ReturnType<TaskLedger["reviewHistory"]>;

export interface ConsoleOptions {
  snapshot(): ConsoleSnapshot | Promise<ConsoleSnapshot>;
  history?(before: string | undefined, limit: number, traceId?: string): ConsoleHistoryPage | Promise<ConsoleHistoryPage>;
  reviews?(taskId: string, before: string | undefined, limit: number): ConsoleReviewPage | Promise<ConsoleReviewPage>;
  host?: string;
  port?: number;
  token?: string;
  legacy?: Parameters<typeof openLegacyConsole>[1];
}

export function projectEvent({
  id, kind, label, at, timingMs, timingSource, role, taskId, requestId, traceId, callId, sdkTaskId, sdkRunId, state, code, failure, usage, compact, contextWindow, channelOrigin, sharedRouterTraceId, upstreamRequestId, responseModel, leadExecution
}: ConsoleEvent): ConsoleEvent {
  return {
    id, kind, label, at, timingMs, timingSource, role, taskId, requestId, traceId, callId, sdkTaskId, sdkRunId, state, code,
    ...(kind === "session.result" && leadExecution !== undefined && { leadExecution }),
    ...(failure && { failure: { reason: failure.reason, code: failure.code, toolName: failure.toolName } }),
    ...(kind === "model.end" && upstreamRequestId && { upstreamRequestId }),
    ...(kind === "model.end" && responseModel && { responseModel }),
    channelOrigin: kind === "channel.received" && (channelOrigin === "live" || channelOrigin === "history") ? channelOrigin : undefined,
    sharedRouterTraceId: kind === "router.queue" && sharedRouterTraceId !== traceId ? sharedRouterTraceId : undefined,
    usage: usage && {
      source: usage.source,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadTokens: usage.cacheReadTokens,
      cacheWriteTokens: usage.cacheWriteTokens
    },
    contextWindow: contextWindow && {
      compactId: contextWindow.compactId, estimatedTokens: contextWindow.estimatedTokens,
      maxTokens: contextWindow.maxTokens, thresholdTokens: contextWindow.thresholdTokens,
      autoCompactEnabled: contextWindow.autoCompactEnabled, categories: contextWindow.categories
    },
    compact: compact && {
      trigger: compact.trigger,
      beforeTokens: compact.beforeTokens,
      afterTokens: compact.afterTokens
    }
  };
}

function projectSnapshot(snapshot: ConsoleSnapshot, hasHistory: boolean, hasReviews: boolean) {
  const events = (snapshot.events ?? []).slice(0, eventPageSize).map(projectEvent);
  return {
    roles: (snapshot.roles ?? []).map(({ role, status, since }) => ({ role, status, since })),
    inbox: snapshot.inbox
      ? { queued: snapshot.inbox.queued, processing: snapshot.inbox.processing }
      : null,
    tasks: (snapshot.tasks ?? []).slice(0, eventPageSize)
      .map(({ id, title, status, updatedAt, createdAt, endedAt, waiting, interrupted }) => {
        const elapsedMs = createdAt && endedAt ? Date.parse(endedAt) - Date.parse(createdAt) : undefined;
        return { id, title, status, updatedAt, waiting,
          ...(interrupted === true && { interrupted }),
          ...(elapsedMs !== undefined && elapsedMs >= 0 && { createdAt, endedAt, elapsedMs }) };
      }),
    receipts: (snapshot.receipts ?? []).slice(0, eventPageSize)
      .map(({ id, kind, state, at }) => ({ id, kind, state, at })),
    events,
    ...projectTiming(events),
    hasHistory, ...(hasReviews && { hasReviews: true })
  };
}

const staticContent = new Map<string, readonly [string, string]>([
  ["/", ["text/html; charset=utf-8", page]],
  ["/console.css", ["text/css; charset=utf-8", style]],
  ["/console.js", ["text/javascript; charset=utf-8", script]]
] as const);
const loopback = new Set(["localhost", "127.0.0.1", "::1"]);
const securityPolicy =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'";

function equalCredential(header: string, expected: Buffer) {
  const received = Buffer.from(header);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export async function startConsole({
  host = "127.0.0.1", port = 0, token, snapshot, history, reviews, legacy
}: ConsoleOptions) {
  if (!loopback.has(host) && !token) {
    throw new Error("A console token is required when binding outside loopback.");
  }
  const credential = token ? Buffer.from("Basic " + Buffer.from("operator:" + token).toString("base64")) : null;
  const browser = legacy && await openLegacyConsole(consoleAssets, { ...legacy, token });
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Security-Policy", securityPolicy);
    const requestHost = URL.parse("http://" + (req.headers.host ?? ""))?.hostname;
    if (!credential && !loopback.has(requestHost === "[::1]" ? "::1" : requestHost ?? "")) {
      res.writeHead(403).end();
      return;
    }
    const url = URL.parse(req.url ?? "/", "http://localhost");
    if (!url) {
      res.writeHead(400).end();
      return;
    }
    if (browser) {
      const base = "http://" + req.headers.host;
      res.setHeader("Content-Security-Policy", securityPolicy + "; img-src 'self' data: blob:; font-src 'self'; style-src-attr 'unsafe-inline'");
      try {
        if (await browser(req, res, url, base)) return;
      } catch {
        if (!res.headersSent) res.writeHead(503);
        res.end();
        return;
      }
    }
    if (credential && !equalCredential(req.headers.authorization ?? "", credential)) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="CC Bot operator"' }).end();
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    const asset = staticContent.get(url.pathname);
    if (asset) {
      res.writeHead(200, { "Content-Type": asset[0] }).end(req.method === "HEAD" ? undefined : asset[1]);
      return;
    }
    const reviewTask = url.searchParams.get("reviewTask");
    if (url.pathname !== "/api/snapshot" && !(url.pathname === "/api/events" && (reviewTask === null ? history : reviews))) {
      res.writeHead(404).end();
      return;
    }
    try {
      const before = url.searchParams.get("before") ?? undefined;
      const value = url.pathname === "/api/snapshot"
        ? projectSnapshot(await snapshot(), !!history, !!reviews)
        : reviewTask === null
          ? projectHistory(await history!(before, eventPageSize, url.searchParams.get("trace") ?? undefined))
          : projectReviews(await reviews!(reviewTask, before, eventPageSize));
      const body = JSON.stringify(value);
      const etag = '"' + createHash("sha256").update(body).digest("hex") + '"';
      res.setHeader("ETag", etag);
      if (req.headers["if-none-match"] === etag) {
        res.writeHead(304).end();
      } else {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" })
          .end(req.method === "HEAD" ? undefined : body);
      }
    } catch {
      res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" })
        .end(req.method === "HEAD" ? undefined : '{"error":"Console data unavailable"}');
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  const urlHost = address.family === "IPv6" ? "[" + address.address + "]" : address.address;
  return {
    url: "http://" + urlHost + ":" + address.port,
    close() {
      browser?.close();
      return new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  };
}

function projectHistory({ events, nextCursor, cursorUnavailable }: ConsoleHistoryPage) {
  return { events: events.slice(0, eventPageSize).map(projectEvent), nextCursor, cursorUnavailable };
}

function projectReviews({ reviews, nextCursor, cursorUnavailable }: ConsoleReviewPage) {
  return {
    reviews: reviews.slice(0, eventPageSize).map(({ id, accepted, at, workEventId }) => ({ id, accepted, at, workEventId })),
    nextCursor, cursorUnavailable
  };
}
