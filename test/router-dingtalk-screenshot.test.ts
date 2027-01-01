import { withReplyReview } from "./fixtures/reply-review.ts";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import { DingTalkChannel } from "../src/channels/dingtalk.ts";
import { TaskLedger } from "../src/ledger/index.ts";

const image = Buffer.from("R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=", "base64");
const imageMessage = "image-88", conversation = "fixture-room", textMessage = "text-90";
const request = "[图片消息] 截图中的两项旧任务直接关闭。";

for (const batch of [false, true]) test("Router can read a DingTalk screenshot before routing a stop request to original Leads (" + (batch ? "batch" : "single") + ")", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-router-image-"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const calls: string[] = [];
  const tasks = ["old-export", "old-unlock"];
  const adapter = new DingTalkChannel({ selfSenderId: "bot", transport: {
    async *events() {},
    async run(args, cwd) {
      const value = (flag: string) => args[args.indexOf(flag) + 1];
      if (args[1] === "+messages-mget") {
        assert.equal(value("--msg-ids"), imageMessage);
        calls.push("lookup");
        return { ok: true, data: { contractVersion: "im.message-list.v1", messagesComplete: true, failedCount: 0,
          messages: [{ messageId: imageMessage, conversationId: conversation, senderId: "operator", msgType: "richText", text: request,
            resourceRefs: [{type:"mediaId", resourceId:"asset-wrong-room", download:{ arguments:{"open-conversation-id":"unrelated-room"}}},
              {type:"mediaId", resourceId:"asset-for-source"}] }] } };
      }
      if (args[1] === "+messages-resource-download") {
        assert.equal(value("--message-id"), imageMessage);
        assert.equal(value("--open-conversation-id"), conversation);
        assert.equal(value("--resource-id"), "asset-for-source");
        calls.push("download");
        await writeFile(join(cwd!, value("--output")!), image);
        return { ok: true, data: { messageVerified:true, messageId:imageMessage, resourceId:"asset-for-source",
          resourceType:"mediaId", localPath:value("--output") } };
      }
      assert.fail("Unexpected provider call: " + args[1]);
    }
  }});
  const channels = new ChannelGateway({ store, adapters:[adapter] });
  let routerReads = 0;
  const leadReads:string[]=[];
  const app = new CCApplication({ workspace: dir, dataDir: dir, ledger, channels, run: withReplyReview(async (options, turn ) => {
    if(options.role === "review" || options.role === "goal-review") return {sessionId:"ending-review",text:"",output:{accepted:true,finalApproved:true,reason:"Review reported its observation."},durationMs:0};
    if(options.role === "lead") {
      if (!options.readOnlyProgress) { leadReads.push(turn.task!); assert.ok(turn.attachments?.length); }
      return {sessionId:"lead-"+turn.task,text:"The original Lead received the stop request.",durationMs:0};
    }
    assert.equal(options.role, "router");
    let output: Record<string, unknown> = { action: "ignore" };
    if (turn.message === request || turn.objective.startsWith("Process this numbered batch")) {
      assert.deepEqual(calls, ["lookup", "download"]);
      assert.equal(turn.attachments?.length, 1);
      const label = turn.attachments![0]!;
      if (batch) assert.match(label, /^Position 1: /);
      const path = label.match(/Local attachment: (.*)/)?.[1];
      assert.ok(path);
      assert.deepEqual(await readFile(path), image);
      routerReads++;
      const close = { action: "close", closeTaskIds: tasks };
      output = batch ? { action: "batch", decisions: [{ position: 1, decision: close },
        { position: 2, decision: { action: "ignore" } }] } : close;
    } else {
      assert.equal(turn.message, "普通文字不必查附件");
      assert.deepEqual(turn.attachments ?? [], []);
    }
    return { sessionId: "router-test", text: "", output, durationMs: 1,
      firstOutputMs: 1, usage: { inputTokens: 1, outputTokens: 1 } };
  })});
  t.after(async () => { store.close(); ledger.close(); await rm(dir, {recursive:true, force:true}); });
  const source = { channel: adapter.id, conversationId: conversation, messageId: "original" };
  for (const taskId of [...tasks, "unrelated"]) {
    ledger.createTask({id:taskId, title:"Synthetic task " + taskId, source});
  }
  const receive = (msgId: string, content: string) => {
    const incoming = adapter.message({ type:"user_im_message_receive_group", conversation_id:conversation,
      message_id:msgId, sender_open_dingtalk_id:"operator", content });
    assert.ok(incoming);
    assert.equal(incoming.attachments, undefined);
    channels.receive({ ...incoming, origin:"live" });
  };
  receive(imageMessage, request);
  if (batch) receive(textMessage, "普通文字不必查附件");
  assert.equal(await app.poll(), batch ? 2 : 1);
  if (!batch) {
    receive(textMessage, "普通文字不必查附件");
    assert.equal(await app.poll(), 1);
  }
  assert.deepEqual(calls, ["lookup", "download", ...tasks.map(()=>"download")]);
  await app.waitForWork();
  assert.equal(routerReads, 1);
  assert.deepEqual([...new Set(leadReads)].sort(),[...tasks].sort());
  for (const id of tasks) assert.ok(!ledger.events(id).some(event=>event.kind==="cancel"));
  assert.notEqual(ledger.task("unrelated")?.phase, "closed");
  assert.equal(ledger.tasks().length, 3);
});


