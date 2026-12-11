import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TaskLedger } from "../src/ledger/index.ts";

const script = fileURLToPath(new URL("../src/operators/schedules.ts", import.meta.url));

test("schedule CLI updates the ledger across running processes", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-bot-operator-"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  t.after(async () => {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  });
  ledger.createTask({ id: "release", title: "Prepare release" });

  function run(...args: string[]) {
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", script, ...args], {
      env: { ...process.env, CC_BOT_DATA_DIR: dir },
      encoding: "utf8"
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return JSON.parse(result.stdout);
  }

  assert.deepEqual(run("list"), []);
  const original = run("create", "check-release", "--at", "2026-01-01T09:00:00+08:00",
    "--instruction", "核对发布结果", "--task", "release");
  assert.equal(original.enabled, true);
  assert.equal(original.checkAt, "2026-01-01T01:00:00.000Z");
  assert.equal(original.taskId, "release");

  const disabled = run("disable", "check-release");
  assert.equal(disabled.enabled, false);
  const edited = run("edit", "check-release", "--instruction", "核对最新发布结果",
    "--at", "2026-01-01T02:00:00Z");
  assert.equal(edited.enabled, false);
  assert.equal(edited.taskId, "release");
  assert.equal(ledger.nextDue("2026-01-01T03:00:00Z"), undefined);

  const standalone = run("edit", "check-release", "--clear-task");
  assert.equal(standalone.taskId, undefined);
  const enabled = run("enable", "check-release");
  assert.equal(enabled.checkAt, "2026-01-01T02:00:00.000Z");
  assert.notEqual(enabled.revision, edited.revision);
  const notice = ledger.nextDue("2026-01-01T03:00:00Z")!;
  assert.equal(notice.kind, "schedule");
  assert.equal(notice.kind === "schedule" && notice.instruction, "核对最新发布结果");
  ledger.acknowledgeDue(notice, "2026-01-01T03:00:00Z");
  assert.deepEqual(run("list"), [{ ...enabled, acknowledgedAt: "2026-01-01T03:00:00.000Z" }]);
  assert.equal(run("enable", "check-release").revision, enabled.revision);
  assert.equal(ledger.nextDue("2026-01-01T04:00:00Z"), undefined);
});
