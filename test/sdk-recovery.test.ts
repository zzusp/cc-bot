import assert from "node:assert/strict";
import { join } from "node:path";
import test, { describe } from "node:test";
import { startSession } from "../src/runtime.ts";
import { openConversation } from "../src/conversation.ts";
import { fixture, routerReviewPacket, submitRouterReview } from "./sdk-fixture.ts";

describe("Native SDK recovery", { concurrency: 2 }, () => {
test("a cancelled native Work process resumes its existing session and committed context", { timeout: 60000 }, async (t) => {
  const fact = "committed-work-result-6v3";
  const f = await fixture(t, (_, n) => ({ type: "text", text: n === 1 ? fact : "Recovered", hold: n === 2 }));
  const first = openConversation({ ...f, role: "work" });
  first.send("Record the completed step");
  let id: string | undefined;
  for await (const e of first.session) {
    if (e.type !== "result" || e.subtype !== "success") continue;
    id = e.session_id;
    assert.equal(e.result, fact);
    break;
  }
  first.close();
  assert.ok(id);

  const abortController = new AbortController();
  const interrupted = openConversation({ ...f, role: "work", resume: id, abortController });
  interrupted.send("Start the second step");
  let running = false;
  try {
    for await (const e of interrupted.session) {
      if (e.type !== "stream_event" || e.event.type !== "message_start") continue;
      assert.equal(e.session_id, id);
      running = true;
      abortController.abort();
    }
  } catch (error) {
    if (!running || !abortController.signal.aborted) throw error;
  } finally {
    interrupted.close();
  }
  assert.ok(running);

  let resumed: string | undefined;
  for await (const e of startSession({ ...f, role: "work", resume: id, input: "Resume from the last committed step" })) {
    if (e.type !== "result" || e.subtype !== "success") continue;
    assert.equal(e.session_id, id);
    resumed = e.result;
  }
  assert.equal(resumed, "Recovered");
  assert.match(JSON.stringify(f.requests.at(-1)?.messages), /committed-work-result-6v3/);
});

test("an unreceived native relay cancels its SDK sender before reopening the original receiver", { timeout: 30000 }, async t => {
  const { openRoleRunner, runRole } = await import("../src/role-runner.ts");
  const receiverName = "cc-timed-review-router-" + process.pid;
  const reference = "review-handoff:deliberately-late-fixture";
  const sending = Promise.withResolvers<void>(), releaseLate = Promise.withResolvers<void>();
  let senderStopped = false;
  const f = await fixture(t, request => {
    const system = JSON.stringify(request.system);
    const history = JSON.stringify(request.messages);
    if (system.includes("You are the independent Thread reviewer")) {
      sending.resolve();
      return { type:"tool_use",id:"toolu_late_publish",name:"SendMessage",wait:releaseLate.promise,
        input:{to:receiverName,message:reference,summary:"Late fixture review"} };
    }
    if (history.includes("ordinary after timeout")) {
      assert.doesNotMatch(history, /deliberately-late-fixture/);
      return { type:"text",text:"the ordinary turn stayed separate" };
    }
    return { type:"text",text:"receiver initialized" };
  });
  const receiver = openRoleRunner({ ...f, role:"router", sessionName:receiverName });
  let reopened: ReturnType<typeof openRoleRunner> | undefined;
  try {
    const initial = await receiver.run({ objective:"Keep this original session",message:"Initialize Router" });
    const handoff = receiver.receivePeer(reference, async publisher => {
      try {
        await runRole({ ...f, role:"review", abortController:publisher }, {
          objective:"Return the isolated result",message:"Attempt native handoff"
        });
      } finally { senderStopped = true; }
    }, undefined, 5000);
    const timedOut = assert.rejects(handoff, { code:"peer-not-received" });
    await Promise.race([sending.promise, timedOut.then(() => assert.fail("Sender never reached its model turn"))]);
    await timedOut;
    assert.equal(senderStopped, true);
    await receiver.close();
    reopened = openRoleRunner({ ...f, role:"router", sessionName:receiverName, resume:initial.sessionId });
    releaseLate.resolve();
    const ordinary = await reopened.run({ objective:"Handle a new ordinary turn",message:"ordinary after timeout" });
    assert.equal(ordinary.sessionId, initial.sessionId);
    assert.equal(ordinary.text, "the ordinary turn stayed separate");
    assert.ok(!f.requests.some(request => JSON.stringify(request.messages).includes('"tool_use_id":"toolu_late_publish"')));
  } finally {
    releaseLate.resolve();
    await reopened?.close();
    await receiver.close();
  }
});
});

