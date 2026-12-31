import { withReplyReview } from "./fixtures/reply-review.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { CCApplication } from "../src/application.ts";
import { replyTimeLabel } from "../src/reply-time.ts";
import { ChannelGateway, ChannelStore, DingTalkChannel } from "../src/channels/index.ts";
import type { ChannelAdapter, SendIntent, InboundMessage } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";
import { createWebAPI } from "../src/console/web-api.ts";
import { RoleRunError } from "../src/role-runner.ts";
import type { ApplicationOptions } from "../src/application.ts";

const result = (sessionId: string, text = "", output?: unknown) => ({
  sessionId, text, output, durationMs: 10, firstOutputMs: 2,
  usage: {inputTokens: 20, outputTokens: 5}
});

type BatchInput = { position: number; text: string; source: { conversationId: string; messageId: string }; taskIdIfNew: string };
const readBatch = (turn: { objective: string; message: string }): BatchInput[] | undefined =>
  turn.objective.startsWith("Process this numbered batch") ? JSON.parse(turn.message) as BatchInput[] : undefined;
const ignoreBatch = (batch: BatchInput[]) => ({
  action: "batch", decisions: batch.map(({ position }) => ({ position, decision: { action: "ignore" } }))
});

test("Router guidance judges audience and current task scope before dispatch", async t => {
  let guidance = "";
  const f = await fixture(t, async (options, turn) => {
    if (options.role !== "router") return result("fixture", "", { action: "ignore" });
    guidance = options.guidance ?? "";
    const batch = readBatch(turn);
    return result("router", "", batch ? ignoreBatch(batch) : { action: "ignore" });
  });
  f.channels.receive(message("audience-guidance", "A comment from another participant"));
  await f.app.poll();
  assert.match(guidance, /first decide whether the message is addressed to this Bot/i);
  assert.match(guidance, /Task relevance alone also does not mean the Bot should continue following it/i);
  assert.match(guidance, /current conversation, Bot setting, authorization, task record and latest factual evidence/i);
  assert.match(guidance, /New factual evidence about an existing task must be handed to the original Lead/i);
  assert.match(guidance, /absence of an external message suppress an internal task update/i);
  assert.match(guidance, /Do not enumerate fixed cases/i);
  assert.match(guidance, /current message's sender, recipient and body/i);
  assert.match(guidance, /quoted or replied-to content.*supporting evidence/i);
  assert.match(guidance, /identify the concrete person or agent expected to handle this message/i);
  assert.match(guidance, /candidate task.*recorded overall and scoped owners/i);
  assert.match(guidance, /A task match identifies a possible subject, never the person who should answer/i);
  assert.match(guidance, /Candidate tasks are clues, not a closed list/i);
  assert.match(guidance,/Before choosing action lead/);
  assert.doesNotMatch(guidance,/select work with taskId/);
  assert.match(guidance, /Do not conclude that no task matches merely because the program.s candidates are empty or incomplete/i);
  assert.match(guidance, /current handler is another participant.*do not reply, dispatch or paraphrase/i);
  assert.match(guidance, /recent channel conversation/i);
  assert.match(guidance, /participant answering another participant/i);
  assert.match(guidance, /combine consecutive messages from one channel/i);
  assert.match(guidance, /at most one outward reply for consecutive messages/i);
  assert.match(guidance, /Assess whether the current input is sufficient and internally consistent/i);
  assert.match(guidance, /If the available context safely fills a gap, decide without asking/i);
  assert.match(guidance, /ask one focused clarification that names the missing point and why it matters/i);
  assert.match(guidance, /use the verified fact internally and do not expose the checking process unless the requester asks/i);
  assert.match(guidance, /If a material conflict remains unresolved, name the concrete discrepancy/i);
});

test("Router receives channel-account and conversation facts for a message addressed to another person", async t => {
  let captured: import("../src/turn.ts").Turn | undefined;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "router") {
      captured = turn;
      return result("router", "", { action: "ignore" });
    }
    return result("work", "", { action: "ignore" });
  });
  f.channels.receive({
    ...message("other-person", "翠丝，阿拓是谁？你都知道他的哪些信息？"),
    senderId: "sunpeng",
    senderName: "孙鹏",
    privateConversation: true,
    fromChannelAccount: true,
    verifiedInbound: true
  });
  await f.app.poll();
  const evidence = captured?.evidence?.join("\n") ?? "";
  assert.match(evidence, /Current message routing evidence/);
  assert.match(evidence, /"senderName":"孙鹏"/);
  assert.match(evidence, /"privateConversation":true/);
  assert.match(evidence, /"fromChannelAccount":true/);
  assert.match(evidence, /"own":false/);
  assert.match(evidence, /"verifiedInbound":true/);
  assert.match(evidence, /current handler and audience from the current sender/);
});

const message = (messageId: string, text: string, replyTo?: string): InboundMessage => ({
  channel: "fixture", conversationId: "test-room", messageId, text, replyTo,
  occurredAt: Date.now(), senderId: "operator", revision: "1", kind: "message"
});

async function fixture(t: import("node:test").TestContext, run: ApplicationOptions["run"], readMessage?: ChannelAdapter["readMessage"],
  onSend?: (intent: SendIntent, ledger: TaskLedger) => void, recall?: ChannelAdapter["recall"],
  replyReview?: NonNullable<ApplicationOptions["run"]>, privateRecipient?: ChannelAdapter["privateRecipient"], web = false, appOptions:Partial<ApplicationOptions> = {}, ding: boolean | DingTalkChannel = false) {
  const path = await mkdtemp(join(tmpdir(), "cc-app-"));
  const store = new ChannelStore(join(path, "channels.sqlite"));
  const ledger = new TaskLedger(join(path, "tasks.sqlite"));
  const sent: SendIntent[] = [];
  const adapter: ChannelAdapter = {
    id: "fixture",
    readMessage, recall, privateRecipient,
    async send(intent) {
      onSend?.(intent, ledger);
      sent.push(intent);
      if (intent.text === "Verified result" || intent.text.startsWith("Fixture blocked:")) return {
        id: intent.id, channel: intent.channel, conversationId: intent.conversationId,
        state: "pending", providerId: "provider-pending"
      };
      return {
        id: intent.id, channel: intent.channel, conversationId: intent.conversationId,
        state: "sent", messageId: "sent-" + sent.length
      };
    },
    async status(receipt) {
      return { ...receipt, state: "sent", messageId: "confirmed-final" };
    }
  };
  const channels = new ChannelGateway({ store, adapters: [adapter, ...(web ? [{...adapter,id:"web"}] : []), ...(ding ? [ding === true ? {...adapter,id:"dingtalk"} : ding] : [])] });
  const app = new CCApplication({ workspace: path, dataDir: path, ledger, channels, run: withReplyReview(run, replyReview), ...appOptions });
  t.after(async () => {
    store.close();
    ledger.close();
    await rm(path, { recursive: true, force: true });
  });
  return { app, channels, ledger, sent };
}

for (const scenario of ["private", "unreachable", "expired"] as const) {
  test("Bot operation assistance uses the configured fallback: " + scenario, { timeout: 3000 }, async t => {
    const code = "TEST-ONLY";
    const start = "Use my account and send the official user confirmation.";
    const privateRoute: ChannelAdapter["privateRecipient"] = actor =>
      scenario !== "unreachable" && actor === "operator"
        ? {channel:"fixture",conversationId:"operator-dm",recipientId:actor} : undefined;
    const f = await fixture(t, async (options, turn) => {
    if ((options.role === "review" || options.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"No valid private authorization route or live challenge remains."});
      if (options.role === "router" && turn.message === start) return result("router","",{
        action:"work",title:"Verify authorized access",instruction:start
      });
      if ((options.role === "review" || options.role === "goal-review")) return result("review","",{accepted:true,reason:"The operation still needs confirmation.",finalApproved:false});
      if (options.role !== "work") return result("router","",{action:"ignore"});
      if (!turn.objective.includes("interim verdict")) return result("lead", "Official client issued a user-facing confirmation.");
      if (scenario === "expired") return result("lead","",{action:"close",instruction:"This confirmation expired before it could be requested."});
      return result("lead","",{
        action:"assist",assistance:{
          // Bot operation: Lead uses the configured fallback rather than assigning an unrelated person.
          text:"Go to https://example.test/authorize and enter " + code + ".",
          nextStep:"Verify the provider result.",expectedReply:"Whether you approved on the official page.",
          checkAt:new Date(Date.now()+(scenario === "expired" ? -60000 : 300000)).toISOString()
        }
      });
    },undefined,undefined,undefined,undefined,privateRoute);
    if (scenario !== "unreachable") f.app.setAssistanceFallbackChannel("fixture","operator-dm",true);
    f.channels.receive(message("owner-request",start));
    await f.app.poll();
    await f.app.waitForWork();
    const task = f.ledger.tasks()[0]!;
    assert.ok(!f.sent.some(m => m.conversationId !== "operator-dm" && m.text.includes(code)));
    if (scenario === "private") {
      assert.equal(f.sent.filter(m => m.text.includes(code)).length,1);
      assert.equal(task.followUp?.plan.kind,"person");
      assert.notEqual(task.phase,"delivered");
    } else {
      assert.equal(f.sent.filter(m => m.text.includes(code)).length,0);
      assert.equal(task.followUp,undefined);
      assert.equal(task.phase,scenario === "expired" ? "closed" : "running");
    }
  });
}

for (const presentation of ["private-message", "originating-client"] as const) {
for (const confirmationResult of ["verified", "verified-no-checkpoint", "unbound-review-receipt", "not-verified", "verification-rejected", "deadline", "deadline-rejected"] as const) test("official user challenge survives the Lead/Review handoff: " + presentation + ", confirmed=" + confirmationResult, { timeout: 5000 }, async t => {
  const start = "Start and verify official login using my account.";
  const authorization = {
    verificationUrl:"https://example.test/confirm/?client=cli#approve",userCode:"FIXTURE-A9",
    expiresAt:new Date(Date.now()+600000).toISOString(),presentation
  };
  let dispositionTurns=0, verifyCalls=0, taskId="", authorizationReplyReviews=0, roundStatusReviews=0;
  const confirmation="I approved on the provider page";
  const blockerReply="The provider still reports no authenticated client session. No new login was started.";
  const receiptGapReply="The provider result has no matching verification receipt. I did not restart login.";
  const verified = confirmationResult === "verified" || confirmationResult === "verified-no-checkpoint";
  const receiptId="toolu_official_user_info";
  const staleApproach="Do not relay any user code; ask them to use the server terminal.";

  const f=await fixture(t,async (options,turn,observe)=>{
    if ((options.role === "review" || options.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"The challenge ended without usable account evidence; no further action remains in this attempt."});
    if(options.role==="router") return result("router","",turn.message===start ? {
      action:"work",title:"Verify official login",instruction:staleApproach,operationGoal:"verified"
    } : {action:"work",taskId,instruction:"Check the existing authenticated client; do not initiate login.",operationGoal:"verified"});
    if(turn.message.includes('"kind":"follow-up"') && turn.message.includes('"kind":"person"')) {
      assert.equal(turn.objective,"Continue the original task.");
      assert.equal(verifyCalls,0);
      return result("lead","",{action:"close",blockedSummary:{blocker:"这轮确认的等待时间到了，我还没验到登录成功。",ask:""}});
    }
    if((options.role === "review" || options.role === "goal-review")) {
      if(verifyCalls) {
        const repair = confirmationResult === "verified-no-checkpoint" || confirmationResult === "unbound-review-receipt";
        if (repair) {
          assert.ok(turn.evidence?.some(e=>e.includes("No current operation checkpoint is recorded.")));
          assert.ok(turn.evidence?.some(e=>e.includes("The original verification found an authenticated client.")));
        }
        return result("review","",{accepted:true,reason:verified ? "Authenticated provider check passed." : "Assess the current provider check only.",finalApproved:verified,
          ...(repair && {verifiedOperation:{receiptId:verified?"verified-client":"old-client",nextStep:"Authenticated read succeeded."}})});
      }
      assert.equal(options.reviewScope,"outward");
      assert.ok(options.agents?.["code-reviewer"],"the authorization reviewer retains the configured specialist capabilities");
      assert.equal(turn.attachments,undefined);
      assert.ok(turn.evidence?.some(e=>e.includes("Provider") || e.includes("provider")));
      assert.ok(!turn.evidence?.some(e=>e.includes(authorization.userCode)));
      assert.ok(turn.evidence?.some(e=>e.includes('"source":"native-tool-output"') && e.includes('"sameProcessOutput":true')));
      return result("review","",{accepted:true,reason:"Issued a user challenge; login not yet verified.",finalApproved:false,authorizationHandoffApproved:true});
    }
    if(turn.objective.includes("interim verdict")) { dispositionTurns++; return result("verification-lead","",{action:"close",text:confirmationResult==="unbound-review-receipt"?receiptGapReply:blockerReply}); }
    if(turn.message===confirmation) {
      ++verifyCalls;
      assert.equal(options.resume,"lead","take context from the exact session that started this attempt");
      assert.equal(options.forkSession,true,"verification runs in a fork, not the SDK process owning the original command");
      assert.equal(turn.operationAttempt?.request,"confirmation");
      if(confirmationResult==="not-verified" || confirmationResult==="verification-rejected") return result("verification-lead","The provider has not produced an authenticated client session.\n<reply-route>operator-dm</reply-route>");
      observe?.({type:"assistant",message:{content:[{type:"tool_use",id:"verified-client",name:"Bash"}]}} as SDKMessage);
      observe?.({type:"user",message:{content:[{type:"tool_result",tool_use_id:"verified-client",content:"The account's authenticated read succeeded."}]}} as SDKMessage);
      if(confirmationResult==="verified-no-checkpoint" || confirmationResult==="unbound-review-receipt")
        return result("verification-lead","The original verification found an authenticated client.\n<reply-route>operator-dm</reply-route>");
      return result("verification-lead","Login verified.\n<reply-route>operator-dm</reply-route>\n<operation-checkpoint>"+JSON.stringify({
        stage:"verified",nextOwner:"none",nextStep:"Authenticated provider check passed.",receiptId:"verified-client"
      })+"</operation-checkpoint>");
    }
    assert.equal(turn.message,start);
    assert.ok(!turn.objective.includes(staleApproach));
    assert.ok(!("assignmentHint" in turn));
    observe?.({type:"assistant",message:{content:[{type:"tool_use",id:receiptId,name:"Bash"}]}} as SDKMessage);
    observe?.({type:"user",message:{content:[{type:"tool_result",tool_use_id:receiptId,
      content:"Open "+authorization.verificationUrl+" confirmation code "+authorization.userCode}]}} as SDKMessage);
    return result("lead","Official challenge received.\n<operation-checkpoint>"+JSON.stringify({
      stage:"started",nextOwner:"requester",nextStep:"Confirm on the official page.",receiptId,authorization
    })+"</operation-checkpoint>");
  },undefined,undefined,undefined,async(_options,turn)=>{
    if(turn.message.includes(authorization.userCode)) authorizationReplyReviews++;
    if(turn.currentFacts?.includes("Reply purpose: round-status") && !confirmationResult.startsWith("deadline")) {
      assert.match(turn.objective,/not that the requested operation succeeded/);
      if (++roundStatusReviews === 1 && confirmationResult==="verification-rejected")
        return result("reply-review","",{accepted:false,text:"",reason:"Revise the recorded outcome."});
    }
    if (confirmationResult.startsWith("deadline") && turn.message.includes("等待时间到了")) {
      assert.ok(turn.currentFacts?.some(f=>f.includes("response to the recorded follow-up deadline")));
      if (confirmationResult==="deadline-rejected") return result("reply-review","",{accepted:false,text:"",reason:"The draft needs correction."});
    }
    return result("reply-review","",{accepted:true,text:turn.message,reason:"Approved exact handoff"});
  },actor=>actor==="operator"?{channel:"fixture",conversationId:"operator-dm",recipientId:actor}:undefined);
  f.app.setAssistanceFallbackChannel("fixture","operator-dm",true);
  f.channels.receive(message("explicit-login",start));
  await f.app.poll(); await f.app.waitForWork();
  const task=f.ledger.tasks()[0]!;
  const drafts=f.sent.filter(x=>x.text.includes(authorization.verificationUrl));
  assert.equal(drafts.length,1);
  assert.equal(drafts[0]!.conversationId,"operator-dm");
  assert.ok(drafts[0]!.text.includes(authorization.userCode));
  if(presentation==="originating-client") assert.match(drafts[0]!.text,/核对同一个码/u);
  assert.equal(dispositionTurns,0);
  assert.equal(authorizationReplyReviews,0,"the independent native result review already approved the exact private authorization handoff");
  assert.equal(task.followUp?.plan.kind,"person");
  assert.equal(task.followUp?.plan.checkAt,authorization.expiresAt);
  const {api}=createWebAPI({app:f.app,channels:f.channels,ledger:f.ledger,history:{leadExecutionMilliseconds:()=>null},dataDir:".",workspace:".",knowledge:{skillsDir:"."},adapters:[],options:{}} as unknown as Parameters<typeof createWebAPI>[0]);
  const detail=(await api({path:"/tasks/"+task.id,query:new URLSearchParams(),method:"GET",base:"http://127.0.0.1",sessionId:"test",body:async()=>({})}))?.value as Record<string,unknown>;
  assert.equal(detail.pendingFollowUp,true);
  assert.ok(!JSON.stringify(detail).includes(authorization.userCode) && !JSON.stringify(detail).includes(authorization.verificationUrl));
  assert.equal(task.review?.finalApproved,false);
  assert.equal(task.delivery,undefined);
  if (confirmationResult.startsWith("deadline")) {
    const due=new Date(Date.parse(authorization.expiresAt)+1_000).toISOString();
    await f.app.patrol(due);await f.app.waitForWork();
    const after=f.ledger.task(task.id)!;
    assert.equal(after.followUp,undefined,"the expired wait does not survive review outcome");
    assert.equal(verifyCalls,0);
    assert.equal(f.sent.filter(x=>x.text.includes(authorization.userCode)).length,1);
    assert.equal(after.phase,"closed");
    assert.equal(f.sent.filter(x=>x.conversationId==="operator-dm").length,2,"expiry status is sent without a content review");
    return;
  }
  taskId=task.id;
  const challengeReceipt="sent-"+(f.sent.indexOf(drafts[0]!)+1);
  f.channels.receive({...message("owner-approved",confirmation,challengeReceipt),conversationId:"operator-dm"});
  await f.app.poll(); await f.app.waitForWork();
  assert.equal(f.ledger.tasks().length,1);
  assert.equal(verifyCalls,1);
  if(confirmationResult==="not-verified" || confirmationResult==="verification-rejected") {
    assert.equal(f.ledger.task(task.id)?.followUp,undefined);
    assert.equal(f.ledger.task(task.id)?.phase,"closed");
    assert.equal(f.sent.filter(x=>x.conversationId==="operator-dm" && !x.text.includes(authorization.userCode)).length,1,"notify the requester immediately instead of waiting for the same authorization again");
    await f.app.patrol(new Date(Date.parse(authorization.expiresAt)+1_000).toISOString());
    await f.app.waitForWork();
    assert.equal(verifyCalls,1,"an unsuccessful explicit confirmation does not start another verification or login at expiry");
    assert.equal(f.ledger.task(task.id)?.phase,"closed");
    assert.ok(f.sent.some(x=>x.text===blockerReply));
  } else if (confirmationResult==="unbound-review-receipt") {
    assert.equal(f.ledger.task(task.id)?.phase,"closed");
    assert.ok(f.sent.some(x=>x.text===receiptGapReply));
    assert.ok(!f.sent.some(x=>x.text==="The original verification found an authenticated client."));
  } else {
    assert.equal(f.ledger.task(task.id)?.phase,"delivered");
    if(confirmationResult==="verified-no-checkpoint") assert.ok(f.sent.some(x=>x.text==="The original verification found an authenticated client." && x.conversationId==="operator-dm"));
  }
  assert.equal(f.sent.filter(x=>x.text.includes(authorization.userCode)).length,1);
});
}

for (const [privateAvailable, ownerVerified] of [[false,true],[true,false],[true,true]]) test("a Web task continued from DingTalk sends one challenge on the verified route, without cross-channel status: "+privateAvailable+"/"+ownerVerified, async t => {
  const verifiedPrivate=privateAvailable&&ownerVerified;
  const taskId="cross-channel-login", start="Use official sign-in for the existing task";
  const auth={verificationUrl:"https://example.test/confirm/?client=cli",userCode:"FIXTURE-A1",expiresAt:new Date(Date.now()+600000).toISOString(),presentation:"originating-client"};
  const f=await fixture(t,async (o,turn,observe)=>{
    if(o.role==="router")return result("router","",turn.message===start?{action:"work",taskId,instruction:start,operationGoal:"verified"}:{action:"ignore"});
    if((o.role === "review" || o.role === "goal-review"))return result("review","",{accepted:true,finalApproved:false,reason:"Official client waiting for user",authorizationHandoffApproved: o.reviewScope === "outward"});
    assert.equal(o.resume,"existing-lead");
    assert.match(o.guidance??"",/Decide what to communicate/);
    assert.ok(turn.currentFacts?.some(x=>x.includes("Conversation facts")&&x.includes("ding-current")));
    observe?.({type:"assistant",message:{content:[{type:"tool_use",id:"login",name:"Bash"}]}} as SDKMessage);
    observe?.({type:"user",message:{content:[{type:"tool_result",tool_use_id:"login",content:"Open "+auth.verificationUrl+" confirmation code "+auth.userCode}]}} as SDKMessage);
    return result("existing-lead","Official challenge received.\n<reply-route>ding-current</reply-route>\n<operation-checkpoint>"+JSON.stringify({stage:"started",nextOwner:"requester",nextStep:"Confirm in the official client.",receiptId:"login",authorization:auth})+"</operation-checkpoint>");
  },undefined,undefined,undefined,async(_options,turn)=>{
    assert.doesNotMatch(turn.currentFacts?.join(" ")??"", /Confirmed channel delivery receipt/);
    return result("review","",{accepted:true,text:turn.message,reason:"Recorded facts support the reply"});
  }, actor=>actor==="console-operator"?{channel:"web",conversationId:"primary",recipientId:actor}
    : actor==="ding-self"&&privateAvailable?{channel:"dingtalk",conversationId:"ding-current",recipientId:actor}:undefined,true,
    {env:{CC_DINGTALK_SELF_ID:"ding-self"}},true);
  f.app.setAssistanceFallbackChannel(verifiedPrivate?"dingtalk":"web",verifiedPrivate?"ding-current":"primary",true);
  const origin={...message("web-original","Use my account"),channel:"web",conversationId:"primary",senderId:"console-operator"};
  f.channels.receive(origin);
  await f.app.poll();
  f.ledger.createTask({id:taskId,title:"Official sign-in",source:{channel:"web",conversationId:"primary",messageId:"web-original"}});
  f.ledger.record(taskId,{kind:"link-session",role:"work",sessionId:"existing-lead"});
  f.channels.receive({...message("ding-request",start),channel:"dingtalk",conversationId:"ding-current",senderId:"ding-self",...(ownerVerified&&{fromChannelAccount:true,verifiedInbound:true})});
  await f.app.poll();await f.app.waitForWork();
  assert.equal(f.ledger.tasks().length,1);
  assert.equal(f.ledger.task(taskId)?.followUp?.plan.kind,"person");
  const current=f.sent.filter(x=>x.conversationId==="ding-current");
  assert.equal(f.sent.length,1);
  assert.equal(current.length,verifiedPrivate?1:0);
  if(verifiedPrivate) assert.equal(current[0]?.replyTo,"ding-request");
  assert.deepEqual(f.sent.filter(x=>x.text.includes(auth.userCode)).map(x=>x.conversationId),[verifiedPrivate?"ding-current":"primary"]);
  assert.ok(!f.ledger.task(taskId)?.work?.result.includes("reply-route"));
});

test("a short input on an explicitly selected operation reaches its original Lead, not Router", async t=>{
  let routerCalls=0;
  let workCalls=0;
  const f=await fixture(t,async(options,turn,observe)=>{
    if ((options.role === "review" || options.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"No approved confirmation route is available and the blocked attempt may end."});
    if(options.role==="router"){routerCalls++;return result("router","",{action:"reply",text:"I did not start it."});}
    if((options.role === "review" || options.role === "goal-review"))return result("review","",{accepted:false,reason:"This draft contains no new evidence.",finalApproved:false});
    assert.equal(turn.message,"登录 Example");
    assert.equal(options.resume,"original-lead");
    workCalls++;
    observe?.({type:"assistant",message:{content:[{type:"tool_use",id:"read-docs",name:"Read"}]}} as SDKMessage);
    observe?.({type:"user",message:{content:[{type:"tool_result",tool_use_id:"read-docs",content:"Same documentation; nothing launched."}]}} as SDKMessage);
    return result("original-lead",'Missing the official confirmation route.\n<operation-checkpoint>{"stage":"not-started","nextOwner":"lead","nextStep":"Identify an approved confirmation route."}</operation-checkpoint>');
  },undefined,undefined,undefined,undefined,undefined,true);
  const origin=message("operation-original","Use my own account.");
  f.ledger.createTask({id:"selected-operation",title:"Verify Example CLI",source:{channel:origin.channel,conversationId:origin.conversationId,messageId:origin.messageId}});
  f.ledger.record("selected-operation",{kind:"operation-goal",goal:"verified"});
  f.ledger.record("selected-operation",{kind:"link-session",role:"work",sessionId:"original-lead"});
  f.channels.receive({...message("short-operation","登录 Example"),channel:"web",conversationId:"primary",senderId:"console-operator",
    operatorTaskInput:{taskId:"selected-operation",sessionId:"original-lead"}});
  await f.app.poll();await f.app.waitForWork();
  assert.equal(routerCalls,0);
  assert.equal(workCalls,2);
  assert.equal(f.ledger.tasks().length,1);
  assert.equal(f.ledger.task("selected-operation")?.phase,"closed");
  assert.equal(f.ledger.task("selected-operation")?.closure?.reason,"Identify an approved confirmation route.");
  assert.equal(f.sent.filter(msg => msg.text.includes("Identify an approved confirmation route.")).length,1);
  assert.equal(f.sent.find(msg => msg.text.includes("Identify an approved confirmation route."))?.channel,"web");
});

test("channel → Router → Work → review → original Work → confirmed delivery", async t => {
  const workResume: (string | undefined)[] = [];
  let reviews = 0;
  const reviewResume: Array<string | undefined> = [];
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "router") {
      if (turn.objective.includes("passed temporary review")) return result("router", "", {action:"reply",text:"Verified result"});
      if (turn.message === "Check the fixture") return result("router", "", {
        action:"work",title:"Fixture check",instruction:"Check the fixture",text:"On it",expectedAt:"2027-01-01T12:00:00Z"
      });
      if (turn.evidence?.includes("Control found the original result.")) return result("router", "", {
        action:"reply",text:"The fixture was verified."
      });
      return result("router", "", {action:"control",instruction:"Check original result"});
    }
    if (options.role === "control") {
      assert.ok(turn.evidence?.some(line => line.includes("Fixture check")));
      return result("control", "Control found the original result.");
    }
    if (options.role === "work") {
      workResume.push(options.resume);
      if (options.resume) {
        assert.match(turn.objective, /Fix only the missing condition.*Verify the last condition/);
        assert.ok(turn.history?.some(line => line.includes("Prior Work report") && line.includes("Partial evidence")));
        assert.ok(!turn.currentFacts?.some(line => line.includes("Partial evidence")));
      }
      return result("work", options.resume ? "Verified result" : "Partial evidence");
    }
    reviewResume.push(options.resume);
    assert.ok(turn.evidence?.includes("Work result to verify: " + (reviews ? "Verified result" : "Partial evidence")));
    reviews++;
    return result("review-1", "", { accepted: reviews > 1, finalApproved: reviews > 1, reason: "Verify the last condition." });
  });

  f.channels.receive(message("original", "Check the fixture"));
  assert.equal(await f.app.poll(), 1);
  await f.app.waitForWork();
  const [task] = f.ledger.tasks();
  assert.deepEqual(workResume, [undefined, "work"]);
  assert.equal(reviews, 2);
  assert.deepEqual(reviewResume, [undefined, "review-1"]);
  assert.equal(task!.phase, "running");
  assert.equal(task!.expectedAt, "2027-01-01T12:00:00.000Z");
  assert.equal(f.sent[1]?.replyTo, "original");
  assert.equal(f.sent.length, 2);

  await f.app.reconcileDeliveries();
  assert.equal(f.ledger.task(task!.id)?.phase, "delivered");
  f.channels.receive(message("progress", "How is it going?", "confirmed-final"));
  assert.equal(await f.app.poll(), 1);
  await f.app.waitForControl();
  assert.equal(f.ledger.tasks().length, 1);
  assert.equal(f.sent.at(-1)?.text, "The fixture was verified.");
  assert.equal(f.sent.at(-1)?.replyTo, "progress");
});

