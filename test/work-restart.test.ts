import { fixture, preparedRouterSend } from "./sdk-fixture.ts";
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { taskWorkspacePath } from "../src/task-workspace.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { startService } from "../src/service.ts";
import { TaskLedger } from "../src/ledger/index.ts";
import { ChannelStore } from "../src/channels/store.ts";

const crashWorker = `
  import { join } from "node:path";
  import { appendFileSync } from "node:fs";
  import { startService } from "./src/service.ts";
  const [stage, dataDir, workspace, model] = process.argv.slice(1);
  const checkpoint = async () => {
    console.log("checkpoint");
    await new Promise(() => {});
  };
  const service = await startService({ dataDir, workspace, model, env:process.env, adapters:[{
    id:"fixture", async send(intent) {
      appendFileSync(join(dataDir,"provider-calls.txt"),intent.text+"\\n");
      if (stage === "delivery-started" || stage === "delivery-receipt-before-resume") return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"pending",providerId:"accepted-before-crash"};
      return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:stage==="decision-before-persist"?"confirmed-before-crash":"unexpected-before-restart"};
    }, async status(receipt) { if(stage === "delivery-started" || stage === "delivery-receipt-before-resume") await checkpoint();return receipt; }
  }]});
  if (stage === "delivery-not-started") {
    const send = service.channels.send.bind(service.channels);
    service.channels.send = async intent => intent.text === "Verified result 42" ? checkpoint() : send(intent);
  }
  if(stage === "decision-before-persist"){
    const record=service.ledger.record.bind(service.ledger);
    service.ledger.record=(taskId,event)=>{
      if(event.kind==="work-complete"){
        console.log("checkpoint");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);
      }
      return record(taskId,event);
    };
  }
  service.channels.receive({channel:"fixture",conversationId:"room",messageId:"original",senderId:"user",
    text:"Calculate and send the result",kind:"message",revision:"1",occurredAt:Date.now()});
`;

async function waitUntil(check: () => boolean, message: string, waitMs=30000) {
  const deadline = performance.now() + waitMs;
  while (performance.now() < deadline) {
    if (check()) return;
    await sleep(50);
  }
  assert.fail(message);
}

test("service restart does not turn an open settlement into unknown-effect", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-settlement-restart-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const ledger = new TaskLedger(join(dataDir, "tasks.sqlite"));
  ledger.createTask({ id: "round-settlement", title: "Autonomous round", source: {
    channel: "fixture", conversationId: "room", messageId: "request"
  } });
  ledger.record("round-settlement", { kind: "start", roundId: "round-1", scheduleId: "autonomous-work" });
  ledger.record("round-settlement", { kind: "settlement", value: {
    roundId: "round-1", inputSeq: 0, attempts: 0, state: "open", sessionId: "work-session",
    decision: { kind: "close", reason: "Round result recorded." }
  } });
  ledger.close();
  const service = await startService({ dataDir, workspace: join(dataDir, "workspace"), adapters: [], run: async () => {
    throw new Error("No model turn should be started for this restart check");
  } });
  try {
    assert.equal(service.ledger.task("round-settlement")?.interruption, undefined);
  } finally {
    await service.close();
  }
});

