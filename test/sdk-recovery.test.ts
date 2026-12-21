import assert from "node:assert/strict";
import { join } from "node:path";
import test, { describe } from "node:test";
import { startSession } from "../src/runtime.ts";
import { openConversation } from "../src/conversation.ts";
import { fixture, routerReviewPacket } from "./sdk-fixture.ts";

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
    const history = JSON.stringify(body.messages);
    if (current.includes("Structured output provided successfully")) return {type:"text",text:"Recorded."};
    const turn = [...body.messages].reverse().map(item=>JSON.stringify(item))
      .find(item=>item.includes("<turn>")) ?? current;
    const output = (id:string,input:object) => ({type:"tool_use",id:id+"_"+step,name:"StructuredOutput",input});
    const review = routerReviewPacket(body);
    if (review) {
      const evidence = JSON.stringify(review.context);
      assert.ok(evidence.includes(request) && evidence.includes(original) && evidence.includes("fixture-progress-receipt"));
      assert.ok(evidence.includes("Current linked task and recorded receipts") && evidence.includes("closed"));
      assert.ok(!body.tools.some((tool:{name:string})=>tool.name==="StructuredOutput"));
      verifiedReviewInput = true;
      const verdict = review.draft===draft ? {accepted:false,reason:finding}
        : review.draft===amended ? {accepted:false,reason:secondFinding}
        : {accepted:true,reason:"Accurately distinguishes the recorded outcomes."};
      return {type:"tool_use",id:"toolu_router_review_verdict_"+step,name:"SendMessage",input:{
        to:review.verdict.to,message:review.verdict.reference+"\n"+JSON.stringify(verdict),summary:"Return the review verdict"}};
    }
    if (turn.includes("<event>reply-revision</event>")) {
      const observed = turn.includes(secondFinding) ? secondFinding : finding;
      assert.ok(turn.includes(request) && turn.includes(observed) && turn.includes("closed"));
      assert.ok(history.includes("toolu_fixture_close"),"the original Router context is still present");
      findings.add(observed);
      const text = observed===finding ? amended : final;
      return output("toolu_fixture_continue",{action:"reply",outline:{conclusion:text},text});
    }
    assert.ok(turn.includes(request), current.slice(0,360));
    return output("toolu_fixture_close",{action:"close",taskId:"fixture-booking",outline:{conclusion:draft},text:draft});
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
    channels.receive({...source,messageId:"request",senderId:"operator",occurredAt:Date.now(),kind:"message",revision:"1",text:request});
    await app.poll();
    assert.equal(ledger.task("fixture-booking")?.phase,"closed");
    assert.deepEqual(sent,[]);
    app.dispatchPatrol();
    await app.poll();
    assert.deepEqual(sent,[]);
    app.dispatchPatrol();
    await app.poll();
    assert.deepEqual([...findings],[finding,secondFinding]);
    assert.equal(verifiedReviewInput,true);
    assert.deepEqual(sent,[{text:final,quote:"request"}]);
  } finally {await app.close();store.close();ledger.close();}
});
