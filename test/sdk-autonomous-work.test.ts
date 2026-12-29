import assert from "node:assert/strict";
import test from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { fixture, preparedRouterSend } from "./sdk-fixture.ts";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";

test("one native autonomous schedule can collect directions and run separate reviewed goals", { timeout: 60000 }, async t => {
  const one = "Autonomously improve knowledge of available tools when idle.";
  const two = "Also investigate useful ways to improve recurring work.";
  const instructions = one + " " + two;
  const at = new Date(Date.now() + 60_000).toISOString();
  const operator = fileURLToPath(new URL("../src/operators/schedules.ts", import.meta.url));
  let occurrences = 0, reviews = 0;
  const goals = ["Verify available tool documentation", "Summarize a useful workflow improvement"];
  const f = await fixture(t, (req, i) => {
    const sys = JSON.stringify(req.system), last = JSON.stringify(req.messages.at(-1)), all = JSON.stringify(req.messages);
    
    const publication = preparedRouterSend(req, "toolu_autonomous_publish_" + i);
    if (publication) return publication;
    if (last.includes("toolu_autonomous_publish_") && !last.includes("<turn>"))
      return { type:"tool_use", name:"StructuredOutput", id:"toolu_autonomous_published_"+i, input:{action:"ignore"} };
    if (last.includes("Structured output provided successfully") && !last.includes("<turn>")) return {type:"text", text:"Recorded."};
    if (sys.includes("You are Goal Review")) {
      reviews++;
      assert.ok(goals.some(goal => all.includes(goal)));
      return {type:"tool_use", name:"StructuredOutput", id:"toolu_autonomous_review_"+i,
        input:{accepted:true,goalStatus:"complete",finalApproved:true,reason:"The selected internal goal is fulfilled with recorded evidence."}};
    }
    if (sys.includes("You are Work")) {
      assert.match(all,/router-scheduled:/);
      assert.ok(goals.some(goal=>all.includes(goal)));
      assert.match(sys,/no outward result destination/);
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_autonomous_work_"+i,
        input:{decision:{kind:"quiet_close",reason:"Selected internal goal verified and result recorded."}}};
    }
    assert.match(sys,/autonomous-work/);
    if (last.includes("<event>ledger-notice</event>")) {
      assert.match(last,/Active task index/);
      assert.match(last,/improve recurring work/);
      const goal = goals[occurrences++];
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_autonomous_route_"+i,input:goal
        ? {action:"work",title:goal,instruction:goal} : {action:"ignore"}};
    }
    if (last.includes("toolu_autonomous_create") || last.includes("toolu_autonomous_edit")) {
      assert.match(last,/autonomous-work/);
      const text = "Autonomous work schedule saved.";
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_autonomous_ack_"+i,input:{action:"reply",outline:{conclusion:text},text}};
    }
    if (last.includes(two)) return {type:"tool_use",name:"Bash",id:"toolu_autonomous_edit",input:{
      command:"node " + JSON.stringify(operator) + " edit autonomous-work --instruction " + JSON.stringify(instructions),
      description:"Update the existing autonomous schedule"}};
    assert.match(last,/Autonomously improve/);
    return {type:"tool_use",name:"Bash",id:"toolu_autonomous_create",input:{
      command:"node " + JSON.stringify(operator) + " create autonomous-work --instruction " + JSON.stringify(one) + " --at " + at + " --every 30m",
      description:"Create the recurring autonomous schedule"}};
  });
  const ledger = new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const store = new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const replies: string[] = [];
  const channels = new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    replies.push(intent.text);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"fixture-"+replies.length};
  }}]});
  const app = new CCApplication({...f,ledger,channels});
  const receive = (id:string,text:string) => channels.receive({channel:"fixture",conversationId:"requester",messageId:id,senderId:"operator",
    kind:"message",revision:"1",occurredAt:Date.now(),text});
  try {
    await app.startRouter();
    assert.equal(ledger.schedules().length,0);
    receive("autonomous-start",one); await app.poll(); await app.waitForWork();
    assert.equal(ledger.schedules().find(s=>s.id==="autonomous-work")?.instruction,one,JSON.stringify({requests:f.requests.slice(-5).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,1000)),events:app.snapshot().events.filter(e=>e.state==="failed").slice(0,4)}));
    receive("autonomous-add",two); await app.poll(); await app.waitForWork();
    const schedule = ledger.schedules().filter(s=>s.id==="autonomous-work");
    assert.equal(schedule.length,1);
    assert.equal(schedule[0]!.instruction,instructions);
    assert.deepEqual(schedule[0]!.recurrence,{kind:"interval",minutes:30});
    for(let n=0;n<3;n++) {
      const next=ledger.schedules().find(s=>s.id==="autonomous-work")!;
      await app.patrol(next.checkAt); await app.waitForPatrol(); await app.waitForWork();
    }
    assert.equal(occurrences,3);
    assert.equal(reviews,2);
    assert.deepEqual(ledger.tasks().map(t=>t.title).sort(),goals.sort());
    for(const task of ledger.tasks()) {
      assert.equal(task.phase,"closed",JSON.stringify(task));
      assert.equal(task.settlement?.state,"passed");
      assert.ok(task.work?.sessionId);
      assert.equal(task.source,undefined);
    }
    assert.equal(replies.length,2,"only the requested schedule acknowledgments; no invented external recipient");
    assert.equal(ledger.schedules().find(s=>s.id==="autonomous-work")?.enabled,true);
  } finally { await app.close(); store.close(); ledger.close(); }
});
