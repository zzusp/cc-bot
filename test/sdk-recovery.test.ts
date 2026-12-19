import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { startSession } from "../src/runtime.ts";
import { openConversation } from "../src/conversation.ts";
import { fixture } from "./sdk-fixture.ts";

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