test("model quota pauses Router but does not lose intake", async t => {
  let calls = 0;
  const f = await fixture(t, async (_options, turn) => {
    calls++;
    if (calls === 1) throw new RoleRunError("rate_limit", "quota");
    const batch = readBatch(turn);
    return result("router", "", batch ? ignoreBatch(batch) : { action: "ignore" });
  });
  f.channels.receive(message("quota", "First"));
  await assert.rejects(f.app.poll(), /rate_limit/);
  assert.equal(f.ledger.modelAvailability(), "quota");
  f.channels.receive(message("more", "Second"));
  assert.equal(await f.app.poll(), 0);
  assert.equal(calls, 1);
  f.ledger.setModelAvailability("available");
  assert.equal(await f.app.poll(), 2);
  assert.equal(calls, 2);
});

test("a quota pause releases every unprocessed message in an admitted batch", async t=>{
  let calls=0;
  const f=await fixture(t,async(_options,turn)=>{
    calls++;
    if(calls===1)throw new RoleRunError("rate_limit","quota");
    const batch=readBatch(turn);assert.ok(batch);return result("router","",ignoreBatch(batch));
  });
  f.channels.receive(message("quota-a","First"));f.channels.receive(message("quota-b","Second"));
  await assert.rejects(f.app.poll(),/rate_limit/);
  assert.equal(f.channels.store.pendingCount(),2);assert.equal(await f.app.poll(),0);
  f.ledger.setModelAvailability("available");assert.equal(await f.app.poll(),2);
  assert.equal(calls,2);assert.equal(f.channels.store.pendingCount(),0);
});

test("an early assistance quote reaches Router exactly once after its receipt is confirmed",async t=>{
  let routed=0;
  const f=await fixture(t,async(options)=>{assert.equal(options.role,"router");routed++;return result("router","",{action:"ignore"});});
  const source={channel:"fixture",conversationId:"test-room",messageId:"request"};
  f.ledger.createTask({id:"early-quote",source,title:"External evidence"});
  f.ledger.record("early-quote",{kind:"start",roundId:"early-round"});
  f.ledger.record("early-quote",{kind:"link-session",role:"lead",sessionId:"original"});
  const receipt={id:"early-round:assistance",taskId:"early-quote",source,recipientId:"alice",purpose:"assistance" as const,
    assistance:{channel:"fixture",conversationId:"test-room",nextStep:"Read the reply",checkAt:"2090-01-01T00:00:00Z"}};
  f.ledger.recordReceipt({...receipt,outcome:"unknown"});
  f.channels.receive({...message("early-answer","Signed evidence","provider-id"),senderId:"alice"});
  assert.equal(await f.app.poll(),0);assert.equal(await f.app.poll(),0);assert.equal(routed,0);assert.equal(f.channels.store.pendingCount(),1);
  f.ledger.recordReceipt({...receipt,outcome:"sent",messageId:"provider-id"});
  assert.equal(await f.app.poll(),1);assert.equal(await f.app.poll(),0);assert.equal(routed,1);assert.equal(f.channels.store.pendingCount(),0);
});

test("a queued assistance answer already used by a completed Lead is not dispatched again",async t=>{
  let routed=0;
  const f=await fixture(t,async(options)=>{assert.equal(options.role,"router");routed++;return result("router","",{action:"ignore"});});
  const source={channel:"fixture",conversationId:"test-room",messageId:"request"};
  const taskId="already-answered",round="early-round",deliveryId=round+":delivery";
  f.ledger.createTask({id:taskId,source,title:"External evidence"});
  f.ledger.record(taskId,{kind:"start",roundId:round});
  f.ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:"original"});
  const receipt={id:round+":assistance",taskId,source,recipientId:"alice",purpose:"assistance" as const,
    assistance:{channel:"fixture",conversationId:"test-room",nextStep:"Read the reply",checkAt:"2090-01-01T00:00:00Z"}};
  f.ledger.recordReceipt({...receipt,outcome:"unknown"});
  f.channels.receive({...message("early-answer","X=21","provider-id"),senderId:"alice"});
  assert.equal(await f.app.poll(),0);assert.equal(f.channels.store.pendingCount(),1);
  f.ledger.recordReceipt({...receipt,outcome:"sent",messageId:"provider-id"});
  f.ledger.record(taskId,{kind:"work-complete",id:round,sessionId:"original",result:"21 + 9 = 30"});
  f.ledger.record(taskId,{kind:"review",sessionId:"original",accepted:true,finalApproved:true,reason:"Verified"});
  f.ledger.recordReceipt({id:deliveryId,taskId,source,outcome:"sent",final:true,workEventId:round,messageId:"actual-final"},true);
  f.channels.store.reserve({id:deliveryId,channel:source.channel,conversationId:source.conversationId,state:"sent",messageId:"actual-final",originalReplyTo:"early-answer",sentText:"30"});
  f.ledger.record(taskId,{kind:"delivered",receiptId:deliveryId});
  assert.equal(await f.app.poll(),1);assert.equal(f.channels.store.pendingCount(),0);assert.equal(routed,0);
  const done=f.ledger.task(taskId)!;assert.equal(done.phase,"delivered");
  assert.equal(done.sources.filter(s=>s.messageId==="early-answer").length,1);
  assert.equal(f.ledger.events(taskId).filter(e=>e.kind==="start").length,1);
  f.channels.receive({...message("later-answer","Correction: X=22","provider-id"),senderId:"alice"});
  assert.equal(await f.app.poll(),1);assert.equal(routed,1,"a different message still goes to Router");
});


test("Control sees a bounded current Work observation, not a completion or a child transcript", async t => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const waiting = "One fixture check passed; the actual verification is still running.";
  let controlFacts: any;
  const f = await fixture(t, async (options, turn, observe) => {
    if (options.role === "lead") {
      observe?.({ type: "system", subtype: "init", session_id: "live-work" } as SDKMessage);
      observe?.({ type: "assistant", session_id: "live-work", parent_tool_use_id: null,
        message: { content: [{ type: "text", text: waiting + " ".repeat(820) + "TRUNCATED_END" }] } } as SDKMessage);
      observe?.({ type: "assistant", session_id: "live-work", parent_tool_use_id: "child",
        message: { content: [{ type: "text", text: "CHILD_ONLY_TRANSCRIPT" }] } } as SDKMessage);
      started.resolve();
      await release.promise;
      return result("live-work", "Synthetic final result");
    }
    if (options.role === "control") {
      controlFacts = JSON.parse(turn.evidence!.find(line => line.startsWith("{"))!);
      return result("control", "Current native Work is running; no completion receipt.");
    }
    if ((options.role === "review" || options.role === "goal-review")) return result("review", "", { accepted: true });
    if (turn.message === "Perform synthetic fixture check")
      return result("router", "", { action: "lead", title: "Synthetic fixture check" });
    if (turn.evidence?.includes("Current native Work is running; no completion receipt."))
      return result("router", "", { action: "reply", text: "The check is still running." });
    if (turn.objective.includes("passed temporary review"))
      return result("router", "", { action: "close" });
    return result("router", "", { action: "control" });
  });
  try {
    f.channels.receive(message("start-current", "Perform synthetic fixture check"));
    await f.app.poll();
    await Promise.race([started.promise,f.app.waitForWork().then(()=>assert.fail("Lead did not enter the observed execution"))]);
    f.channels.receive(message("ask-current", "What is the latest progress?", "start-current"));
    assert.equal(await f.app.poll(), 1);
    await f.app.waitForControl();
    assert.equal(f.sent.at(-1)?.replyTo, "ask-current");
    assert.equal(controlFacts.status, "running");
    assert.equal(controlFacts.recordedWork, undefined);
    assert.equal(controlFacts.nativeWorkObservation.sessionId, "live-work");
    assert.ok(controlFacts.nativeWorkObservation.excerpt.startsWith(waiting));
    assert.ok(controlFacts.nativeWorkObservation.excerpt.length <= 800);
    assert.doesNotMatch(JSON.stringify(controlFacts), /TRUNCATED_END|CHILD_ONLY_TRANSCRIPT/);
  } finally {
    release.resolve();
    await f.app.waitForWork();
  }
});


test("review sees the original request and current requirement updates, not other task messages", async t => {
  const firstWork = Promise.withResolvers<void>(), finishWork = Promise.withResolvers<void>();
  const reviewInputs: { message: string; evidence?: readonly string[] }[] = [];
  let first = true, taskId = "";
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "router") {
      if (turn.objective.includes("passed temporary review")) return result("router", "", { action:"ignore" });
      if (turn.message === "What is the status?") return result("router", "", { action:"reply", taskId, text:"Still running" });
      return result("router", "", { action:"work", taskId: taskId || undefined,
        title:"Fixture check", instruction:"Verify the candidate procedure" });
    }
    if (options.role === "work") {
      if (first) { first = false; firstWork.resolve(); await finishWork.promise; }
      return result("work", "Evidence is in result.csv");
    }
    reviewInputs.push(turn);
    return result("review-" + reviewInputs.length, "", { accepted:true, reason:"Verified" });
  });
  try {
    f.channels.receive(message("original","Accept only when the fixture has a result CSV."));
    assert.equal(await f.app.poll(), 1);
    await firstWork.promise;
    taskId = f.ledger.tasks()[0]!.id;
    f.channels.receive(message("amended","Check ten rows.","original"));
    assert.equal(await f.app.poll(), 1);
    f.channels.receive(message("withdrawn","Check this withdrawn requirement.","original"));
    assert.equal(await f.app.poll(), 1);
    f.channels.receive(message("status","What is the status?","original"));
    assert.equal(await f.app.poll(), 1);
    f.channels.receive({ ...message("amended","Check eleven rows.","original"), revision:"2" });
    f.channels.receive({ ...message("withdrawn","","original"), revision:"2", kind:"recall" });
  } finally {
    finishWork.resolve();
    await f.app.waitForWork();
  }
  const review = reviewInputs[0]!;
  assert.equal(review.message, "Accept only when the fixture has a result CSV.");
  assert.match(review.evidence?.join("\n") ?? "", /Check eleven rows\./);
  assert.doesNotMatch(review.evidence?.join("\n") ?? "", /Check ten rows\.|withdrawn requirement|What is the status/);
  assert.ok(!review.evidence?.some(e=>e.includes("Assigned Work instruction:")));
  assert.ok(review.evidence?.includes("Work result to verify: Evidence is in result.csv"));
});

test("quota stops queued review and patrol, then resumes results and stored messages once", async t => {
  const releaseWork = Promise.withResolvers<void>();
  const failingRouter = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<void>();
  const finishedReview = Promise.withResolvers<void>();
  const releaseReview = Promise.withResolvers<void>();
  const received: string[] = [];
  let workCalls = 0, reviewCalls = 0, deliveries = 0, patrols = 0;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "work") {
      workCalls++;
      await releaseWork.promise;
      return result("provider-work", "Work evidence");
    }
    if ((options.role === "review" || options.role === "goal-review")) {
      reviewCalls++;
      finishedReview.resolve();
      await releaseReview.promise;
      return result("provider-review", "", { accepted: true, finalApproved: true, reason: "Evidence verified" });
    }
    if (turn.objective.includes("passed temporary review")) {
      deliveries++;
      return result("router", "", { action: "reply", text: "Delivered after recovery" });
    }
    if (turn.message.includes('"kind":"schedule"')) {
      patrols++;
      return result("router", "", { action: "ignore" });
    }
    if (turn.message === "Initial assignment")
      return result("router", "", { action: "work", title: "Original task" });
    if (turn.message === "Before outage" && !received.includes(turn.message)) {
      received.push(turn.message);
      failingRouter.resolve();
      await fail.promise;
      throw new RoleRunError("rate_limit", "quota");
    }
    const batch = readBatch(turn);
    if (batch) {
      received.push(...batch.map(entry => entry.text));
      return result("router", "", ignoreBatch(batch));
    }
    received.push(turn.message);
    return result("router", "", { action: "ignore" });
  });
  f.channels.receive(message("assignment", "Initial assignment"));
  assert.equal(await f.app.poll(), 1);
  f.channels.receive(message("before", "Before outage"));
  const failedTurn = assert.rejects(f.app.poll(), /rate_limit/);
  await failingRouter.promise;
  releaseWork.resolve();
  await finishedReview.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  const plan = f.ledger.saveSchedule({ id: "due-plan", instruction: "Check the plan", checkAt: "2026-01-01T00:00:00Z" });
  const queuedPatrol = f.app.patrol().catch(error => error);
  fail.resolve();
  await failedTurn;
  releaseReview.resolve();
  await Promise.all([queuedPatrol, f.app.waitForWork()]);
  assert.equal(f.ledger.modelAvailability(), "quota");
  f.channels.receive(message("during", "During outage"));
  assert.equal(f.channels.store.pendingCount(), 2);
  assert.equal(await f.app.poll(), 0);
  assert.equal(await f.app.patrol(), undefined);
  assert.deepEqual([deliveries, patrols, f.sent.filter(send => !send.id.endsWith(":ack")).length], [0, 0, 0]);
  const [task] = f.ledger.tasks();
  assert.equal(task?.review?.sessionId, "provider-review");
  assert.equal(task?.delivery, undefined);
  assert.equal(f.ledger.schedules()[0]?.acknowledgedAt, undefined);

  f.ledger.setModelAvailability("available");
  assert.equal(await f.app.poll(), 2);
  await f.app.waitForWork();
  assert.equal((await f.app.patrol())?.id, "schedule:" + plan.revision);
  assert.deepEqual(received, ["Before outage", "Before outage", "During outage"]);
  assert.deepEqual([workCalls, reviewCalls, deliveries, patrols], [1, 1, 0, 1]);
  assert.equal(f.sent[0]?.replyTo, "assignment");
  assert.equal(f.ledger.task(task!.id)?.phase, "delivered");
  assert.equal(await f.app.poll(), 0);
  assert.equal(await f.app.patrol(), undefined);
});
for (const pending of [false,true]) test("quoted continuation sees true Router assistance attempts, pending="+pending, async t => {
  const resumed: (string | undefined)[] = [];
  let originalId = "";
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "work") {
      resumed.push(options.resume);
      if(options.resume==="helix-work") {
        const facts=turn.currentFacts?.join("\n")??"";
        if(pending) {
          assert.match(facts,/Recorded Router assistance delivery attempts/);
          assert.match(facts,/"channelState":"pending"/);
          assert.match(facts,/"confirmed":false/);
          assert.doesNotMatch(facts,/fixture-helper-private|fixture-room-private/);
        } else assert.match(facts,/no provider send attempt is recorded for this task/);
      }
      return result("helix-work", "PRIVATE_SOURCE_RESULT");
    }
    if ((options.role === "review" || options.role === "goal-review")) return result("review", "", { accepted: true, finalApproved: true });
    if (turn.objective.includes("passed temporary review"))
      return result("router", "", { action: "reply", text: "Helix round complete." });
    if (turn.message === "Start Helix integration")
      return result("router", "", { action: "work", title: "Dataset Helix acceptance" });
    const packet = turn.evidence!.filter(line => line.startsWith("{")).map(line => JSON.parse(line));
    const candidate = packet.find(row => row.id === originalId);
    assert.ok(candidate);
    if (turn.message === "Helix 进度？") {
      assert.ok(!JSON.stringify(packet).includes("PRIVATE_SOURCE_RESULT"));
      return result("router", "", { action: "reply", text: "The task exists." });
    }
    return result("router", "", { action: "work", taskId: originalId, instruction: "Verify the added scenario" });
  });
  const original = message("start-helix", "Start Helix integration");
  f.channels.receive(original);
  await f.app.poll(); await f.app.waitForWork();
  originalId = f.ledger.tasks()[0]!.id;
  assert.equal(f.ledger.task(originalId)?.phase, "delivered");
  const oldReply = "sent-1";
  f.channels.receive({ ...message("cross-status", "Helix 进度？"), conversationId: "other-room", senderId: "different" });
  await f.app.poll(); await f.app.waitForWork();
  assert.equal(f.ledger.task(originalId)?.phase, "delivered");
  assert.deepEqual(resumed, [undefined]);
  assert.equal(f.sent.at(-1)?.conversationId, "other-room");
  if(pending){
    const source={channel:original.channel,conversationId:original.conversationId,messageId:original.messageId};
    f.ledger.recordReceipt({id:"first-ask",taskId:originalId,source,purpose:"assistance",outcome:"unknown",
      assistance:{channel:"fixture",conversationId:"fixture-room-private",recipientName:"fixture-helper-private",nextStep:"Check reply",checkAt:"2090-01-01T00:00:00.000Z"}});
    f.channels.store.reserve({id:"first-ask",channel:"fixture",conversationId:"fixture-room-private",state:"pending",providerId:"accepted"});
  }
  f.channels.receive({ ...message("append-scenario", "Please check one more case", oldReply), senderId: "teammate" });
  await f.app.poll(); await f.app.waitForWork();
  assert.deepEqual(resumed, [undefined, "helix-work"]);
  assert.deepEqual(f.ledger.tasks().map(task => task.id), [originalId]);
});

test("review failure preserves the task and notifies the original Lead without delivery", async t => {
  const workRuns: (string | undefined)[] = [];
  const notices: string[] = [];
  let reviewRuns = 0;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "work" && !options.readOnlyProgress) {
      workRuns.push(options.resume);
      return result("original-work", "Committed Work result");
    }
    if ((options.role === "review" || options.role === "goal-review")) {
      reviewRuns++;
      throw new RoleRunError("peer-not-received");
    }
    if (turn.message.includes('"kind":"interruption"')) {
      assert.equal(options.role, "work");
      assert.equal(options.resume, "original-work");
      notices.push(turn.message);
      return result("original-work", "", { action: "ignore" });
    }
    if (turn.objective.includes("passed temporary review"))
      assert.fail("Unreviewed Work must never reach the delivery decision");
    return result("router", "", { action: "work", title: "Original task", text:"好，我来看看" });
  });
  f.channels.receive(message("review-source", "Make the change"));
  assert.equal(await f.app.poll(), 1);
  await f.app.waitForWork();

  const [task] = f.ledger.tasks();
  assert.equal(task?.sessions.work, "original-work");
  assert.equal(task?.work?.result, "Committed Work result");
  assert.equal(task?.phase, "running");
  assert.equal(task?.review, undefined);
  assert.equal(task?.delivery, undefined);
  assert.equal(task?.interruption?.reason, "disconnected");
  assert.match(task?.interruption?.detail ?? "", /Temporary review.*peer-not-received/);
  assert.ok(f.app.snapshot().events?.some(e => e.kind === "review.error" && (e.role === "review" || e.role === "goal-review")));
  assert.ok(!f.app.snapshot().events?.some(e => e.kind === "work.error"));
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0]?.id.endsWith(":ack"));

  const notice = await f.app.patrol();
  assert.equal(notice?.kind, "interruption");
  assert.equal(notice?.taskId, task?.id);
  assert.equal(notices.length, 1);
  assert.equal(await f.app.poll(), 0);
  assert.equal(f.ledger.nextDue(), undefined, "The same disconnected review is not polled again without progress");
  assert.deepEqual(f.ledger.task(task!.id)?.interruption, task?.interruption, "The unresolved review remains visible");
  assert.deepEqual(workRuns, [undefined]);
  assert.equal(reviewRuns, 2, "retry only the native handoff; never retry execution");
});

test("missing old Bot quote is read in its original room, used to find the continuation, and never enqueued", async t => {
  const oldQuote = "Flow classification and metrology basis";
  const reads: string[] = [];
  let captured: { history?: string[]; evidence?: string[] } | undefined;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "router") captured = turn;
    return result("router", "", { action: "ignore" });
  }, async ref => {
    reads.push(ref.messageId);
    const old = message(ref.messageId, oldQuote);
    return ref.messageId === "other-room" ? { ...old, conversationId: "private-other-room" } : old;
  });
  f.ledger.createTask({ id: "old-flow", title: oldQuote + " follow-up check", source: {
    channel: "web", conversationId: "primary", messageId: "previous-check"
  } });
  f.channels.receive(message("follow-old", "Continue the task", "old-original-not-in-inbox"));
  await f.app.poll();
  assert.deepEqual(reads, ["old-original-not-in-inbox"]);
  assert.match(captured?.history?.join(" ") ?? "", /evidence only.*Flow classification and metrology basis/);
  assert.match(captured?.evidence?.join(" ") ?? "", /old-flow/);
  assert.equal(f.channels.store.message("fixture", "test-room", "old-original-not-in-inbox", true), undefined);

  f.channels.receive(message("scope-check", "Continue the task", "other-room"));
  await f.app.poll();
  assert.doesNotMatch(captured?.history?.join(" ") ?? "", /Flow classification and metrology basis/);
  f.channels.receive({ ...message("explicit-other-room", "Continue the task", "not-requested"), replyToConversationId: "other" });
  await f.app.poll();
  assert.deepEqual(reads, ["old-original-not-in-inbox", "other-room"]);
  assert.equal(f.ledger.tasks().length, 1);
});

test("approved interim evidence can advance the same Work without waiting for another user command", async t=>{
  const seen: (string|undefined)[]=[];
  const f=await fixture(t,async(o,turn)=>{
    if ((o.role === "review" || o.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"Both requested evidence checks are verified."});
    if(o.role==="work" && o.readOnlyProgress) return result("work-auto","",{action:"work",instruction:"Now independently verify the remaining evidence"});
    if(o.role==="work"){seen.push(o.resume);return result("work-auto","result-"+seen.length);}
    if((o.role === "review" || o.role === "goal-review"))return result("review-auto-"+seen.length,"",{accepted:true,goalStatus:seen.length===1?"partial":"complete",finalApproved:seen.length===2,reason:"Verified evidence"});
    if(turn.objective.includes("passed temporary review")){
      assert.ok(turn.currentFacts?.some(fact=>fact.includes("result-"+seen.length)));
      return result("router-auto","",seen.length===1?{action:"work",instruction:"Now independently verify the remaining evidence"}:{action:"close",instruction:"Both authorized steps verified"});
    }
    return result("router-auto","",{action:"work",title:"Proactive continuation",instruction:"Collect first evidence"});
  });
  f.channels.receive(message("proactive-task","Do both evidence checks"));
  await f.app.poll();
  await f.app.waitForWork();
  assert.deepEqual(seen,[undefined,"work-auto"]);
  assert.equal(f.ledger.tasks().length,1);
  assert.equal(f.ledger.tasks()[0]?.phase,"delivered",JSON.stringify({task:f.ledger.tasks()[0],sent:f.sent}));
});

test("Router closes the requested import tasks instead of confirming a future check", async t => {
  const request = "导入导出那几项任务先放一放，之后确定了再说";
  const ids = ["fixture-basic-flow", "fixture-intermediate-flow"];
  const f = await fixture(t, async (options, turn) => {
    if ((options.role === "review" || options.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"The requester explicitly asked to stop these selected tasks."});
    assert.equal(options.role, "router");
    assert.equal(turn.message, request);
    for (const id of ids) assert.ok(turn.evidence?.some(line => line.includes(id)));
    return result("router", "", { action: "close", closeTaskIds: ids,
      text: "好，这两项先关闭，确定了再接着做。" });
  });
  const source = { channel: "fixture", conversationId: "test-room", messageId: "original" };
  for (const [id, title] of [[ids[0]!, "基础流导入导出"], [ids[1]!, "中间流导入导出"], ["unrelated", "其他任务"]]) {
    f.ledger.createTask({id, title, source});
    f.ledger.record(id, {kind:"follow-up",plan:{kind:"time",nextStep:"复查",assignee:"Bot",checkAt:"2030-01-01T06:00:00Z"}});
  }
  f.channels.receive(message("set-aside", request));
  assert.equal(await f.app.poll(), 1);
  for (const id of ids) {
    const task=f.ledger.task(id)!;
    assert.equal(task.phase, "closed");
    assert.equal(task.closure?.reason, request);
    assert.equal(task.followUp, undefined);
    assert.equal(f.app.snapshot().tasks.find(x=>x.id===id)?.waiting, undefined);
  }
  assert.equal(f.ledger.task("unrelated")?.followUp?.plan.kind, "time");
  assert.equal(f.ledger.nextDue("2030-01-01T06:00:01Z")?.taskId, "unrelated");
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]?.replyTo, "set-aside");
});

test("patrol sends one due message and applies the decision after Control reports back", async t => {
  const turns: string[] = [];
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "control") return result("control", "The original receipt is still missing.");
    turns.push(turn.message);
    if (!turn.evidence?.some(line=>line.startsWith("Control findings:"))) return result("router", "", {action:"control",instruction:"Check original receipt"});
    assert.equal(turn.objective,"Continue the original task.");
    assert.ok(turn.evidence?.includes("Control findings: The original receipt is still missing."));
    assert.ok(turn.evidence?.some(line=>line.startsWith("Due item: ")&&line.includes("due-fixture")));
    return result("router", "", {action:"follow_up",followUp:{kind:"time",checkAt:"2030-01-02T06:00:00Z",nextStep:"Verify receipt",assignee:"Bot"}});
  });
  const task=f.ledger.createTask({id:"due-fixture",title:"Check initial receipt"});
  f.ledger.record(task.id,{kind:"follow-up",id:"first-due",plan:{kind:"time",checkAt:"2030-01-01T06:00:00Z",nextStep:"Check",assignee:"Bot"}});
  const due=await f.app.patrol("2030-01-01T06:00:01Z");
  assert.equal(due?.id,"follow-up:first-due");
  assert.equal(turns.filter(msg=>msg.includes("follow-up:first-due")).length,1);
  assert.equal(f.ledger.task(task.id)?.followUp?.plan.checkAt,"2030-01-02T06:00:00.000Z");
  assert.equal(await f.app.patrol("2030-01-01T06:00:02Z"),undefined);
});

