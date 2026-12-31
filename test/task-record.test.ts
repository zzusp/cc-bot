import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebAPI } from "../src/console/web-api.ts";
import { ensureTaskRecord, readTaskRecord, taskRecordName, taskWorkspacePath } from "../src/task-workspace.ts";

test("task detail record reads only the fixed TASK.md of the selected task", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "cc-task-record-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const secret = "synthetic-console-secret";
  const { api } = createWebAPI({
    dataDir: workspace, workspace, knowledge: { skillsDir: workspace }, adapters: [],
    options: { env: { TEST_SECRET: secret } },
    ledger: { task: (id: string) => ["one", "two", "empty", "large"].includes(id) ? { id } : undefined }
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const get = (id: string) => api({
    path: "/tasks/" + encodeURIComponent(id) + "/record", query: new URLSearchParams({ file: "ignored.md" }),
    method: "GET", base: "http://127.0.0.1", sessionId: "test", body: async () => ({})
  });
  const prepare = async (id: string) => {
    const dir = taskWorkspacePath(workspace, id);
    await mkdir(dir, {recursive: true});
    return join(dir, taskRecordName);
  };
  const one = await prepare("one");
  await writeFile(one, "# Goal\n\nFirst task.\n" + secret);
  await writeFile(join(taskWorkspacePath(workspace,"one"), "ignored.md"), "Unrelated file");
  await writeFile(await prepare("two"), "# Second task");
  const record = (await get("one"))?.value as { status: string; text: string };
  assert.equal(record.status, "ready");
  assert.match(record.text, /^# Goal\n\nFirst task\./);
  assert.ok(!record.text.includes(secret) && !record.text.includes("Unrelated file"));
  assert.deepEqual((await get("two"))?.value, {status: "ready", text: "# Second task"});
  assert.deepEqual((await get("empty"))?.value, {status: "missing"});
  await mkdir(await prepare("empty"));
  assert.deepEqual((await get("empty"))?.value, {status: "unavailable"});
  await writeFile(await prepare("large"), Buffer.alloc(96 * 1024 + 1, "a"));
  assert.deepEqual((await get("large"))?.value, {status: "too-large"});
  await assert.rejects(async () => get("unknown"), {status: 404});
});


test("task continuity record is initialized once and survives concurrent first turns", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "cc-task-record-init-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const first = "# First goal\n";
  const second = "# Second goal\n";
  const paths = await Promise.all([
    ensureTaskRecord(workspace, "same-task", first),
    ensureTaskRecord(workspace, "same-task", second)
  ]);
  assert.equal(paths[0], paths[1]);
  const winner = await readFile(paths[0], "utf8");
  assert.ok(winner === first || winner === second);
  await ensureTaskRecord(workspace, "same-task", "# Must not overwrite later\n");
  assert.equal(await readFile(paths[0], "utf8"), winner);
  assert.equal((await readTaskRecord(workspace, "same-task")).status, "ready");
});
