import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ConsoleHistory, consoleHistoryLimit } from "../src/console/history.ts";
import { eventPageSize, type ConsoleEvent, type ConsoleHistoryPage, type ConsoleSnapshot } from "../src/console/index.ts";
import { startService, type ServiceOptions } from "../src/service.ts";

test("service restart keeps bounded console event history and a stable indexed cursor", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-console-history-"));
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  t.after(async () => {
    await service?.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  const privateInput = "fixture-only-message-body";
  const privateOutput = "fixture-only-tool-arguments";
  let turn = 0;
  const options: ServiceOptions = {
    dataDir, workspace: join(dataDir, "work"), adapters: [], console: {},
    run: async (_, __, observe) => {
      const current = ++turn;
      observe?.({
        type: "assistant", uuid: "fixture-turn-" + current,
        message: { content: Array.from({ length: current === 1 ? consoleHistoryLimit + 30 : 1 }, (_, i) =>
          ({ type: "tool_use", id: "read-" + i, name: "Read", input: { path: privateOutput } })) }
      } as unknown as SDKMessage);
      return { sessionId: "fixture", text: "", output: { action: "ignore" }, durationMs: 1,
        usage: { inputTokens: 0, outputTokens: 0 } };
    }
  };

  async function admit(current: NonNullable<typeof service>, messageId: string) {
    current.channels.receive({ channel: "fixture", conversationId: "console-test", messageId,
      senderId: "operator", kind: "message", revision: "1", occurredAt: Date.now(), text: privateInput });
    const end = Date.now() + 5000;
    while (current.channels.store.pendingCount() && Date.now() < end) {
      await current.app.poll();
      await delay(5);
    }
    assert.equal(current.channels.store.pendingCount(), 0);
  }

  service = await startService(options);
  await admit(service, "first");
  const latest = await (await fetch(service.consoleUrl + "/api/snapshot")).json() as ConsoleSnapshot & { hasHistory: boolean };
  assert.equal(latest.hasHistory, true);
  assert.equal(latest.events?.length, eventPageSize);
  assert.ok(latest.events?.some(event => event.kind === "tool.call"));
  const trace = latest.events!.find(event => event.traceId)!.traceId;
  const traceUrl = "/api/events?trace=" + encodeURIComponent(trace!);
  const scopedPage = await (await fetch(service.consoleUrl + traceUrl)).json() as ConsoleHistoryPage;
  assert.equal(scopedPage.events.length, eventPageSize);
  assert.ok(scopedPage.events.every(event => event.traceId === trace));
  assert.doesNotMatch(JSON.stringify(scopedPage), /fixture-only|console-test/);
  const cursor = latest.events!.at(-1)!.id;
  const historyUrl = "/api/events?before=" + encodeURIComponent(cursor);
  const firstPage = await (await fetch(service.consoleUrl + historyUrl)).json() as ConsoleHistoryPage;
  assert.equal(firstPage.events.length, eventPageSize);
  assert.equal(firstPage.nextCursor, firstPage.events.at(-1)?.id);
  assert.equal(firstPage.events.some(event => latest.events!.some(item => item.id === event.id)), false);

  await service.close();
  service = undefined;
  const db = new DatabaseSync(join(dataDir, "console.sqlite"), { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT count(*) AS count FROM console_events").get()?.count, consoleHistoryLimit);
    const raw = db.prepare("SELECT event FROM console_events WHERE id = ?").get(firstPage.events[0]!.id)?.event;
    assert.equal(typeof raw, "string");
    assert.doesNotMatch(raw as string, new RegExp(privateInput + "|" + privateOutput));
    const plan = db.prepare("EXPLAIN QUERY PLAN SELECT event FROM console_events WHERE seq < ? ORDER BY seq DESC LIMIT ?").all(1999, 51);
    assert.match(JSON.stringify(plan), /SEARCH.+INTEGER PRIMARY KEY/);
    const scopedPlan = db.prepare("EXPLAIN QUERY PLAN SELECT event FROM console_events WHERE json_extract(event, '$.traceId') = ? AND seq < ? ORDER BY seq DESC LIMIT ?").all(trace, 1999, 51);
    assert.match(JSON.stringify(scopedPlan), /SEARCH.+console_events_trace/);
  } finally {
    db.close();
  }

  service = await startService(options);
  const recentAfter = await (await fetch(service.consoleUrl + "/api/snapshot")).json() as ConsoleSnapshot;
  assert.deepEqual(recentAfter.events, latest.events);
  await admit(service, "second");
  const scopedAfterRestart = await (await fetch(service.consoleUrl + traceUrl)).json();
  assert.deepEqual(scopedAfterRestart, scopedPage);
  const scopedEarlier = await (await fetch(service.consoleUrl + traceUrl + "&before=" + encodeURIComponent(scopedPage.nextCursor!))).json() as ConsoleHistoryPage;
  assert.equal(scopedEarlier.events.length, eventPageSize);
  assert.ok(scopedEarlier.events.every(event => event.traceId === trace && !scopedPage.events.some(other => other.id === event.id)));
  const samePage = await (await fetch(service.consoleUrl + historyUrl)).json();
  assert.deepEqual(samePage, firstPage);
  const nextPage = await (await fetch(service.consoleUrl + "/api/events?before=" + encodeURIComponent(firstPage.nextCursor!))).json() as ConsoleHistoryPage;
  assert.equal(nextPage.events.length, eventPageSize);
  assert.equal(nextPage.events.some(event => firstPage.events.some(item => item.id === event.id)), false);
});


test("token usage aggregates the selected source once per model request", () => {
  const history = new ConsoleHistory(":memory:");
  const event = (id: string, source: "provider" | "sdk", usage: ConsoleEvent["usage"]): ConsoleEvent => ({
    id, kind: "model.output", label: id, at: "2026-12-26T06:00:00.000Z", requestId: "request-1", usage
  });
  history.append([
    event("response", "provider", {source: "provider", inputTokens: 10, cacheReadTokens: 4, cacheWriteTokens: 2}),
    event("output", "provider", {source: "provider", inputTokens: 10, outputTokens: 7, cacheReadTokens: 4, cacheWriteTokens: 2}),
    event("sdk", "sdk", {source: "sdk", inputTokens: 100, outputTokens: 100})
  ]);
  const usage = history.tokenUsage();
  assert.deepEqual({...usage, hourly: undefined, daily: undefined}, {status: "ready", basis: "retained-console-history", source: "provider",
    inputTokens: 10, outputTokens: 7, cacheReadTokens: 4, cacheWriteTokens: 2, totalTokens: 23, requests: 1, recordedEvents: 3,
    hourly: undefined, daily: undefined});
  assert.deepEqual(usage.hourly.find(item => item.at === "2026-12-26T14:00:00+08:00"), {at: "2026-12-26T14:00:00+08:00", tokens: 23});
  assert.deepEqual(usage.daily.find(item => item.at === "2026-12-26"), {at: "2026-12-26", tokens: 23});
  assert.equal(usage.hourly.length, 24);
  assert.equal(usage.daily.length, 7);
  history.close();
});