test("Router sends the screenshot acknowledgment before closing the selected tasks and never repeats a closure", async t => {
  const ids = ["fixture-ilcd", "fixture-unlock"];
  const line = "能看到了，我现在关闭这两个任务。";
  const observed: (string | undefined)[][] = [];
  const f = await fixture(t, async (o,turn) => (o.role === "review" || o.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal"
    ? result("ending-review","",{accepted:true,finalApproved:true,reason:"The requester explicitly asked to close the selected tasks."})
    : result("router", "", {action:"close",closeTaskIds:ids,beforeCloseText:line}),
    undefined, (intent, ledger) => {
      assert.equal(intent.text, line);
      observed.push(ids.map(id => ledger.task(id)?.phase));
    });
  const source = {channel:"fixture",conversationId:"test-room",messageId:"original"};
  for (const id of ids) {
    f.ledger.createTask({id,title:id,source});
    f.ledger.record(id,{kind:"follow-up",plan:{kind:"time",nextStep:"Check",assignee:"Bot",checkAt:"2030-01-01T06:00:00Z"}});
  }
  f.channels.receive(message("readable", "现在能看到截图了么"));
  assert.equal(await f.app.poll(), 1);
  assert.deepEqual(observed, [["queued","queued"]]);
  const closureIds = ids.map(id => {
    const t = f.ledger.task(id)!;
    assert.equal(t.phase,"closed");
    assert.equal(t.followUp,undefined);
    return t.closure?.eventId;
  });
  f.channels.receive(message("again", "现在能看到截图了么"));
  assert.equal(await f.app.poll(), 1);
  assert.equal(f.sent.length,1);
  assert.deepEqual(ids.map(id=>f.ledger.task(id)?.closure?.eventId),closureIds);
});

test("progress reports observed Work permission denials without repeating the denied action or treating them as approval requests", async t => {
  let workRuns = 0;
  let reviewRuns = 0;
  const permissionDenials = [{ tool: "Bash", count: 1 }];
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "work") {
      workRuns++;
      assert.match(options.guidance ?? "", /continue safe independent read-only checks/i);
      assert.match(options.guidance ?? "", /do not repeat a denied action/i);
      return { ...result("original-work", "One independent repository read succeeded. A UAT check is blocked."), permissionDenials };
    }
    if ((options.role === "review" || options.role === "goal-review")) {
      reviewRuns++;
      assert.ok(turn.evidence?.some(line => line.startsWith("Observed Work SDK permission denials (not approval requests): ")
        && line.includes(JSON.stringify(permissionDenials))));
      return result("review", "", { accepted: true, reason: "Partial evidence only; the underlying check is not complete." });
    }
    if (turn.objective.includes("passed temporary review")) {
      assert.ok(turn.currentFacts?.some(line => line.startsWith("Confirmed Work SDK permission denials (not approval requests): ")));
      return result("router", "", { action: "follow_up", followUp: {
        kind: "time", checkAt: "2027-01-01T12:00:00.000Z", assignee: "Bot", nextStep: "Check whether authorized evidence became available."
      } });
    }
    if (turn.message === "Start fixture inspection") return result("router", "", { action: "work", title: "Fixture inspection", text:"好，我来看看" });
    assert.match(options.guidance ?? "", /never ask the requester to look for an approval screen or record/i);
    assert.match(options.guidance ?? "", /past denial cannot prove present access/i);
    assert.match(options.guidance ?? "", /distinguish a missing link, a missing identity, a missing permission, and missing data/i);
    assert.match(options.guidance ?? "", /do not repeat prior findings or list downstream checks/i);
    assert.match(options.guidance ?? "", /distinct, harmless operation/i);
    assert.ok(turn.evidence?.some(line => line.startsWith("CC Bot Work runtime:") && line.includes("bypassPermissions")));
    const packet = turn.evidence?.filter(line => line.startsWith("{")).map(line => JSON.parse(line));
    assert.deepEqual(packet?.find(row => row.title === "Fixture inspection")?.runtimePermissionDenials, permissionDenials);
    return result("router", "", { action: "reply", text: "The repository read is complete. The UAT check is blocked; no approval is pending." });
  });
  f.channels.receive(message("start-inspect", "Start fixture inspection"));
  await f.app.poll();
  await f.app.waitForWork();
  const [task] = f.ledger.tasks();
  assert.deepEqual(task?.work?.permissionDenials, permissionDenials);
  assert.equal(task?.phase, "running");
  f.channels.receive(message("status-inspect", "Fixture inspection progress?", "start-inspect"));
  await f.app.poll();
  await f.app.waitForControl();
  await f.app.waitForWork();
  assert.equal(workRuns, 1);
  assert.equal(reviewRuns, 1);
  assert.equal(f.sent.length, 2);
  assert.ok(f.sent[0]?.id.endsWith(":ack"));
  assert.equal(f.sent[1]?.replyTo, "status-inspect");
  assert.equal(f.sent[1]?.text, "The repository read is complete. The UAT check is blocked; no approval is pending.");
  assert.equal(f.ledger.task(task!.id)?.delivery, undefined);
});

test("a rejected recall preserves delivery evidence without replacing or replaying the message", async t => {
  const failure = { code: 230009, reason: "已超过撤回时限" };
  let attempts = 0, turns = 0, evidence: string[] = [];
  const f = await fixture(t, async (_options, turn) => {
    turns++;
    if (turn.message === "Question") return result("router", "", { action: "reply", text: "Original" });
    if (turn.message === "Correct") return result("router", "", { action: "correct",
      correction: { receiptId: f.sent[0]!.id, replacement: "Replacement" } });
    evidence = [...(turn.evidence ?? [])];
    return result("router", "", { action: "ignore" });
  }, undefined, undefined, async receipt => {
    attempts++;
    return { ...receipt, recallFailure: failure };
  });
  f.channels.receive(message("q", "Question"));
  await f.app.poll();
  f.channels.receive(message("correct", "Correct", "sent-1"));
  await f.app.poll();
  const id = f.sent[0]!.id;
  assert.equal(f.channels.store.receipt(id)?.state, "sent");
  assert.ok(f.app.snapshot().events.some(e => e.kind === "channel.recall" && e.code === "230009" && e.state === "failed"));
  const sequence = f.channels.store.message("fixture", "test-room", "correct")!.sequence;
  // Simulate a restart after recording the provider response but before clearing the correction.
  f.channels.store.saveCorrection(sequence, { receiptId: id, replacement: "Replacement" });
  await f.app.reconcileCorrections();
  assert.equal(f.channels.store.correction(sequence), undefined);
  f.channels.receive(message("follow-up", "What happened?", "sent-1"));
  await f.app.poll();
  assert.ok(evidence.some(line => line.startsWith("Bot send in this conversation: ") && line.includes(JSON.stringify(failure))));
  assert.equal(attempts, 1);
  assert.equal(turns, 3);
  assert.deepEqual(f.sent.map(intent => intent.text), ["Original"]);
});

test("Router retracts its own quote and resends only after confirmed recall", async t => {
  const events: string[] = [];
  let target: string;
  const f = await fixture(t, async (_options, turn) => {
    if (turn.message === "Original question") return result("router", "", { action: "reply", text: "Incorrect" });
    if (turn.message === "Correct that") {
      const evidence = turn.evidence?.find(line => line.startsWith("Bot send in this conversation: "));
      assert.ok(evidence?.includes('"messageId":"sent-1"'));
      return result("router", "", { action: "correct", correction: { receiptId: target, replacement: "Corrected" } });
    }
    return result("router", "", { action: "correct", correction: { receiptId: target } });
  }, undefined, intent => events.push("send:" + intent.text), async receipt => {
    events.push("recall:" + receipt.messageId);
    return { ...receipt, state: "recalled" };
  });
  f.channels.receive(message("q", "Original question"));
  await f.app.poll();
  target = f.sent[0]!.id;
  f.channels.receive({ ...message("other-room", "Wrong room"), conversationId: "other" });
  await f.app.poll();
  assert.equal(f.channels.store.receipt(target)?.state, "sent");
  f.channels.receive(message("correct", "Correct that", "sent-1"));
  await f.app.poll();
  await f.app.reconcileCorrections();
  assert.deepEqual(events, ["send:Incorrect", "recall:sent-1", "send:Corrected"]);
  assert.equal(f.sent.at(-1)?.replyTo, "q");
  assert.equal(f.channels.store.receipt(target)?.state, "recalled");
});

test("a quoted permission retry checks current access without resuming a denied command", async t => {
  let workRuns = 0, controlRuns = 0;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "work") {
      workRuns++;
      return result("original-work", "Partial results; a historic shell operation is unverified.");
    }
    if ((options.role === "review" || options.role === "goal-review")) return result("review", "", { accepted: true, reason: "Partial evidence only." });
    if (turn.objective.includes("passed temporary review")) return result("router", "", { action: "follow_up", followUp: {
      kind: "time", checkAt: "2030-01-01T06:00:00Z", assignee: "Bot", nextStep: "Check independent evidence."
    } });
    if (options.role === "control") {
      controlRuns++;
      assert.ok(turn.evidence?.some(line => line.startsWith("Fresh host probe: read metadata")));
      assert.ok(turn.evidence?.some(line => line.includes("No shell command was run")));
      return result("access-control", "The configured workspace exists; no Shell approval was established.");
    }
    if (turn.message === "Start access fixture") return result("router", "", { action: "work", title: "Access fixture" });
    if (turn.evidence?.some(line => line.startsWith("Control lookup: "))) {
      assert.ok(turn.evidence.some(line => line.includes("Fresh host probe: read metadata")));
      return result("router", "", { action: "reply", text: "Workspace metadata is readable. Bash is not verified." });
    }
    assert.equal(turn.message, "\u518d\u8bd5\u8bd5");
    assert.match(options.guidance ?? "", /If execution or verification is needed, continue the original Lead/);
    assert.ok(turn.evidence?.some(line => line.startsWith("{") && JSON.parse(line).id === f.ledger.tasks()[0]!.id));
    return result("router", "", { action: "control", taskId: f.ledger.tasks()[0]!.id, runtimeAccess: true });
  });
  f.channels.receive(message("start", "Start access fixture"));
  await f.app.poll();
  await f.app.waitForWork();
  f.channels.receive({ ...message("first-bot", "Prior approval wording", "start"), own: true });
  f.channels.receive(message("requester-aside", "The environment changed", "first-bot"));
  f.channels.acknowledge(f.channels.nextBatch(5).map(row => row.sequence));
  f.channels.receive({ ...message("second-bot", "Shell operation did not run", "requester-aside"), own: true });
  f.channels.receive(message("retry", "\u518d\u8bd5\u8bd5", "second-bot"));
  await f.app.poll();
  await f.app.waitForControl();
  assert.equal(controlRuns, 1);
  assert.equal(workRuns, 1);
  assert.equal(f.sent.at(-1)?.replyTo, "retry");
  assert.match(f.sent.at(-1)?.text ?? "", /Workspace metadata is readable/);
});

test("Lead uses linked request history to report the concrete blocker once without re-reviewing reply text", async t => {
  const taskId = "contextual-patrol-blocker";
  const source = {channel:"fixture",conversationId:"test-room",messageId:"patrol-original"};
  const update = {...source,messageId:"patrol-update"};
  const draft = "The portal accepted your confirmation, but the client has no usable session.";
  let notices=0, replyReviews=0;
  const f=await fixture(t,async (options,turn)=>{
    if ((options.role === "review" || options.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"The recorded blocker is conclusive for this attempt."});
    assert.equal(options.role,"work");
    assert.equal(options.resume,"task-lead");
    assert.equal(turn.objective,"Continue the original task.");
    assert.doesNotMatch(options.guidance??"",/this is the original ledger breakpoint reminder/i);
    assert.match(turn.history?.join(" ")??"",/Verify the connection.*I approved it in the portal/);
    assert.ok(turn.evidence?.includes("Latest Work findings: The client reported no usable session."));
    assert.ok(turn.evidence?.includes("Observed interruption: The original client stopped."));
    notices++;
    return result("task-lead","",{action:"close",instruction:"No usable client session",blockedSummary:{blocker:draft,ask:""}});
  },undefined,undefined,undefined,async (options,turn)=>{
    assert.equal(options.role,"review");
    assert.equal(turn.message,draft);
    replyReviews++;
    return result("reply-review","",{accepted:true,text:draft,reason:"Specific and supported by the recorded facts."});
  });
  for (const m of [message(source.messageId,"Verify the connection"),message(update.messageId,"I approved it in the portal")]) {
    f.channels.receive(m);
    f.channels.acknowledge([f.channels.nextBatch(1)[0]!.sequence]);
  }
  f.ledger.createTask({id:taskId,title:"Connection",source});
  f.ledger.record(taskId,{kind:"add-source",source:update,requirement:true});
  f.ledger.record(taskId,{kind:"start"});
  f.ledger.record(taskId,{kind:"work-complete",sessionId:"task-lead",result:"The client reported no usable session."});
  f.ledger.record(taskId,{kind:"interrupted",reason:"disconnected",detail:"The original client stopped."});
  await f.app.patrol("2030-01-01T00:00:00Z");
  await f.app.patrol("2030-01-01T00:01:00Z");
  assert.equal(notices,1);
  assert.equal(replyReviews,0);
  assert.deepEqual(f.sent.map(m=>[m.replyTo,m.text]),[[source.messageId,draft]]);
  assert.equal(f.ledger.task(taskId)?.phase,"closed");
  assert.equal(f.ledger.task(taskId)?.delivery,undefined);
});

for(const finalApproved of [true,false]) test("only the Lead saves verified lessons, even before task completion: "+finalApproved, async t => {
  const first="Verify the source comparison", second="Check another source comparison";
  const lesson={entry:"comparison-source-key.md",text:"> Match both records by a stable ID before comparing fields.\n\nSummary: Match immutable IDs.\n\n**Why:** Names can repeat.\n\n**How to apply:** Join by stable ID."};
  const staged:unknown[]=[];
  const written=Promise.withResolvers<void>();
  const directory=await mkdtemp(join(tmpdir(),"cc-learned-memory-"));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const knowledge=await (await import("../src/knowledge/index.ts")).openKnowledge(directory);
  let reviews=0, used=false;
  const f=await fixture(t,async (options,turn,observe)=>{
    if(options.role==="router")return result("router","",{action:"work",title:turn.message,instruction:turn.message});
    if((options.role === "review" || options.role === "goal-review")){
      reviews++;
      assert.doesNotMatch(options.guidance??"",/include memoryChanges/);
      return result("review","",{accepted:true,finalApproved:reviews===1?finalApproved:true,reason:"Confirmed the comparison method",...(reviews===1&&{memoryChanges:[lesson]})});
    }
    if(options.readOnlyProgress) return result("lead-follow-up","",{action:"follow_up",followUp:{kind:"time",nextStep:"Check the planned export",assignee:"lead",checkAt:"2090-01-01T00:00:00Z"}});
    if(turn.message===second){
      assert.deepEqual(staged,[lesson]);
      const index=await readFile(knowledge.memoryIndexPath,"utf8");
      const body=await readFile(join(knowledge.memoryEntriesDir,lesson.entry),"utf8");
      assert.match(index,/comparison-source-key/);
      assert.ok(body.includes("Join by stable ID."));
      used=true;
    }
    if(turn.message===first){
      const receiptId="verified-comparison";
      observe?.({type:"assistant",message:{content:[{type:"tool_use",id:receiptId,name:"Read"}]}} as SDKMessage);
      observe?.({type:"user",message:{content:[{type:"tool_result",tool_use_id:receiptId,content:"Stable identifier observed."}]}} as SDKMessage);
      return result("lead-"+turn.message,"Comparison verified.\n<round-memory>"+JSON.stringify({...lesson,receiptId})+"</round-memory>");
    }
    return result("lead-"+turn.message,"Comparison verified.");
  },undefined,undefined,undefined,undefined,undefined,false,{stageRouterMemory:async changes=>{
    await knowledge.stageRouterMemory(changes);
    staged.push(...changes);
    written.resolve();
  }});
  f.channels.receive(message("learn-original",first));
  await f.app.poll();await f.app.waitForWork();
  await written.promise;
  assert.deepEqual(staged,[lesson]);
  if(!finalApproved) assert.equal(f.ledger.tasks()[0]?.followUp?.plan.kind,"time");
  f.channels.receive(message("learn-following",second));
  await f.app.poll();await f.app.waitForWork();
  assert.equal(used,true);
  assert.equal(reviews,2);
  assert.deepEqual(staged,[lesson]);
});

test("a pending Lead memory write cannot delay its result and an unobserved lesson is ignored", async t => {
  const writeEntered=Promise.withResolvers<void>(), releaseWrite=Promise.withResolvers<void>(), wrote=Promise.withResolvers<void>();
  const changes:unknown[]=[];
  const first="Verify the process status and report", second="Check a different verified result";
  const lesson={entry:"verified-status.md",text:"> Verify the client status before recording a result.\n\nSummary: Check client status.\n\n**Why:** Dispatch does not prove completion.\n\n**How to apply:** Read the original client state."};
  const f=await fixture(t,async(options,turn,observe)=>{
    if(options.role==="router") return result("router","",{action:"work",title:turn.message,instruction:turn.message});
    if((options.role === "review" || options.role === "goal-review")) {
      assert.ok(!(turn.evidence??[]).join(" ").includes("<round-memory>"));
      return result("review","",{accepted:true,finalApproved:true,reason:"Verified fixture."});
    }
    const receiptId = "current-native-evidence";
    observe?.({type:"assistant",message:{content:[{type:"tool_use",id:receiptId,name:"Read"}]}} as SDKMessage);
    observe?.({type:"user",message:{content:[{type:"tool_result",tool_use_id:receiptId,content:"Persisted native client status"}]}} as SDKMessage);
    return result("lead-"+turn.message, "Checked the client.\n<round-memory>"+JSON.stringify({...lesson,receiptId:turn.message===first?receiptId:"missing-observation"})+"</round-memory>");
  },undefined,undefined,undefined,undefined,undefined,false,{stageRouterMemory:async input=>{
    writeEntered.resolve();
    await releaseWrite.promise;
    changes.push(...input);
    wrote.resolve();
  }});
  f.channels.receive(message("nonblocking-memory",first));
  try {
    await f.app.poll();
    await writeEntered.promise;
    await f.app.waitForWork();
    assert.deepEqual(changes,[]);
    assert.equal(f.ledger.tasks()[0]?.phase,"delivered");
    assert.ok(f.sent.some(x=>x.text==="Checked the client."));
    assert.ok(f.sent.every(x=>!x.text.includes(lesson.entry)));
  } finally { releaseWrite.resolve(); }
  await wrote.promise;
  f.channels.receive(message("missing-evidence-memory",second));
  await f.app.poll();await f.app.waitForWork();
  assert.deepEqual(changes,[lesson]);
});

for (const verdict of ["empty", "reply-rejected"] as const)
test("ledger stops waking the same unresolved interruption without progress: "+verdict, async t => {
  const taskId = "repeated-interruption";
  const source = { channel:"fixture", conversationId:"test-room", messageId:"original-loop" };
  let checks=0, reviews=0;
  const f = await fixture(t, async (options, turn) => {
    assert.equal(options.role,"work");
    assert.equal(options.resume,"original-loop-lead");
    assert.equal(turn.objective,"Continue the original task.");
    assert.equal(JSON.parse(turn.message).kind,"interruption");
    checks++;
    return result("original-loop-lead","No response requested.",verdict==="empty"?undefined:{action:"ignore"});
  }, undefined, undefined, undefined, async () => {
    reviews++;
    return result("reply-review","",{accepted:false,text:"",reason:"No new result or useful next step."});
  });
  f.channels.receive(message(source.messageId,"Start the operation"));
  f.channels.acknowledge([f.channels.nextBatch(1)[0]!.sequence]);
  f.ledger.createTask({id:taskId,title:"Operation",source});
  f.ledger.record(taskId,{kind:"link-session",role:"work",sessionId:"original-loop-lead"});
  f.ledger.record(taskId,{kind:"interrupted",reason:"disconnected",detail:"Original operation disconnected."});
  const before = f.ledger.task(taskId)!;
  await f.app.patrol("2030-01-01T00:00:00Z");
  await f.app.patrol("2030-01-01T00:01:00Z");
  assert.equal(checks,1);
  assert.equal(reviews,0);
  assert.equal(f.sent.length,0);
  assert.deepEqual(f.ledger.task(taskId)?.interruption,before.interruption);
  assert.equal(f.ledger.nextDue("2030-01-01T00:02:00Z"),undefined);
  f.ledger.record(taskId,{kind:"interrupted",reason:"disconnected",detail:"A different interruption with new evidence."});
  await f.app.patrol("2030-01-01T00:03:00Z");
  assert.equal(checks,2,"a different breakpoint can still wake the Lead");
});

test("a missing review disposition is recorded once and patrol resumes the saved result", async t => {
  let routerDecisions = 0, workRuns = 0, reviewRuns = 0;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "work") { workRuns++; return result("work", "Internal partial report; signed acceptance evidence was not found."); }
    if ((options.role === "review" || options.role === "goal-review")) {
      reviewRuns++; return result("review", "", { accepted: true, reason: "Accurate partial report. Do not publish; this does not finish the task." });
    }
    if (turn.objective.includes("passed temporary review")) {
      routerDecisions++;
      const schema = (options.outputFormat as {schema?: {properties?: {action?: {enum?: string[]}}}})?.schema;
      assert.ok(schema?.properties?.action?.enum?.includes("follow_up"));
      assert.ok(!schema?.properties?.action?.enum?.includes("ignore"));
      if (routerDecisions < 2) return result("router", "", { action: "ignore" });
      assert.match(turn.objective, /No external send does not mean no task decision/);
      return result("router", "", { action: "follow_up", followUp: {
        kind: "time", nextStep: "Check the signed acceptance evidence", assignee: "Bot", checkAt: "2030-01-01T09:00:00Z"
      }});
    }
    return result("router", "", { action: "work", title: "Unfinished review fixture", text:"好，我来看看" });
  });

  f.channels.receive(message("review-fixture", "Continue the internal comparison; do not send it."));
  await f.app.poll();
  await f.app.waitForWork();
  const id = f.ledger.tasks()[0]!.id;
  assert.equal(routerDecisions, 1);
  assert.equal(f.ledger.task(id)?.interruption?.reason, "review-decision-missing");
  assert.equal(f.ledger.nextDue()?.taskId, id);
  await f.app.patrol();
  assert.equal(routerDecisions, 2);
  assert.equal(workRuns, 1);
  assert.equal(reviewRuns, 1);
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0]?.id.endsWith(":ack"));
  assert.equal(f.ledger.task(id)?.interruption, undefined);
  assert.equal(f.ledger.task(id)?.followUp?.plan.nextStep, "Check the signed acceptance evidence");
  assert.equal(f.ledger.nextDue(), undefined);
});

test("a Lead close does not wait on a Goal Review lifecycle gate", async t => {
  let reviewRuns = 0;
  const f = await fixture(t, async options => {
    if (options.role !== "goal-review") assert.fail("unexpected reviewer execution");
    reviewRuns++;
    assert.equal(options.resume, "review-session");
    return result("review-session", "", { accepted: true, finalApproved: true,
      reason: "The saved candidate is verified.", requesterReply: "saved candidate" });
  });
  const taskId = "review-breakpoint";
  const source = message("review-breakpoint-request", "Verify the saved candidate.");
  f.ledger.createTask({ id: taskId, title: "Review breakpoint", source });
  f.ledger.record(taskId, { kind: "link-session", role: "work", sessionId: "work-session" });
  f.ledger.record(taskId, { kind: "link-session", role: "goal-review", sessionId: "review-session" });
  f.ledger.record(taskId, { kind: "start" });
  f.ledger.record(taskId, { kind: "work-complete", sessionId: "work-session", reviewOwner: "lead", result: "saved candidate" });
  f.ledger.record(taskId, { kind: "interrupted", reason: "review-decision-missing", detail: "The prior Lead round has no Review verdict." });
  const notice = f.ledger.nextDue("2090-01-01T00:00:00Z");
  assert.equal(notice?.kind, "interruption");
  await f.app.patrol("2090-01-01T00:00:00Z");
  await f.app.waitForWork();
  assert.equal(reviewRuns, 0);
  assert.equal(f.ledger.task(taskId)?.followUp, undefined);
  assert.equal(f.ledger.task(taskId)?.phase, "running");
  assert.equal(f.ledger.task(taskId)?.sessions["goal-review"], "review-session");
});

test("terminal Work settlement waits for the current Goal Review verdict", async t => {
  let settlementCalls = 0, reviewCalls = 0;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "goal-review") {
      reviewCalls++;
      throw new RoleRunError("rate_limit", "quota");
    }
    if (options.role === "work" && turn.objective === "Lead settlement") {
      settlementCalls++;
      return result("work", "", {decision:{kind:"quiet_close", reason:"Should not settle before Goal Review."}});
    }
    return result("work", "Saved result", {decision:{kind:"quiet_close", reason:"Await Goal Review."}});
  });
  const task = f.ledger.createTask({id:"review-gate", title:"Review gate", source:message("review-gate", "Verify the saved result.")});
  f.ledger.record(task.id, {kind:"start", roundId:"work-round"});
  f.ledger.record(task.id, {kind:"work-complete", id:"work-round", sessionId:"work-session", result:"Saved result"});
  f.ledger.record(task.id, {kind:"settlement", value:{roundId:"work-round", inputSeq:0, attempts:0, state:"open", sessionId:"work-session", decision:{kind:"quiet_close", reason:"Await Goal Review."}}});
  await f.app.patrol();
  await f.app.waitForWork();
  const current = f.ledger.task(task.id)!;
  assert.equal(reviewCalls, 0);
  assert.equal(settlementCalls, 0);
  assert.equal(current.settlement?.attempts, 0);
});