test("a separately sent addressed request receives the same-room screenshot and identifier and dispatches Lead", {timeout:9000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-router-reference-"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const now = Date.now(), work = Promise.withResolvers<void>();
  t.signal.addEventListener("abort",()=>work.resolve(),{once:true});t.after(()=>work.resolve());
  const id = "fixture-screenshot", target = "Same-room batch 823";
  const message = (messageId: string, text: string, extra = {}) => ({
    channel: "dingtalk", conversationId: conversation, senderId: "operator",
    messageId, revision: "0", kind: "message" as const, text, occurredAt: now, ...extra
  });
  const png = {kind:"image" as const, name:"reference.png", resourceId:"fixture-media"};
  const adapter = new DingTalkChannel({ selfSenderId: "bot", transport: {
    async *events() {},
    async run(args, cwd) {
      const get = (flag: string) => args[args.indexOf(flag) + 1];
      if (args[1] === "+messages-resource-download") {
        assert.equal(get("--message-id"), id);
        assert.equal(get("--open-conversation-id"), conversation);
        await writeFile(join(cwd!, get("--output")!), image);
        return {ok:true,data:{messageVerified:true,messageId:id,resourceId:"fixture-media",resourceType:"mediaId",localPath:get("--output")}};
      }
      if (args[1] === "+messages-mget") {
        return {ok:true,data:{contractVersion:"im.message-list.v1",messagesComplete:true,failedCount:0,
          messages:[{messageId:id,conversationId:conversation,senderId:"operator",msgType:"richText",
            text:"[image]",resourceRefs:[{type:"mediaId",resourceId:"fixture-media"}]}]}};
      }
      assert.fail("Unexpected provider call: " + args[1]);
    }
  }});
  const channels = new ChannelGateway({store, adapters:[adapter]});
  const app = new CCApplication({workspace:dir,dataDir:dir,ledger,channels,run: withReplyReview(async (options, turn ) => {
    let output: Record<string, unknown> = { action:"ignore" };
    if (options.role === "router") {
      assert.match(turn.history?.join("\n") ?? "", /Same-room batch 823/);
      assert.doesNotMatch(turn.history?.join("\n") ?? "", /other-room|other-person|old-reference/);
      assert.equal(turn.attachments?.length, 1);
      const path = turn.attachments![0]!.match(/Local attachment: (.*)/)?.[1];
      assert.ok(path);
      assert.deepEqual(await readFile(path), image);
      output = {action:"lead",title:"Review batch 823",instruction:"Investigate Same-room batch 823 with the attached screenshot"};
    } else if (options.role === "lead") {
      assert.match(turn.objective, /Same-room batch 823/);
      assert.equal(turn.attachments?.length, 1);
      const path = turn.attachments![0]!.match(/Local attachment: (.*)/)?.[1];
      assert.ok(path);
      assert.deepEqual(await readFile(path), image);
      work.resolve();
    } else if ((options.role === "review" || options.role === "goal-review")) output = {accepted:false,reason:"Fixture stops before delivery"};
    return {sessionId:options.role+"-fixture",text:"",output,durationMs:1,firstOutputMs:1,usage:{inputTokens:1,outputTokens:1}};
  })});
  t.after(async () => { await app.waitForWork(); await app.close(); store.close(); ledger.close(); await rm(dir,{recursive:true,force:true}); });
  channels.receive(message("old","old-reference",{attachments:[png]}),now-240_000);
  channels.receive(message("outside","other-room",{conversationId:"outside",attachments:[png]}),now-3_000);
  channels.receive(message("other","other-person",{senderId:"someone-else",attachments:[png]}),now-2_000);
  channels.receive(message(id,"[image]",{attachments:[png]}),now-1_500);
  channels.receive(message("identifier",target),now-1_000);
  for (let i=0;i<4;i++) channels.acknowledge(channels.nextBatch(10).map(row=>row.sequence));
  channels.receive(message("request","小小鹏，查一下这个"),now);
  await app.poll();
  await Promise.race([work.promise,app.waitForWork().then(()=>assert.fail("The same-room screenshot did not reach Lead"))]);
  assert.equal(ledger.tasks().length,1);
  assert.equal(store.pendingCount(),0);
});

