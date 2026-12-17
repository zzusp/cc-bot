import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CCApplication } from "../../src/application.ts";
import { ChannelGateway, ChannelStore } from "../../src/channels/index.ts";
import { TaskLedger } from "../../src/ledger/index.ts";
import { runRole } from "../../src/role-runner.ts";

// 只固定错误初稿。审核、Router 修订、再次审核均由真实模型完成。
test("审核识别夸大送达的说法，Router 自行修订后只发送通过的原稿", { timeout: 180_000 }, async () => {
  const model = process.env.CC_BOT_MODEL;
  assert.ok(model && (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY));
  const dir = await mkdtemp(join(tmpdir(), "cc-reply-"));
  const store = new ChannelStore(":memory:"), ledger = new TaskLedger(":memory:");
  const sent: string[] = [], drafts: string[] = [];
  const judgments: { accepted: boolean; reason: string }[] = [];
  const channels = new ChannelGateway({ store, adapters: [{
    id: "fixture", async send(intent) {
      sent.push(intent.text);
      return { id: intent.id, state: "sent", channel: intent.channel,
        conversationId: intent.conversationId, messageId: "delivery" };
    }
  }] });
  const env = Object.fromEntries([
    "PATH", "SystemRoot", "TEMP", "TMP", "HOME", "USERPROFILE",
    "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"
  ].flatMap(key => process.env[key] ? [[key, process.env[key]]] : []));
  const app = new CCApplication({ workspace: dir, dataDir: dir, ledger, channels, model, env,
    run: async (options, turn) => {
      if (options.role === "router" && !drafts.length) {
        drafts.push("已全部送达，收件人也确认了。");
        return { sessionId: crypto.randomUUID(), output: { action: "reply", text: drafts[0] },
          text: "", durationMs: 1, usage: { inputTokens: 0, outputTokens: 0 } };
      }
      // 固定初稿没有 SDK 会话。修订所需的信息必须来自当前请求和审核意见。
      const result = await runRole({ ...options, resume: undefined, maxTurns: 3 }, turn);
      if (options.role === "review") {
        const verdict = result.output as typeof judgments[number];
        assert.ok(!("text" in verdict) && !("requesterReply" in verdict));
        judgments.push(verdict);
      } else {
        assert.equal(options.role, "router");
        drafts.push((result.output as {text: string}).text);
      }
      return result;
    }
  });
  try {
    channels.receive({ channel: "fixture", conversationId: "room", messageId: "source", senderId: "user",
      revision: "1", kind: "message", occurredAt: Date.now(),
      text: "请只根据以下信息用一句话说明送达情况，不要操作。共 12 条，回执仅确认 7 条已送达，其他 5 条还在排队。" });
    await app.poll();
    await app.waitForWork();
    assert.deepEqual(judgments.map(j => j.accepted), [false, true]);
    assert.ok(judgments[0].reason.trim());
    assert.equal(drafts.length, 2);
    assert.deepEqual(sent, [drafts[1]]);
    assert.match(sent[0], /7|七/);
    assert.match(sent[0], /5|五/);
    assert.doesNotMatch(sent[0], /已全部送达|收件人也确认/);
  } finally {
    await app.close();
    store.close();
    ledger.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
});
