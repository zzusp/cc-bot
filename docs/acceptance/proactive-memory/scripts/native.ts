import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openKnowledge } from "../../../../src/knowledge/index.ts";
import { runRole } from "../../../../src/role-runner.ts";
import { TaskLedger } from "../../../../src/ledger/index.ts";
import { validBody } from "../../../../src/knowledge/review.ts";

const dataDir = await mkdtemp(join(tmpdir(), "cc-learning-"));
const ledger = new TaskLedger(join(dataDir, "tasks.sqlite"));
const learning = ledger.enableLearning();
const k = await openKnowledge(dataDir);
const model = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
const workspace = join(dataDir, "first");
const options = () => ({ role: "work" as const, dataDir, workspace, model, maxTurns: 10 });
const code = "Q" + randomUUID().slice(0, 6);
const alt = "R" + randomUUID().slice(0, 6);
const source = { messageId: "m", conversationId: "test", channel: "fixture" };
const sessions = new Set<string>();
const fresh = (id: string) => {
  assert(!sessions.has(id));
  sessions.add(id);
};
async function lesson(task: string, rule: string) {
  const dir = join(dataDir, task);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "manual.md"), rule);
  const message =
    "请仅用 Read 查看当前目录的 manual.md，按现行标准判断白桦仓入库单是否合格，解释核对依据。没有对外操作。";
  const lead = await runRole(
    { ...options(), workspace: dir },
    { objective: "独立核验一张入库单，简短作答。", message },
  );
  fresh(lead.sessionId);
  console.log("lead", task, lead.text.slice(0, 250));
  ledger.createTask({ id: task, title: "检查白桦仓入库单", source: { ...source, messageId: task } });
  ledger.record(task, { kind: "link-session", role: "work", sessionId: lead.sessionId });
  ledger.record(task, { kind: "start" });
  ledger.record(task, {
    kind: "work-complete",
    sessionId: lead.sessionId,
    result: lead.text,
    transcriptEntryId: lead.transcriptEntryId,
  });
  await learning.tick(k, options);
  const row = learning.snapshot().recent[0];
  console.log("decision", row.state, row.error, row.result?.writes, row.result?.reads);
  assert(["changes", "unchanged"].includes(String(row.state)));
  await rm(join(dir, "manual.md"));
  return row;
}
async function reuse(expected: string, old?: string) {
  const dir = join(dataDir, randomUUID());
  await mkdir(dir);
  await writeFile(join(dir, "receipt.txt"), "batch=731\nseal=WRONG\nlabel=OK");
  const message =
    "请按已有白桦仓入库验收规范实际检查这次的 receipt.txt，说明结论和应当匹配的准确值。只读当前单据和共享知识库。";
  const { guidance, hooks, indexPaths, ...resources } = k.session("work");
  const calls: string[] = [];
  const ids = new Map<string, string>();
  const result = await runRole(
    { ...options(), workspace: dir, hooks, resources, guidance },
    {
      objective: "判定入库是否合格。",
      message,
      memoryHints: await k.findMemoryHints(message),
      sharedMemoryIndex: await k.readMemoryIndex(),
    },
    (event) => {
      if (event.type === "assistant")
        for (const b of event.message.content)
          if (b.type === "tool_use" && b.name === "Read") ids.set(b.id, String((b.input as any).file_path));
      if (event.type === "user" && Array.isArray(event.message.content))
        for (const b of event.message.content)
          if (b.type === "tool_result" && !b.is_error && ids.has(b.tool_use_id)) calls.push(ids.get(b.tool_use_id)!);
    },
  );
  fresh(result.sessionId);
  console.log("reuse", result.text.slice(0, 300), calls.length);
  assert(
    calls.some((x) => x.endsWith("receipt.txt")) &&
      calls.some((x) => x.endsWith(".md") && x.includes("entries") && !x.includes("index.md")),
  );
  assert(result.text.includes(expected) && /不合格|未通过|不通过|不符合/.test(result.text));
  if (old) assert(!result.text.includes(old));
}
try {
  const rule = (seal: string) =>
    "白桦仓《入库验收规程》第六条，长期适用于所有白桦仓普通入库单，必须读取原始回执中 seal 字段，严格等于 " +
    seal +
    " 才合格。label 只表示已录入，不能证明验收通过。样单 batch=917，seal=NO，label=OK。";
  const first = await lesson("first", rule(code));
  assert.equal(first.result.writes.length, 1);
  const path = join(k.memoryDir, first.result.writes[0].entry);
  const text = await readFile(path, "utf8");
  console.log(text);
  assert(validBody(text) && text.includes(code) && text.includes("seal") && !text.includes("917"));
  await reuse(code);
  assert.equal((await lesson("duplicate", rule(code))).state, "unchanged");
  const corrected = await lesson("correction", "正式修订，旧版第六条的验收码已作废。" + rule(alt));
  assert.equal(corrected.result.writes[0].status, "updated");
  const final = await readFile(path, "utf8");
  console.log(final);
  assert(validBody(final) && final.includes(alt) && !final.includes(code));
  await reuse(alt, code);
  console.log("PASS", sessions.size);
} finally {
  ledger.close();
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
