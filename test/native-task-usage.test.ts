import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { nativeSessionPage } from "../src/console/web-sessions.ts";
import { startSession } from "../src/runtime.ts";
import { fixture } from "./sdk-fixture.ts";

test("task Token usage spans native pages and only counts committed provider responses once", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-task-native-usage-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const sessionId = "17b397d1-eda5-44ba-912c-e231f2fa678a";
  const dir = join(dataDir, "claude", "projects", "fixture");
  await mkdir(dir, { recursive: true });
  const file = join(dir, sessionId + ".jsonl");
  const read = (query = new URLSearchParams(), role: "lead" | "work" | "router" = "lead") =>
    nativeSessionPage({ dataDir, sessionId, query, active: true, role });
  const usage = (input: number, output: number, cacheWrite: number, cacheRead: number) =>
    ({ input_tokens: input, output_tokens: output, cache_creation_input_tokens: cacheWrite, cache_read_input_tokens: cacheRead });
  let i = 0;
  const row = (id: string, amounts: Partial<ReturnType<typeof usage>>, extras: object = {}, model = "fixture") =>
    JSON.stringify({ type: "assistant", uuid: "row-" + ++i, sessionId, ...extras,
      message: { id, model, content: [{ type: "text", text: "safe" }], usage: amounts } }) + "\n";
  const basis = "committed-native-entries";
  const first = row("same-request", usage(12, 4, 0, 20));
  const later = row("later", usage(15, 10, 0, 33));
  // The first provider record is outside the UI's byte-limited recent page.
  const filler = JSON.stringify({ type: "system", sessionId, marker: "x".repeat(2_100_000) }) + "\n";
  await writeFile(file, first + row("same-request", { output_tokens: 6 }) + filler +
    row("sidechain", usage(100, 100, 100, 100), { isSidechain: true }) +
    row("synthetic", usage(100, 100, 100, 100), {}, "<synthetic>") +
    row("foreign", usage(100, 100, 100, 100), { sessionId: "foreign-session" }) + later.slice(0, -1));

  const incomplete = await read();
  assert.ok(incomplete?.before && incomplete.checkpoint);
  assert.deepEqual(incomplete.tokenUsage, { basis, total: 38, input: 12, output: 6, cacheWrite: 0, cacheRead: 20 });
  assert.deepEqual((await read(new URLSearchParams({ before: incomplete.before })))?.tokenUsage, incomplete.tokenUsage);

  await appendFile(file, "\n" + row("later", usage(15, 10, 0, 33)));
  const completed = await read(new URLSearchParams({ checkpoint: incomplete.checkpoint }));
  assert.deepEqual(completed?.tokenUsage, { basis, total: 96, input: 27, output: 16, cacheWrite: 0, cacheRead: 53 });
  assert.deepEqual((await read(new URLSearchParams({ checkpoint: completed!.checkpoint })))?.tokenUsage, completed?.tokenUsage);

  await appendFile(file, row("missing-cache", { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 0 }));
  assert.deepEqual((await read())?.tokenUsage, { basis, total: null, input: 29, output: 19, cacheWrite: null, cacheRead: 53 });
  assert.equal((await read(new URLSearchParams(), "router"))?.tokenUsage, undefined);
  assert.equal((await read(new URLSearchParams(), "work"))?.tokenUsage, undefined);

  // The same path can be truncated without carrying usage for the old content.
  await writeFile(file, row("zero", usage(0, 0, 0, 0)));
  assert.deepEqual((await read())?.tokenUsage, { basis, total: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
});

test("task Token usage reads a real native SDK transcript, not context telemetry", { timeout: 60_000 }, async t => {
  const f = await fixture(t, () => ({ type: "text", text: "Deterministic fixture response" }));
  let sessionId: string | undefined;
  for await (const event of startSession({ ...f, role: "lead", input: "Run the synthetic fixture", maxTurns: 2 })) {
    if (event.type === "result" && event.subtype === "success") sessionId = event.session_id;
  }
  assert.ok(sessionId);
  const page = await nativeSessionPage({ dataDir: f.dataDir, sessionId, query: new URLSearchParams(), active: false, role: "lead" });
  assert.equal(page?.tokenUsage?.input, 61);
  assert.equal(page?.tokenUsage?.output, 8);
  assert.equal(page?.tokenUsage?.cacheRead, 121);
});
