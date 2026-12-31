import { withReplyReview } from "./fixtures/reply-review.ts";

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import type { InboundMessage } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";
import { startService } from "../src/service.ts";

const began = new Date("2020-01-01T00:00:00.000Z").toISOString();
const due = new Date("2020-01-01T00:01:00.000Z").toISOString();
const decision = (sessionId: string, output: unknown) => ({sessionId, text:"", output, durationMs:1});
const message = (messageId: string, text: string): InboundMessage => ({
  channel:"fixture", conversationId:"room", messageId, text, kind:"message", revision:"1",
  senderId:"requester", occurredAt:Date.now()
});

function seed(ledger:TaskLedger, taskId:string, lead = true) {
  ledger.createTask({id:taskId,title:taskId});
  if (lead) ledger.record(taskId,{kind:"link-session",role:"work",sessionId:"lead-" + taskId,at:began});
  ledger.record(taskId,{kind:"follow-up",id:"wait-" + taskId,
    plan:{kind:"time",assignee:"lead",nextStep:"Check the due item",checkAt:due},at:began});
}

async function until(check: () => boolean, failure:string) {
  const end = Date.now() + 4000;
  while (!check() && Date.now() < end) await delay(10);
  assert.ok(check(),failure);
}

test("service patrol serves independent Leads during a blocked inbox turn and closes after abort", async t => {
  const dir = await mkdtemp(join(tmpdir(),"cc-service-patrol-"));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const ledger = new TaskLedger(join(dir,"tasks.sqlite"));
  seed(ledger,"router-fallback",false);
  seed(ledger,"held-lead");
  seed(ledger,"healthy-lead");
  ledger.close();
  const inbox = new ChannelStore(join(dir,"channels.sqlite"));
  inbox.receive(message("held-message","Hold this ordinary inbox turn"));
  inbox.close();

  const heldRouter = Promise.withResolvers<void>();
  const heldLead = Promise.withResolvers<void>();
  const sends:string[] = [];
  let routerBusy = false, routerPatrols = 0, leadRuns = 0, stoppedLead = false;
  const service = await startService({
    dataDir:dir,workspace:join(dir,"work"),adapters:[{id:"fixture",async send(intent) {
      sends.push(intent.text);
      return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"reply-" + sends.length};
    }}],
    run:withReplyReview(async ({role,resume,readOnlyProgress,abortController},turn) => {
      if((role === "review" || role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return decision("review",{accepted:true,finalApproved:true,reason:"The fixture task-specific result is verified; ending is warranted."});
      if (role === "router") {
        if (turn.message.startsWith("{")) {
          routerPatrols++;
          return decision("router",{action:"close",instruction:"No open Router work remains"});
        }
        if (turn.message.includes("Hold this ordinary inbox turn")) {
          routerBusy = true;
          await heldRouter.promise;
          routerBusy = false;
          return decision("router",{action:"reply",text:"First reply"});
        }
        return decision("router",{action:"reply",text:"Second reply"});
      }
      if (readOnlyProgress && resume === "lead-held-lead") {
        leadRuns++;
        const stop = () => { stoppedLead = true; heldLead.resolve(); };
        abortController?.signal.addEventListener("abort",stop,{once:true});
        await heldLead.promise;
        abortController?.signal.removeEventListener("abort",stop);
        return decision(resume,{action:"close",instruction:"Should not apply after shutdown"});
      }
      assert.equal(resume,"lead-healthy-lead");
      return decision(resume,{action:"close",instruction:"Confirmed healthy task is complete"});
    })
  });
  try {
    await until(() => routerBusy && leadRuns === 1 && service.ledger.task("healthy-lead")?.phase === "closed",
      "an independent Lead should settle while both Router and another Lead are blocked");
    assert.equal(routerPatrols,0,"Router fallback must not be queued ahead of inbox handling");
    service.channels.receive(message("next-message","Another ordinary question"));
    heldRouter.resolve();
    await until(() => sends.includes("Second reply"),"normal inbox should finish while a Lead patrol is still blocked");
    assert.deepEqual(sends,["First reply","Second reply"]);
    assert.equal(service.ledger.task("held-lead")?.phase,"queued");
  } finally {
    heldRouter.resolve();
    const closing = service.close();
    await Promise.race([closing, delay(2000).then(() => heldLead.resolve())]);
    await closing;
  }
  assert.equal(stoppedLead,true,"service shutdown must abort the active Lead turn");
  const reopened = new TaskLedger(join(dir,"tasks.sqlite"));
  try {
    assert.equal(reopened.task("held-lead")?.phase,"queued");
    assert.equal(reopened.nextDue()?.taskId,"router-fallback");
  } finally { reopened.close(); }
});

test("patrol reserves each task through decision and starts at most four distinct tasks", async t => {
  const dir = await mkdtemp(join(tmpdir(),"cc-patrol-dispatch-"));
  const ledger = new TaskLedger(join(dir,"tasks.sqlite"));
  const inbox = new ChannelStore(join(dir,"channels.sqlite"));
  const channels = new ChannelGateway({store:inbox,adapters:[]});
  const holds = new Map<string,ReturnType<typeof Promise.withResolvers<void>>>();
  const inspected:string[] = [];
  let active = 0, peak = 0;
  for (const name of ["a","b","c","d","e","f"]) {
    seed(ledger,name);
    holds.set(name,Promise.withResolvers<void>());
  }
  ledger.record("a",{kind:"interrupted",id:"extra-a",reason:"disconnected",at:began});
  const app = new CCApplication({
    dataDir:dir,workspace:dir,channels,ledger,
    run:withReplyReview(async ({role,resume},turn) => {
      if((role === "review" || role === "goal-review") && turn.objective==="Independently review whether the task ending matches the effective goal") return decision("review",{accepted:true,finalApproved:true,reason:"The fixture task-specific result is verified."});
      assert.equal(role,"lead");
      assert.ok(resume?.startsWith("lead-"));
      const taskId = JSON.parse(turn.message).taskId as string;
      inspected.push(taskId);
      peak = Math.max(peak,++active);
      await holds.get(taskId)!.promise;
      active--;
      return decision(resume!,{action:"close",instruction:"Verified task-specific disposition"});
    })
  });
  try {
    app.dispatchPatrol();
    app.dispatchPatrol();
    await until(() => inspected.length === 4,"four distinct patrol slots should start");
    assert.equal(new Set(inspected).size,4);
    assert.equal(peak,4);
    assert.equal(inspected.filter(id => id === "a").length,1);
    for (const id of inspected) if (id !== "a") holds.get(id)!.resolve();
    await until(() => ledger.tasks().filter(task => task.phase === "closed").length === 3,"three slots should complete");
    app.dispatchPatrol();
    await until(() => inspected.length === 6,"other tasks should progress while task a remains blocked");
    assert.equal(new Set(inspected).size,6);
    assert.equal(peak,4);
  } finally {
    for (const hold of holds.values()) hold.resolve();
    await app.waitForPatrol();
    await app.close();
    inbox.close();
    ledger.close();
    await rm(dir,{recursive:true,force:true});
  }
});


test("one patrol keeps its reservation across Control until one durable task start", async () => {
  const dir = await mkdtemp(join(tmpdir(),"cc-patrol-control-"));
  const ledger = new TaskLedger(join(dir,"tasks.sqlite"));
  const inbox = new ChannelStore(join(dir,"channels.sqlite"));
  const channels = new ChannelGateway({store:inbox,adapters:[]});
  const control = Promise.withResolvers<void>();
  const work = Promise.withResolvers<void>();
  const stop = new AbortController();
  let checks = 0, controlCalls = 0, starts = 0;
  seed(ledger,"original");
  ledger.record("original",{kind:"interrupted",id:"other-original",reason:"disconnected",at:began});
  const app = new CCApplication({dataDir:dir,workspace:dir,channels,ledger,abortController:stop,run:withReplyReview(async (options) => {
    if (options.role === "control") {
      controlCalls++;
      await control.promise;
      return {sessionId:"control",text:"The observed prerequisite was restored.",durationMs:1};
    }
    if (options.role === "lead" && options.readOnlyProgress) {
      checks++;
      return decision("lead-original",checks === 1
        ? {action:"control",instruction:"Check whether the prerequisite was restored"}
        : {action:"work",instruction:"Resume with the verified prerequisite"});
    }
    if (options.role === "lead") {
      starts++;
      await work.promise;
      throw new Error("The fixture stops after observing durable start");
    }
    return decision("review",{accepted:false,reason:"No final handoff requested"});
  })});
  try {
    app.dispatchPatrol();
    await until(() => controlCalls === 1,"expected Control to own the temporary evidence request");
    for (let i = 0; i < 3; i++) app.dispatchPatrol();
    await delay(50);
    assert.equal(checks,1,"the other notice must not enter this task while Control holds it");
    control.resolve();
    await until(() => starts === 1,"expected the original Lead to resume");
    for (let i = 0; i < 3; i++) app.dispatchPatrol();
    await app.waitForPatrol();
    assert.equal(checks,2);
    assert.equal(ledger.events("original").filter(event => event.kind === "start").length,1);
    assert.equal(ledger.nextDue(),undefined);
  } finally {
    stop.abort();
    control.resolve();
    work.resolve();
    await app.waitForPatrol();
    await app.waitForWork();
    await app.close();
    inbox.close();
    ledger.close();
    await rm(dir,{recursive:true,force:true});
  }
});

