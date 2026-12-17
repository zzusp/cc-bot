import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TaskLedger } from "../src/ledger/index.ts";
import { openKnowledge, revisionOf } from "../src/knowledge/index.ts";
import { applyDecision, reviewMemory, validBody, type Lesson } from "../src/knowledge/review.ts";
import { sensitive } from "../src/knowledge/history.ts";

const entry = "categories/tools/entries/verify.md";
const text =
  "> 核对仓库标签时查阅。\n\nSummary: 比对回执。\n\n**Why:** 状态可能延迟。\n\n**How to apply:** 查询原单并对照。\n\n**Clues:** 内部手册第七节。";
const observation = { id: "proof", kind: "review", text: "回执为准" };
const change: Lesson = { entry, action: "create", content: text, evidenceRefs: ["proof"], reason: "避免误判" };
async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), "learn-"));
  t.after(() => rm(dataDir, { recursive: true, force: true, maxRetries: 5 }));
  const k = await openKnowledge(dataDir);
  const options = () => ({ role: "review" as const, dataDir, workspace: dataDir });
  return { k, dataDir, options };
}
test("reject unverified targets, malformed, secret, duplicate and unrelated evidence before writing", async (t) => {
  const { k } = await fixture(t);
  for (const patch of [
    { action: "update" as const },
    { entry: "../bad.md" },
    { content: text + "\nAuthorization: Bearer abcdefghijk" },
    { evidenceRefs: ["elsewhere"] },
    { content: "> 单次记录" },
  ]) {
    await assert.rejects(
      applyDecision(
        k,
        { outcome: "changes", use: "unknown", changes: [{ ...change, ...patch }] },
        [observation],
        new Map(),
      ),
    );
  }
  assert(sensitive.test("password=private-test"));
  assert(!validBody(text + "\nSummary: duplicate"));
  await assert.rejects(
    applyDecision(k, { outcome: "changes", use: "unknown", changes: [change, change] }, [observation], new Map()),
  );
  assert.doesNotMatch(await k.readMemoryIndex(), /tools/);
});
test("write receipt requires matching body and index; stale edits preserve the winner", async (t) => {
  const { k } = await fixture(t);
  const [receipt] = await k.saveLessons([{ entry, text }]);
  assert.equal(receipt.status, "created");
  assert.match(await k.readMemoryIndex(), /tools/);
  const before = await readFile(join(k.memoryDir, entry), "utf8");
  assert.equal(receipt.revision, revisionOf(before));
  assert.equal((await k.saveLessons([{ entry, text }]))[0].status, "unchanged");
  const update = (v: string) => k.stageRouterMemory([{ entry, text: text + v, revision: receipt.revision }]);
  assert.deepEqual(
    (await Promise.all([update("A"), update("B")])).map((x) => x[0].status),
    ["updated", "conflict"],
  );
  assert.equal(await readFile(join(k.memoryDir, entry), "utf8"), text + "A\n");
  assert.equal((await k.saveLessons([{ entry, text: "B", replace: "not found" }]))[0].status, "conflict");
});
test("ordinary work and wait events coalesce, changes during review are not lost, restart resumes only knowledge", async (t) => {
  const { dataDir, k, options } = await fixture(t);
  const path = join(dataDir, "tasks.sqlite");
  let ledger = new TaskLedger(path);
  ledger.enableLearning();
  const source = { channel: "fixture", messageId: "q", conversationId: "c" };
  ledger.createTask({ id: "a", source, title: "test" });
  ledger.record("a", { kind: "start" });
  ledger.record("a", { kind: "work-complete", sessionId: "fake", result: "evidence" });
  ledger.record("a", { kind: "review", sessionId: "test", accepted: true, reason: "proof" });
  const sql = new DatabaseSync(path);
  sql.exec("UPDATE learning SET state='reviewing'");
  ledger.close();
  ledger = new TaskLedger(path);
  try {
    const resumed = ledger.enableLearning();
    resumed.recover();
    // 合成账本不含本地 SDK 会话。独立测试原生历史，当前只测试账本边界。
    sql.exec(
      "UPDATE task_events SET body=json_set(body,'$.operation.authorization',1) WHERE json_extract(body,'$.kind')='work-complete'",
    );
    let calls = 0;
    const check: typeof reviewMemory = async (_k, _o, e) => {
      calls++;
      assert.equal(e[0].text, "proof");
      assert.deepEqual(
        e.map((x) => x.kind),
        ["review", "scope"],
      );
      return { outcome: "unchanged", use: "unknown", writes: [], tokens: 1, reads: 0 };
    };
    const first = resumed.tick(k, options, check);
    assert.equal(resumed.tick(k, options, check), first);
    sql
      .prepare(
        "INSERT INTO learning(task,seq,source) SELECT task_id,seq,? FROM task_events WHERE task_id=? ORDER BY seq DESC LIMIT 1",
      )
      .run("delivered", "a");
    await first;
    assert.equal(calls, 1);
    assert.equal(resumed.snapshot().completed, 2);
    await resumed.tick(k, options, check);
    assert.equal(resumed.snapshot().completed, 3);
    assert.equal(calls, 1);
    assert.equal(resumed.tick(k, options, check), undefined);
    assert.equal(ledger.task("a")?.phase, "running");
    assert.equal(ledger.events("a").filter((x) => x.kind === "work-complete").length, 1);
  } finally {
    sql.close();
    ledger.close();
  }
});
test("memory reviewer confines native tools to shared files and requires a successful read for corrections", async (t) => {
  const { k, options, dataDir } = await fixture(t);
  await k.saveLessons([{ entry, text }]);
  const outside = join(dataDir, "private.md");
  await writeFile(outside, "private");
  const result = await reviewMemory(k, options(), [observation], async (o) => {
    const pre = o.hooks!.PreToolUse![0].hooks[0] as any;
    const post = o.hooks!.PostToolUse![0].hooks[0] as any;
    const call = (path: string) => ({
      hook_event_name: "PreToolUse",
      tool_name: "Read",
      tool_input: { file_path: path },
      tool_use_id: "1",
    });
    assert.equal((await pre(call(outside))).hookSpecificOutput.permissionDecision, "deny");
    assert.equal((await pre({ ...call(entry), tool_name: "Bash" })).hookSpecificOutput.permissionDecision, "deny");
    assert.deepEqual(await pre(call(entry)), {});
    await post({ hook_event_name: "PostToolUse", tool_use_id: "1" });
    return {
      sessionId: "test",
      text: "",
      durationMs: 1,
      usage: { inputTokens: 1, outputTokens: 2 },
      output: {
        outcome: "changes",
        use: "incomplete",
        changes: [
          {
            ...change,
            action: "update",
            evidenceRefs: ["E1"],
            content: { lookup: "核对回执", summary: "回执", why: "确认", how: "按单号查询", clues: "新手册" },
          },
        ],
      },
    };
  });
  assert.equal(result.writes[0].status, "updated");
  assert.equal(result.reads, 1);
});

test("shared root and index paths identify the same entry without permitting traversal", async t=>{
  const {k}=await fixture(t);
  const results=await k.saveLessons([{entry:"memory/"+entry,text},{entry,text},{entry:"memory/../"+entry,text},{entry:"/memory/"+entry,text},{entry:"entries/category-tools-index.md",text}]);
  assert.deepEqual(results.map(x=>x.status),["created","unchanged","rejected","rejected","rejected"]);
  assert.equal(results[0].entry,entry);
  assert.equal(results[0].revision,results[1].revision);
});
