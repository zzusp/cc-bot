import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { ConsoleHistory, consoleHistoryLimit } from "../src/console/history.ts";
import type { ConsoleEvent } from "../src/console/index.ts";
import { createWebAPI } from "../src/console/web-api.ts";

const at = "2026-12-14T16:00:00.000Z";
const event = (id: string, kind = "session.result", more: Partial<ConsoleEvent> = {}): ConsoleEvent =>
  ({ id, kind, label: kind, taskId: "lead-task", role: "lead", at, ...more });
const turn = (id: string, timingMs: number, more: Partial<ConsoleEvent> = {}) =>
  event(id, "session.result", { leadExecution: true, timingSource: "sdk", timingMs, ...more });

test("task details report unique completed SDK execution measurements after event trimming and restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-lead-duration-"));
  const path = join(dir, "console.sqlite");
  let history = new ConsoleHistory(path);
  t.after(async () => { history.close(); await rm(dir, { recursive: true, force: true }); });
  history.append([
    turn("first", 12_345), turn("first", 12_345),
    turn("second", 3_655, { state: "failed" }),
    turn("progress", 20_000, { leadExecution: false }),
    turn("control", 30_000, { role: "control" }),
    turn("team", 35_000, { role: "work" }),
    turn("review", 40_000, { role: "review" }),
    turn("host", 50_000, { timingSource: "host" }),
    turn("other", 999, { taskId: "different-task" }),
    turn("zero", 0, { taskId: "zero-task" })
  ]);
  history.append(Array.from({ length: consoleHistoryLimit + 1 }, (_, i) => event("router-" + i, "tool.call", { role: "router" })));
  assert.equal(history.event("first"), undefined);
  history.close();
  history = new ConsoleHistory(path);
  history.append([turn("first", 12_345)]);
  assert.equal(history.leadExecutionMilliseconds("lead-task"), 16_000);
  assert.equal(history.leadExecutionMilliseconds("zero-task"), 0);
  assert.equal(history.leadExecutionMilliseconds("unknown"), null);
  const task = { id: "lead-task", title: "Fixture", phase: "closed", createdAt: at, updatedAt: at,
    closure: { at: "2026-12-14T17:00:00.000Z" }, sessions: {}, sources: [] };
  const { api } = createWebAPI({
    dataDir: dir, workspace: dir, history, knowledge: { skillsDir: dir }, adapters: [], options: {},
    ledger: { task: (id: string) => id === task.id ? task : undefined }
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const out = await api({ path: "/tasks/lead-task", query: new URLSearchParams(), method: "GET",
    base: "http://127.0.0.1", sessionId: "test", body: async () => ({}) });
  const { durations } = out?.value as { durations: Record<string, unknown> };
  assert.deepEqual(durations.execution, { milliseconds: 16_000, activeSince: null });
  assert.deepEqual(durations.total, { milliseconds: 3_600_000, activeSince: null });
});

test("older retained history is backfilled only for turns tied to a recorded Work result", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-lead-duration-old-"));
  const path = join(dir, "console.sqlite");
  const old = new DatabaseSync(path);
  old.exec("CREATE TABLE console_events (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, event TEXT NOT NULL) STRICT;");
  const insert = old.prepare("INSERT INTO console_events (id, event) VALUES (?, ?)");
  for (const row of [
    turn("trimmed-result", 50, { leadExecution: undefined }), event("orphan-record", "work.recorded"),
    event("start-progress", "role.start"), turn("read-only-unmarked", 300, { leadExecution: undefined }),
    event("start-work", "role.start"), turn("legacy-result", 4_321, { leadExecution: undefined }),
    event("legacy-record", "work.recorded"),
    event("start-later-progress", "role.start"), turn("read-only-later", 500, { leadExecution: undefined }),
    event("start-other", "role.start", { taskId: "other" }), turn("other-result", 800, { leadExecution: undefined, taskId: "other" })
  ]) insert.run(row.id, JSON.stringify({...row, role:"work"}));
  old.close();
  const history = new ConsoleHistory(path);
  t.after(async () => { history.close(); await rm(dir, { recursive: true, force: true }); });
  assert.equal(history.leadExecutionMilliseconds("lead-task"), 4_321);
  assert.equal(history.leadExecutionMilliseconds("other"), null);
});