test("resident SDK Router continues the original request after an evidence-based rejection", {timeout:45000}, async t => {
  const original = "Arrange the fixture appointment.";
  const request = "Close the local task and cancel the fixture appointment.";
  const draft = "The appointment was cancelled.";
  const amended = "The appointment is closed.";
  const final = "The task is closed; cancellation of the appointment is not confirmed.";
  const finding = "The task closure does not establish provider cancellation.";
  const secondFinding = "The local task is closed, not the appointment.";
  const findings = new Set<string>();
  let verifiedReviewInput = false;
  const f = await fixture(t, (body, step) => {
    const current = JSON.stringify(body.messages.at(-1));
    if (current.includes("Structured output provided successfully")) return {type:"text",text:"Recorded."};
    const evidence = {original,request,receipt:"fixture-progress-receipt",observation:"No provider cancellation confirmation."};
    const review=routerReviewPacket(body);
    if (review) {
      assert.deepEqual(review.context,evidence);
      assert.ok(!body.tools.some((tool:{name:string})=>tool.name==="StructuredOutput"));
      verifiedReviewInput=true;
      const verdict = review.draft===draft ? {accepted:false,reason:finding}
        : review.draft===amended ? {accepted:false,reason:secondFinding}
        : {accepted:true,reason:"Accurately distinguishes the recorded outcomes."};
      const to=/SendMessage to (cc-[a-z0-9-]+)/.exec(JSON.stringify(body.system))?.[1];
      assert.ok(to);
      return {type:"tool_use",id:"toolu_router_review_verdict",name:"SendMessage",input:{
        to,message:review.verdict.reference+"\n"+JSON.stringify(verdict),summary:"Return the review verdict"}};
    }
    assert.doesNotMatch(current,/reply-review-publication|reply-revision/);
    if(current.includes("<reply_reviewer_prefix>")) {
      for(const value of [request,original,"fixture-progress-receipt"]) assert.ok(current.includes(value),value);
      return submitRouterReview(body,draft,"initial",evidence);
    }
    if(current.includes("<cross-session-message") && current.includes("router-reply-verdict:")) {
      assert.deepEqual(sent,[],"only the final decision may reach the channel");
      if(current.includes(finding)) {
        findings.add(finding);
        return submitRouterReview(body,amended,"amended",evidence);
      }
      if(current.includes(secondFinding)) {
        findings.add(secondFinding);
        return submitRouterReview(body,final,"final",evidence);
      }
      assert.match(current,/Accurately distinguishes/);
      return {type:"tool_use",id:"toolu_fixture_close_"+step,name:"StructuredOutput",
        input:{action:"close",taskId:"fixture-booking",text:final}};
    }
    return {type:"text",text:"No additional decision."};
  },{customReplyReview:true});
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelStore,ChannelGateway}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:{text:string;quote?:string}[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent) {
    sent.push({text:intent.text,quote:intent.replyTo});
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"fixture-final"};
  }}]});
  const app=new CCApplication({...f,channels,ledger});
  try {
    const source={channel:"fixture",conversationId:"room",messageId:"original"};
    channels.receive({...source,senderId:"operator",occurredAt:Date.now(),kind:"message",revision:"1",text:original});
    channels.acknowledge(channels.nextBatch(1).map(row=>row.sequence));
    ledger.createTask({id:"fixture-booking",title:"Fixture appointment",source});
    ledger.record("fixture-booking",{kind:"start"});
    ledger.recordReceipt({id:"fixture-progress-receipt",taskId:"fixture-booking",source,purpose:"reply",outcome:"sent",messageId:"fixture-progress"});
    channels.receive({...source,messageId:"request",replyTo:"original",senderId:"operator",occurredAt:Date.now(),kind:"message",revision:"1",text:request});
    await app.poll();
    assert.equal(ledger.task("fixture-booking")?.phase,"closed");
    assert.deepEqual([...findings],[finding,secondFinding]);
    assert.equal(verifiedReviewInput,true);
    assert.deepEqual(sent,[{text:final,quote:"request"}]);
  } finally {await app.close();store.close();ledger.close();}
});