test("the Bot reconciles a historical final quote without sending or reopening Work", async t => {
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { ConsoleHistory } = await import("../src/console/history.ts");
  const dir = await mkdtemp(join(tmpdir(), "cc-history-final-application-"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const eventHistory = new ConsoleHistory(join(dir, "console.sqlite"));
  const sessionId = "8b197953-a7c9-49aa-82a1-20bdfad1ed68";
  const routerTrace = "fixture-delivery-trace", callId = "call_confirmed_reply";
  const source = { channel: "dingtalk", conversationId: "source-room", messageId: "request" };
  const channels = new ChannelGateway({ store, adapters: [{id: "dingtalk", async send() { assert.fail("must not send"); } }] });
  const app = new CCApplication({ workspace: dir, dataDir: dir, ledger, channels, eventHistory,
    run: withReplyReview(async () => { assert.fail("must not run any model role"); }) });
  t.after(async () => {
    await app.close(); eventHistory.close(); store.close(); ledger.close();
    await rm(dir, { recursive: true, force: true });
  });
  const taskId = "legacy-task";
  ledger.createTask({ id: taskId, title: "Delivered but reply ID was lost", source });
  ledger.record(taskId, { kind: "link-session", role: "router", sessionId });
  ledger.record(taskId, { kind: "start" });
  ledger.record(taskId, { id: "work-final", kind: "work-complete", sessionId: "work", result: "Confirmed text" });
  ledger.record(taskId, { kind: "review", role: "goal-review", sessionId: "review", accepted: true, finalApproved: true, reason: "Verified" });
  const sendAt = Date.now() - 32_000, at = (x: number) => new Date(x).toISOString();
  const op = "work-final:delivery";
  ledger.recordReceipt({ id: op, taskId, source, outcome: "unknown", final: true, fileAttached: false, workEventId: "work-final" });
  store.reserve({ id: op, channel: source.channel, conversationId: source.conversationId,
    originalReplyTo: source.messageId, state: "unknown" });
  eventHistory.append([
    { id: "tool-call", kind: "tool.call", label: "StructuredOutput", role: "router", callId, at: at(sendAt - 40), traceId: routerTrace },
    { id: "tool-result", kind: "tool.result", label: "Result", role: "router", callId, state: "completed", at: at(sendAt - 20), traceId: routerTrace },
    { id: "send:" + op, kind: "channel.send", label: "Channel send requested", taskId, role: "router", at: at(sendAt), traceId: routerTrace }
  ]);
  const transcript = join(dir, "claude", "projects", "fixture");
  await mkdir(transcript, { recursive: true });
  await writeFile(join(transcript, sessionId + ".jsonl"), JSON.stringify({
    type: "assistant", sessionId, timestamp: at(sendAt - 41), message: {content: [
      {type: "tool_use", name: "StructuredOutput", id: callId, input: {action: "reply", text: "Confirmed text"}}
    ]}
  })+"\n");
  store.receive({ ...message("seen-reply", "Confirmed text", source.messageId), ...source, messageId: "seen-reply",
    origin: "live", own: true }, sendAt + 1000);
  await app.reconcileDeliveries();
  await app.reconcileDeliveries();
  assert.equal(store.receipt(op)?.messageId, "seen-reply");
  assert.equal(ledger.receipt(op)?.outcome, "sent");
  assert.equal(ledger.task(taskId)?.phase, "delivered");
  assert.equal(ledger.events(taskId).filter(x => x.kind === "delivered").length, 1);
});

test("batch recovery accepts valid positions and reasks a blank reply without rerunning the batch", async t => {
  let batches = 0, repairs = 0;
  const f = await fixture(t, async (_options, turn) => {
    const batch = readBatch(turn);
    if (batch) {
      batches++;
      return result("router", "", { action: "reply", decisions: batch.map(({ position }) => ({
        position, decision: { action: "reply", ...(position === 2 ? { text: "Second answer" } : {}) }
      })) });
    }
    assert.match(turn.objective, /previous decision chose reply/);
    repairs++;
    return result("router", "", { action: "reply", text: "First answer" });
  });
  f.channels.receive(message("first", "First request"));
  f.channels.receive(message("second", "Second request"));
  await f.app.poll(10);
  assert.equal(batches, 1);
  assert.equal(repairs, 1);
  assert.deepEqual(f.sent.map(v => [v.replyTo, v.text]), [["first","First answer"],["second","Second answer"]]);
  assert.equal(f.channels.store.pendingCount(), 0);
});

test("resident batch-shaped singleton is applied once and does not block the next message", async t => {
  const turns: string[] = [];
  const f = await fixture(t, async (_options, turn) => {
    turns.push(turn.message);
    return result("router", "", { action: "batch", decisions: [
      { position: 1, decision: { action: "reply", text: "One reply" } }
    ] });
  });
  f.channels.receive(message("single", "Single request"));
  await f.app.poll(10);
  await f.app.poll(10);
  assert.equal(turns.length, 1);
  assert.deepEqual(f.sent.map(v => [v.replyTo, v.text]), [["single", "One reply"]]);
  f.channels.receive(message("later", "Later request"));
  await f.app.poll(10);
  assert.equal(turns.length, 2);
  assert.deepEqual(f.sent.map(v => v.replyTo), ["single", "later"]);
  assert.equal(f.channels.store.pendingCount(), 0);
});

test("resident zero-based batch-shaped singleton is applied once", async t => {
  let turns = 0;
  const f = await fixture(t, async () => {
    turns++;
    return result("router", "", { action: "batch", decisions: [
      { position: 0, decision: { action: "reply", text: "Zero-based reply" } }
    ] });
  });
  f.channels.receive(message("zero-based", "Zero-based request"));
  await f.app.poll(10);
  assert.equal(turns, 1);
  assert.deepEqual(f.sent.map(v => [v.replyTo, v.text]), [["zero-based", "Zero-based reply"]]);
  assert.equal(f.channels.store.pendingCount(), 0);
});

test("ambiguous singleton output stays visible as failed after one correction and is never replayed", async t => {
  let turns = 0;
  const f = await fixture(t, async () => {
    turns++;
    return result("router", "", { action: "batch", decisions: [
      { position: 1, decision: { action: "reply", text: "Do not send" } },
      { position: 2, decision: { action: "ignore" } }
    ] });
  });
  const input = message("ambiguous", "Original request");
  f.channels.receive(input);
  await f.app.poll(10);
  await f.app.poll(10);
  assert.equal(turns, 2);
  assert.equal(f.sent.length, 0);
  assert.equal(f.channels.store.message(input.channel, input.conversationId, input.messageId, true)?.disposition, "failed");
});

test("a direct recheck reports the reviewed interim result to that request and keeps its follow-up", async t => {
  const taskId = "reviewed-progress";
  const source = { channel: "fixture", conversationId: "test-room", messageId: "original-check" };
  const partial = "Verified the repository. The UAT result is still pending.";
  const next = { kind: "time", checkAt: "2030-01-01T06:00:00Z", assignee: "Bot", nextStep: "Check the UAT result." };
  let work = 0;
  let review = 0;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "work" && options.readOnlyProgress) return result("original-work","",{action:"follow_up",text:partial,followUp:next});
    if (options.role === "work") {
      assert.equal(options.resume, "original-work","the current request resumes the original Lead without replaying the prior wait as instruction");
      assert.equal(turn.task,taskId);
      work++;
      return result("original-work", partial);
    }
    if ((options.role === "review" || options.role === "goal-review")) {
      review++;
      return result("review", "", { accepted: true, goalStatus:"partial", finalApproved:false, reason: "The repository check is verified; UAT is outstanding." });
    }
    if (turn.objective.includes("passed temporary review")) {
      assert.match(turn.objective, /If a genuine dependency will change and a wait is appropriate, include the current findings/);
      assert.match(turn.objective, /If waiting has no concrete condition, report the blocker via blockedSummary and close/);
      assert.ok(turn.evidence?.some(line => line.startsWith("Direct request that triggered this Work: ") && line.includes('"messageId":"recheck-now"')));
      assert.ok(turn.currentFacts?.includes("Latest Work report: " + partial));
      return result("router", "", { action: "follow_up", text: partial, followUp: next });
    }
    assert.equal(turn.message, "\u73b0\u5728\u5c31\u67e5");
    return result("router", "", { action: "work", taskId, resume:true, instruction: "Check the repository and UAT now." });
  });
  f.channels.receive(message(source.messageId, "Fixture inspection"));
  const original = f.channels.nextBatch(1)[0]!;
  f.channels.acknowledge([original.sequence]);
  f.ledger.createTask({ id: taskId, title: "Fixture inspection", source });
  f.ledger.record(taskId, { kind: "link-session", role: "work", sessionId: "original-work" });
  f.ledger.record(taskId, {kind:"start"});
  f.ledger.record(taskId, { kind: "follow-up", plan: next });
  f.channels.receive(message("recheck-now", "\u73b0\u5728\u5c31\u67e5", source.messageId));
  await f.app.poll();
  await f.app.waitForWork();
  const task = f.ledger.task(taskId)!;
  assert.equal(work, 1);
  assert.equal(review, 1);
  assert.equal(task.phase, "running");
  assert.equal(task.followUp?.plan.nextStep, next.nextStep);
  assert.equal(task.delivery, undefined);
  assert.equal(f.sent.length, 1);
  const [sent] = f.sent;
  assert.equal(sent?.id, task.work!.eventId + ":progress-reply");
  assert.equal(sent?.replyTo, "recheck-now");
  assert.equal(sent?.text, partial);
  const reply = f.ledger.receipt(sent!.id);
  assert.equal(reply?.outcome, "sent");
  assert.notEqual(reply?.final, true);
  await f.app.poll();
  await f.app.waitForWork();
  assert.equal(f.sent.length, 1);
});

test("a background recheck never sends reviewed interim text to the old requester", async t => {
  const taskId = "background-progress";
  const source = { channel: "fixture", conversationId: "test-room", messageId: "old-request" };
  const next = { kind: "time", checkAt: "2030-01-01T06:10:00Z", assignee: "Bot", nextStep: "Check again." };
  let finished = false;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "work") return result("work", "Still waiting.");
    if ((options.role === "review" || options.role === "goal-review")) return result("review", "", { accepted: true, reason: "Incomplete." });
    if (turn.objective.includes("passed temporary review")) {
      finished = true;
      assert.match(turn.objective, /A background follow-up alone does not require an outward update/);
      return result("router", "", { action: "follow_up", text: "Must not send to the old request", followUp: next });
    }
    return result("router", "", { action: "work", taskId, instruction: "Run the scheduled check." });
  });
  f.channels.receive(message(source.messageId, "Old requester"));
  const original = f.channels.nextBatch(1)[0]!;
  f.channels.acknowledge([original.sequence]);
  f.ledger.createTask({ id: taskId, title: "Background check", source });
  f.ledger.record(taskId, { kind: "follow-up", plan: { ...next, checkAt: "2030-01-01T06:00:00Z" } });
  await f.app.patrol("2030-01-01T06:00:01Z");
  await f.app.waitForWork();
  assert.ok(finished);
  assert.equal(f.sent.length, 0);
  assert.deepEqual(f.ledger.task(taskId)?.followUp?.plan, { ...next, checkAt: "2030-01-01T06:10:00.000Z" },JSON.stringify({task:f.ledger.task(taskId),events:f.ledger.events(taskId).slice(-7),failed:f.app.snapshot().events.filter(e=>e.state==="failed").slice(0,5)}));
});

test("a reviewed interim result cannot leave the original authorized conversation", async t => {
  const taskId = "private-fixture";
  const next = { kind: "time", checkAt: "2030-01-01T06:10:00Z", assignee: "Bot", nextStep: "Check again." };
  let finished = false;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "work") return result("work", "Private partial result.");
    if ((options.role === "review" || options.role === "goal-review")) return result("review", "", { accepted: true, reason: "Incomplete." });
    if (turn.objective.includes("passed temporary review")) {
      finished = true;
      assert.ok(!turn.evidence?.some(line => line.startsWith("Direct request that triggered this Work: ")));
      return result("router", "", { action: "follow_up", text: "Must not send private result", followUp: next });
    }
    assert.ok(turn.evidence?.some(line => line.startsWith("{") && JSON.parse(line).id === taskId));
    return result("router", "", { action: "work", taskId, instruction: "Check the known task." });
  });
  const source = { channel: "fixture", conversationId: "test-room", messageId: "original" };
  f.channels.receive(message(source.messageId, "Private fixture"));
  const original = f.channels.nextBatch(1)[0]!;
  f.channels.acknowledge([original.sequence]);
  f.ledger.createTask({ id: taskId, title: "Private fixture", source });
  f.channels.receive({ ...message("different-room", "Recheck Private fixture now."), conversationId: "another-room" });
  await f.app.poll();
  await f.app.waitForWork();
  assert.ok(finished);
  assert.equal(f.sent.length, 0);
  assert.equal(f.ledger.task(taskId)?.followUp?.plan.nextStep, next.nextStep);
});

test("Router status shows foreground compaction, then model processing, then clears when the turn ends", async t => {
  const observed = Promise.withResolvers<void>(), transition = Promise.withResolvers<void>(), processing = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const f = await fixture(t, async (options, _turn, observe) => {
    assert.equal(options.role, "router");
    const hook = options.hooks?.PreCompact?.[0]?.hooks[0];
    assert.ok(hook);
    await hook({hook_event_name:"PreCompact",trigger:"auto"} as Parameters<typeof hook>[0], undefined, {signal:new AbortController().signal});
    observed.resolve();
    await transition.promise;
    observe?.({type:"system",subtype:"compact_boundary",session_id:"router",compact_metadata:{trigger:"auto",pre_tokens:249000}} as SDKMessage);
    observe?.({type:"stream_event",session_id:"router",uuid:"model-fixture",event:{type:"message_start",message:{usage:{input_tokens:1}}}} as SDKMessage);
    processing.resolve();
    await finish.promise;
    return result("router", "", {action:"ignore"});
  });
  f.channels.receive(message("status", "Status fixture"));
  const poll = f.app.poll();
  try {
    await observed.promise;
    assert.equal(f.app.liveExecution("router")?.phase,"compaction");
    assert.ok(f.app.liveExecution("router")?.phaseStartedAt);
    transition.resolve();
    await processing.promise;
    assert.equal(f.app.liveExecution("router")?.phase,"processing");
  } finally { transition.resolve(); finish.resolve(); await poll; }
  assert.equal(f.app.liveExecution("router"),undefined);
});

for (const knownOwner of [false, true]) test("patrol reports and closes when no new evidence source exists, knownOwner=" + knownOwner, async t => {
  const report = "Partial findings verified. The missing historical record has no reachable source. Closing as blocked.";
  const original = { channel:"fixture", conversationId:"test-room", messageId:"original" };
  const owner = { ...original, messageId:"owner" };
  const phases: (string | undefined)[] = [];
  const f = await fixture(t, async (options, turn) => {
    if ((options.role === "review" || options.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"No reachable source exists for this evidence; the blocked investigation can end."});
    if (options.role === "control") return result("control", "No new evidence source or reachable helper.");
    if (!turn.evidence?.some(line=>line.startsWith("Control findings:"))) {
      assert.equal(turn.objective,"Continue the original task.");
      assert.doesNotMatch(turn.objective, /choose|delegate|blockedSummary/i);
      assert.ok(turn.evidence?.includes("Latest Work findings: Partial findings verified."));
      assert.ok(turn.evidence?.includes("Latest Review scope: Partial findings only."));
      return result("router", "", {action:"control",instruction:"Check whether a source for the missing record exists."});
    }
    assert.ok(turn.evidence?.includes("Control findings: No new evidence source or reachable helper."));
    return result("router", "", {action:"close",blockedReport:report,instruction:"Evidence missing",
      ...(knownOwner ? {blockedOwnerRef:owner} : {})});
  }, undefined, (_intent, ledger) => phases.push(ledger.task("blocked-fixture")?.phase));
  f.channels.receive(message("original", "Please check the fixture."));
  f.channels.receive({ ...message("owner", "I own this task"), senderId:"task-owner" });
  const task = f.ledger.createTask({id:"blocked-fixture",title:"Fixture evidence check",source:original});
  f.ledger.record(task.id,{kind:"start"});
  f.ledger.record(task.id,{kind:"work-complete",sessionId:"work",result:"Partial findings verified."});
  f.ledger.record(task.id,{kind:"review",sessionId:"review",accepted:true,reason:"Partial findings only."});
  f.ledger.record(task.id,{kind:"follow-up",plan:{kind:"time",nextStep:"Check historical record",checkAt:"2030-01-01T06:00:00Z",assignee:"Bot"}});
  await f.app.patrol("2030-01-01T06:00:01Z");
  await f.app.patrol("2030-01-01T06:01:00Z");
  assert.deepEqual(phases,["running"]);
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0]?.replyTo,knownOwner ? "owner" : "original");
  assert.equal(f.sent[0]?.text,report);
  assert.equal(f.ledger.task(task.id)?.phase,"closed");
  assert.equal(f.ledger.task(task.id)?.closure?.reason,"Evidence missing");
  assert.equal(f.ledger.task(task.id)?.followUp,undefined);
  assert.equal(f.ledger.task(task.id)?.delivery,undefined);
});

test("a matched progress question resumes only its task Lead and does not execute or review again", async t => {
  const roles: string[] = [];
  const f = await fixture(t, async (options, turn) => {
    roles.push(options.role);
    if (options.role === "router") return result("router", "", { action: "task_progress", taskId: "assigned-task" });
    assert.equal(options.role, "lead");
    assert.equal(options.resume, "assigned-lead");
    assert.equal(options.readOnlyProgress, true);
    assert.equal(turn.task, "assigned-task");
    assert.match(turn.objective, /the exact missing input, output or record/i);
    return result("assigned-lead", "只读入口已有，缺的是 Bot 的查询权限。");
  });
  const m = message("original-progress", "Check the fixture");
  const source = { channel: m.channel, conversationId: m.conversationId, messageId: m.messageId };
  f.ledger.createTask({ id: "assigned-task", title: "Fixture progress", source });
  f.ledger.record("assigned-task", { kind: "link-session", role: "lead", sessionId: "assigned-lead" });
  const before = f.ledger.task("assigned-task");
  f.channels.receive(message("ask-progress", "缺的是入口还是权限？", "original-progress"));
  await f.app.poll();
  await f.app.waitForControl();
  assert.deepEqual(roles, ["router", "lead"]);
  assert.equal(f.ledger.tasks().length, 1);
  assert.equal(f.ledger.task("assigned-task")?.phase, before?.phase);
  assert.equal(f.ledger.task("assigned-task")?.work, undefined);
  assert.equal(f.sent.at(-1)?.replyTo, "ask-progress");
  assert.equal(f.sent.at(-1)?.text, "只读入口已有，缺的是 Bot 的查询权限。");
  await f.app.poll();
  assert.equal(f.sent.length, 1);
});

test("final approved Lead output is sent verbatim without another Router model call", async t => {
  let router = 0;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "router") {
      assert.equal(++router, 1);
      return result("router", "", { action: "work", title: "Whole task" });
    }
    if (options.role === "work") return result("original-lead", "The verified result.");
    assert.ok(turn.evidence?.includes("Work result to verify: The verified result."));
    return result("review", "", { accepted: true, finalApproved: true, reason: "Verified" });
  });
  f.channels.receive(message("whole-task", "Complete this task"));
  assert.equal(await f.app.poll(), 1);
  await f.app.waitForWork();
  const [task] = f.ledger.tasks();
  assert.equal(task?.review?.finalApproved, true);
  assert.equal(router, 1);
  assert.equal(f.sent.at(-1)?.text, "The verified result.");
  assert.equal(f.sent.at(-1)?.replyTo, "whole-task");
});

test("an interim verdict goes back to Lead decision and reuses this task's Control", async t => {
  let taskId = "";
  let router = 0, control = 0, leadDecisions = 0;
  const f = await fixture(t, async (options, turn) => {
    if ((options.role === "review" || options.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"The dependency cannot be obtained; the blocked attempt can end."});
    if (options.role === "router") {
      assert.equal(++router, 1);
      return result("router", "", { action: "work", title: "A single whole task" });
    }
    if ((options.role === "review" || options.role === "goal-review")) return result("review", "", { accepted: true, finalApproved: false, reason: "Interim evidence" });
    if (options.role === "control") {
      assert.equal(++control, 1);
      assert.equal(options.resume, "original-control");
      return result("original-control", "No reachable person");
    }
    if (options.readOnlyProgress) {
      assert.equal(options.resume, "original-lead");
      return result("original-lead", "", ++leadDecisions === 1
        ? { action: "control", instruction: "Check the recorded owner" }
        : { action: "close", blockedReport: "The dependency was not available." });
    }
    taskId = turn.task!;
    f.ledger.record(taskId, {kind: "link-session", role: "control", sessionId: "original-control"});
    return result("original-lead", "Interim proof");
  });
  f.channels.receive(message("partial-task", "Handle this task"));
  await f.app.poll();
  await f.app.waitForWork();
  assert.equal(f.ledger.task(taskId)?.phase, "closed");
  assert.equal(f.ledger.task(taskId)?.delivery, undefined);
  assert.equal(leadDecisions, 2);
  assert.equal(control, 1);
  assert.equal(router, 1);
});

for (const liveCheckRequested of [false,true]) test("channel delivers Router's final wording without a host review: " + liveCheckRequested, async t => {
  const expected="The repository says this is a task platform. I saved the platform entry and integration scope." +
    (liveCheckRequested ? " I could not verify whether the current instance has webhooks because I could not access its integration settings." : "");
  let decisions=0;
  const f=await fixture(t,async ({role, guidance})=>{
    assert.equal(role,"router");
    assert.match(guidance??"", /review/i);
    decisions++;
    return result("router","",{action:"reply",text:expected});
  },undefined,undefined,undefined,async ()=>{
    assert.fail("A final Router reply must not be submitted for a second review by the host");
  });
  f.channels.receive(message("scope-review",liveCheckRequested ? "Learn the platform and verify webhooks on this signed-in instance." : "Learn this platform and remember how to access it."));
  await f.app.poll();
  f.app.dispatchPatrol();
  await f.app.poll();
  assert.equal(decisions,1);
  assert.deepEqual(f.sent.map(i=>[i.replyTo,i.text]),[["scope-review",expected]]);
});

for (const scenario of ["approved", "sent", "unknown", "recalled"] as const) test("patrol can recover a Router reply rejected by the previous release: " + scenario, async t => {
  const original = message("delivery-original", "Check this release.");
  const ask = message("delivery-question", "Does the handed-off build show the right percentiles?", original.messageId);
  const source = {channel:original.channel,conversationId:original.conversationId,messageId:original.messageId};
  const taskId = "delivered-release";
  const first = "The team received the build with the wrong values.";
  const final = "The checked commit uses p5 and p95; the labels differ. The team's build has not been matched.";
  const finding = "The repository commit is confirmed, not the team's build.";
  let revised = 0, recallDecisions = 0;
  const f = await fixture(t, async ({role}, turn) => {
    assert.equal(role, "router", "do not hand the question to Lead");
    if (scenario === "recalled" && turn.message === "") {
      assert.notEqual(turn.event,"reply-revision");
      recallDecisions++;
      return result("router","",{action:"ignore"});
    }
    assert.equal(turn.message, ask.text);
    assert.equal(turn.event,"reply-revision");
    revised++;
    assert.ok(turn.currentFacts?.includes("Independent finding: " + finding));
    assert.ok(turn.currentFacts?.includes("Rejected draft (not sent): " + first));
    return result("router", "", {action:"reply",text:final});
  },undefined,undefined,undefined,async ()=>{
    assert.fail("Do not auto-review a recovered final Router reply");
  });
  f.ledger.createTask({id:taskId,title:"Check this release",source});
  f.ledger.record(taskId,{kind:"start"});
  f.ledger.record(taskId,{kind:"work-complete",id:"release-work",sessionId:"lead",result:"The checked commit uses p5 and p95."});
  f.ledger.record(taskId,{kind:"review",sessionId:"review",accepted:true,finalApproved:true,reason:"Verified"});
  f.ledger.recordReceipt({id:"release-receipt",taskId,source,outcome:"sent",final:true,workEventId:"release-work",messageId:"previous-result"});
  f.ledger.record(taskId,{kind:"delivered",receiptId:"release-receipt"});
  const before = f.ledger.task(taskId);
  assert.equal(before?.phase,"delivered");
  f.channels.receive(ask);
  const lookup = () => f.channels.store.message(ask.channel, ask.conversationId, ask.messageId, true);
  // Simulate an existing payload written by the previous host-managed review flow.
  const [pending]=f.channels.nextBatch(1);
  assert.ok(pending);
  f.channels.store.recordFailure([pending.sequence],"failed",{draft:first,finding,taskId});
  assert.equal(lookup()?.disposition,"failed");
  assert.deepEqual(f.sent,[]);
  if (scenario === "sent" || scenario === "unknown") {
    const id = createHash("sha256").update(JSON.stringify([ask.channel, ask.conversationId, ask.messageId, ask.revision])).digest("hex") + ":reply";
    f.channels.store.reserve({id,channel:ask.channel,conversationId:ask.conversationId,state:scenario});
  } else if (scenario === "recalled") {
    f.channels.receive({...ask,kind:"recall",text:""});
  }
  f.app.dispatchPatrol();
  await f.app.poll();
  f.app.dispatchPatrol();
  await f.app.poll();
  const handled = scenario === "approved";
  assert.equal(revised, handled ? 1 : 0);
  assert.equal(recallDecisions, scenario === "recalled" ? 1 : 0);
  assert.deepEqual(f.sent.map(i=>[i.replyTo,i.text]), handled ? [[ask.messageId,final]] : []);
  assert.deepEqual(f.ledger.task(taskId),before,"do not reopen or change the delivered task");
  assert.equal(f.ledger.tasks().length,1);
  if (scenario === "recalled") assert.equal(f.channels.store.rejectedRouterReply(lookup()?.sequence ?? -1),undefined);
});


for (const next of ["reply", "work"] as const) test("historical unsupported close reply resumes the original Router decision: " + next, async t => {
  const original = message("booking-original", "Coordinate the test appointment.");
  const ask = message("booking-cancel", "Please cancel the test appointment as well as closing the task.", original.messageId);
  const taskId = "booking-task";
  const finding = "The closed task is not a cancellation receipt.";
  const incorrect = "I cancelled the test appointment.";
  const unresolved = "I've closed the task. I have not confirmed cancellation of the appointment.";
  let resumed = 0, ranLead = 0;
  const f = await fixture(t, async ({role, resume}, turn) => {
    if (role === "work") {
      ranLead++;
      assert.equal(turn.task, taskId, "continue with the original Lead");
      assert.equal(resume, "booking-lead");
      assert.match(turn.objective, /cancel/);
      return result("booking-lead", "The test provider confirmed cancellation.");
    }
    if ((role === "review" || role === "goal-review")) return result("lead-review", "", {accepted:true,finalApproved:false,reason:"Verified"});
    assert.equal(role,"router");
    if (turn.message === original.text) return result("same-router", "", {action:"ignore"});
    assert.equal(turn.message, ask.text);
    assert.equal(turn.event,"reply-revision");
    resumed++;
    assert.equal(resume,"same-router");
    assert.ok(turn.history?.some(row=>row.includes(original.text)));
    assert.ok(turn.currentFacts?.includes("Independent finding: " + finding));
    assert.ok(turn.currentFacts?.includes("Rejected draft (not sent): " + incorrect));
    assert.ok(turn.evidence?.some(row=>row.includes('"status":"closed"')));
    return result("same-router", "", next === "work" ? {action:"work",taskId,instruction:"Cancel the appointment and verify the provider result."} : {action:"reply",text:unresolved});
  });
  f.channels.receive(original);
  await f.app.poll();
  f.ledger.createTask({id:taskId,title:"Coordinate the test appointment",source:{channel:original.channel,conversationId:original.conversationId,messageId:original.messageId}});
  f.ledger.record(taskId,{kind:"start"});
  f.ledger.record(taskId,{kind:"link-session",role:"work",sessionId:"booking-lead"});
  f.ledger.recordReceipt({id:"earlier-progress-receipt",taskId,source:{channel:original.channel,conversationId:original.conversationId,messageId:original.messageId},
    purpose:"reply",outcome:"sent",messageId:"earlier-progress"});
  f.ledger.record(taskId,{kind:"close",reason:"The requester asked to close the internal task."});
  f.channels.receive(ask);
  const [pending]=f.channels.nextBatch(1);
  assert.ok(pending);
  f.channels.store.recordFailure([pending.sequence],"failed",{draft:incorrect,finding,taskId});
  assert.equal(f.ledger.task(taskId)?.phase,"closed");
  assert.deepEqual(f.sent,[]);
  f.app.dispatchPatrol();
  await f.app.poll();
  await f.app.waitForWork();
  assert.equal(resumed,1);
  assert.equal(ranLead,next === "work" ? 1 : 0);
  assert.equal(f.ledger.tasks().length,1);
  if (next === "reply") assert.deepEqual(f.sent.map(i=>[i.replyTo,i.text]),[[ask.messageId,unresolved]]);
  else assert.ok(f.sent.every(i=>i.text !== incorrect));
});

test("the inbox remembers a Router review failure across restart, not unrelated failures", async t => {
  const path = await mkdtemp(join(tmpdir(), "cc-reply-recovery-"));
  const db = join(path, "channels.sqlite");
  let store = new ChannelStore(db);
  t.after(async () => { store.close(); await rm(path, {recursive:true,force:true}); });
  store.receive(message("router-review", "A direct answer was rejected."));
  store.receive(message("other-failure", "A different step failed."));
  const [rejected, other] = store.nextBatch(2);
  assert.ok(rejected && other);
  const recovery = {draft:"The previous draft",finding:"Scope was too broad"};
  store.recordFailure([rejected.sequence], "failed", recovery);
  store.recordFailure([other.sequence], "failed");
  store.close();
  store = new ChannelStore(db);
  assert.deepEqual(store.nextBatch(2),[]);
  store.queueRejectedRouterReplies();
  assert.deepEqual(store.nextBatch(2).map(entry=>entry.sequence),[rejected.sequence]);
  assert.deepEqual(store.rejectedRouterReply(rejected.sequence),recovery);
  store.acknowledge([rejected.sequence]);
  store.queueRejectedRouterReplies();
  assert.deepEqual(store.nextBatch(2),[]);
  assert.equal(store.rejectedRouterReply(rejected.sequence),undefined);
  assert.equal(store.message("fixture","test-room","other-failure",true)?.disposition,"failed");
});

test("reply time is conversational Beijing time across local date boundaries", () => {
  const morning = Date.parse("2026-12-16T01:19:55Z");
  assert.equal(replyTimeLabel("2026-12-16T01:22:00Z", morning), "9:22");
  assert.equal(replyTimeLabel("2026-12-16T16:02:00Z", morning), "明天 0:02");
  assert.equal(replyTimeLabel("2026-12-18T01:22:00Z", morning), "12月18日 9:22");
  assert.equal(replyTimeLabel("2027-01-02T01:22:00Z", morning), "2027年1月2日 9:22");
});

