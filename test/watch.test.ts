import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";
import { RoleRunError } from "../src/role-runner.ts";

const result = (sessionId: string, output: unknown) => ({ sessionId, text: JSON.stringify(output), output, durationMs: 1, usage: { inputTokens: 1, outputTokens: 1 } });

test("Watch is woken by the existing recurring schedule and records a run", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-watch-"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const channels = new ChannelGateway({ store, adapters: [] });
  const roles: string[] = [];
  const app = new CCApplication({
    workspace: dir, dataDir: dir, ledger, channels,
    run: async (options) => {
      roles.push(options.role);
      assert.equal(options.role, "watch");
      return result("watch-session", { status: "healthy", conclusion: "No issues", findings: [], actions: [], verification: [] });
    }
  });
  t.after(async () => { await app.close(); store.close(); ledger.close(); await rm(dir, { recursive: true, force: true }); });
  ledger.saveSchedule({ id: "watch-self-check", instruction: "Wake Watch", checkAt: new Date(Date.now() - 1_000).toISOString(), recurrence: { kind: "interval", minutes: 240 }, taskId: null });
  await app.patrol();
  await app.waitForPatrol();
  assert.deepEqual(roles, ["watch"]);
  const run = ledger.watchRuns()[0];
  assert.equal(run?.status, "healthy");
  assert.equal(run?.sessionId, "watch-session");
  assert.ok(Date.parse(ledger.schedules().find(item => item.id === "watch-self-check")!.checkAt) > Date.now());
});

test("Watch resumes the last session after a process restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-watch-restart-"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  ledger.recordWatchRun({ id: "prior-watch", startedAt: new Date(Date.now() - 60_000).toISOString(), sessionId: "prior-watch-session", status: "healthy" });
  const channels = new ChannelGateway({ store, adapters: [] });
  let resume: string | undefined;
  const app = new CCApplication({
    workspace: dir, dataDir: dir, ledger, channels,
    run: async (options) => { resume = options.resume; return result("new-watch-session", { status: "healthy", conclusion: "No issues", findings: [], actions: [], verification: [] }); }
  });
  t.after(async () => { await app.close(); store.close(); ledger.close(); await rm(dir, { recursive: true, force: true }); });
  ledger.saveSchedule({ id: "watch-self-check", instruction: "Wake Watch", checkAt: new Date(Date.now() - 1_000).toISOString(), recurrence: { kind: "interval", minutes: 240 }, taskId: null });
  await app.patrol();
  await app.waitForPatrol();
  assert.equal(resume, "prior-watch-session");
});

test("a failed Watch occurrence advances the recurring schedule for the next check", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-watch-failure-"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const channels = new ChannelGateway({ store, adapters: [] });
  const app = new CCApplication({
    workspace: dir, dataDir: dir, ledger, channels,
    run: async options => options.role === "watch" ? Promise.reject(new RoleRunError("watch-test-failure")) : result("router", { action: "ignore" })
  });
  t.after(async () => { await app.close(); store.close(); ledger.close(); await rm(dir, { recursive: true, force: true }); });
  ledger.saveSchedule({ id: "watch-self-check", instruction: "Wake Watch", checkAt: new Date(Date.now() - 1_000).toISOString(), recurrence: { kind: "interval", minutes: 240 }, taskId: null });
  await app.patrol();
  await app.waitForPatrol();
  assert.equal(ledger.watchRuns()[0]?.status, "failed");
  assert.ok(Date.parse(ledger.schedules().find(item => item.id === "watch-self-check")!.checkAt) > Date.now());
});

