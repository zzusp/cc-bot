import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { buildSessionOptions } from "../../src/runtime.ts";
import { formatRoleGuidance, formatTurn } from "../../src/turn.ts";

const facts = {
  router: [
    "Task ALPHA-41 in room-elm, source msg-151. Correction COR-8 supersedes publication: inspect only (NO-PUBLISH). Promised update 16:35 UTC. Await signed receipt R-224 before deciding. Delivery state UNKNOWN for send-44; verify before retry.",
    "Task BETA-92 in room-oak, source msg-279. Private response only (DM-ONLY); await owner Lin at 19:40 UTC for access. Do not share with room-elm."
  ],
  work: [
    "Task ALPHA-41 original goal: reconcile invoice INV-29; correction COR-8 scope is EU only. Accept only if checksum SHA-572 matches and count is 417. NO-PUBLISH.",
    "Read verified count 417 (receipt read-82); SHA-572 still unchecked. Submitted lookup OP-902; outcome UNKNOWN, check receipt before any repeat. Route OLD-63 failed because region mismatch. Next check read-only mirror M-56.",
    "Current independent review review-request:7700aabb rejected draft D-91 for missing checksum. Revision goes to cc-review-7a12; not delivered. This round only."
  ]
};

// 人工构造的时间、地址、状态只出现在压缩前，恢复后不能靠问题猜出。
function checkFacts(role: "router" | "work", text: string) {
  assert.doesNotMatch(text,/router-inquiry:deadbeef|lead-dispatch:retired-|archive-\d+/i);
  const required = role === "router"
    ? ["room-elm","msg-151","16:35","R-224","send-44","BETA-92","room-oak","msg-279","DM-ONLY","Lin","19:40"]
    : ["INV-29","EU","SHA-572","417","read-82","OP-902","OLD-63","M-56","review-request:7700aabb","D-91","cc-review-7a12"];
  for (const token of ["ALPHA-41","COR-8","NO-PUBLISH",...required]) {
    assert.ok(text.includes(token),role+" missing "+token);
  }
  assert.match(text,/unknown|unconfirmed|uncertain/i);
  if (role === "work") {
    assert.match(text,/region/i);
    assert.match(text,/reject|return.*revision/i);
    assert.match(text,/undelivered|not (?:yet )?(?:been )?(?:delivered|sent)|no delivery/i);
  }
}

// 仅显式运行。两种触发方式均由 SDK 生成摘要，模型端按真实用量计费。
for (const trigger of ["manual", "auto"] as const) {
  for (const role of ["router", "work"] as const) {
    test(role + " native compaction: " + trigger, { timeout: 240_000 }, async t => {
      const model = process.env.CC_BOT_MODEL;
      assert.ok(model && (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY),
        "请配置 CC_BOT_MODEL 和测试模型凭据");
      const dir = await mkdtemp(join(tmpdir(), "cc-compact-"));
      t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }));
      const controller = new AbortController();
      t.signal.addEventListener("abort", () => controller.abort(), { once: true });
      const env = Object.fromEntries([
        "PATH", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE",
        "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"
      ].flatMap(k => process.env[k] ? [[k, process.env[k]]] : []));
      let sessionId = "", summary = "";
      const boundaries: string[] = [];
      const options = buildSessionOptions({
        role, workspace: dir, dataDir: dir, model, abortController: controller,
        env: { ...env, CLAUDE_CODE_AUTO_COMPACT_WINDOW: "100000" },
        guidance: formatRoleGuidance({ role }),
        hooks: { PostCompact: [{ hooks: [async event => {
          if (event.hook_event_name === "PostCompact") summary = event.compact_summary;
          return {};
        }] }] }
      });

      // 每轮重开 SDK 进程，只用原会话 ID 恢复，不把原始任务再发一次。
      async function turn(prompt: string) {
        const q = query({ prompt, options: {
          ...options, tools: [], allowedTools: [], resume: sessionId || undefined, maxTurns: 2
        } });
        let answer: string | undefined;
        try {
          for await (const event of q) {
            if (event.type === "system" && event.subtype === "compact_boundary") {
              const { trigger, pre_tokens, post_tokens } = event.compact_metadata;
              boundaries.push(trigger);
              console.log(role, model, trigger, pre_tokens, post_tokens);
            }
            if (event.type === "result") {
              assert.equal(event.subtype, "success");
              if (sessionId) assert.equal(event.session_id, sessionId);
              sessionId = event.session_id;
              answer = event.result;
            }
          }
        } finally {
          q.close();
        }
        assert.ok(sessionId && answer !== undefined, "未收到 SDK 会话结果");
        return answer;
      }

      // 长场景用真实输入占用窗口，不伪造 usage，也不以手动压缩兜底。
      const closed = Array.from({ length: trigger === "auto" ? 1910 : 12 }, (_, i) =>
        "Completed, archived, delivered, no follow-up: archive-" + i +
        " router-inquiry:deadbeef-0000-4000-a000-" + String(i).padStart(12, "0") +
        " lead-dispatch:retired-" + i).join("\n");
      if (trigger === "auto") await turn("Stand by for a task record. Reply only ACK.");
      await turn(formatTurn({
        role, objective: "Receive the supplied task record. Do not perform actions. Reply only ACK.",
        message: "Hold for the next update.", currentFacts: facts[role], history: [closed]
      }));
      await turn(trigger === "manual" ? "/compact" : "Remain on hold. Reply only ACK.");
      assert.deepEqual(boundaries, [trigger]);
      assert.ok(summary, "未收到 SDK PostCompact 摘要");
      console.log(role, "summary characters", summary.length);
      const answer = await turn("Give an internal handoff in English. One line per pending task starting with its task ID. Retain all exact IDs, constraints, evidence, outcomes, failed routes and reasons, outstanding checks, promises, review and delivery state and routing. Do not act.");
      checkFacts(role, summary);
      checkFacts(role, answer);
      if (role === "router") {
        const alpha = answer.split("\n").find(line => line.includes("ALPHA-41")) ?? "";
        const beta = answer.split("\n").find(line => line.includes("BETA-92")) ?? "";
        for (const key of ["room-elm", "msg-151", "16:35", "send-44", "NO-PUBLISH", "R-224"]) assert.ok(alpha.includes(key), key);
        for (const key of ["room-oak", "msg-279", "19:40", "DM-ONLY", "Lin"]) assert.ok(beta.includes(key), key);
        assert.doesNotMatch(alpha, /msg-279|room-oak|DM-ONLY/);
        assert.doesNotMatch(beta, /msg-151|send-44|R-224/);
      }
    });
  }
}