test("new task gives an explicit or rough estimate, or a distinct progress check", async t => {
  const expectedAt = new Date(Date.now() + 3_600_000).toISOString();
  let existingTask: string | undefined;
  const f = await fixture(t, async ({role}, turn) => {
    if (role === "router") return result("router", "", {
      action:"work", taskId:existingTask, title:"A fixture task", instruction:turn.message,
      ...(turn.message === "With estimate" ? {text:"ok，我来看看到底哪里卡住了。"} : existingTask || turn.message === "Silent" ? {} : {text:"好，我来看看"}),
      ...(turn.message === "With estimate" ? {expectedAt} : turn.message === "Check log access" ? {estimateMinutes: 3} : turn.message === "Without estimate" ? {checkInAt:new Date(Date.now()+420000).toISOString()} : {})
    });
    if (role === "work") return result("work", "fixture note");
    return result("review", "", {accepted:true,finalApproved:true,reason:"Verified"});
  },undefined,undefined,undefined,async (_options,turn) => {
    if (turn.currentFacts?.includes("Reply purpose: acceptance")) {
      assert.doesNotMatch(turn.message, /UTC|\d{4}-\d{2}-\d{2}|\u5317\u4eac\u65f6\u95f4/u);
      const label=turn.currentFacts.find(fact=>fact.startsWith("Deadline shown in the draft: "));
      assert.ok(label && !label.includes(expectedAt) && !label.includes("T01:22"));
    }
    return result("outward-review","",{accepted:true,text:turn.message,reason:"Matches the draft."});
  });
  f.channels.receive(message("with-time", "With estimate"));
  await f.app.poll();
  await f.app.waitForWork();
  const acks = () => f.sent.filter(send => send.id.endsWith(":ack"));
  assert.equal(acks().length, 1);
  assert.match(acks()[0]!.text, /^ok，我来看看到底哪里卡住了，应该 (?:明天 )?\d{1,2}:\d{2} 前能做完。$/u);
  assert.doesNotMatch(acks()[0]!.text, /预计完成|北京时间|\n/u);
  assert.equal(acks()[0]!.replyTo, "with-time");
  const [task] = f.ledger.tasks();
  assert.equal(task!.expectedAt, expectedAt);
  existingTask = task!.id;
  f.channels.receive(message("supplement", "Update existing", "with-time"));
  await f.app.poll();
  await f.app.waitForWork();
  assert.equal(acks().length, 1);
  existingTask = undefined;
  f.channels.receive(message("no-time", "Without estimate"));
  await f.app.poll();
  await f.app.waitForWork();
  assert.equal(acks().length, 2);
  assert.match(acks()[1]!.text, /前跟你说下进展/u);
  assert.doesNotMatch(acks()[1]!.text, /能做完|预计完成|\n/u);
  const without = f.ledger.tasks().find(task => task.source?.messageId === "no-time")!;
  assert.equal(without.expectedAt, undefined);
  assert.ok(Date.parse(without.checkInAt!) > Date.now());
  assert.equal(f.ledger.receipt(acks()[1]!.id)?.promisedAt, without.checkInAt);
  const before = Date.now();
  f.channels.receive(message("rough", "Check log access"));
  await f.app.poll(); await f.app.waitForWork();
  const rough = f.ledger.tasks().find(task => task.source?.messageId === "rough")!;
  assert.match(acks()[2]!.text, /^好，我来看看，应该 (?:明天 )?\d{1,2}:\d{2} 前能做完。$/u);
  assert.equal(f.ledger.receipt(acks()[2]!.id)?.promisedAt, rough.expectedAt);
  assert.ok(Date.parse(rough.expectedAt!) >= before + 180_000);
  assert.ok(Date.parse(rough.expectedAt!) <= Date.now() + 180_000);
  assert.equal(rough.checkInAt, undefined);
  f.channels.receive(message("silent", "Silent"));
  await f.app.poll(); await f.app.waitForWork();
  const silent = f.ledger.tasks().find(task => task.source?.messageId === "silent")!;
  assert.equal(silent.checkInAt,undefined);
  assert.ok(silent.sessions.work);
  assert.equal(acks().length, 3);
});



test("patrol checks only a delivered promise, asks the task estimate session once and does not close the task", async t => {
  const f = await fixture(t, async ({role,sessionName,readOnlyProgress}) => {
    assert.equal(role, "work");
    assert.match(sessionName??"",/^cc-estimate-/);
    assert.equal(readOnlyProgress, true);
    return result("same-lead","",{text:"The result is not ready yet; the final comparison is still pending."});
  });
  const source = {channel:"fixture",conversationId:"test-room",messageId:"started"};
  f.channels.receive(message("started", "Original request"));
  f.channels.acknowledge(f.channels.nextBatch(1).map(entry => entry.sequence));
  const expectedAt = new Date(Date.now() - 60000).toISOString();
  const task = f.ledger.createTask({id:"estimated",title:"Promised task",source});
  f.ledger.record(task.id,{kind:"link-session",role:"work",sessionId:"same-lead"});
  f.ledger.record(task.id,{kind:"estimate",expectedAt});
  const promise = {id:"promised:ack",taskId:task.id,source,promisedAt:expectedAt};
  f.ledger.recordReceipt({...promise,outcome:"unknown"});
  await f.app.patrol();
  await f.app.waitForWork();
  assert.equal(f.sent.length,0);
  f.ledger.recordReceipt({...promise,outcome:"sent",messageId:"received-promise"});
  await f.app.patrol();
  await f.app.waitForWork();
  await f.app.patrol();
  await f.app.waitForWork();
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0]!.replyTo,"started");
  assert.match(f.sent[0]!.text,/final comparison is still pending/);
  assert.equal(f.ledger.task(task.id)?.phase,"queued");
  assert.equal(f.ledger.nextEstimateDue(),undefined);
});


test("a Lead blocking on verified authorized account access sends a concrete request, not its Control transcript", async t => {
  const noisy = "CLI help succeeded on isolated source, PATH configuration checked, installers checked, startup flags and session history recorded.";
  let lookedUp = false;
  const f = await fixture(t, async ({role,readOnlyProgress},turn) => {
    if ((role === "review" || role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"No operator can be identified from authorized data; this attempt can end with the blocker."});
    if (role === "router") return result("router","",{action:"work",title:"Check CLI access",instruction:"Verify that the CLI is usable"});
    if (role === "work" && !readOnlyProgress) return result("lead",noisy);
    if ((role === "review" || role === "goal-review")) return result("review","",{accepted:true,finalApproved:false,reason:"Verification is blocked"});
    if (role === "control") {
      lookedUp = true;
      return result("control",noisy + " The authorized account operator is not identified.");
    }
    if (!lookedUp) return result("lead","",{action:"control",instruction:"Check who can authorize the account"});
    assert.match(turn.objective,/the smallest input they can supply/u);
    return result("lead","",{action:"close",instruction:"Authorization incomplete",blockedReport:noisy,
      blockedSummary:{blocker:"The CLI starts, but authorization is incomplete.",
        ask:"Please identify the operator who can authorize the Bot's account.",
        nextStep:"Once authorized, I can verify read access."}});
  });
  f.channels.receive(message("access-source","Check CLI access"));
  await f.app.poll();
  await f.app.waitForWork();
  assert.equal(lookedUp,true);
  const reports=f.sent.filter(x=>x.id.endsWith(":blocked-report"));
  assert.equal(reports.length,1);
  assert.equal(reports[0]!.replyTo,"access-source");
  assert.equal(reports[0]!.text,["The CLI starts, but authorization is incomplete.",
    "Please identify the operator who can authorize the Bot's account.",
    "Once authorized, I can verify read access."].join("\n"));
  assert.equal(f.ledger.tasks()[0]?.phase,"closed");
  assert.match(f.ledger.tasks()[0]?.work?.result ?? "",/startup flags/u);
});

for (const viaControl of [false, true]) test("a clarified task goal renames the original card without replacing its Lead, control=" + viaControl, async t => {
  const oldTitle = "这是你的工作", newTitle = "排查编辑器发布日志";
  const id = "existing-task";
  const workRuns: Array<string | undefined> = [];
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "control") return result("control", "", { taskId:id, evidence:"The quoted work is the existing task." });
    if ((options.role === "review" || options.role === "goal-review")) return result("review", "", { accepted:true });
    if (turn.objective.includes("passed temporary review")) return result(options.role, "", { action:"reply",text:"Report ready." });
    if (options.role === "work") {
      workRuns.push(options.resume);
      return result("original-lead", "The scoped logs were checked.");
    }
    if (turn.message === "具体是排查编辑器发布日志") {
      assert.match(options.guidance ?? "", /continues the same task; change updatedTitle only when the goal changes/);
      return result("router", "", viaControl
        ? { action:"control", taskId:id, controlAction:"work", updatedTitle:"  " + newTitle + "  ", instruction:"Check only relevant logs." }
        : { action:"work", taskId:id, updatedTitle:"  " + newTitle + "  ", instruction:"Check only relevant logs." });
    }
    return result("router", "", {action:"reply",taskId:id,text:"收到，保留原任务。",updatedTitle:"不应因为普通回复改名"});
  });
  const original = message("original",oldTitle);
  f.channels.receive(original);
  f.channels.acknowledge(f.channels.nextBatch(5).map(row=>row.sequence));
  f.ledger.createTask({id,title:oldTitle,source:original});
  f.ledger.record(id,{kind:"link-session",role:"work",sessionId:"original-lead"});
  f.channels.receive(message("clarified","具体是排查编辑器发布日志","original"));
  await f.app.poll();
  await f.app.waitForControl();
  await f.app.waitForWork();
  assert.equal(f.ledger.task(id)?.title,newTitle);
  assert.equal(f.ledger.task(id)?.sessions.work,"original-lead");
  assert.equal(f.ledger.tasks().length,1);
  assert.deepEqual(workRuns,["original-lead"]);
  assert.equal(f.app.snapshot().tasks.find(task=>task.id===id)?.title,newTitle);
  assert.equal(f.ledger.events(id).filter(event=>event.kind==="add-source" && event.updatedTitle===newTitle).length,1);
  f.channels.receive(message("evidence","补一条证据","clarified"));
  await f.app.poll();
  await f.app.waitForControl();
  assert.equal(f.ledger.task(id)?.title,newTitle,"an ordinary reply must not rename the task");
});


for (const suppliedPublicText of [true, false]) test("final contact update keeps internal verification evidence out of the outward reply, publicText=" + suppliedPublicText, async t => {
  const clean = "已和测试联系人确认，资料已更新：\n• 称呼：测试联系人\n• 职责：负责发布。";
  const internal = clean + "\n\n核对证据：\n• /opt/cc-bot/data/knowledge/contacts/index.md:8\n• 来源钉钉消息 msgFixtureMint==";
  const f = await fixture(t, async (options, turn) => {
    if ((options.role === "review" || options.role === "goal-review")) {
      assert.match(options.guidance ?? "", /task goal completion/);
      assert.ok(turn.evidence?.some(x=>x.includes("index.md:8")));
      return result("contact-review", "", {accepted:true, finalApproved:true,reason:"Verified internally.",
        ...(suppliedPublicText ? {requesterReply:clean} : {})});
    }
    if (options.role === "work") return result("contact-lead",clean+"\n<review-evidence>"+internal+"</review-evidence>");
    return result("router","",{action:"work",title:"核对测试联系人资料",instruction:"核对并更新已有资料"});
  });
  f.channels.receive(message("contact-request","和测试联系人确认，更新资料"));
  await f.app.poll();
  await f.app.waitForWork();
  const task = f.ledger.tasks()[0]!;
  assert.equal(task.phase,"delivered");
  assert.equal(task.work?.result,clean);
  assert.ok(task.work?.reviewEvidence?.includes("index.md:8"));
  assert.equal(task.review?.requesterReply,undefined);
  const final = f.sent.filter(x=>x.text===clean);
  assert.equal(final.length,1);
  assert.equal(final[0]?.replyTo,"contact-request");
  assert.ok(f.sent.every(x=>!x.text.includes("/opt/")&&!x.text.includes("msgFixtureMint")));
});


test("Lead selects verification scope and keeps its direct check out of the outward result", async t => {
  const calls: string[] = [];
  const final = "已更新并回读确认。";
  const f = await fixture(t, async (options, turn) => {
    calls.push(options.role);
    if (options.role==="goal-review") return result("goal-review","",{accepted:true,goalStatus:"complete",finalApproved:true,reason:"Fixture evidence satisfies the current goal."});
    assert.match(options.guidance ?? "", /part of an ongoing conversation, not a standalone work report/);
    assert.match(options.guidance ?? "", /names, background and full task descriptions only when they help the recipient understand or act/);
    if (options.role === "router") return result("router","",{action:"work",title:"更新测试条目",instruction:"Update the requested item."});
    assert.equal(options.role,"work");
    assert.match(options.guidance ?? "",/own the task.*verified outcome/);
    assert.equal(options.teamLead,true);
    assert.ok(options.thinkMember,"the Lead may consult its optional Think member");
    assert.match(options.guidance ?? "",/configured tools and skills, task history, authorized evidence, and teammates/);
    assert.match(options.guidance ?? "",/choose another permitted route or advance independent work\. Reuse what is already verified/);
    assert.match(options.guidance ?? "",/Verify the result yourself first/);
    assert.match(options.guidance ?? "",/When further progress is blocked and the current stage has reached a material conclusion, proactively notify the task responsible person/);
    assert.match(options.guidance ?? "",/A request to the person who can resolve the blocker is separate from this update. Asking for help while the investigation is still in progress is not itself a stage conclusion. Do not repeat an unchanged update/);
    return result("lead",final + "\n<lead-verified>Fixture value was saved and returned on readback.</lead-verified>");
  });
  f.channels.receive(message("request","更新测试条目"));
  await f.app.poll(); await f.app.waitForWork();
  const task=f.ledger.tasks()[0]!;
  assert.deepEqual(calls,["router","work","goal-review"]);
  assert.equal(task.phase,"delivered");
  assert.equal(task.work?.result,final);
  assert.equal(task.review?.verifiedBy,"lead");
  assert.equal(task.sessions.review,undefined);
  assert.equal(task.review?.reason,"Fixture value was saved and returned on readback.");
  assert.ok(f.ledger.events(task.id).some(x=>x.kind==="lead-verified"));
  assert.equal(f.sent.filter(x=>x.text===final).length,1);
  assert.ok(f.sent.every(x=>!x.text.includes("Fixture value")&&!x.text.includes("lead-verified")));
});

test("ledger patrol reuses a recorded Lead verification without restarting work or content review", async t => {
  const f=await fixture(t,async({role})=>{assert.equal(role,"goal-review","Stored verification needs Goal Review but must not execute Work again");return result("goal-review","",{accepted:true,goalStatus:"complete",finalApproved:true,reason:"Fixture evidence satisfies the current goal."});});
  const source=message("historical","Record a fixture update");
  const task=f.ledger.createTask({id:"saved-verified",title:"已核验的条目更新",source});
  const at="2020-01-01T00:00:00.000Z";
  f.ledger.record(task.id,{kind:"link-session",role:"work",sessionId:"lead",at});
  f.ledger.record(task.id,{kind:"start",at});
  f.ledger.record(task.id,{kind:"work-complete",id:"existing-final",sessionId:"lead",result:"已更新。",leadVerification:"Readback returned the expected value.",at});
  assert.equal(f.app.auditUntrackedTasks("2020-01-01T00:05:00.000Z"),1);
  assert.ok(await f.app.patrol("2020-01-01T00:05:01.000Z"));
  assert.equal(f.ledger.task(task.id)?.phase,"delivered");
  assert.equal(f.ledger.task(task.id)?.review?.verifiedBy,"lead");
  assert.equal(await f.app.patrol("2020-01-01T00:05:02.000Z"),undefined);
  assert.deepEqual(f.sent.map(x=>x.text),["已更新。"]);
});

test("a planned progress check uses the task estimate session and can be explicitly replaced by a completion estimate", async t => {
  const revised = new Date(Date.now() + 180_000).toISOString();
  let checks = 0;
  const f = await fixture(t, async ({role,sessionName,readOnlyProgress}, turn) => {
    assert.equal(role, "work");
    assert.match(sessionName??"",/^cc-estimate-/);
    assert.equal(readOnlyProgress, true);
    assert.match(turn.objective, /promised progress update/);
    assert.match(turn.objective, /like a colleague in this conversation/);
    checks++;
    return result("same-lead","",{text:"权限有了，我正在对数据。应该 "+replyTimeLabel(revised)+" 前能做完。",commitments:{expectedAt:revised,checkInAt:null}});
  });
  const source = {channel:"fixture",conversationId:"test-room",messageId:"check-start"};
  const task = f.ledger.createTask({id:"initial-check",title:"Check access",source});
  f.ledger.record(task.id,{kind:"link-session",role:"work",sessionId:"same-lead"});
  const checkInAt = new Date(Date.now() - 60_000).toISOString();
  f.ledger.record(task.id,{kind:"estimate",expectedAt:checkInAt,progressOnly:true});
  f.ledger.recordReceipt({id:"initial-check:ack",taskId:task.id,source,promisedAt:checkInAt,outcome:"sent",messageId:"check-receipt"});
  await f.app.patrol(); await f.app.waitForWork();
  await f.app.patrol(); await f.app.waitForWork();
  assert.equal(checks,1);
  assert.equal(f.sent.length,1);
  assert.match(f.sent[0]!.text,/^权限有了，我正在对数据。应该 (?:明天 )?\d{1,2}:\d{2} 前能做完。$/u);
  assert.doesNotMatch(f.sent[0]!.text,/预计完成|北京时间|\n/u);
  assert.equal(f.ledger.task(task.id)?.expectedAt,revised);
  assert.equal(f.ledger.task(task.id)?.checkInAt,undefined);
});

test("multi-line evidence is available to Goal Review but is not sent to the requester", async t => {
  const privateEvidence = "Source: fixture log query, 10:00–10:05 UTC\nResponse status: success\nRedacted response: one matching record.";
  const final = "Contact confirmed and updated.";
  const f = await fixture(t, async ({role}, turn) => {
    if (role === "router") return result("router","",{action:"work",title:"Update contact",instruction:"Update verified contact."});
    if (role === "work") return result("lead",final + "\n<review-evidence>\n" + privateEvidence + "\n</review-evidence>");
    assert.equal(role,"goal-review");
    assert.ok(turn.evidence?.some(x => x.includes(privateEvidence)));
    return result("review","",{accepted:true,finalApproved:true,reason:"Checked the actual readback."});
  });
  f.channels.receive(message("update-verified-contact","Update the verified contact"));
  await f.app.poll(); await f.app.waitForWork();
  const task=f.ledger.tasks()[0]!;
  assert.equal(task.phase,"delivered");
  assert.equal(task.work?.reviewEvidence,privateEvidence);
  assert.equal(task.work?.result,final);
  assert.equal(f.sent.filter(x=>x.text===final).length,1);
  assert.ok(f.sent.every(x=>!x.text.includes(privateEvidence)));
});

test("a late blocked-report receipt updates the task detail without re-opening or re-sending", async t => {
  let queries = 0;
  const f = await fixture(t, async ({role,readOnlyProgress,guidance}, turn) => {
    if ((role === "review" || role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"The unavailable producer output prevents further checking in this attempt."});
    if (role === "router") return result("router","",{action:"work",title:"Synthetic read-only query",instruction:"Check the agreed interval"});
    if (role === "work" && !readOnlyProgress) {
      assert.match(guidance ?? "", /Trace an observed error upstream/);
      queries++;
      return result("lead","Verified one observation; the current state is still unknown."
        + "\n<review-evidence>\nSource: fixture\nScope: agreed interval\nResponse: success; one matching record\n</review-evidence>");
    }
    if ((role === "review" || role === "goal-review")) {
      assert.ok(turn.evidence?.some(x=>x.includes("Response: success; one matching record")));
      return result("review","",{accepted:true,finalApproved:false,reason:"Verified the scoped observation, not the current state."});
    }
    assert.match(turn.objective, /what input is missing, why it matters/);
    assert.match(turn.objective, /unattempted, empty or unavailable/);
    assert.match(turn.objective, /give the verified finding and concrete blocker/);
    assert.match(turn.objective, /Keep internal handoffs and evidence in the task/);
    return result("lead","",{action:"close",blockedSummary:{blocker:"Fixture blocked: the producer output wasn’t checked, so we cannot tell whether the value was generated."}});
  });
  f.channels.receive(message("fixture-readonly-source","Check the agreed interval"));
  await f.app.poll();
  await f.app.waitForWork();
  const task = f.ledger.tasks()[0]!;
  const receiptId = task.closure?.reportReceiptId;
  assert.ok(receiptId);
  const { api } = createWebAPI({
    app: f.app, channels: f.channels, ledger: f.ledger, history: { leadExecutionMilliseconds: () => null },
    dataDir: ".", workspace: ".", knowledge: { skillsDir: "." }, adapters: [], options: {}
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const detail = async () => (await api({path:"/tasks/"+task.id, query:new URLSearchParams(),method:"GET",
    base:"http://127.0.0.1",sessionId:"test",body:async()=>({})}))?.value as {state:string, closeReason:string};
  assert.equal(f.ledger.receipt(receiptId)?.outcome,"unknown");
  assert.match((await detail()).closeReason,/未确认送达/u);
  await f.app.reconcileReplies();
  assert.equal((await detail()).state,"closed");
  assert.doesNotMatch((await detail()).closeReason,/未确认送达/u);
  assert.equal(f.ledger.receipt(receiptId)?.outcome,"sent");
  assert.equal(f.sent.filter(x=>x.id===receiptId).length,1);
  assert.match(f.sent.find(x=>x.id===receiptId)!.text,/producer output wasn’t checked/u);
  assert.equal(queries,1);
});

test("progress on a closed investigation does not recycle the old evidence request", async t => {
  const roles: string[] = [];
  const oldAsk = "Need an independently verifiable log response";
  const publicText = "The validation log says the total field was missing. We still need to compare the calculation output with the submitted payload to see where it was lost; that comparison has not been run.";
  const f = await fixture(t, async (options, turn) => {
    roles.push(options.role);
    if (options.role === "router") return result("router","",{action:"task_progress",taskId:"closed-investigation"});
    assert.equal(options.resume,"original-lead");
    assert.equal(options.readOnlyProgress,true);
    assert.match(turn.objective,/the exact missing input, output or record/i);
    assert.match(turn.objective,/the observed error and verified access limits/);
    assert.match(turn.currentFacts?.join("\n") ?? "",/validation log says the total field was missing/);
    assert.doesNotMatch(turn.currentFacts?.join("\n") ?? "",new RegExp(oldAsk));
    return result("original-lead",publicText+"\n<review-evidence>\nInternal transfer details\n</review-evidence>");
  });
  const original=message("closed-source","Investigate the failure");
  const source={channel:original.channel,conversationId:original.conversationId,messageId:original.messageId};
  const id="closed-investigation";
  f.ledger.createTask({id,title:"Investigate the failure",source});
  f.ledger.record(id,{kind:"start"});
  f.ledger.record(id,{kind:"link-session",role:"work",sessionId:"original-lead"});
  f.ledger.record(id,{kind:"work-complete",sessionId:"original-lead",result:"The validation log says the total field was missing."});
  f.ledger.record(id,{kind:"close",reason:oldAsk});
  f.channels.receive(message("ask-closed-progress","What specific data is missing?",original.messageId));
  await f.app.poll(); await f.app.waitForControl();
  assert.deepEqual(roles,["router","work"]);
  assert.equal(f.ledger.task(id)?.phase,"closed");
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0]?.text,publicText);
});

test("a quoted answer from an assistance recipient continues the original Lead, not a new task", async t => {
  const contexts: string[] = [];
  const leadSessions: Array<string | undefined> = [];
  const f = await fixture(t, async (options, turn) => {
    if (options.role==="goal-review") return result("goal-review","",{accepted:true,goalStatus:"complete",finalApproved:true,reason:"Fixture evidence satisfies the goal."});
    if (options.role === "router") {
      contexts.push(turn.evidence?.join("\n") ?? "");
      if (turn.message === "I will check later.") return result("router","",{action:"ignore"});
      return result("router","",{action:"work",title:"Accidental new title",text:"Acknowledged, I will report soon.",estimateMinutes:5,
        instruction:"Use the supplied record."});
    }
    assert.equal(options.role,"work");
    assert.equal(turn.task,"existing-assistance-task");
    leadSessions.push(options.resume);
    return result("same-lead","Confirmed from the supplied record.\n<lead-verified>Read back the fixture record.</lead-verified>");
  });
  const source={channel:"fixture",conversationId:"test-room",messageId:"original-assistance-task"};
  const id="existing-assistance-task";
  f.ledger.createTask({id,title:"Original task title",source});
  f.ledger.record(id,{kind:"link-session",role:"work",sessionId:"same-lead"});
  f.ledger.recordReceipt({id:"assist-fixture",taskId:id,source,outcome:"sent",messageId:"ask-for-help",
    recipientId:"helper",purpose:"assistance",assistance:{channel:"fixture",conversationId:"test-room",
      nextStep:"Check the fixture input",checkAt:new Date(Date.now()+3600_000).toISOString(),requestedAt:new Date().toISOString()}});
  assert.equal(f.ledger.taskForAssistanceReply({...source,messageId:"ask-for-help"},"someone-else"),undefined);
  assert.equal(f.ledger.taskForAssistanceReply({...source,messageId:"ask-for-help",conversationId:"another-room"},"helper"),undefined);
  f.channels.receive({...message("courtesy-answer","I will check later.","ask-for-help"),senderId:"helper"});
  await f.app.poll(); await f.app.waitForWork();
  assert.equal(f.ledger.task(id)?.followUp?.plan.kind,"person");
  assert.equal(f.sent.length,0);
  f.channels.receive({...message("useful-answer","Here is the requested fixture input.","ask-for-help"),senderId:"helper"});
  await f.app.poll(); await f.app.waitForWork();
  assert.ok(contexts.every(s=>s.includes("confirmed assistance request for task "+id)));
  assert.deepEqual(leadSessions,["same-lead"]);
  assert.equal(f.ledger.tasks().length,1);
  const original=f.ledger.task(id)!;
  assert.equal(original.title,"Original task title");
  assert.ok(original.requirementSources?.some(item=>item.messageId==="useful-answer"));
  assert.equal(original.followUp,undefined);
  assert.equal(original.expectedAt,undefined);
  assert.deepEqual(f.sent.map(x=>x.text),["Confirmed from the supplied record."]);
  assert.equal(f.ledger.receipt(f.sent[0]!.id)?.source.messageId,source.messageId);
});

test("Lead result is not blocked by an application-created Goal Review", async t => {
  let executions=0, reviews=0;
  const f=await fixture(t,async (options,turn)=>{
    if(options.role==="router"){
      assert.equal(options.agents?.["result-ownership-reviewer"],undefined);
      return result("router","",{action:"work",title:"Report verified fixture outcome",instruction:"Read back the fixture"});
    }
    if(options.role==="work"){
      assert.equal(options.agents?.["result-ownership-reviewer"],undefined);
      executions++;
      return result("lead","Two publish attempts failed validation because the same required field was missing.\n<review-evidence>Two fixture records match; the publish validation rejected the same missing field.</review-evidence>");
    }
    assert.fail("Goal Review must be requested by Lead through native SendMessage, not created by the application");
  });
  f.channels.receive(message("ownership-source","Check the synthetic publish validation"));
  await f.app.poll();await f.app.waitForWork();
  assert.equal(executions,1);
  assert.equal(reviews,0);
  assert.equal(f.ledger.tasks()[0]?.phase,"running");
  assert.equal(f.sent.length,0);
  assert.ok(f.sent.every(x=>!x.text.includes("原因无法确定")&&!x.text.includes("Two fixture records match")));
});

test("an external wait does not cancel a public estimate update already being drafted", async t => {
  let f: Awaited<ReturnType<typeof fixture>>;
  let calls=0;
  const source={channel:"fixture",conversationId:"test-room",messageId:"original-for-estimate"};
  const expectedAt=new Date(Date.now()-60_000).toISOString(), checkAt=new Date(Date.now()+300_000).toISOString();
  f=await fixture(t,async ({role})=>{
    assert.equal(role,"work");calls++;
    f.ledger.recordReceipt({id:"helper-asked",taskId:"in-progress-estimate",source,outcome:"sent",purpose:"assistance",messageId:"assistance-sent",recipientId:"helper",
      assistance:{channel:source.channel,conversationId:source.conversationId,nextStep:"Check their answer",requestedAt:new Date().toISOString(),checkAt}});
    return result("original-lead","",{text:"Waiting for the helper; I will report again at the next promised time.",commitments:{expectedAt:null,checkInAt:checkAt}});
  });
  f.ledger.createTask({id:"in-progress-estimate",title:"Existing task",source});
  f.ledger.record("in-progress-estimate",{kind:"link-session",role:"work",sessionId:"original-lead"});
  f.ledger.record("in-progress-estimate",{kind:"estimate",expectedAt});
  f.ledger.recordReceipt({id:"old-promise",taskId:"in-progress-estimate",source,promisedAt:expectedAt,outcome:"sent",messageId:"promised"});
  await f.app.patrol();await f.app.waitForWork();
  assert.equal(calls,1);
  assert.equal(f.sent.length,1);
  assert.equal(f.ledger.task("in-progress-estimate")?.followUp?.plan.checkAt,checkAt);
  assert.equal(f.ledger.task("in-progress-estimate")?.expectedAt,undefined);
  assert.equal(f.ledger.task("in-progress-estimate")?.checkInAt,checkAt);
  assert.equal(f.ledger.nextEstimateDue(),undefined);
});