for (const readable of [true, false]) test("Router can inspect the actual attachment before submitting its final reply, readable=" + readable, async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-review-image-"));
  const workspace = dir + "-alias";
  await symlink(dir, workspace, "junction");
  t.after(async()=>{ await rm(workspace,{force:true}); });
  const store = new ChannelStore(":memory:"), ledger = new TaskLedger(":memory:");
  const sent:string[] = [];
  let downloads=0, decisions=0;
  const channels = new ChannelGateway({store, adapters:[{
    id:"fixture",
    async receiveResource() { downloads++; return readable ? image : Buffer.from("invalid"); },
    async send(intent) {
      sent.push(intent.text);
      return {id:intent.id,state:"sent",channel:intent.channel,conversationId:intent.conversationId,messageId:"sent"};
    }
  }]});
  const app = new CCApplication({workspace,dataDir:dir,ledger,channels,run:async (options,turn)=>{
    assert.equal(options.role,"router","the host does not send a final answer to another reviewer");
    decisions++;
    const local = turn.attachments?.find(item=>item.startsWith("Local attachment: "));
    assert.ok(local);
    const bytes = await readFile(local.slice("Local attachment: ".length));
    assert.deepEqual(bytes,readable ? image : Buffer.from("invalid"));
    const output = {action:"reply",text:readable ? "I checked the image." : "I could not read the image."};
    return {sessionId:options.role+"-fixture",text:"",output,durationMs:1,usage:{inputTokens:1,outputTokens:1}};
  }});
  t.after(async()=>{ await app.close(); store.close(); ledger.close(); await rm(dir,{recursive:true,force:true}); });
  channels.receive({channel:"fixture",conversationId:"room",messageId:"request",senderId:"user",revision:"1",
    kind:"message",occurredAt:Date.now(),text:"[图片消息] 图中是什么？",attachments:[{id:"file",kind:"image",name:"misleading.png"}]});
  await app.poll();
  app.dispatchPatrol();
  assert.equal(await app.poll(),0);
  assert.equal(decisions,1);
  assert.equal(downloads,1);
  assert.deepEqual(sent,[readable ? "I checked the image." : "I could not read the image."]);
});

test("Router reads actual non-image channel attachments for ordinary replies and quoted follow-ups", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-router-file-"));
  const store = new ChannelStore(":memory:"), ledger = new TaskLedger(":memory:");
  const csv = Buffer.from("item,status\nEXPORT-99,blocked\n");
  const downloads: string[] = [], sent: string[] = [];
  const channels = new ChannelGateway({store, adapters:[{
    id:"fixture",
    async receiveResource(ref) { downloads.push(ref.messageId); return csv; },
    async send(intent) {
      sent.push(intent.text);
      return {id:intent.id,state:"sent",channel:intent.channel,conversationId:intent.conversationId,messageId:"sent-"+sent.length};
    }
  }]});
  const app = new CCApplication({workspace:dir,dataDir:dir,ledger,channels,run:async (options,turn)=>{
    assert.equal(options.role,"router");
    const local = turn.attachments?.find(item=>item.startsWith("Local attachment: "));
    assert.ok(local);
    assert.deepEqual(await readFile(local.slice("Local attachment: ".length)),csv);
    return {sessionId:"router-fixture",text:"",output:{action:"reply",text:"EXPORT-99 is blocked."},durationMs:1};
  }});
  t.after(async()=>{await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  const base = {channel:"fixture",conversationId:"room",senderId:"user",revision:"1",kind:"message" as const,occurredAt:Date.now()};
  channels.receive({...base,messageId:"report",text:"What is the status?",attachments:[{id:"file",kind:"file",name:"report.csv",mediaType:"text/csv"}]});
  await app.poll();
  channels.receive({...base,messageId:"followup",replyTo:"report",text:"Confirm the same report."});
  await app.poll();
  assert.deepEqual(downloads,["report"]);
  assert.deepEqual(sent,["EXPORT-99 is blocked.","EXPORT-99 is blocked."]);
  assert.equal(ledger.tasks().length,0);
});