for (const stage of ["running", "returned", "reviewed", "delivery-not-started", "delivery-started", "delivery-receipt-before-resume", "decision-before-persist"] as const) {
  test(`Host restart preserves ${stage} Lead without repeating completed or uncertain effects`, {timeout:90000}, async t => {
    let afterCrash=false, calculationCalls=0, reviews=0, confirmations=0, resumed=false;
    let checkpointReached=false;const release=Promise.withResolvers<void>();
    const final="Verified result 42", finding="The signed evidence confirms 42.";
    let marker="",reviewProof="";
    const f=await fixture(t,(req,i)=>{
      const system=JSON.stringify(req.system),all=JSON.stringify(req.messages),last=JSON.stringify(req.messages.at(-1));
      if(system.includes("Independently assess what a different future session should do differently") || req.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.outcome && tool.input_schema?.properties?.use))return {type:"tool_use",name:"StructuredOutput",id:"toolu_restart_memory_"+i,input:{outcome:"unchanged",use:"unknown",changes:[]}};
      const publication=preparedRouterSend(req,"toolu_restart_pub_"+i);if(publication)return publication;
      if(last.includes("toolu_restart_pub_")&&!last.includes("<turn>"))return {type:"tool_use",id:"toolu_restart_idle_"+i,name:"StructuredOutput",input:{action:"ignore"}};
      if(last.includes("Structured output provided successfully")&&!last.includes("<turn>"))return {type:"text",text:"Recorded."};
      if(system.includes("independent team member")) {
        assert.equal(stage,"reviewed");
        if(all.includes("toolu_restart_finding"))return {type:"text",text:"Finding returned"};
        assert.ok(!afterCrash,"Do not redo the original independent check");
        if(!all.includes("toolu_restart_review_proof")) {reviews++;return {type:"tool_use",id:"toolu_restart_review_proof",name:"Write",input:{file_path:reviewProof,content:finding}};}
        const to=system.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);
        return {type:"tool_use",id:"toolu_restart_finding",name:"SendMessage",input:{to,message:finding,summary:"Independent verification"}};
      }
      if(req.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")) {
        const send=(id:string)=>({type:"tool_use",id,name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:final,route:"room",replyTo:"original",disposition:{action:"reply"},final:true})}});
        if(afterCrash){
          resumed=true;
          // A killed process can lose the last transcript write, even though the
          // underlying durable effect exists. Read its actual saved evidence.
          if(!all.includes("toolu_restart_calc_proof"))return {type:"tool_use",id:"toolu_restart_calc_proof",name:"Read",input:{file_path:marker}};
          assert.match(all,/42/);
          if(stage==="reviewed" && !all.includes(finding))return {type:"tool_use",id:"toolu_restart_review_read",name:"Read",input:{file_path:reviewProof}};
          if(stage==="reviewed")assert.match(all,/The signed evidence confirms 42/);
          // The original provider receipt is factual input, not a reason to silently reuse a new send call.
          if(!/confirmed-(?:before-crash|after-restart)/.test(all) && !all.includes("toolu_restart_recovered"))return send("toolu_restart_recovered");
          assert.match(all,stage==="decision-before-persist"?/confirmed-before-crash/:/confirmed-after-restart/);return {type:"tool_use",id:"toolu_restart_complete",name:"StructuredOutput",input:{decision:{kind:"complete",reason:final}}};
        }
        if(!all.includes("toolu_restart_calculate")) {
          calculationCalls++;
          const script="require('node:fs').appendFileSync("+JSON.stringify(marker)+",'42\\n');console.log(42)";
          return {type:"tool_use",id:"toolu_restart_calculate",name:"Bash",input:{command:"node -e "+JSON.stringify(script),description:"Perform original durable calculation"}};
        }
        if(stage==="running") {checkpointReached=true;return {type:"text",text:"Host was interrupted before result",wait:release.promise};}
        if(stage==="reviewed"){
          if(!all.includes("toolu_restart_review")) {
            const prefix=system.match(/cc-member-[a-f0-9-]+-/)![0];return {type:"tool_use",id:"toolu_restart_review",name:"SendMessage",input:{to:prefix+"goal-review",message:"Independently verify the calculation 42",summary:"Check evidence"}};
          }
          if(!all.includes(finding))return {type:"text",text:"Continue the check while original review returns"};
          checkpointReached=true;return {type:"text",text:"Host was interrupted after review",wait:release.promise};
        }
        if(stage==="returned"){
          if(!all.includes("toolu_restart_premature"))return {type:"tool_use",id:"toolu_restart_premature",name:"StructuredOutput",input:{decision:{kind:"complete",reason:final}}};
          checkpointReached=true;return {type:"text",text:"Host was interrupted after saving result",wait:release.promise};
        }
        if(stage==="decision-before-persist"&&all.includes("toolu_restart_final")){assert.match(last,/confirmed-before-crash/);return {type:"tool_use",id:"toolu_restart_initial_complete",name:"StructuredOutput",input:{decision:{kind:"complete",reason:final}}};}
        return send("toolu_restart_final");
      }
      if(system.includes("You are Goal Review")||system.includes("You are the independent Thread reviewer"))assert.fail("No automatic Review decisions");
      return {type:"tool_use",id:"toolu_restart_route_"+i,name:"StructuredOutput",input:{action:"lead",title:"Original task",instruction:"Calculate once and send the final result",resultDelivery:"text"}};
    });
    const fixtureTaskId=createHash("sha256").update(JSON.stringify(["fixture","room","original","1"])).digest("hex");
    const taskDir=taskWorkspacePath(f.workspace,fixtureTaskId);
    marker=join(taskDir,"calculation.txt");reviewProof=join(taskDir,"review-proof.txt");
    const child=spawn(process.execPath,["--disable-warning=ExperimentalWarning","--input-type=module","-e",crashWorker,stage,f.dataDir,f.workspace,f.model],{env:f.env,detached:process.platform!=="win32"});
    const exit=once(child,"exit");let observed="";
    child.stdout.on("data",x=>observed+=x);child.stderr.on("data",x=>observed+=x);
    try{
      if(stage.startsWith("delivery-")||stage==="decision-before-persist")await waitUntil(()=>observed.includes("checkpoint")||child.exitCode!==null,"Host never reached adapter checkpoint");
      else {await waitUntil(()=>checkpointReached||child.exitCode!==null,"Host never reached model checkpoint");assert.ok(checkpointReached,"Host exited before model checkpoint: "+observed);}
      if(stage.startsWith("delivery-")||stage==="decision-before-persist")assert.match(observed,/checkpoint/);
      assert.ok(existsSync(marker));assert.equal(readFileSync(marker,"utf8").trim(),"42");if(stage==="reviewed")assert.equal(readFileSync(reviewProof,"utf8"),finding);
    }finally{
      // Container termination stops the host and its SDK subprocesses, not only
      // the Node parent. On POSIX the isolated fixture has its own process group.
      if(process.platform!=="win32"&&child.pid) {
        try{process.kill(-child.pid,"SIGKILL");}catch(error){if((error as NodeJS.ErrnoException).code!=="ESRCH")throw error;}
      } else child.kill("SIGKILL");
      await exit;afterCrash=true;release.resolve();
    }
    const before=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
    const original=before.tasks()[0]!;assert.ok(original?.sessions.lead);assert.equal(original.phase,"running");
    const originalRound=original.settlement?.roundId;assert.ok(originalRound);
    if(stage==="returned")assert.equal(original.work?.result,final);
    if(stage==="decision-before-persist"){assert.equal(original.settlement?.decision?.kind,"complete");assert.equal(original.work,undefined);assert.equal(before.receipt(originalRound+":delivery")?.outcome,"sent");}
    if(stage.startsWith("delivery-")){
      const intent=before.receipt(originalRound+":delivery");assert.equal(intent?.outcome,"unknown");
      const stored=new ChannelStore(join(f.dataDir,"channels.sqlite"));
      try {const receipt=stored.receipt(originalRound+":delivery");
        if(stage==="delivery-not-started")assert.equal(receipt,undefined,"ledger intent is durable, channel reservation did not occur");
        else {assert.equal(receipt?.state,"pending");assert.equal(receipt?.providerId,"accepted-before-crash");}
      }finally{stored.close();}
    }
    before.close();
    const sent:string[]=[];
    const adapter:import("../src/channels/types.ts").ChannelAdapter={id:"fixture",async send(intent){sent.push(intent.text);return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"confirmed-after-restart"};},async status(r){confirmations++;assert.equal(r.providerId,"accepted-before-crash");return {...r,state:"sent",messageId:"confirmed-after-restart"};}};
    if(stage==="delivery-receipt-before-resume"){
      const {ChannelGateway}=await import("../src/channels/index.ts");const {CCApplication}=await import("../src/application.ts");
      const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
      const app=new CCApplication({...f,ledger,channels:new ChannelGateway({store,adapters:[adapter]})});
      try{await app.reconcileDeliveries();assert.equal(ledger.receipt(originalRound+":delivery")?.outcome,"sent");assert.equal(ledger.task(original.id)?.phase,"running");assert.ok(!ledger.task(original.id)?.settlement?.decision);}
      finally{await app.close();store.close();ledger.close();}
    }
    const service=await startService({...f,adapters:[adapter]});
    try{
      try{await waitUntil(()=>service.ledger.task(original.id)?.phase==="delivered","Task did not deliver after host restart",30000);}catch(error){assert.fail(JSON.stringify({task:service.ledger.task(original.id),sent,calculationCalls,resumed,confirmations,prior:original,receipt:service.channels.store.receipt(originalRound+":delivery"),events:service.app.snapshot().events.slice(0,25).map(e=>[e.kind,e.role,e.state,e.code,e.label]),requests:f.requests.slice(-6).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,900))}));}
      await service.app.waitForWork();const done=service.ledger.task(original.id)!;
      if(service.app.snapshot().events.some(e=>e.code==="resume_target_not_found")){
        // A real missing SDK transcript cannot be resumed. Preserve the owning
        // task and original round, retaining the old and replacement IDs.
        assert.ok(done.sessions.lead);assert.notEqual(done.sessions.lead,original.sessions.lead);
        assert.ok(service.ledger.events(original.id).some(e=>e.kind==="link-session"&&e.sessionId===original.sessions.lead));
        assert.equal(done.settlement?.sessionId,done.sessions.lead);
      }else assert.equal(done.sessions.lead,original.sessions.lead);
      assert.equal(done.settlement?.decision?.kind,"complete");
      assert.equal(service.ledger.events(original.id).filter(e=>e.kind==="start").length,1);
      assert.equal(service.ledger.events(original.id).filter(e=>e.kind==="work-complete").length,1);
      assert.equal(done.interruption,undefined);assert.equal(calculationCalls,1);assert.equal((await readFile(marker,"utf8")).trim(),"42");
      assert.equal(reviews,stage==="reviewed"?1:0);
      const previous=existsSync(join(f.dataDir,"provider-calls.txt"))?(await readFile(join(f.dataDir,"provider-calls.txt"),"utf8")).trim().split("\n"):[];
      assert.deepEqual([...previous,...sent],[final]);assert.equal(service.ledger.receipt(done.delivery!.receiptId)?.messageId,stage==="decision-before-persist"?"confirmed-before-crash":"confirmed-after-restart");
      assert.ok(resumed||stage==="decision-before-persist","the original Lead returns its decision after restart unless already recorded");if(stage==="delivery-started"||stage==="delivery-receipt-before-resume")assert.ok(confirmations>0);
    } finally {await service.close();}
  });
}