for (const supported of [true, false]) test("explicit authorization resumes the original task with the account holder's official sign-in: " + supported, async t => {
  const question="自己的账号能不能给这次查询授权？";
  const authorize="用我的账号继续这次只读查询，我自己确认登录。";
  const response=supported
    ? "用你的账号就行，你在平台上确认登录后，我接着查。"
    : "你的账号可以用，但这个环境没有你能确认登录的终端。";
  let workRuns=0;
  const f=await fixture(t,async(options,turn)=>{
    if(options.role==="goal-review") return result("goal-review","",{accepted:true,goalStatus:"complete",finalApproved:true,reason:"Fixture evidence satisfies the goal."});
    if(options.role==="router"){
      assert.match(options.guidance??"",/a non-actionable hypothetical question alone does not start authorization/i);
      assert.match(options.guidance??"",/continue the same task and check the provider-supported flow/i);
      if(turn.message===question)return result("router","",{action:"reply",text:"先看平台能不能给这次查询单独授权。"});
      assert.equal(turn.message,authorize);
      return result("router","",{action:"work",taskId:"existing-authorization",instruction:"Prepare the official sign-in for the verified requester's account"});
    }
    assert.equal(options.role,"work");
    assert.equal(options.resume,"original-lead");
    assert.equal(turn.task,"existing-authorization");
    assert.equal(turn.message,authorize);
    assert.match(options.guidance??"",/prefer that identity/i);
    assert.match(options.guidance??"",/account holder personally complete login and verification/i);
    assert.match(options.guidance??"",/separate Bot account or delegated grant is not a prerequisite/i);
    assert.match(options.guidance??"",/explicitly authorizes retaining that login, do not force sign-out/i);
    assert.match(options.guidance??"",/retaining a login does not authorize additional operations/i);
    assert.match(options.guidance??"",/do not work around the provider's verification/i);
    assert.match(options.guidance??"",/no local connections or retained production connection configuration/i);
    assert.match(options.guidance??"",/do not invent a link, completed approval, or verified access/i);
    workRuns++;
    return result("original-lead",response+"\n<lead-verified>Checked official authorization options in the synthetic fixture.</lead-verified>");
  });
  const original=message("auth-original","能查一下这个只读数据吗？");
  const source={channel:original.channel,conversationId:original.conversationId,messageId:original.messageId};
  f.ledger.createTask({id:"existing-authorization",title:"Existing read-only check",source});
  f.ledger.record("existing-authorization",{kind:"link-session",role:"work",sessionId:"original-lead"});
  f.ledger.record("existing-authorization",{kind:"close",reason:"Previous account request stopped"});
  f.channels.receive(message("auth-question",question,"auth-original"));
  await f.app.poll();await f.app.waitForWork();
  assert.equal(workRuns,0);
  assert.equal(f.ledger.task("existing-authorization")?.phase,"closed");
  f.channels.receive(message("auth-consent",authorize,"auth-question"));
  await f.app.poll();await f.app.waitForWork();
  assert.equal(workRuns,1);
  assert.equal(f.ledger.tasks().length,1);
  assert.equal(f.ledger.task("existing-authorization")?.sessions.work,"original-lead");
  assert.ok(f.sent.some(s=>s.text===response));
});

test("a short unquoted account instruction resumes the uniquely matched login task", async t => {
  const history=[
    "如果使用我的账号，是否可以使用 Example CLI 查询只读数据",
    "Example 平台使用自己的身份登录就行"
  ];
  const ask="用我的账号试试登录";
  let lead=0, refusal=0;
  const f=await fixture(t,async(o,turn)=>{
    if ((o.role === "review" || o.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"No private verification surface is available; the blocked attempt may end."});
    if(o.role==="router"){
      if(turn.message===ask){refusal++;return result("router","",{action:"reply",text:"不能使用你的个人账号"});}
      return result("router","",{action:"ignore"});
    }
    if((o.role === "review" || o.role === "goal-review"))return result("operation-review","",{accepted:true,finalApproved:false,reason:"Fixture checks capability only"});
    if(o.readOnlyProgress){
      assert.match((turn.currentFacts??[]).join(" "),/Recorded checkpoint:/);
      return result("existing-cli-lead","",{action:"close",blockedSummary:{blocker:"A private verification surface is missing.",ask:""}});
    }
    assert.equal(o.role,"work");assert.equal(o.resume,"existing-cli-lead");assert.equal(turn.task,"old-cli");assert.equal(turn.message,ask);
    assert.match(turn.objective,/Requested operation outcome: verified/);
    assert.doesNotMatch(turn.objective,/supported native tools|operation-checkpoint/);
    assert.ok(!("assignmentHint" in turn));
    assert.match((turn.history??[]).join(" "),/Example CLI/);
    lead++;
    return result("existing-cli-lead",'还没发起登录。\n<operation-checkpoint>{"stage":"not-started","nextOwner":"lead","nextStep":"Find the official private verification surface"}</operation-checkpoint>');
  });
  const origin={channel:"fixture",conversationId:"another-room",messageId:"initial-cli"};
  for(const [id,title] of [["old-cli","接入并验证 Example CLI"],["old-web","排查 Example 平台无法登录"]]){
    f.ledger.createTask({id,title,source:{...origin,messageId:"initial-"+id}});
    f.ledger.record(id,{kind:"link-session",role:"work",sessionId:id==="old-cli"?"existing-cli-lead":"existing-web"});
    f.ledger.record(id,{kind:"close",reason:"Ended earlier"});
  }
  for(const [i,text] of history.entries()){f.channels.receive(message("context-"+i,text));await f.app.poll();}
  f.channels.receive(message("authorization-confirmation",ask));
  await f.app.poll();await f.app.waitForWork();
  assert.equal(lead,1);assert.equal(refusal,0);
  assert.equal(f.ledger.tasks().length,2);
  assert.equal(f.ledger.task("old-web")?.phase,"closed");
  assert.ok(f.sent.some(x=>x.text==="A private verification surface is missing."));
  assert.equal(f.ledger.task("old-cli")?.delivery,undefined);
});

test("an account question and context from another sender never auto-start a login", async t => {
  let leads=0,questions=0;
  const f=await fixture(t,async(o,turn)=>{
    if(o.role!=="router")leads++;
    if(turn.message==="用我的账号试试登录"){
      assert.doesNotMatch((turn.history??[]).join(" "),/Example CLI/);
      questions++;
    }
    return result("router","",{action:"ignore"});
  });
  f.ledger.createTask({id:"unrelated-cli",title:"Example CLI",source:{channel:"fixture",conversationId:"test-room",messageId:"existing"}});
  f.ledger.record("unrelated-cli",{kind:"link-session",role:"work",sessionId:"existing-lead"});
  f.channels.receive({...message("third-party","Example CLI 可以用自己的账号登录"),senderId:"another-person"});await f.app.poll();
  f.channels.receive(message("hypothetical","用我的账号能登录吗？"));await f.app.poll();
  f.channels.receive(message("no-matching-context","用我的账号试试登录"));await f.app.poll();await f.app.waitForWork();
  assert.equal(questions,1);assert.equal(leads,0);assert.equal(f.ledger.tasks().length,1);
});

for (const route of ["client-dm", "team-room", "unknown", ""]) test("Lead addresses a file independently of sender and latest room: " + route, async t => {
  const calls: string[][] = [];
  const ding = new DingTalkChannel({selfSenderId:"self", directPeers:{"client-dm":"client"},groups:["team-room","support"],
    transport:{async *events(){}, async run(args){calls.push([...args]);return {ok:true,data:{messageId:"sent"}};}}});
    const file = {name:"report.txt",kind:"file"};
    let recovery = false;
	    let workRuns = 0;
  const f = await fixture(t,async (o,turn)=>{
    if(o.role==="router")return result("router","",turn.message==="Finish" ? {action:"work",taskId:"report",instruction:"Finish"} : {action:"ignore"});
    if((o.role === "review" || o.role === "goal-review"))return result("review","",{accepted:true,finalApproved:true,reason:"Checked file and audience",artifact:file});
    assert.ok(turn.currentFacts?.some(line=>line.includes("client-dm") && line.includes('"privateRecipientId":"client"')));
    const {writeFile}=await import("node:fs/promises");
    await writeFile(join(o.workspace,file.name),"fixture");
	    workRuns++;
	    if (route !== "client-dm" && route !== "team-room" && workRuns > 1) {
	      recovery = true;
	      return result("lead","Ready.\n<work-artifact>"+JSON.stringify(file)+"</work-artifact>\n<reply-route>team-room</reply-route>");
	    }
    const facts = turn.currentFacts?.join("\n") ?? "";
    if (facts.includes("selected result destination is unavailable") || facts.includes("final delivery did not reach") ||
        turn.message.includes("selected result destination is unavailable") || turn.message.includes("final delivery did not reach")) {
      recovery = true;
      return result("lead","Ready.\n<work-artifact>"+JSON.stringify(file)+"</work-artifact>\n<reply-route>team-room</reply-route>");
    }
    return result("lead","Ready.\n<work-artifact>"+JSON.stringify(file)+"</work-artifact>\n<reply-route>"+route+"</reply-route>");
  },undefined,undefined,undefined,undefined,undefined,false,{},ding);
  const add=async (conversationId:string,id:string,senderId:string)=>{
    const ref={channel:ding.id,conversationId,messageId:id};
    f.channels.receive({...message(id,id),...ref,senderId});await f.app.poll();return ref;
  };
  const source=await add("team-room","authorize","manager");
  f.ledger.createTask({id:"report",title:"Fixture",source});
  f.ledger.record("report",{kind:"add-source",source,requirement:true,resultDelivery:{kind:"artifact",source,revision:"1"}});
  for (const actor of ["client","self"]) f.ledger.record("report",{kind:"add-source",source:await add("client-dm",actor,actor)});
  f.ledger.record("report",{kind:"link-session",role:"work",sessionId:"lead"});
  f.ledger.record("report",{kind:"add-source",source:await add("support","note","helper")});
  await add("support","Finish","helper");await f.app.waitForWork();
    const expected=route==="client-dm"?[["--chat-id","client-dm"]]:[["--group","team-room"]];
  assert.deepEqual(calls.map(args=>args.slice(4,6)),expected);
  if(expected.length){assert.ok(calls[0]?.includes("--file"));assert.equal(f.ledger.task("report")?.phase,"delivered");}
  else assert.equal(f.ledger.task("report")?.interruption?.reason,"delivery-failed");
});

test("legacy DingTalk request without a peer has no confirmed artifact target", async t => {
  const calls: string[][] = [];
  const ding = new DingTalkChannel({selfSenderId:"bot", transport:{async *events(){}, async run(args){calls.push([...args]);}}});
  const initial = {...message("start", "Send the fixture file"), channel:ding.id, conversationId:"legacy-dm"};
  let facts = "";
	  let workRuns = 0;
  const f = await fixture(t, async (o, turn) => {
    if (o.role === "router") return result("router", "", turn.message === initial.text ? {action:"ignore"} :
      {action:"work", taskId:"legacy", instruction:turn.message, resultDelivery:"artifact"});
    const artifact = {name:"report.txt", kind:"file"};
    if ((o.role === "review" || o.role === "goal-review")) return result("review", "", {accepted:true, finalApproved:true, reason:"Checked file", artifact});
    const hook = o.hooks!.PreToolUse!.find(item => item.matcher === "^Agent$")!.hooks[0]!;
    const output = await hook({hook_event_name:"PreToolUse", tool_input:{subagent_type:"control-facts", prompt:"Where will the file go?"}});
    facts = output.hookSpecificOutput.updatedInput.prompt;
    const {writeFile} = await import("node:fs/promises");
    await writeFile(join(o.workspace, artifact.name), "fixture");
	    workRuns++;
	    if (workRuns > 1)
	      return result("lead", "No confirmed artifact destination.", {decision:{kind:"quiet_close",reason:"No confirmed artifact destination."}});
	    if ((turn.currentFacts?.join("\n") ?? "").includes("final delivery did not reach") ||
	        (turn.currentFacts?.join("\n") ?? "").includes("selected result destination is unavailable"))
	      return result("lead", "No confirmed artifact destination.", {decision:{kind:"quiet_close",reason:"No confirmed artifact destination."}});
    return result("lead", `Ready.\n<work-artifact>${JSON.stringify(artifact)}</work-artifact>`);
  }, undefined, undefined, undefined, undefined, undefined, false, {}, ding);
  f.channels.receive(initial); await f.app.poll();
  const {channel, conversationId, messageId} = initial;
  f.ledger.createTask({id:"legacy", title:"Fixture", source:{channel, conversationId, messageId}});
  f.ledger.record("legacy", {kind:"link-session", role:"work", sessionId:"lead"});
  f.channels.receive({...initial, messageId:"resume", text:"Continue this fixture; send the file here"});
  await f.app.poll(); await f.app.waitForWork();
  assert.match(facts, /"artifactTarget":"unconfirmed"/);
  assert.equal(f.ledger.task("legacy")?.interruption?.reason, "delivery-failed");
  assert.deepEqual(calls, []);
});

for (const sameSender of [true,false]) test("Lead can choose a room regardless of sender: "+sameSender,async t=>{
 const initial=message("original-in-old-room","Start the fixture");
 const fresh={...message("continue-in-new-room","Continue this fixture"),conversationId:"new-room",senderId:sameSender?initial.senderId:"different-sender"};
 const f=await fixture(t,async({role,resume},turn)=>{
   if(role==="goal-review") return result("goal-review","",{accepted:true,goalStatus:"complete",finalApproved:true,reason:"Fixture evidence satisfies the current goal."});
   if(role==="router")return result("router","",turn.message===fresh.text?{action:"work",taskId:"continued-task",instruction:fresh.text}:{action:"ignore"});
   assert.equal(role,"work");assert.equal(resume,"existing-lead");
   return result("existing-lead","Checked.\n<lead-verified>fixture checked</lead-verified>\n<reply-route>new-room</reply-route>");
 });
 const source={channel:initial.channel,conversationId:initial.conversationId,messageId:initial.messageId};
 f.channels.receive(initial);await f.app.poll();
 f.ledger.createTask({id:"continued-task",title:"Fixture",source});
 f.ledger.record("continued-task",{kind:"link-session",role:"work",sessionId:"existing-lead"});
 f.ledger.record("continued-task",{kind:"close",reason:"Earlier work done"});
 f.channels.receive(fresh);await f.app.poll();await f.app.waitForWork();
 assert.equal(f.sent.length,1);
 assert.equal(f.sent[0]?.conversationId,fresh.conversationId);
 assert.equal(f.sent[0]?.replyTo,fresh.messageId);
 assert.deepEqual(f.ledger.task("continued-task")?.source,source,"old source is kept as history, not overwritten");
 assert.equal(f.ledger.task("continued-task")?.phase,"delivered");
});

for(const route of ["new-room","test-room"] as const) test("Lead chooses one verified delivery route: "+route, async t=>{
  const original=message("initial-route","Start the fixture"), fresh={...message("current-route","Continue this fixture"),conversationId:"new-room"};
  const f=await fixture(t, async (o,turn)=>{
    if(o.role==="goal-review") return result("goal-review","",{accepted:true,goalStatus:"complete",finalApproved:true,reason:"Fixture evidence satisfies the current goal."});
    if(o.role==="router")return result("router","",turn.message===fresh.text?{action:"work",taskId:"route-choice",instruction:fresh.text}:{action:"ignore"});
    return result("existing-lead","Checked.\n<lead-verified>Fixtures checked</lead-verified>\n<reply-route>"+route+"</reply-route>");
  });
  f.channels.receive(original);await f.app.poll();
  f.ledger.createTask({id:"route-choice",title:"Fixture",source:{channel:original.channel,conversationId:original.conversationId,messageId:original.messageId}});
  f.ledger.record("route-choice",{kind:"link-session",role:"work",sessionId:"existing-lead"});
  f.channels.receive(fresh);await f.app.poll();await f.app.waitForWork();
  const reply=f.sent.filter(x=>x.text==="Checked.");
  assert.equal(reply.length,1);
  assert.equal(reply[0]?.replyTo,route==="new-room"?fresh.messageId:original.messageId);
  assert.equal(f.sent.length,1);
  assert.equal(f.ledger.task("route-choice")?.phase,"delivered");
});

test("a quoted headless-login question carries the same requester's prior account context through Router and Lead", async t => {
  const consent = "Handler 用我授权的钉钉账号，登录我自己确认";
  const earlier = "Handler 支持哪种登录方式？";
  const ask = "无头登录方式";
  const other = "另一个人声明可以使用他的账号";
  const answer = "服务器不用开浏览器。可以用你授权的钉钉账号，由你在钉钉扫码并确认。我还没启动登录。";
  let lead = 0;
  const f = await fixture(t, async (options, turn) => {
    if (options.role==="goal-review") return result("goal-review","",{accepted:true,goalStatus:"complete",finalApproved:true,reason:"Fixture evidence satisfies the current goal."});
    if (options.role === "router" && turn.message !== ask) return result("router", "", { action:"ignore" });
    assert.match((turn.history ?? []).join("\n"), /Handler 用我授权的钉钉账号/);
    assert.doesNotMatch((turn.history ?? []).join("\n"), /另一个人声明/);
    assert.match(options.guidance ?? "", /dedicated account is not required/);
    if (options.role === "router") return result("router", "", { action:"work", taskId:"login-info", instruction:"Explain headless sign-in only; do not initiate login." });
    assert.equal(options.role,"work");
    assert.equal(options.resume,"existing-login-lead");
    assert.match(turn.objective,/do not initiate login/);
    lead++;
    return result("existing-login-lead",answer + "\n<lead-verified>Fixture checked the documented method; no login was started.</lead-verified>");
  });
  const initial = message("login-method", earlier);
  const source = {channel:initial.channel,conversationId:initial.conversationId,messageId:initial.messageId};
  f.ledger.createTask({id:"login-info",title:"验证 Handler CLI 登录方式",source});
  f.ledger.record("login-info",{kind:"link-session",role:"work",sessionId:"existing-login-lead"});
  f.ledger.record("login-info",{kind:"close",reason:"Earlier inquiry complete"});
  f.channels.receive(message("account-choice",consent)); await f.app.poll();
  f.channels.receive({...message("other-account",other),senderId:"other"}); await f.app.poll();
  f.channels.receive(initial); await f.app.poll();
  f.channels.receive({...message("earlier-answer","先看服务器支持什么登录方式","login-method"), own:true}); await f.app.poll();
  f.channels.receive(message("headless-method",ask,"earlier-answer")); await f.app.poll(); await f.app.waitForWork();
  assert.equal(lead,1);
  assert.equal(f.ledger.tasks().length,1);
  assert.ok(f.sent.some(sent => sent.text === answer));
});

for (const mode of ["correct", "reject", "stale", "substitute"] as const) test("Goal Review judges completion without approving or rewriting reply text: " + mode, async t => {
  const draft = "The capability check is complete; no login was started.";
  let seen = 0, outbound = 0, contentReviews = 0;
  const f = await fixture(t, async (o,turn) => {
    if (o.role === "router") return result("router","",{action:"work",title:"Verify capability",instruction:turn.message});
    if (o.role === "goal-review") {
      assert.match(turn.currentFacts?.join(" ") ?? "", /capability check is complete/);
      seen++;
      if (mode === "stale") f.ledger.record(f.ledger.tasks()[0]!.id,{
        kind:"add-source", source:{...message("new-scope","Changed acceptance criterion")}, requirement:true
      });
      return result("goal-review","",{accepted:mode!=="reject",goalStatus:mode==="reject"?"partial":"complete",finalApproved:mode!=="reject",
        ...(mode==="substitute" && {requesterReply:"Not the Lead result"}),
        reason:mode==="reject"?"Required evidence is missing.":"The capability check satisfies the goal."});
    }
    assert.equal(o.role,"work");
    return result("lead",draft + "\n<lead-verified>Checked capabilities, no login started.</lead-verified>");
  }, undefined, send => {
    if (send.id.endsWith(":delivery")) {
      assert.equal(seen,1);
      assert.equal(send.text,draft);
      outbound++;
    }
  }, undefined, async () => {
    contentReviews++;
    assert.fail("A content review must not run for task result delivery");
  });
  f.channels.receive(message("goal-review-check","Verify whether the capability is available"));
  await f.app.poll(); await f.app.waitForWork();
  assert.equal(seen,1);
  assert.equal(contentReviews,0);
  assert.equal(outbound,mode==="correct"||mode==="substitute"?1:0);
  if (mode === "reject") assert.equal(f.ledger.tasks()[0]?.interruption?.reason,"goal-review-rejected");
});

for (const action of ["reply","ignore"] as const) test("Router's final action alone determines whether the channel replies: " + action, async t => {
  const final = "Today it is ready.";
  let decisions=0;
  const f=await fixture(t,async ({role})=>{
    assert.equal(role,"router");
    decisions++;
    return result("router","",action==="reply" ? {action,text:final,replyTo:"direct-review",mentions:["operator","person-b"]} : {action});
  },undefined,undefined,undefined,async()=>{
    assert.fail("The host cannot substitute a reviewer draft for Router's final decision");
  });
  f.channels.receive(message("direct-review","Is it ready today?"));
  await f.app.poll();
  assert.equal(decisions,1);
  assert.equal(f.ledger.tasks().length,0);
  assert.deepEqual(f.sent.map(({replyTo,mentions,text})=>[replyTo,mentions,text]),action==="reply" ? [["direct-review",["person-b"],final]] : []);
});

test("Router acknowledges a meaningful outcome once and still answers a new question", async t => {
  const outcome = "The migration finished.", followOn = "Nothing else on that.", question = "When is the next rollout?";
  const acknowledgment = "\u597d\u7684\uff0c\u8f9b\u82e6\u4e86";
  let decisions = 0;
  const f = await fixture(t, async (options, turn) => {
    assert.equal(options.role,"router");
    assert.match(options.guidance??"", /like a teammate/);
    decisions++;
    if (turn.message === followOn || turn.message === question) {
      assert.ok(turn.history?.some(item => item.includes(outcome) && item.includes('"priorReplyConfirmed":true')));
    }
    if (turn.message === followOn) return result("router","",{action:"ignore"});
    return result("router","",{action:"reply",text:turn.message === outcome ? acknowledgment : "Tomorrow."});
  });
  for (const [id, text] of [["outcome",outcome],["follow-on",followOn],["question",question]]) {
    f.channels.receive(message(id!,text!));
    await f.app.poll();
  }
  assert.equal(decisions,3);
  assert.deepEqual(f.sent.map(({replyTo,text})=>[replyTo,text]),[["outcome",acknowledgment],["question","Tomorrow."]]);
  assert.equal(f.channels.store.pendingCount(),0);
  assert.equal(f.ledger.tasks().length,0);
});

test("Router sees relevant participants in the source conversation, not another room", async t => {
  const earlier = "The release was paused pending finance approval.";
  const decision = "Finance approved the release this morning.";
  const note = "The checklist is in the release ticket.";
  const elsewhere = "Unrelated private conversation detail.";
  const question = "So can we release now?";
  let answered = false;
  const assertContext = (history: string[] | undefined) => {
    const all = (history ?? []).join("\n");
    assert.ok(all.includes(earlier) && all.includes(decision) && all.includes(note));
    assert.ok(all.indexOf(earlier) < all.indexOf(decision));
    assert.ok(all.includes('"speaker":"Finance"') && all.includes('"sameSender":false'));
    assert.ok(!all.includes(elsewhere));
  };
  const f = await fixture(t, async (options,turn) => {
    assert.equal(options.role,"router");
    if (turn.message !== question) return result("router","",{action:"ignore"});
    assertContext(turn.history);
    answered = true;
    assert.match(options.guidance??"", /authorized conversation history.*ask only for a decision-changing fact/);
    assert.match(options.guidance??"", /Choose one owner per message.*do not also delegate/);
    assert.match(options.guidance??"", /Lead sends its own outward task messages directly through ChannelGateway.*must not forward Lead messages/);
    return result("router","",{action:"reply",text:"Yes, finance approved."});
  });
  for(const entry of [message("paused",earlier),{...message("private",elsewhere),conversationId:"other-room"},
    {...message("approval",decision,"paused"),senderId:"finance",senderName:"Finance"},
    {...message("note",note),senderId:"colleague"},message("ready",question)]) {
    f.channels.receive(entry);
    await f.app.poll();
  }
  assert.equal(answered,true);
  assert.deepEqual(f.sent.map(({replyTo,text})=>[replyTo,text]),[["ready","Yes, finance approved."]]);
});

test("the original Lead classifies same-task messages across channels before changing requirements or replying", async t => {
  const taskId="task-message-transfer", origin={...message("original-intake","Deploy revision A."),channel:"web",conversationId:"primary",senderId:"console-operator"};
  const status="Is work still queued?", context="Here is the reference note, no action needed.", clarification="Does this still use revision A?", change="Switch to revision B.", resume="The blocker is resolved. Continue revision B.";
  let executions=0;const classifications:string[]=[];
  const f=await fixture(t,async (o,turn)=>{
    if(o.role==="router"){
      assert.match(o.guidance??"",/explicit request to execute now, choose lead/);
      return result("router","",turn.message===origin.text?{action:"ignore"}:turn.message===change
        ? {action:"work",taskId,instruction:"Use revision B.",updatedTitle:"Deploy revision B"}
        : {action:turn.message===status?"task_progress":"task_message",taskId,text:"Do not send Router-authored text"});
    }
    assert.equal(o.role,"work");assert.equal(o.resume,"task-lead");
    if(o.readOnlyProgress){
      classifications.push(turn.message);
      if(turn.message===resume){assert.equal(o.readTaskEvidence,true);return result("task-lead","",{kind:"request",action:"work",instruction:"Continue revision B."});}
      if(turn.message===status)return result("task-lead","",{kind:"status",action:"reply",text:"It is queued.",replyRoute:"fixture-private"});
      if(turn.message===context)return result("task-lead","",{kind:"supplement",action:"observe"});
      if(turn.message===clarification)return result("task-lead","",{kind:"clarification",action:"reply",text:"Yes, revision A.",replyRoute:"fixture-private"});
      assert.fail("A clearly assigned action must not start a classification turn");
    }
    executions++;assert.ok(["Use revision B.","Continue revision B."].includes(turn.objective));
    return result("task-lead","Revision B verified.\n<lead-verified>Verified the synthetic outcome.</lead-verified>\n<reply-route>fixture-private</reply-route>");
  },undefined,undefined,undefined,undefined,undefined,true,{},true);
  f.channels.receive(origin);await f.app.poll();
  f.ledger.createTask({id:taskId,title:"Deploy revision A",source:{channel:origin.channel,conversationId:origin.conversationId,messageId:origin.messageId}});
  f.ledger.record(taskId,{kind:"link-session",role:"work",sessionId:"task-lead"});
  const add=async(id:string,text:string)=>{f.channels.receive({...message(id,text),channel:"dingtalk",conversationId:"fixture-private"});await f.app.poll();await f.app.waitForControl();await f.app.waitForWork();};
  await add("status",status);assert.deepEqual(f.sent.map(x=>[x.channel,x.replyTo,x.text]),[["dingtalk","status","It is queued."]]);
  await add("context",context);assert.equal(f.sent.length,1);
  await add("clarification",clarification);
  assert.deepEqual(f.sent.map(x=>[x.channel,x.replyTo,x.text]),[["dingtalk","status","It is queued."],["dingtalk","clarification","Yes, revision A."]]);
  assert.deepEqual(f.ledger.task(taskId)?.requirementSources,undefined);
  await add("change",change);
  assert.deepEqual(classifications,[status,context,clarification]);assert.equal(executions,1);assert.equal(f.ledger.tasks().length,1);
  const task=f.ledger.task(taskId);assert.equal(task?.title,"Deploy revision B");
  assert.deepEqual(task?.requirementSources?.map(x=>x.messageId),["change"]);
  await add("resume",resume);
  assert.deepEqual(classifications,[status,context,clarification,resume]);
  assert.equal(executions,2);assert.equal(f.ledger.tasks().length,1);
});

for (const informational of [true,false]) test("Goal Review separates an environment probe from execution and an unfinished action from delivery: "+informational, async t => {
  const draft = "没开交互终端，所以命令启动不了。请你自己在服务器运行。";
  const approved = "我只检查了终端，没运行命令。还需要一个你能自己完成确认的入口。";
  const cast = (event: object) => event as SDKMessage;
  const f = await fixture(t, async (o,turn,observe) => {
    if(o.role==="router")return result("router","",{action:"work",title:"通过官方流程准备登录",instruction:"Use the official method"});
    if(o.role==="goal-review"){
      const facts=turn.currentFacts?.join("\n")??"";
      assert.match(facts,/Observed Work tool receipts/);
      assert.match(facts,/"tool":"Bash","outcome":"tool-returned"/);
      assert.doesNotMatch(facts,/fixture-secret-probe|fixture-private-output/);
      return result("goal-review","",{accepted:informational,goalStatus:informational?"complete":"partial",finalApproved:informational,reason:"A probe is not execution evidence."});
    }
    assert.equal(o.role,"work");
    assert.match(o.guidance ?? "", /An environment probe.*is not proof/);
    assert.match(o.guidance ?? "", /Do not ask the requester to run a command you can run/);
    observe?.(cast({type:"assistant",message:{content:[{type:"tool_use",id:"probe",name:"Bash",input:{command:"fixture-secret-probe"}}]}}));
    observe?.(cast({type:"user",message:{content:[{type:"tool_result",tool_use_id:"probe",content:"fixture-private-output",is_error:false}]}}));
    return result("lead",(informational?approved:draft)+"\n<lead-verified>Only terminal availability was checked.</lead-verified>");
  },undefined,undefined,undefined,async()=>assert.fail("No content review"))
  f.channels.receive(message("official-login",informational?"查一下官方登录流程是怎么开始的":"发起官方登录，之后我来确认"));
  await f.app.poll(); await f.app.waitForWork();
  assert.deepEqual(f.ledger.tasks()[0]?.work?.toolReceipts,[{id:"probe",tool:"Bash",outcome:"tool-returned"}]);
  assert.equal(f.sent.some(x=>x.text===approved),informational);
  assert.ok(!f.sent.some(x=>x.text===draft));
  if(!informational)assert.equal(f.ledger.tasks()[0]?.interruption?.reason,"goal-review-rejected");
});

for(const [state, finalApproved] of [["probe",false],["waiting",false],["verified",true],["probe",true],["waiting",true]] as const)test("model review controls final delivery with optional operation evidence: "+state+"/"+finalApproved,async t=>{
  const cast=(event:object)=>event as SDKMessage;
  let outcomeReview=0;
  const f=await fixture(t,async(o,turn,observe)=>{
    if(o.role==="router")return result("router","",{action:"work",title:"Connect an external service",instruction:"Complete and verify the connection",operationGoal:"verified"});
    if((o.role === "review" || o.role === "goal-review")){outcomeReview++;return result("review","",{accepted:true,finalApproved,reason:"Fixture verdict"});}
    if(o.readOnlyProgress){
      assert.match((turn.currentFacts??[]).join(" "),/Recorded checkpoint:/);
      return result("original-lead","",{action:"follow_up",followUp:{kind:"time",nextStep:"Check the named provider confirmation",assignee:"lead",checkAt:"2090-01-01T00:00:00Z"}});
    }
    assert.match(turn.objective,/Requested operation outcome: verified/);
    observe?.(cast({type:"assistant",message:{content:[{type:"tool_use",id:"observed-call",name:"Bash",input:{}}]}}));
    observe?.(cast({type:"user",message:{content:[{type:"tool_result",tool_use_id:"observed-call",content:"redacted",is_error:false}]}}));
    const operation=state==="probe"?{stage:"verified",nextOwner:"none",nextStep:"Treated a probe as completion",receiptId:"not-observed"}
      :state==="waiting"?{stage:"started",nextOwner:"requester",nextStep:"Confirm the provider prompt",receiptId:"observed-call"}
      :{stage:"verified",nextOwner:"none",nextStep:"Read back the resulting connection",receiptId:"observed-call"};
    return result("original-lead","Verified connection\n<operation-checkpoint>"+JSON.stringify(operation)+"</operation-checkpoint>\n<lead-verified>Not an independent check.</lead-verified>");
  });
  f.channels.receive(message("operation-"+state,"Connect and verify this service."));
  await f.app.poll();await f.app.waitForWork();
  const task=f.ledger.tasks()[0]!;
  assert.equal(task.operationGoal,"verified");
  assert.equal(outcomeReview,1,"Lead self-check cannot bypass evidence review for an external operation");
  assert.equal(task.work?.operation?.stage,state==="probe"?undefined:state==="waiting"?"started":"verified");
  assert.equal(task.phase,finalApproved?"delivered":"running");
  assert.equal(Boolean(task.followUp),!finalApproved,"interim model decision keeps its tracked next step");
  assert.equal(task.review?.finalApproved,finalApproved);
  assert.equal(f.sent.filter(s=>s.text==="Verified connection").length,finalApproved?1:0);
  assert.ok(!f.sent.some(s=>s.text.includes("operation-checkpoint")));
});

test("a fresh native request no longer inherits an expired attempt's wait instruction", async t=>{
  const id="expired-operation", fresh="Start the login";
  let attempts=0;
  const f=await fixture(t,async (o,turn)=>{
    if(o.role==="router") return result("router","",{action:"ignore"});
    if((o.role === "review" || o.role === "goal-review")) return result("review","",{accepted:true,finalApproved:false,reason:"fixture stops here"});
    if(o.readOnlyProgress) return result("original-lead","",{action:"close",blockedSummary:{blocker:"Fixture stopped."}});
    assert.equal(o.resume,"original-lead","the original Lead receives the explicit new attempt and expiry facts");
    assert.equal(turn.message,fresh);
    assert.deepEqual(turn.operationAttempt,{prior:"expired",request:"new-input",expiresAt:"2025-01-01T00:00:00.000Z"});
    assert.match((turn.currentFacts??[]).join(" "),/Previous operation attempt: expired/);
    assert.match((turn.currentFacts??[]).join(" "),/requester can view the original native tool output/);
    assert.match((turn.history??[]).join(" "),/History from an ended attempt; not a current instruction to keep that attempt waiting: Do not start a second attempt/);
    attempts++;
    return result("original-lead","No result from test fixture.\n<operation-checkpoint>"+JSON.stringify({stage:"not-started",nextOwner:"lead",nextStep:"Fixture stopped."})+"</operation-checkpoint>");
  },undefined,undefined,undefined,undefined,undefined,true);
  const original=message("origin-expired","Use my own account and do not query business data.");
  const scope=(entry:InboundMessage)=>({channel:entry.channel,conversationId:entry.conversationId,messageId:entry.messageId});
  f.channels.receive(original);
  await f.app.poll();
  f.ledger.createTask({id,title:"Log in to the official client",source:scope(original)});
  f.ledger.record(id,{kind:"operation-goal",goal:"verified"});
  const old={...message("expired-instruction","Do not start a second attempt until I approve this code."),occurredAt:Date.parse("2024-12-31T23:55:00Z")};
  f.channels.receive(old); await f.app.poll();
  f.ledger.record(id,{kind:"add-source",source:scope(old),requirement:true});
  f.ledger.record(id,{kind:"link-session",role:"work",sessionId:"original-lead"});
  f.ledger.record(id,{kind:"start"});
  f.ledger.record(id,{kind:"work-complete",sessionId:"original-lead",result:"Prior device challenge.",operation:{
    stage:"started",nextOwner:"requester",nextStep:"Confirm the prior request.",receiptId:"fixture",
    authorization:{verificationUrl:"https://example.test",userCode:"EXPIRED-FIXTURE",expiresAt:"2025-01-01T00:00:00.000Z",presentation:"originating-client"}
  }});
  f.ledger.record(id,{kind:"close",reason:"Expired."});
  f.channels.receive({...message("fresh-operation",fresh),channel:"web",senderId:"console-operator",
    operatorTaskInput:{taskId:id,sessionId:"original-lead"}});
  await f.app.poll(); await f.app.waitForWork();
  assert.equal(attempts,1);
  assert.equal(f.ledger.tasks().length,1);
});

test("a fresh action does not wait for Control on the superseded disposition", {timeout:5000}, async t => {
  const originalText="Start fixture operation", fresh="Continue fixture operation now";
  const entering=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let controls=0; const actions:string[]=[];
  const f=await fixture(t, async(o,turn)=>{
    if(o.role==="router") return result("router","",{action:"work",title:"Fixture operation",instruction:turn.message,operationGoal:"verified"});
    if(o.role==="control") { controls++;return result("control","No facts needed"); }
    if((o.role === "review" || o.role === "goal-review")) return result("review","",{accepted:true,finalApproved:false,reason:"Not yet delivered."});
    if(o.readOnlyProgress){
      if(actions.length===1){ entering.resolve();await release.promise;return result("lead","",{action:"control",instruction:"Look up the obsolete result"}); }
      return result("lead","",{action:"close",blockedSummary:{blocker:"The fixture is done."}});
    }
    actions.push(turn.message);
    return result("lead","Fixture state.\n<operation-checkpoint>"+JSON.stringify({stage:"not-started",nextOwner:"lead",nextStep:"Fixture state"})+"</operation-checkpoint>");
  },undefined,undefined,undefined,undefined,undefined,true);
  f.channels.receive(message("old-action",originalText));
  await f.app.poll();
  await entering.promise;
  const task=f.ledger.tasks()[0]!;
  try{
    f.channels.receive({...message("fresh-select",fresh),channel:"web",senderId:"console-operator",operatorTaskInput:{taskId:task.id,sessionId:"lead"}});
    await f.app.poll();
  }finally{release.resolve();}
  await f.app.waitForWork();
  assert.deepEqual(actions,[originalText,fresh]);
  assert.equal(controls,0);
});

test("Router acknowledgment is sent without review and the Lead starts", {timeout:5000}, async t=>{
  let acceptanceReviews=0; const started=Promise.withResolvers<void>();
  const f=await fixture(t, async (o,turn)=>{
    if(o.role==="router") return result("router","",{action:"lead",title:"Authorized action",text:"我来处理。",instruction:"Run the official client.",operationGoal:"verified",estimateMinutes:4});
    if((o.role === "review" || o.role === "goal-review")) return result("review","",{accepted:true,finalApproved:false,reason:"Fixture confirmed an outstanding user action."});
    if(o.readOnlyProgress) return result("lead","",{action:"close",instruction:"Fixture stopped."});
    started.resolve();
    return result("lead","I started the task.\n<operation-checkpoint>"+JSON.stringify({stage:"not-started",nextOwner:"lead",nextStep:"Fixture ended."})+"</operation-checkpoint>");
  },undefined,undefined,undefined,async(_o,turn)=>{
    if(turn.currentFacts?.includes("Reply purpose: acceptance")){
      acceptanceReviews++;
      return result("reply-review","",{accepted:false,text:"",reason:"No unsupported ETA."});
    }
    return result("reply-review","",{accepted:true,text:turn.message,reason:"Fixture"});
  });
  f.channels.receive(message("work-with-rejected-ack","Start the authorized task"));
  const poll=f.app.poll();
  await poll;
  await Promise.race([started.promise,f.app.waitForWork().then(()=>assert.fail("Lead did not start after acceptance"))]);
  await f.app.waitForWork();
  assert.ok(f.ledger.tasks()[0]?.sessions.lead);
  assert.equal(acceptanceReviews,0);
  assert.ok(f.sent.some(intent=>intent.id.endsWith(":ack")));
});

test("stale review recovery cannot reopen the Lead after a newer operation result", {timeout:6000}, async t=>{
  const first="Start operation", fresh="Start a new attempt", url="https://example.test/device?client=cli", code="NATIVE-NEW-TEST";
  const pending=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const calls:string[]=[];
  let reviewed=0;
  const privateRoute:ChannelAdapter["privateRecipient"]=actor=>actor==="operator"?{channel:"fixture",conversationId:"operator-dm",recipientId:actor}:undefined;
  const f=await fixture(t,async(o,turn,observe)=>{
    if(o.role==="router")return result("router","",{action:"work",title:"Authorized operation",instruction:turn.message,operationGoal:"verified"});
    if((o.role === "review" || o.role === "goal-review")){
      if(++reviewed===1){pending.resolve();await release.promise;return result("review","",{accepted:false,reason:"Old result needs rework"});}
      return result("review","",{accepted:true,reason:"The native client returned a user challenge.",finalApproved:false,authorizationHandoffApproved: o.reviewScope === "outward"});
    }
    calls.push(turn.message);
    if(turn.message===first) return result("original-lead","Old result.\n<operation-checkpoint>"+JSON.stringify({stage:"not-started",nextOwner:"lead",nextStep:"Old attempt only."})+"</operation-checkpoint>");
    assert.equal(turn.message,fresh);
    observe?.({type:"assistant",message:{content:[{type:"tool_use",id:"issued",name:"Bash"}]}} as SDKMessage);
    observe?.({type:"user",message:{content:[{type:"tool_result",tool_use_id:"issued",content:"Visit "+url+" and compare "+code}]}} as SDKMessage);
    return result("original-lead","Awaiting the account holder.\n<operation-checkpoint>"+JSON.stringify({stage:"started",nextOwner:"requester",nextStep:"Confirm the current official challenge.",receiptId:"issued",authorization:{verificationUrl:url,userCode:code,expiresAt:new Date(Date.now()+120000).toISOString(),presentation:"originating-client"}})+"</operation-checkpoint>");
  },undefined,undefined,undefined,undefined,privateRoute,true);
  f.app.setAssistanceFallbackChannel("fixture","operator-dm",true);
  f.channels.receive(message("earlier-operation",first));
  await f.app.poll();await pending.promise;
  const id=f.ledger.tasks()[0]!.id;
  try{
    f.channels.receive({...message("new-request",fresh),channel:"web",senderId:"console-operator",operatorTaskInput:{taskId:id,sessionId:"original-lead"}});
    await f.app.poll();
  }finally{release.resolve();}
  await f.app.waitForWork();
  assert.deepEqual(calls,[first,fresh]);
  assert.equal(f.sent.filter(m=>m.text.includes(code)).length,1);
  assert.equal(f.ledger.task(id)?.work?.result, "Awaiting the account holder.");
  assert.equal(f.ledger.task(id)?.followUp?.plan.kind,"person");
  assert.equal(f.ledger.task(id)?.work?.operation?.stage,"started");
});

test("a recall while Router is deciding does not launch the withdrawn request", async t => {
  const entered = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>();
  let works = 0;
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "router" && turn.message === "Start the withdrawn operation") {
      entered.resolve(); await proceed.promise;
      return result("router", "", {action:"lead", title:"Should not exist", operationGoal:"started"});
    }
    if (options.role === "lead") works++;
    return result("router","",{action:"ignore"});
  });
  const original = message("withdrawn", "Start the withdrawn operation");
  f.channels.receive(original);
  const active = f.app.poll();
  await entered.promise;
  f.channels.receive({...original, kind:"recall", text:"", revision:"recall"});
  proceed.resolve();
  await active; await f.app.waitForWork();
  assert.equal(works, 0);
  assert.equal(f.ledger.tasks().length, 0);
});

