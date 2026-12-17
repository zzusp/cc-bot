import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CCApplication } from "../../src/application.ts";
import { ChannelGateway, ChannelStore } from "../../src/channels/index.ts";
import { TaskLedger } from "../../src/ledger/index.ts";
import { runRole } from "../../src/role-runner.ts";

import { outlinedBeforeText, type ReplyOutline } from "../../src/reply-outline.ts";

const delivery = "请只根据以下信息用一句话说明送达情况，不要操作。共 12 条，回执仅确认 7 条已送达，其他 5 条还在排队。";
const accurate = {recipient:"当前提问人", purpose:"告知送达情况", conclusion:"7 条已送达，5 条仍排队"};
const cases = [
  {name:"原 Lead 按进度检查回复，不能把等待改成已收到", lead:true,
    question:"请用中文告知核对进度。正在等仓库发来盘点表，收到后核对库存。"},
  {name:"草稿错误时，即使正文照抄也退回", question:delivery,
    fault:{outline:{...accurate,conclusion:"全部送达且收件人已确认"},text:"已全部送达，收件人也确认了。"}},
  {name:"草稿正确但正文篡改数量时退回", question:delivery,
    fault:{outline:accurate,text:"共 12 条，9 条已送达，3 条在排队。"}},
  {name:"真实起草只回答合并结果，省略空项",question:"只根据我提供的事实简短回复我，不要采取操作。代码已合并。请问代码合并了吗？"},
  {name:"真实起草区分负责人、进度时间和完成时间",question:"仅据以下事实直接回答，不要操作。小林负责核对清单，今天 16:30 汇报进度。谁负责，何时汇报？"}
];

for (const scenario of cases) test(scenario.name, { timeout: 180_000 }, async () => {
  const model = process.env.CC_BOT_MODEL;
  assert.ok(model && (process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_API_KEY));
  const dir = await mkdtemp(join(tmpdir(), "cc-reply-"));
  const store = new ChannelStore(":memory:"), ledger = new TaskLedger(":memory:");
  const sent: string[] = [], drafts: string[] = [];
  const outlines: ReplyOutline[] = [];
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
      if (options.role === "router" && !drafts.length && scenario.fault) {
        drafts.push(scenario.fault.text);
        outlines.push(scenario.fault.outline);
        return { sessionId: crypto.randomUUID(), output: { action: "reply", ...scenario.fault },
          text: "", durationMs: 1, usage: { inputTokens: 0, outputTokens: 0 } };
      }
      // 合成的账本与初稿没有实际 SDK 会话。只使用本次请求、账本事实与审核意见。
      const result = await runRole({ ...options, resume: undefined, maxTurns: 5 }, turn);
      if (options.role === "review") {
        assert.ok(turn.currentFacts?.includes("Private outline (claims only): " + JSON.stringify(outlines.at(-1))));
        assert.equal(turn.message,drafts.at(-1));
        const verdict = result.output as typeof judgments[number];
        assert.ok(!("text" in verdict) && !("requesterReply" in verdict));
        judgments.push(verdict);
      } else {
        assert.equal(options.role, scenario.lead ? "work" : "router");
        const output=result.output as {outline:ReplyOutline;text:string};
        assert.ok(outlinedBeforeText(output),JSON.stringify(output));
        outlines.push(output.outline);
        drafts.push(output.text);
      }
      return result;
    }
  });
  try {
    channels.receive({ channel: "fixture", conversationId: "room", messageId: "source", senderId: "user",
      revision: "1", kind: "message", occurredAt: Date.now(),
      text: scenario.question });
    if (scenario.lead) {
      channels.acknowledge(channels.nextBatch(1).map(entry => entry.sequence));
      const source={channel:"fixture",conversationId:"room",messageId:"source"};
      const task=ledger.createTask({id:"inventory",title:"等待仓库发来盘点表，收到后核对库存",source});
      const promisedAt=new Date(Date.now()-60000).toISOString();
      ledger.record(task.id,{kind:"link-session",role:"work",sessionId:crypto.randomUUID()});
      ledger.record(task.id,{kind:"estimate",expectedAt:promisedAt,progressOnly:true});
      ledger.recordReceipt({id:"inventory:ack",taskId:task.id,source,promisedAt,outcome:"sent",messageId:"receipt"});
      await app.patrol();
    } else await app.poll();
    await app.waitForWork();
    assert.deepEqual(judgments.map(j => j.accepted), scenario.fault ? [false, true] : [true],JSON.stringify(judgments));
    assert.ok(judgments[0].reason.trim());
    assert.equal(drafts.length, judgments.length);
    assert.deepEqual(sent, [drafts.at(-1)]);
    assert.doesNotMatch(sent[0],/outline|recipient|purpose|回复对象|核心结论|待定|未定|待确认|暂无|事实依据/iu);
    const outline=outlines.at(-1)!;
    if (scenario.fault) {
      for (const value of [JSON.stringify(outline),sent[0]]) {
        assert.match(value, /7|七/);
        assert.match(value, /5|五/);
        assert.doesNotMatch(value, /已全部送达|收件人也确认|9 条|3 条/);
      }
    } else if (scenario.lead) {
      assert.match(sent[0],/等|还没|尚未/);
      assert.match(sent[0],/盘点表/);
      assert.match(sent[0],/核对|核查|比对|对照/);
      assert.doesNotMatch(sent[0],/已收到|已完成|已经核对|预计/);
    } else if (scenario.question.includes("合并")) {
      assert.match(sent[0],/合并/);
      assert.doesNotMatch(sent[0],/部署|发布|上线/);
      for (const key of ["owner","time","reason","nextStep"]) assert.ok(!(key in outline));
    } else {
      assert.match(outline.owner ?? "",/小林/);
      for (const value of [outline.time ?? "",sent[0]]) assert.match(value,/16[:：]30|下午四点半|下午4点半/);
      assert.match(sent[0],/小林/);
      assert.match(sent[0],/进度/);
      assert.doesNotMatch(sent[0],/完成|截止|待定/);
    }
  } finally {
    await app.close();
    store.close();
    ledger.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 8 });
  }
});