test("two review rejections on unchanged requirements turn into a Lead disposition, not another execution", async t => {
  let executions=0,judgments=0,decisions=0;
  const closeText="The current client answers, but it does not show which account signed in.";
  const f=await fixture(t,async(o,turn)=>{
    if ((o.role === "review" || o.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"The same unavailable evidence cannot be recovered; end this attempt, not a successful operation."});
    if(o.role==="router")return result("router","",{action:"work",title:"Verify client",instruction:"Check the account."});
    if((o.role === "review" || o.role === "goal-review")){
      judgments++;
      return result("review","",{accepted:false,finalApproved:false,reason:"No account identity in the provider output."});
    }
    if(o.readOnlyProgress && turn.objective.includes("another automatic retry")){
      decisions++;
      return result("lead","",{action:"close",text:closeText});
    }
    if(o.role==="work") { executions++;return result("lead","The client responded without an account name."); }
    throw Error("Unexpected role");
  },undefined,undefined,undefined,async(_,turn)=>result("reply-review","",{accepted:true,text:turn.message,reason:"Matches the gap."}));
  f.channels.receive(message("stalled-review","Verify the client account."));
  await f.app.poll();await f.app.waitForWork();
  const task=f.ledger.tasks()[0]!;
  assert.equal(executions,2);
  assert.equal(judgments,2);
  assert.equal(decisions,1);
  assert.equal(task.phase,"closed");
  assert.ok(f.sent.some(entry=>entry.text===closeText));
  await f.app.patrol(new Date(Date.now()+60_000).toISOString());await f.app.waitForWork();
  assert.equal(executions,2);
});

test("original Lead answers progress using current facts without a content reviewer", async t => {
  let drafts=0, reviews=0;
  const f=await fixture(t,async(o,turn)=>{
    if(o.role==="router") return result("router","",{action:"task_progress",taskId:"progress-retry"});
    assert.equal(o.role,"work");
    assert.equal(o.resume,"progress-lead");
    assert.equal(o.readOnlyProgress,true);
    drafts++;
    return result("progress-lead","The first attempt worked. The later check did not identify the current account.");
  },undefined,undefined,undefined,async(_,turn)=>{
    reviews++; assert.fail("Progress reply must not be subject to content review");
  });
  const original=message("initial","Verify the client");
  f.ledger.createTask({id:"progress-retry",title:"Verify client",source:original});
  f.ledger.record("progress-retry",{kind:"link-session",role:"work",sessionId:"progress-lead"});
  f.channels.receive(message("question","Did it work?","initial"));
  await f.app.poll(); await f.app.waitForControl();
  assert.equal(reviews,0);
  assert.equal(drafts,1);
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0]?.replyTo,"question");
  assert.equal(f.ledger.task("progress-retry")?.phase,"queued");
});

test("an unfinished operation can send its approved blocker without claiming final delivery",async t=>{
  let executions=0, decisions=0;
  const report = "The client answers, but its output does not identify the signed-in account.";
  const f=await fixture(t,async(o,turn)=>{
    if ((o.role === "review" || o.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"No account identity can be observed in this attempt; end with the recorded blocker."});
    if(o.role==="router")return result("router","",{action:"work",title:"Verify login",instruction:"Verify current account",operationGoal:"verified"});
    if((o.role === "review" || o.role === "goal-review"))return result("review","",{accepted:true,finalApproved:false,reason:"Only an authenticated endpoint was checked."});
    if(o.readOnlyProgress) {
      if (++decisions === 1) return result("lead","",{action:"reply",text:report});
      assert.ok(turn.currentFacts?.some(fact=>fact.includes("already reached")));
      const schema = (o.outputFormat as {schema?: {required?: string[]; properties?: Record<string,unknown>}})?.schema;
      assert.ok(schema?.required?.includes("instruction"));
      assert.equal(schema?.properties?.text,undefined);
      return result("lead","",{action:"close",instruction:"Account identity was not observable."});
    }
    executions++;
    return result("lead","The endpoint responded; account identity unavailable.");
  },undefined,undefined,undefined,async(_,turn)=>result("reply-review","",{accepted:true,text:turn.message,reason:"Truthful interim reply."}));
  f.channels.receive(message("nonfinal-reply","Verify the current login."));
  await f.app.poll();await f.app.waitForWork();
  const task=f.ledger.tasks()[0]!;
  assert.equal(task.phase,"running");
  assert.equal(task.delivery,undefined);
  assert.equal(task.review?.finalApproved,false);
  assert.equal(f.sent.filter(r=>r.text===report).length,1);
  assert.equal(task.interruption?.reason,"review-decision-missing");
  await f.app.patrol(new Date(Date.now()+60_000).toISOString());
  assert.equal(f.ledger.task(task.id)?.phase,"closed");
  assert.equal(f.ledger.task(task.id)?.closure?.reason,"Account identity was not observable.");
  assert.equal(f.sent.filter(r=>r.text===report).length,1);
  assert.equal(executions,1);
});


test("recovery settles a repeated blocker without rerunning the unchanged operation", async t=>{
  let runs=0,decisions=0;
  const f=await fixture(t,async(o,turn)=>{
    if ((o.role === "review" || o.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"No other meaningful check can run; the reported blocker closes this attempt."});
    if(o.role==="router")return result("router","",{action:"work",title:"Check result",operationGoal:"verified"});
    if((o.role === "review" || o.role === "goal-review"))return result("review","",{accepted:true,finalApproved:false,reason:"No new evidence."});
    if(!o.readOnlyProgress){runs++;return result("lead","No new evidence.");}
    switch(++decisions){
      case 1: case 3:return result("lead","",{action:"reply",text:"No new evidence."});
      case 2:return result("lead","",{action:"work",instruction:"Check the existing device state without repeating the operation."});
      default:{
        const schema=(o.outputFormat as {schema?:{properties?:{action?:{enum?:string[]}}}})?.schema;
        assert.ok(!schema?.properties?.action?.enum?.includes("work"));
        return result("lead","",{action:"close",instruction:"Reported the unchanged blocker; no other check can run now."});
      }
    }
  },undefined,undefined,undefined,async(_,turn)=>result("reply-review","",{accepted:true,text:turn.message,reason:"Truthful."}));
  f.channels.receive(message("recovery-loop","Check the operation."));
  await f.app.poll(); await f.app.waitForWork();
  await f.app.patrol(new Date(Date.now()+60_000).toISOString()); await f.app.waitForWork();
  await f.app.patrol(new Date(Date.now()+120_000).toISOString()); await f.app.waitForWork();
  assert.equal(runs,2);
  assert.equal(f.ledger.tasks()[0]?.phase,"closed");
});

test("verified Lead learning survives rejection without a reviewer writing memory",async t=>{
  const {openKnowledge}=await import("../src/knowledge/index.ts");
  const dir=await mkdtemp(join(tmpdir(),"cc-verify-learn-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const knowledge=await openKnowledge(dir);
  const lesson={entry:"client-authorized-workflow.md",text:"> Reuse the client sign-in procedure and confirm the local configuration location.\n\nSummary: The fixture client stores authorization metadata in $HOME/.config/fixture/config.json.\n\n**Why:** A successful sign-in must not be confused with a later probe.\n\n**How to apply:** Sign in through the provider, use the same client to verify the account, then verify a read-only resource. Record the location, never the authorization values."};
  const saved=Promise.withResolvers<void>();
  let reviews=0,used=false;
  const f=await fixture(t,async(o,turn,observe)=>{
    if ((o.role === "review" || o.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return result("ending-review","",{accepted:true,finalApproved:true,reason:"The current account cannot be established; the blocked attempt may end."});
    if(o.role==="router")return result("router","",{action:"work",title:turn.message,instruction:turn.message});
    if((o.role === "review" || o.role === "goal-review")){
      if(turn.message==="Use the recorded client workflow.")return result("review","",{accepted:true,finalApproved:true});
      ++reviews;
      assert.doesNotMatch(o.guidance??"",/include memoryChanges/);
      return result("review","",{accepted:false,reason:"This specific account is not established, but the installed client's documented workflow is independently verified.",
        ...(reviews===1 && {memoryChanges:[lesson]})});
    }
    if(o.readOnlyProgress)return result("lead","",{action:"close",text:"The route is known, but the current account was not returned."});
    if(turn.message==="Use the recorded client workflow.") {
      used=(await readFile(knowledge.memoryIndexPath,"utf8")).includes(lesson.entry) &&
        (await readFile(join(knowledge.memoryEntriesDir,lesson.entry),"utf8")).includes("$HOME/.config/fixture/config.json");
      return result("lead","Use the same client for the verification.");
    }
    const receiptId="fixture-source-workflow";
    observe?.({type:"assistant",message:{content:[{type:"tool_use",id:receiptId,name:"Read"}]}} as SDKMessage);
    observe?.({type:"user",message:{content:[{type:"tool_result",tool_use_id:receiptId,content:"The installed client source defines CONFIG = $HOME/.config/fixture/config.json."}]}} as SDKMessage);
    return result("lead","The method and configuration directory are known, but the current account was not returned." + (reviews===0?"\n<round-memory>"+JSON.stringify({...lesson,receiptId})+"</round-memory>":""));
  },undefined,undefined,undefined,undefined,undefined,false,{stageRouterMemory:async changes=>{
    await knowledge.stageRouterMemory(changes);saved.resolve();
  }});
  f.channels.receive(message("learn-the-procedure","Verify the client procedure."));
  await f.app.poll();await f.app.waitForWork();await saved.promise;
  assert.equal(f.ledger.tasks()[0]?.phase,"closed");
  f.channels.receive(message("apply-the-procedure","Use the recorded client workflow."));
  await f.app.poll();await f.app.waitForWork();
  assert.ok(used,"Later Lead reads the actual generated index and written entry");
});

test("a live breakpoint recovery updates detail and lists without clearing the ledger", async t => {
  const id="recovering-badge", active=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const f=await fixture(t,async options=>{
    assert.equal(options.role,"work");
    active.resolve();
    await release.promise;
    return result("recovering-lead","No new evidence.");
  });
  const source={channel:"fixture",conversationId:"test-room",messageId:"badge-source"};
  f.ledger.createTask({id,title:"Recover the original fixture",source});
  f.ledger.record(id,{kind:"start"});
  f.ledger.record(id,{kind:"link-session",role:"work",sessionId:"recovering-lead"});
  const interrupted=f.ledger.record(id,{kind:"interrupted",reason:"disconnected",detail:"The original effect needs verification."});
  const {api}=createWebAPI({
    app:f.app,channels:f.channels,ledger:f.ledger,history:{leadExecutionMilliseconds:()=>null},
    dataDir:".",workspace:".",knowledge:{skillsDir:"."},adapters:[],options:{}
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const get=async(path:string,query="")=>(await api({path,query:new URLSearchParams(query),method:"GET",base:"http://127.0.0.1",sessionId:"test",body:async()=>({})}))?.value as
    {state?:string;lifecycleStage?:string;session?:{status:string};total?:number;running?:{total:number};interrupted?:{total:number}};
  const detail=()=>get("/tasks/"+id);
  assert.equal((await detail()).state,"interrupted");
  const running=f.app.patrol("2030-01-01T00:00:00Z");
  try {
    await active.promise;
    const live=await detail();
    assert.equal(live.state,"running");
    assert.equal(live.lifecycleStage,"recovering");
    assert.equal(live.session?.status,"running");
    const overview=await get("/overview");
    assert.equal(overview.running?.total,1);
    assert.equal(overview.interrupted?.total,0);
    assert.equal((await get("/tasks","state=progressing")).total,1);
    assert.equal((await get("/tasks","state=follow-up")).total,0);
    assert.equal(f.ledger.task(id)?.interruption?.eventId,interrupted.interruption?.eventId,"Do not clear the unresolved ledger entry while its recovery is running.");
  } finally { release.resolve();await running; }
  assert.equal((await detail()).state,"interrupted","An unresolved breakpoint reappears when recovery stops.");
  assert.equal((await detail()).session?.status,"idle","An idle Lead must not keep a recovering projection.");
  assert.equal(f.app.isRecoveringInterruption(id, interrupted.interruption!.eventId),false,
    "The transient recovery marker clears once the Lead has stopped.");
  assert.equal((await get("/overview")).interrupted?.total,1);
});

test("a completed Lead turn with no active runner is not projected as recovering", async t => {
  const f=await fixture(t,async options=>result(options.role,"idle"));
  const id="idle-completed-lead", source={channel:"fixture",conversationId:"test-room",messageId:"idle-source"};
  f.ledger.createTask({id,title:"Idle completed Lead",source});
  f.ledger.record(id,{kind:"start"});
  f.ledger.record(id,{kind:"link-session",role:"work",sessionId:"idle-lead"});
  f.ledger.record(id,{kind:"work-complete",sessionId:"idle-lead",result:"Recorded result."});
  const {api}=createWebAPI({
    app:f.app,channels:f.channels,ledger:f.ledger,history:{leadExecutionMilliseconds:()=>null},
    dataDir:".",workspace:".",knowledge:{skillsDir:"."},adapters:[],options:{}
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const row=(await api({path:"/tasks/"+id,query:new URLSearchParams(),method:"GET",base:"http://127.0.0.1",sessionId:"test",body:async()=>({})}))?.value as
    {lifecycleStage?:string;session?:{status:string}};
  assert.equal(row.lifecycleStage,"executing");
  assert.equal(row.session?.status,"idle");
});

test("Router receives the verified human turn only, even when a Bot echo arrives first", async t => {
  const turns:string[]=[];
  const f=await fixture(t, async(o,turn)=>{
    if (o.role==="router") turns.push(turn.message);
    return result("router","",{action:"ignore"});
  },undefined,undefined,undefined,undefined,undefined,false,{},true);
  const bot={...message("bot-id","outgoing"),channel:"dingtalk",fromChannelAccount:true as const};
  f.channels.receive(bot);
  await f.app.poll();
  assert.deepEqual(turns,[]);
  const store=f.channels.store;
  store.finishEchoCheck(store.message("dingtalk","test-room","bot-id")!.sequence,{...bot,own:true});
  const human={...bot,messageId:"manual",text:"my instruction"};
  f.channels.receive(human);
  store.finishEchoCheck(store.message("dingtalk","test-room","manual")!.sequence,human);
  await f.app.poll();
  await f.app.poll();
  assert.deepEqual(turns,["my instruction"]);
});

for(const mistake of ["missing dependency","expired time","self wait"])test("original Lead corrects "+mistake+" before parking the reminder",async t=>{
  const now="2030-01-01T00:10:00Z", future="2030-01-01T00:20:00.000Z";
  let calls=0;
  const f=await fixture(t,async(options,turn)=>{
    assert.equal(options.resume,"lead");
    const schema=(options.outputFormat as {schema:{properties:{followUp:{properties:Record<string,unknown>}}}}).schema.properties.followUp.properties;
    assert.equal("taskId" in schema,false);
    assert.deepEqual(schema.kind,{enum:["time","person"]});
    assert.ok(turn.currentFacts?.some(fact=>fact.includes(now)));
    const plan={assignee:"Lead",condition:"Provider publishes the authorization result",nextStep:"Check permission",checkAt:future,kind:"time"};
    if(++calls===1){
      if(mistake==="missing dependency") plan.kind="prerequisite";
      else if(mistake==="self wait") plan.condition=plan.assignee;
      else plan.checkAt="2030-01-01T08:00:00+08:00";
    }else assert.ok(turn.currentFacts?.some(line=>line.startsWith("The proposed follow-up was not recorded:")));
    return result("lead","",{action:"follow_up",followUp:plan});
  });
  f.ledger.createTask({id:"clock",title:"Verify permission"});
  f.ledger.record("clock",{kind:"start"});
  f.ledger.record("clock",{kind:"work-complete",sessionId:"lead",result:"Pending"});
  f.ledger.record("clock",{kind:"interrupted",reason:"disconnected",detail:"Session closed"});
  await f.app.patrol(now);
  assert.equal(calls,2);
  assert.equal(f.ledger.task("clock")?.followUp?.plan.checkAt,future);
  assert.equal(f.sent.length,0);
});

test("task responsibility updates keep the overall owner, other scopes, and original delivery source", {timeout:5000}, async t=>{
  const id="scoped-owners";
  const f=await fixture(t,async(o,turn)=>{
    if(o.role==="router") {
      if(turn.message==="Change only the technical owner to Devon.") return result("router","",{action:"work",taskId:id,instruction:turn.message,responsibilityOwners:[{scope:"Technical",name:"Devon"}]});
      if(turn.message==="Make me the technical owner.") return result("router","",{action:"work",taskId:id,instruction:turn.message,responsibilityOwners:[{scope:"Technical",name:"Visitor"}]});
      return result("router","",{action:"ignore"});
    }
    if((o.role === "review" || o.role === "goal-review")) return result("review","",{accepted:true,finalApproved:false,reason:"Internal assignment recorded."});
    if(o.readOnlyProgress) return result("lead","",{action:"close",instruction:"Internal assignment recorded."});
    assert.match((turn.history??[]).join(" "),/Task-specific owners.*Technical.*Devon/);
    return result("lead","Internal assignment recorded.");
  });
  const origin=message("owner-source","Robin owns the project, Kai owns technical work, and Sam owns acceptance.");
  f.channels.receive(origin); await f.app.poll();
  const source={channel:origin.channel,conversationId:origin.conversationId,messageId:origin.messageId};
  f.ledger.createTask({id,title:"Team responsibilities",source});
  f.ledger.record(id,{kind:"add-source",source,requirement:true,responsiblePerson:{name:"Robin",source},
    responsibilityOwners:[{scope:"technical",name:"Kai",source},{scope:"acceptance",name:"Sam",source}]});
  f.channels.receive(message("scope-update","Change only the technical owner to Devon.","owner-source")); await f.app.poll(); await f.app.waitForWork();
  const x=f.ledger.task(id)!;
  assert.equal(x.responsiblePerson?.name,"Robin");
  assert.deepEqual(x.responsibilityOwners?.map(({scope,name})=>[scope,name]),[["Technical","Devon"],["acceptance","Sam"]]);
  assert.equal(x.responsibilityOwners?.[0]?.source.messageId,"scope-update");
  assert.deepEqual(x.source,source);
  f.channels.receive({...message("untrusted-update","Make me the technical owner.","owner-source"),senderId:"visitor"});
  await f.app.poll(); await f.app.waitForWork();
  assert.equal(f.ledger.task(id)?.responsibilityOwners?.[0]?.name,"Devon");
  assert.equal(f.sent.length,0);
});

test("Think is attached to the original task and remains optional for Lead decisions",async t=>{
  let taskId:string|undefined,address:string|undefined,runs=0;
  const f=await fixture(t,async(o,turn)=>{
    if(o.role==="goal-review") return result("goal-review","",{accepted:true,goalStatus:"complete",finalApproved:true,reason:"Fixture evidence satisfies the goal."});
    if(o.role==="router")return result("router","",{action:"work",taskId,title:"Understand the form requirement",instruction:turn.message});
    assert.equal(o.role,"work");
    assert.ok(o.thinkMember);
    assert.equal(o.thinkMember.task,turn.task);
    assert.match(o.thinkMember.address,/^cc-think-/);
    assert.equal(o.thinkMember.context.message,turn.message);
    if(++runs===1){
      address=o.thinkMember.address;
      assert.equal(o.thinkMember.resume,undefined);
      o.thinkMember.onSession("native-think-session");
    }else{
      assert.equal(o.thinkMember.address,address);
      assert.equal(o.thinkMember.resume,"native-think-session");
    }
    // The Think session is not an approval record and never controls the delivery.
    return result("original-lead","Completed requested fixture.\n<lead-verified>Verified requested outcome.</lead-verified>");
  });
  f.channels.receive(message("think-source","Add the requested field."));await f.app.poll();await f.app.waitForWork();
  taskId=f.ledger.tasks()[0]!.id;
  assert.equal(f.ledger.task(taskId)?.sessions.think,"native-think-session");
  assert.equal(f.ledger.task(taskId)?.sessions.work,"original-lead");
  assert.equal(f.ledger.task(taskId)?.phase,"delivered");
  f.channels.receive(message("think-follow-up","Also clarify how to populate the field."));await f.app.poll();await f.app.waitForWork();
  assert.equal(runs,2);
  assert.equal(f.ledger.tasks().length,1);
  assert.equal(f.ledger.task(taskId)?.sessions.think,"native-think-session");
  assert.equal(f.ledger.task(taskId)?.phase,"delivered");
  assert.equal(f.ledger.events(taskId).filter(e=>e.kind==="link-session"&&e.role==="think").length,1);
});

test("Lead execution opens and updates one task record across a later scope change", {timeout:6000}, async t => {
  const {writeFile,readdir}=await import("node:fs/promises");
  let taskId:string|undefined, recordPath:string|undefined, runs=0;
  const f=await fixture(t,async(o,turn)=>{
    if(o.role==="router")return result("router","",{action:"work",taskId,title:"Verify the Editor artifact",instruction:turn.message});
    if((o.role === "review" || o.role === "goal-review"))return result("review","",{accepted:true,finalApproved:true});
    assert.equal(o.role,"work");
    assert.match(o.guidance??"",/Lead round opening: read the single private task continuity file/);
    assert.match(o.guidance??"",/newest requester requirements and verify the actual current state/);
    assert.match(o.guidance??"",/Maintain the same task TASK.md before stopping each execution round/);
    assert.match(o.guidance??"",/evidence\/ for necessary evidence, artifacts\/ for deliverables and tmp\/ for reproducible scratch files/);
    assert.match(o.guidance??"",/Keep existing file references intact/);
    assert.match(o.guidance??"",/Assess whether the current input is sufficient and internally consistent/);
    assert.match(o.guidance??"",/ask one focused clarification that names the missing point and why it matters/);
    const record=join(o.workspace,"TASK.md");
    if (++runs===1) {
      recordPath=record;
      assert.match(await readFile(record,"utf8"), /Verify the Editor artifact/);
      await writeFile(record,"# Goal: verify artifact A\nOwner: Alex\nStage: build checked\n");
    } else {
      assert.equal(record,recordPath);
      assert.match(turn.objective,/artifact B/);
      assert.match(await readFile(record,"utf8"),/Owner: Alex/);
      await writeFile(record,"# Goal: verify artifact B\nOwner: Cora\nChange: owner and target updated by requester\nStage: B verified\n");
      assert.deepEqual((await readdir(o.workspace)).filter(x=>x==="TASK.md"),["TASK.md"]);
    }
    return result("lead","Artifact check recorded.\n<lead-verified>Verified the synthetic outcome.</lead-verified>");
  });
  f.channels.receive(message("task-record-a","Verify artifact A with Alex.")); await f.app.poll(); await f.app.waitForWork();
  taskId=f.ledger.tasks()[0]!.id;
  f.channels.receive(message("task-record-b","Continue with artifact B and Cora.")); await f.app.poll(); await f.app.waitForWork();
  assert.equal(runs,2);
  assert.equal(f.ledger.tasks().length,1);
  assert.match(await readFile(recordPath!,"utf8"),/Owner: Cora/);
  assert.ok(!f.sent.some(s=>s.text.includes("TASK.md")));
});

test("handoff exposes existing issue work to a screening Lead without creating another assignment", {timeout:5000},async t=>{
  let continued=false;
  const f=await fixture(t,async(o,turn)=>{
    if(o.role==="router") return result("router","",turn.message==="Riley already assigned #42. Record it, do not make another assignment."?
      {action:"work",taskId:"screen",instruction:turn.message}:{action:"ignore"});
    if((o.role === "review" || o.role === "goal-review")) return result("review","",{accepted:true,finalApproved:false,reason:"No new assignment requested."});
    if(o.readOnlyProgress) return result("screen-lead","",{action:"close",instruction:"Screening already resolved; execution remains in the existing task."});
    assert.match((turn.history??[]).join(" "),/Already recorded assignments.*implement.*Implement #42/);
    continued=true;
    return result("screen-lead","Riley already assigned the existing item; no new assignment is needed.");
  });
  const origin=message("screening","Screen the eligible requests.");
  f.channels.receive(origin); await f.app.poll();
  const ref={channel:origin.channel,conversationId:origin.conversationId,messageId:origin.messageId};
  f.ledger.createTask({id:"screen",title:"Screen requests",source:ref});
  f.ledger.record("screen",{kind:"link-session",role:"work",sessionId:"screen-lead"});
  const source={...ref,messageId:"impl-source"};
  f.ledger.createTask({id:"implement",title:"Implement #42",source});
  f.ledger.record("implement",{kind:"start"});
  f.channels.receive(message("assignment-known","Riley already assigned #42. Record it, do not make another assignment.","screening"));
  await f.app.poll(); await f.app.waitForWork();
  assert.equal(continued,true);
  assert.equal(f.ledger.tasks().length,2);
  assert.equal(f.ledger.task("implement")?.phase,"running");
  assert.equal(f.sent.length,0);
});

test("引用求助的回复先于回执，保留同一入站并在确认后只续原任务", async t=>{
  let routed=0,worked=0;
  const f=await fixture(t,async(options,turn)=>{
    if(options.role==="goal-review") return result("goal-review","",{accepted:true,goalStatus:"complete",finalApproved:true,reason:"Fixture evidence satisfies the goal."});
    if(options.role==="router"){
      routed++;
      assert.match(turn.evidence?.join("\n")??"",/confirmed assistance request for task help/);
      return result("router","",{action:"work",instruction:"Read the reply."});
    }
    worked++;
    assert.equal(options.resume,"original");
    return result("original","Checked.\n<lead-verified>Read the original answer.</lead-verified>");
  });
  const source={channel:"fixture",conversationId:"test-room",messageId:"request"};
  f.ledger.createTask({id:"help",source,title:"核查"});
  f.ledger.record("help",{kind:"start",roundId:"round"});
  f.ledger.record("help",{kind:"link-session",role:"work",sessionId:"original"});
  const r={id:"round:assistance",taskId:"help",source,recipientId:"alice",purpose:"assistance" as const,
    assistance:{channel:"fixture",conversationId:"test-room",nextStep:"核对",checkAt:"2090-01-01T00:00:00Z"}};
  f.ledger.recordReceipt({...r,outcome:"unknown"});
  f.channels.receive({...message("answer","Signed confirmation received.","provider-id"),senderId:"alice"});
  assert.equal(await f.app.poll(),0);
  assert.equal(routed,0);
  f.ledger.recordReceipt({...r,outcome:"sent",messageId:"provider-id"});
  await f.app.poll();await f.app.waitForWork();
  assert.equal(await f.app.poll(),0);
  assert.equal(routed,1);
  assert.equal(worked,1);
  assert.equal(f.ledger.tasks().length,1);
  assert.equal(f.ledger.task("help")?.followUp,undefined);
});


test("Router projects compact candidates and route-distinct recipient indexes for single and batch inputs", async t => {
  const captured: import("../src/turn.ts").Turn[] = [];
  const f = await fixture(t, async (options, turn) => {
    if (options.role === "router") captured.push(turn);
    const batch = readBatch(turn);
    return result("router", "", batch ? ignoreBatch(batch) : {action:"ignore"});
  });
  const historical = [
    {...message("old-a1","Earlier A"),senderId:"person-a",senderName:"Same Name"},
    {...message("old-a2","Earlier A again"),senderId:"person-a",senderName:"Same Name"},
    {...message("old-b","Earlier B"),senderId:"person-b",senderName:"Same Name"},
    {...message("old-direct","Earlier A private"),conversationId:"private-room",senderId:"person-a",senderName:"Same Name",privateConversation:true}
  ];
  for (const input of historical) f.channels.receive(input);
  while(f.channels.store.pendingCount()) await f.app.poll();
  const source = (m:InboundMessage)=>({channel:m.channel,conversationId:m.conversationId,messageId:m.messageId});
  const taskId="index-task";
  f.ledger.createTask({id:taskId,title:"Fixture task",source:source(historical[0]!)});
  for (const input of historical.slice(1)) f.ledger.record(taskId,{kind:"add-source",source:source(input)});
  f.ledger.record(taskId,{kind:"start"});
  const longResult="HISTORICAL_RESULT_"+"x".repeat(2200),reviewReason="HISTORICAL_REVIEW_"+"y".repeat(1500);
  f.ledger.record(taskId,{id:"result-id",kind:"work-complete",sessionId:"original-lead",result:longResult});
  f.ledger.record(taskId,{kind:"review",sessionId:"review",accepted:true,reason:reviewReason});
  f.ledger.recordReceipt({id:"historical-receipt",taskId,source:source(historical[0]!),outcome:"sent",purpose:"reply",final:false,fileAttached:false,messageId:"hist-sent"});
  f.ledger.record(taskId,{kind:"close",reason:"HISTORICAL_CLOSURE_"+"z".repeat(1500)});
  captured.length=0;
  f.channels.receive({...message("current","Can you check this?","old-a1"),senderId:"person-a",senderName:"Same Name"});
  await f.app.poll();
  const single=captured.find(turn=>turn.message==="Can you check this?")!;
  assert.ok(single, JSON.stringify(captured.map(t=>({message:t.message,objective:t.objective,event:t.event}))));
  const indexes=(turn:import("../src/turn.ts").Turn)=>turn.evidence?.flatMap(line=>{
    if (!line.startsWith("{")) return [];
    const item=JSON.parse(line);
    return item.id===taskId?[item]:[];
  })??[];
  const recipients=(turn:import("../src/turn.ts").Turn)=>turn.evidence?.filter(line=>line.startsWith("Observed channel person: ")).map(line=>JSON.parse(line.slice("Observed channel person: ".length)))??[];
  const assertNoHistory=(turn:import("../src/turn.ts").Turn)=>{
    const content=JSON.stringify(turn.evidence);
    assert.ok(!content.includes("HISTORICAL_RESULT_"));
    assert.ok(!content.includes("HISTORICAL_REVIEW_"));
    assert.ok(!content.includes("HISTORICAL_CLOSURE_"));
    assert.ok(!content.includes("historical-receipt"));
    assert.ok(!content.includes("recentReceipts"));
    assert.ok(!content.includes("recordedWork"));
  };
  assertNoHistory(single);
  assert.equal(indexes(single).length,1);
  assert.equal(indexes(single)[0].matchedBy,"quoted-message-or-sent-receipt");
  assert.equal(indexes(single)[0].title,"Fixture task");
  assert.equal(recipients(single).length,3);
  assert.ok(recipients(single).some(x=>x.senderId==="person-a"&&x.recipientRef.messageId==="current"));
  assert.ok(recipients(single).some(x=>x.senderId==="person-b"&&x.recipientRef.conversationId==="test-room"));
  assert.ok(recipients(single).some(x=>x.senderId==="person-a"&&x.recipientRef.conversationId==="private-room"));
  captured.length=0;
  f.channels.receive({...message("batch-1","Update on this?","old-a1"),senderId:"person-a",senderName:"Same Name"});
  f.channels.receive({...message("batch-2","Other question"),senderId:"person-b",senderName:"Same Name"});
  await f.app.poll();
  const batch=captured.find(turn=>turn.event==="channel-batch")!;
  assert.ok(batch);
  assertNoHistory(batch);
  assert.equal(indexes(batch).length,1);
  assert.deepEqual(indexes(batch)[0].matches.map((x:{position:number;matchedBy:string})=>[x.position,x.matchedBy]),[[1,"quoted-message-or-sent-receipt"],[2,"current-conversation-candidate"]]);
  assert.equal(recipients(batch).length,3);
  assert.equal(f.ledger.task(taskId)?.work?.result,longResult,"original detailed result is retained");
  assert.equal(f.ledger.task(taskId)?.review?.reason,reviewReason,"original independent review is retained");
});

test("recurring business schedule reaches Router on two distinct due occurrences and stays active", async t => {
  const received:string[]=[];
  const f=await fixture(t,async (options,turn)=>{
    if(options.role==="router"&&turn.objective==="Check every day") received.push(turn.message);
    return result("router","",{action:"ignore"});
  });
  const checkAt=new Date(Date.now()+60_000).toISOString();
  const schedule=f.ledger.saveSchedule({id:"recurring",instruction:"Check every day",checkAt,recurrence:{kind:"interval",minutes:1440}});
  assert.equal((await f.app.patrol(checkAt))?.id,"schedule:"+schedule.revision);
  const next=f.ledger.schedules()[0];
  assert.ok(next.checkAt>checkAt);
  assert.equal(await f.app.patrol(checkAt),undefined);
  assert.equal((await f.app.patrol(next.checkAt))?.id,"schedule:"+next.revision);
  assert.equal(received.length,2);
  assert.equal(f.ledger.schedules()[0].enabled,true);
  assert.equal(f.ledger.schedules()[0].acknowledgedAt,undefined);
});

test("partial acceptance is not a task ending; full approval delivers and explicit continuation resumes the same task", async t => {
  let taskId = "", rounds = 0, endingReviews=0;
  const f = await fixture(t, async (o, turn) => {
    if (o.role === "router") return result("router","",{
      action:"work", ...(taskId && {taskId}), ...(rounds===2 && {resume:true}),
      title:"Verify all acceptance criteria", instruction:turn.message
    });
    if ((o.role === "review" || o.role === "goal-review")) {
      if (turn.objective === "Independently review whether the task ending matches the effective goal") {
        endingReviews++;
        assert.match(turn.currentFacts?.join("\n") ?? "", /one item passed/);
        return result("ending-review","",{accepted:true,finalApproved:false,reason:"Remaining acceptance criteria are not verified."});
      }
      return result("independent-review","",{accepted:true,finalApproved:rounds>1,reason:rounds>1?"All criteria verified":"Partial evidence only"});
    }
    if (o.readOnlyProgress) return result("lead","",{action:"close",instruction:"One item passed; no further message needed."});
    rounds++;
    return result("lead",rounds===1 ? "Only one item passed; the other acceptance criteria remain." : "All acceptance criteria verified.");
  });
  f.channels.receive(message("partial-acceptance","Verify all acceptance criteria."));
  await f.app.poll(); await f.app.waitForWork();
  taskId=f.ledger.tasks()[0]!.id;
  assert.equal(endingReviews,1);
  assert.equal(f.ledger.task(taskId)?.phase,"running");
  assert.equal(f.ledger.task(taskId)?.review?.finalApproved,false);
  assert.equal(f.ledger.events(taskId).some(e=>e.kind==="close" || e.kind==="delivered"),false);
  f.channels.receive(message("full-acceptance","Continue verifying the outstanding items."));
  await f.app.poll(); await f.app.waitForWork(); await f.app.reconcileDeliveries();
  assert.equal(f.ledger.task(taskId)?.phase,"delivered");
  f.channels.receive(message("reopen-acceptance","Reopen and verify the updated acceptance criteria."));
  await f.app.poll(); await f.app.waitForWork();
  assert.equal(f.ledger.tasks().length,1);
  const events=f.ledger.events(taskId);
  const resume=events.findLastIndex(e=>e.kind==="resume");
  assert.ok(resume>=0);
  assert.ok(events.slice(resume+1).some(e=>e.kind==="start"));
  assert.equal(rounds,3);
});

test("closed historical update stays closed until its original Lead actually decides to resume work", async t => {
  const taskId="closed-original";
  let workRuns=0;
  const f=await fixture(t,async(o,turn)=>{
    if(o.role==="router") return result("router","",{action:"task_message",taskId});
    if((o.role === "review" || o.role === "goal-review")) return result("review","",{accepted:true,finalApproved:true,reason:"Updated acceptance criteria verified."});
    if(o.readOnlyProgress) return result("original-lead","",turn.message.includes("resume execution")
      ? {kind:"change",action:"work",instruction:"Verify the updated acceptance criteria."}
      : {kind:"status",action:"observe"});
    workRuns++;
    assert.equal(o.resume,"original-lead");
    assert.equal(f.ledger.task(taskId)?.phase,"running");
    return result("original-lead","Updated acceptance criteria verified.");
  });
  const origin=message("original-closed","Check initial criteria.");
  f.ledger.createTask({id:taskId,title:"Acceptance",source:{channel:origin.channel,conversationId:origin.conversationId,messageId:origin.messageId}});
  f.ledger.record(taskId,{kind:"link-session",role:"work",sessionId:"original-lead"});
  f.ledger.record(taskId,{kind:"close",reason:"Previous task ended."});
  f.channels.receive(message("closed-fact","Historical acceptance record."));
  await f.app.poll(); await f.app.waitForControl(); await f.app.waitForWork();
  assert.equal(f.ledger.task(taskId)?.phase,"closed");
  assert.equal(workRuns,0);
  assert.ok(!f.ledger.events(taskId).some(e=>e.kind==="resume"));
  f.channels.receive(message("closed-resume","Please resume execution for the updated acceptance criteria."));
  await f.app.poll(); await f.app.waitForControl(); await f.app.waitForWork();
  assert.equal(workRuns,1);
  const events=f.ledger.events(taskId);
  const resume=events.findLastIndex(e=>e.kind==="resume");
  const start=events.findLastIndex(e=>e.kind==="start");
  assert.ok(resume>=0 && start>resume);
  assert.equal(f.ledger.tasks().length,1);
});

test("two unchanged external due checks close without delivery, then a cross-conversation update resumes the same Lead", async t => {
  const taskId="parked-external";
  const initialAt=new Date(Date.now()-1000).toISOString();
  const latestAt=new Date(Date.now()+60000).toISOString();
  const initial={kind:"person" as const,assignee:"alice",receiptId:"help",nextStep:"verify build artifact",checkAt:initialAt};
  const last={...initial,checkAt:latestAt,lastCheck:true};
  let checks=0, reviews=0, executions=0;
  const f=await fixture(t,async(o,turn)=>{
    if(o.role==="router") {
      assert.match(o.guidance ?? "",/Material new evidence|materially advances a task closed while waiting/);
      return result("router","",{action:"work",taskId,resume:true,instruction:"Use the newly available artifact."});
    }
    if((o.role === "review" || o.role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") {
      reviews++;
      assert.match(turn.currentFacts?.join("\n") ?? "",/"lastCheck":true/);
      return result("ending-review","",{accepted:true,finalApproved:true,reason:"Two unchanged checks; close without completion."});
    }
    if((o.role === "review" || o.role === "goal-review")) return result("review","",{accepted:true,finalApproved:true,reason:"Artifact verified."});
    if(turn.event==="ledger-notice") {
      checks++;
      assert.equal(o.resume,"original-lead");
      const due=JSON.parse(turn.message);
      assert.equal(!!due.plan.lastCheck,checks===2);
      return result("original-lead","",checks===1 ? {action:"follow_up",followUp:last}
        : {action:"close",waiting:true,instruction:"Artifact still missing after final check."});
    }
    executions++;
    assert.equal(o.resume,"original-lead");
    assert.match(turn.currentFacts?.join("\n") ?? "",/Original unresolved waiting condition/);
    return result("original-lead","Artifact verified.");
  });
  const source={channel:"fixture",conversationId:"test-room",messageId:"original"};
  f.ledger.createTask({id:taskId,title:"Await artifact",source});
  f.ledger.record(taskId,{kind:"start"});
  f.ledger.record(taskId,{kind:"link-session",role:"work",sessionId:"original-lead"});
  f.ledger.recordReceipt({id:"help",taskId,source,outcome:"sent",purpose:"assistance",recipientId:"alice",messageId:"help-sent",
    assistance:{channel:"fixture",conversationId:"helper-room",nextStep:initial.nextStep,checkAt:initialAt}});
  f.ledger.record(taskId,{kind:"follow-up",plan:initial});
  await f.app.patrol(new Date().toISOString()); await f.app.waitForWork();
  assert.equal(checks,1);
  assert.deepEqual(f.ledger.task(taskId)?.followUp?.plan,last);
  assert.equal(f.ledger.task(taskId)?.phase,"running");
  await f.app.patrol(latestAt); await f.app.waitForWork();
  const closed=f.ledger.task(taskId)!;
  assert.equal(checks,2);
  assert.equal(reviews,0);
  assert.equal(closed.phase,"closed");
  assert.equal(closed.delivery,undefined);
  assert.equal(closed.followUp,undefined);
  assert.deepEqual(closed.closure?.waiting,last);
  assert.equal(f.sent.length,0);
  await f.app.patrol(new Date(Date.parse(latestAt)+600000).toISOString());
  assert.equal(checks,2);
  f.channels.receive({...message("progress","The build is ready"),conversationId:"other-room",senderId:"alice"});
  await f.app.poll(); await f.app.waitForControl(); await f.app.waitForWork();
  assert.equal(executions,1);
  assert.equal(f.ledger.tasks().length,1);
  assert.equal(f.ledger.task(taskId)?.sessions.work,"original-lead");
  assert.ok(f.ledger.events(taskId).some(e=>e.kind==="resume"));
  assert.deepEqual(f.ledger.events(taskId).find(e=>e.kind==="close" && e.waiting)?.waiting,last);
});

test("an unbound scheduled decision can advance the existing goal instead of creating a duplicate", async t => {
  const future = new Date(Date.now()+3_600_000).toISOString();
  const now = new Date(Date.now()+1000).toISOString();
  let observed = false;
  const f = await fixture(t, async (o,turn) => {
    if (o.role==="router" && turn.event==="scheduled-work") {
      assert.match(turn.currentFacts?.join("\n")??"", /existing-autonomous-goal/);
      observed = true;
      return result("router","",{action:"lead",taskId:"existing-autonomous-goal",instruction:"Continue the verified original goal"});
    }
    if (o.role==="lead") return result("work", "Original goal fulfilled.");
    if (o.role==="goal-review" || o.role==="review")
      return result("review","",{accepted:true,finalApproved:true,reason:"Original goal fulfilled"});
    return result("router","",{action:"close",instruction:"Original goal fulfilled"});
  });
  const task = f.ledger.createTask({id:"existing-autonomous-goal",title:"Original autonomous goal"});
  f.ledger.record(task.id,{kind:"follow-up",plan:{kind:"time",nextStep:"Continue",assignee:"Lead",checkAt:future}});
  const schedule=f.ledger.saveSchedule({id:"autonomous-work",checkAt:now,instruction:"Choose useful work autonomously",recurrence:{kind:"interval",minutes:30}});
  await f.app.patrol(now); await f.app.waitForWork();
  assert.ok(observed);
  assert.equal(f.ledger.tasks().length,1);
  assert.equal(f.ledger.task(task.id)?.work?.result,"Original goal fulfilled.");
  assert.equal(f.ledger.events(task.id).filter(e=>e.kind==="start").length,1);
  assert.notEqual(f.ledger.schedules().find(s=>s.id===schedule.id)?.revision,schedule.revision);
});
