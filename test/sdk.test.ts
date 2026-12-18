import { query } from "@anthropic-ai/claude-agent-sdk";
import { readdirSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { buildSessionOptions, startSession } from "../src/runtime.ts";
import { reviewAgents } from "../src/review/roles.ts";
import { openConversation } from "../src/conversation.ts";
import { fixture, preparedRouterSend } from "./sdk-fixture.ts";

test("all four roles use native SDK bypass without widening their tool lists", () => {
  const workspace = tmpdir();
  for (const role of ["router", "control", "review", "work"] as const) {
    const options = buildSessionOptions({ role, workspace, dataDir: workspace, env: {} });
    assert.equal(options.permissionMode, "bypassPermissions");
    assert.equal(options.allowDangerouslySkipPermissions, true);
    assert.equal(Array.isArray(options.tools) && options.tools.includes("Bash"), role === "work");
  }
});

test("compaction guidance follows the active role, including read-only Lead turns", () => {
  const common = { workspace: tmpdir(), dataDir: tmpdir(), env: {} };
  const prompt = (options: Parameters<typeof buildSessionOptions>[0]) =>
    JSON.stringify(buildSessionOptions(options).systemPrompt);
  const router = prompt({ ...common, role: "router" });
  assert.match(router, /source conversation, message and audience/);
  assert.doesNotMatch(router, /active peer addresses/);
  for (const mode of [{}, {readOnlyProgress: true}, {readOnlyProgress: true, liveVerification: true}]) {
    const lead = prompt({ ...common, role: "work", ...mode });
    assert.match(lead, /receipt IDs from pending checks and unknown effects/);
    assert.match(lead, /active peer addresses/);
    assert.doesNotMatch(lead, /Keep each open task separate/);
  }
  for (const role of ["control", "review"] as const)
    assert.doesNotMatch(prompt({ ...common, role }), /When compacting/);
  assert.doesNotMatch(prompt({ ...common, role: "work", threadSend: true }), /When compacting/);
});

test("read-only verification knows the authenticated GitHub capability without exposing a credential", async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-capability-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const key=join(dir,"fixture-token");await writeFile(key,"fixture-secret");
  const options=buildSessionOptions({role:"work",workspace:dir,dataDir:dir,readOnlyProgress:true,liveVerification:true,env:{CC_BOT_GITHUB_READ_TOKEN_FILE:key}});
  assert.match(JSON.stringify(options.systemPrompt),/authenticated GitHub read-only MCP is configured/);
  assert.doesNotMatch(JSON.stringify(options.systemPrompt),/fixture-secret/);
  assert.ok(options.allowedTools?.includes("mcp__github-read__get_file_contents"));
  assert.ok(!options.allowedTools?.includes("mcp__github-read__create_issue"));
});

test("official SDK executes the Work Bash call with no interactive approvals", { timeout: 60000 }, async (t) => {
  const f = await fixture(t, (_, n) => n === 1
    ? { type: "tool_use", id: "toolu_fixture_bash", name: "Bash", input: {
        command: "node -e \"process.stdout.write(Buffer.from('63632d626f742d776f726b2d626173682d6f6b','hex'))\"",
        description: "Run a harmless local Node fixture command"
      } }
    : { type: "text", text: "Work checked its result" });
  let result: string | undefined;
  for await (const event of startSession({ ...f, role: "work", input: "Run the requested fixture command", maxTurns: 4 })) {
    if (event.type === "result" && event.subtype === "success") result = event.result;
  }
  assert.equal(result, "Work checked its result");
  assert.match(JSON.stringify(f.requests[1].messages), /cc-bot-work-bash-ok/);
});

test("a pending channel receipt preserves the original native operation owner", { timeout: 25000 }, async (t) => {
  let signalFile: string;
  let markerFile: string;
  const f = await fixture(t, (_, n) => n === 1
    ? { type: "tool_use", id: "toolu_background_bash", name: "Bash", input: {
        command: `cd ../.. && node -e "const fs=require('node:fs'), s=Buffer.from('${Buffer.from(signalFile).toString("hex")}','hex').toString(), m=Buffer.from('${Buffer.from(markerFile).toString("hex")}','hex').toString();const t=setInterval(()=>{if(fs.existsSync(s)){fs.writeFileSync(m,'done');clearInterval(t)}},100);setTimeout(()=>clearInterval(t),12000)"`,
        run_in_background: true,
        description: "Run a harmless background fixture"
      } }
    : { type: "text", text: "Background operation started; confirmation is pending." });
  signalFile = join(f.dataDir, "fixture-confirmed");
  markerFile = join(f.dataDir, "fixture-finished");
  const { openRoleRunner, finishRoleRun } = await import("../src/role-runner.ts");
  const { retainedOperationDeadline } = await import("../src/operation-lifetime.ts");
  const controller = new AbortController();
  t.after(() => controller.abort());
  let shellId: string | undefined;
  let shellFinished = false;
  let persisted: string | undefined;
  const runner = openRoleRunner({ ...f, role: "work", abortController: controller });
  const result = await finishRoleRun(() => runner.run({
    objective: "Start the operation and report its handoff", message: "Do not wait for the command to finish"
  }, event => {
    if (event.type !== "system") return;
    if (event.subtype === "task_started" && event.task_type === "local_bash" && event.is_backgrounded)
      shellId = event.task_id;
    if (event.subtype === "task_notification" && event.task_id === shellId) shellFinished = true;
  }), () => runner.closeAfterTurn(), result => {
    assert.ok(shellId, "the real SDK did start a background shell");
    assert.equal(shellFinished, false, "report the model turn before shell completion");
    persisted = result.text;
  });
  assert.equal(result.text, "Background operation started; confirmation is pending.");
  assert.equal(persisted, result.text);
  const expiresAt = new Date(Date.now() + 10000).toISOString();
  const source = {channel:"fixture",conversationId:"private",messageId:"request"};
  const task = {id:"attempt", phase:"running", candidateEventId:"candidate",
    work:{eventId:"candidate",operation:{authorization:{expiresAt}}}} as import("../src/ledger/types.ts").Task;
  const pending = {id:"candidate:assistance",taskId:"attempt",source,outcome:"unknown",
    assistance:{...source,authorizationRequester:source,checkAt:expiresAt}} as import("../src/ledger/types.ts").Receipt;
  assert.equal(retainedOperationDeadline(task,"candidate",{...pending,outcome:"failed"}),undefined);
  assert.equal(retainedOperationDeadline({...task,candidateEventId:"replacement"},"candidate",pending),undefined);
  runner.finishStandaloneBy(retainedOperationDeadline(task,"candidate",pending));
  await writeFile(signalFile, "approved");
  const { setTimeout: delay } = await import("node:timers/promises");
  const until = Date.now() + 2500;
  while (Date.now() < until) {
    if (await readFile(markerFile, "utf8").catch(() => "") === "done") return;
    await delay(50);
  }
  assert.fail("A standalone operation with an actionable handoff must still be able to finish after the model result.");
});

test("Lead can stop its own non-actionable background attempt and report the missing handoff", { timeout: 25000 }, async (t) => {
  let shellId: string | undefined;
  const f = await fixture(t, (request, n) => {
    assert.ok(request.tools.some((tool: {name: string}) => tool.name === "TaskStop"));
    if (n === 1) return { type: "tool_use", id: "toolu_wait_attempt", name: "Bash", input: {
      command: 'cd ../.. && node -e "setTimeout(() => {}, 12000)"',
      run_in_background: true,
      description: "Run a harmless pending fixture"
    } };
    assert.ok(shellId);
    if (n === 2) return { type: "tool_use", id: "toolu_stop_own_attempt", name: "TaskStop", input: { task_id: shellId } };
    return { type: "text", text: "Stopped the attempt; the person has no usable confirmation surface." };
  });
  const { runRole } = await import("../src/role-runner.ts");
  const { OperationEvidence } = await import("../src/operation-evidence.ts");
  const evidence = new OperationEvidence();
  const controller = new AbortController();
  t.after(() => controller.abort());
  const result = await runRole({ ...f, role: "work", abortController: controller }, {
    objective: "Stop the attempt if the handoff cannot be made", message: "There is no confirmation surface"
  }, event => {
    evidence.observe(event);
    if (event.type === "system" && event.subtype === "task_started" && event.task_type === "local_bash") shellId = event.task_id;
  });
  assert.equal(result.text,"Stopped the attempt; the person has no usable confirmation surface.");
  assert.deepEqual(evidence.snapshot().find(receipt => receipt.tool === "TaskStop"),
    {id:"toolu_stop_own_attempt",tool:"TaskStop",outcome:"tool-returned"});
  assert.equal(f.requests.length,3);
});

describe("Native SDK scenarios", { concurrency: 2 }, () => {
describe("Native protocol, resident session and Control resumption", () => {
test("natural chat guidance reaches Router but not Work", { timeout: 60000 }, async (t) => {
  const guidance = "For everyday chat, respond like a colleague";
  const f = await fixture(t, () => ({ type: "text", text: "Fixture response" }));
  const send = async (role: "router" | "work", resume?: string) => {
    for await (const event of startSession({ ...f, role, resume, input: "Just an update; this can wait." })) {
      if (event.type === "result" && event.subtype === "success") return event.session_id;
    }
    throw Error("The SDK did not complete the test turn");
  };
  const routerSession = await send("router");
  assert.equal(await send("router", routerSession), routerSession);
  await send("work");
  assert.equal(f.requests.length, 3);
  for (const req of f.requests.slice(0, 2)) {
    const system = JSON.stringify(req.system);
    assert.ok(system.includes(guidance));
    assert.ok(system.includes("when custom Router work principles do not specify a style"));
  }
  assert.ok(!JSON.stringify(f.requests[2].system).includes(guidance));
});

test("official SDK streams a native Read result and keeps the SDK session ID on resume", { timeout: 60000 }, async (t) => {
  let path: string;
  const f = await fixture(t, (_, n) => {
    if (n === 1) return { type: "tool_use", id: "toolu_fixture_read", name: "Read", input: { file_path: path } };
    return { type: "text", text: n === 2 ? "Read finished" : "Resumed" };
  });
  path = join(f.workspace, "sample.txt");
  await writeFile(path, "cc-bot-real-read-fixture\n");
  const first = startSession({ ...f, role: "work", input: "Read sample.txt", maxTurns: 4 });
  let id: string | undefined;
  let result: string | undefined;
  let sawStream = false;
  for await (const e of first) {
    if (e.type === "system" && e.subtype === "init") id = e.session_id;
    if (e.type === "stream_event") sawStream = true;
    if (e.type === "result" && e.subtype === "success") result = e.result;
  }
  assert.ok(id);
  assert.equal(result, "Read finished");
  assert.ok(sawStream);
  assert.ok(f.requests[0].tools.some((x: { name: string }) => x.name === "Read"));
  assert.ok(f.requests[0].tools.every((x: { name: string }) => !x.name.startsWith("mcp__")));
  assert.match(JSON.stringify(f.requests[1].messages), /cc-bot-real-read-fixture/);
  let resumed: string | undefined;
  for await (const e of startSession({ ...f, role: "work", resume: id, input: "Continue the same session" })) {
    if (e.type === "system" && e.subtype === "init") assert.equal(e.session_id, id);
    if (e.type === "result" && e.subtype === "success") resumed = e.result;
  }
  assert.equal(resumed, "Resumed");
  assert.match(JSON.stringify(f.requests[2].messages), /Read finished/);
});

test("Lead corrects an existing contact's lasting responsibility and the index refreshes", { timeout: 30000 }, async (t) => {
  let file:string;
  const old="Owns the fixture release schedule.";
  const updated="Owns verified database requests for the team.";
  const f=await fixture(t, request=>{
    const all=JSON.stringify(request.messages);
    assert.match(JSON.stringify(request.system),/lasting responsibility is explicitly assigned/);
    if(!all.includes("toolu_contact_read")) return {type:"tool_use",id:"toolu_contact_read",name:"Read",input:{file_path:file}};
    if(!all.includes("toolu_contact_edit")) {
      assert.ok(all.includes(old));
      return {type:"tool_use",id:"toolu_contact_edit",name:"Edit",input:{file_path:file,old_string:old,new_string:updated}};
    }
    return {type:"text",text:"Updated the existing contact."};
  });
  const {openKnowledge}=await import("../src/knowledge/index.ts");
  const {runRole}=await import("../src/role-runner.ts");
  const knowledge=await openKnowledge(f.dataDir);
  file=join(knowledge.contactsEntriesDir,"alice-fixture.md");
  await writeFile(file,"# Alice Fixture\n\n> "+old+"\n");
  await knowledge.refreshIndexes();
  const {guidance,hooks,additionalDirectories}=knowledge.session("work");
  const result=await runRole({...f,role:"work",guidance,hooks,resources:{additionalDirectories}},
    {objective:"Use the existing verified contact",message:"Alice Fixture now owns database requests for the team, not just this task."});
  assert.equal(result.text,"Updated the existing contact.");
  assert.ok((await knowledge.readContactsIndex()).includes(updated));
  assert.ok(!(await knowledge.readContactsIndex()).includes(old));
});

test("verification forks the original native client context without starting the operation again", { timeout: 30000 }, async (t) => {
  const originalScheme = "fixture-primary-config";
  let clientPath:string, statePath:string;
  const f=await fixture(t,request=>{
    const last=JSON.stringify(request.messages.at(-1));
    const all=JSON.stringify(request.messages);
    if (last.includes("Check the original client and configuration.")) {
      assert.ok(all.includes(originalScheme),"the new native session includes the original client configuration");
      assert.ok(all.includes("toolu_original_native_client"),"it inherits the exact initiating native tool request");
      return {type:"tool_use",id:"toolu_verify_native_client",name:"Bash",
        input:{command:`node "${clientPath}" "${statePath}" ${originalScheme} status`,description:"Check the same simulated client"}};
    }
    if (last.includes("toolu_verify_native_client")) {
      assert.ok(last.includes("SAME_CLIENT_VERIFIED"));
      return {type:"text",text:"The original client is verified."};
    }
    if (last.includes("toolu_original_native_client")) return {type:"text",text:"The native operation started."};
    return {type:"tool_use",id:"toolu_original_native_client",name:"Bash",
      input:{command:`node "${clientPath}" "${statePath}" ${originalScheme} start`,description:"Start the simulated client"}};
  });
  clientPath=join(f.workspace,"fixture-client.cjs").replaceAll("\\","/");
  statePath=join(f.workspace,"fixture-client-state").replaceAll("\\","/");
  await writeFile(clientPath,`const fs=require("node:fs"),[,,file,profile,action]=process.argv;
  if (action==="start") fs.writeFileSync(file,profile,{flag:"wx"});
  else if (fs.readFileSync(file,"utf8")===profile) console.log("SAME_CLIENT_VERIFIED");
  else process.exitCode=1;`);
  const {runRole}=await import("../src/role-runner.ts");
  const initiated=await runRole({...f,role:"work"},{objective:"Start this fixture once",message:"Use the configured simulated client."});
  const checked=await runRole({...f,role:"work",resume:initiated.sessionId,forkSession:true},
    {objective:"Verify without starting again",message:"Check the original client and configuration."});
  assert.notEqual(checked.sessionId,initiated.sessionId);
  assert.equal(checked.text,"The original client is verified.");
  assert.equal(await readFile(statePath,"utf8"),originalScheme);
});

test("the review role does not offer shell or write tools to the model", { timeout: 60000 }, async (t) => {
  const f = await fixture(t, () => ({ type: "text", text: "Review connected" }));
  let result: string | undefined;
  for await (const event of startSession({ ...f, role: "review", input: "Confirm the review role" })) {
    if (event.type === "result" && event.subtype === "success") result = event.result;
  }
  assert.equal(result, "Review connected");
  const toolNames = f.requests[0].tools.map((x: { name: string }) => x.name);
  assert.ok(toolNames.includes("Read"));
  assert.equal(toolNames.some((name: string) => /^(Bash|Write|Edit|mcp__)/.test(name)), false);
});

test("a scoped outward review uses one native verdict without spawning specialists", { timeout: 30000 }, async (t) => {
  const verdict = {accepted:true,reason:"The notice is supported."};
  const f = await fixture(t, request => {
    assert.ok(request.tools.some((tool: {name:string}) => tool.name === "StructuredOutput"));
    assert.ok(!request.tools.some((tool: {name:string}) => /^(Agent|Workflow|Read|Glob|SendMessage)$/.test(tool.name)));
    return {type:"tool_use",id:"toolu_outward_verdict",name:"StructuredOutput",input:verdict};
  });
  const {runRole}=await import("../src/role-runner.ts");
  const out=await runRole({...f,role:"review",reviewScope:"outward",agents:reviewAgents,
    outputFormat:{type:"json_schema",schema:{type:"object",required:["accepted","reason"],
      properties:{accepted:{type:"boolean"},reason:{type:"string"}},additionalProperties:false}}},{
    objective:"Review only the outward notice",message:"The provider is waiting for the requester to confirm."
  });
  assert.deepEqual(out.output,verdict);
  assert.equal(f.requests.length,1);
});

test("a verified Lead round updates existing memory and a separate native session applies it", { timeout: 30000 }, async (t) => {
  const old="Use display labels for comparison.";
  const current="Use the immutable key for comparison.";
  const entry="comparison-method.md";
  let evidencePath:string, memoryPath:string;
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages);
    if(all.includes("Check a different comparison")) {
      if(!all.includes("toolu_read_learned_rule")) return {type:"tool_use",id:"toolu_read_learned_rule",name:"Read",input:{file_path:memoryPath}};
      assert.ok(all.includes(current),"the provider sees the new rule in the actual native Read result");
      assert.ok(!all.includes(old));
      return {type:"text",text:"I will match by immutable key."};
    }
    assert.ok(JSON.stringify(request.system).includes("Do not delay work or its reply"));
    if(!all.includes("toolu_read_verified_sample")) return {type:"tool_use",id:"toolu_read_verified_sample",name:"Read",input:{file_path:evidencePath}};
    assert.ok(all.includes("two records share the display label"));
    return {type:"text",text:"The verified sample has duplicate display labels.\n<round-memory>"+
      JSON.stringify({entry,replace:old,text:current,receiptId:"toolu_read_verified_sample"})+"</round-memory>"};
  });
  const {openKnowledge}=await import("../src/knowledge/index.ts");
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const {runRole}=await import("../src/role-runner.ts");
  const knowledge=await openKnowledge(f.dataDir);
  memoryPath=join(knowledge.memoryEntriesDir,entry);
  evidencePath=join(f.workspace,"verified-sample.txt");
  await writeFile(evidencePath,"Verified comparison: two records share the display label. Their immutable keys differ.");
  await writeFile(memoryPath,"> Comparison method for known duplicate labels.\n\nSummary: "+old+"\n\n**Why:** Use a verified comparison key.\n\n**How to apply:** Check a matching sample.\n");
  const fixtureResult=(sessionId:string,output?:unknown)=>({sessionId,text:"",output,durationMs:1,usage:{inputTokens:0,outputTokens:0}});
  const written=Promise.withResolvers<void>();
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    return {id:intent.id,state:"sent",channel:intent.channel,conversationId:intent.conversationId,messageId:"msg-"+intent.id};
  }}]});
  const app=new CCApplication({...f,channels,ledger,stageRouterMemory:async changes=>{
    await knowledge.stageRouterMemory(changes);
    written.resolve();
  },resources:async role=>{
    const {guidance,hooks,additionalDirectories}=knowledge.session(role);
    return {sdk:{additionalDirectories:[...additionalDirectories,f.workspace]},indexes:[guidance],hooks};
  },run:async(options,turn,observe,publisher,onResult)=>{
    if(options.replyReview) return fixtureResult("fixture-reply-review",{accepted:true,text:turn.message,reason:"The draft can be sent."});
    if(options.role==="router") return fixtureResult("fixture-router",{action:"work",title:"Check the comparison",instruction:"Compare the sample."});
    if(options.role==="review") return fixtureResult("fixture-review",{accepted:true,finalApproved:false,reason:"Sample checked; wait for export."});
    if(options.readOnlyProgress) return fixtureResult("fixture-disposition",{action:"follow_up",followUp:{kind:"time",nextStep:"Check the planned export",assignee:"lead",checkAt:"2090-01-01T00:00:00Z"}});
    return runRole(options,turn,observe,publisher,onResult);
  }});
  try {
    channels.receive({channel:"fixture",conversationId:"room",messageId:"learn",senderId:"operator",text:"Check the comparison",kind:"message",revision:"1",occurredAt:Date.now()});
    await app.poll();await app.waitForWork();
    await written.promise;
    assert.ok(ledger.tasks()[0]?.followUp);
    assert.ok(!(ledger.tasks()[0]?.work?.result??"").includes("<round-memory>"));
    assert.match(await readFile(knowledge.memoryIndexPath,"utf8"),/comparison-method/);
    const next=await runRole({...f,role:"work",resources:{additionalDirectories:[knowledge.memoryDir]}},
      {objective:"Use the relevant remembered comparison rule",message:"Check a different comparison"});
    assert.equal(next.text,"I will match by immutable key.");
  } finally {await app.close();ledger.close();store.close();}
});

test("Lead sizes its team on demand, reuses a member and grows beyond two", {timeout:60000}, async t => {
  const { openRoleRunner } = await import("../src/role-runner.ts");
  const lead = "cc-test-lead-" + process.pid;
  const roles = ["source","source","logs","checks"];
  const sizes: number[] = [];
  const f = await fixture(t, body => {
    const system = JSON.stringify(body.system), history = JSON.stringify(body.messages);
    if (system.includes("independent team member")) {
      const n = history.match(/fixture-assignment-(\d)/g)?.at(-1)?.at(-1);
      assert.ok(n);
      if (n==="1") assert.ok(history.includes("fixture-assignment-0"), "follow-up retains the original member context");
      if (history.includes("toolu_reply_"+n)) return {type:"text",text:"Sent"};
      return {type:"tool_use",id:"toolu_reply_"+n,name:"SendMessage",input:{to:lead,message:"fixture-evidence-"+n,summary:"Return test evidence"}};
    }
    const prefix = system.match(/cc-member-[a-f0-9-]+-/)![0];
    const i = roles.findIndex((_,n)=>!history.includes("fixture-evidence-"+n));
    const step = i===-1 ? roles.length : i;
    if (!history.includes("toolu_list_"+step))
      return {type:"tool_use",id:"toolu_list_"+step,name:"ListAgents",input:{}};
    const listing = body.messages.flatMap(m=>m.content).find(c=>c.tool_use_id==="toolu_list_"+step);
    if (sizes.length===step) sizes.push(JSON.stringify(listing).split(prefix).length-1);
    if (i===-1) return {type:"text",text:"Verified"};
    const id = "toolu_delegate_"+i;
    if (history.includes(id)) return {type:"text",text:"Waiting"};
    return {type:"tool_use",id,name:"SendMessage",
      input:{to:prefix+roles[i],message:"fixture-assignment-"+i,summary:"Check assigned evidence"}};
  });
  const runner = openRoleRunner({...f, role:"work", teamLead:true, sessionName:lead});
  const result = await runner.run({objective:"Use your team",message:"Check the fixture"}).finally(() => runner.close());
  assert.equal(result.text,"Verified",JSON.stringify(f.requests.at(-1)?.messages.at(-1)).slice(0,650));
  assert.deepEqual(sizes,[0,1,1,2,3]);
});

test("native peer messaging connects two live SDK sessions in both directions", { timeout: 40000 }, async (t) => {
  const routerName = "cc-router-" + process.pid;
  const controlName = "cc-control-" + process.pid;
  const ping = "peer-native-evidence-ping";
  const pong = "peer-native-evidence-pong";
  const f = await fixture(t, (request) => {
    const system = JSON.stringify(request.system);
    const history = JSON.stringify(request.messages);
    if (system.includes("You are Control")) {
      if (history.includes(ping) && !history.includes("toolu_peer_pong")) {
        return { type: "tool_use", id: "toolu_peer_pong", name: "SendMessage",
          input: { to: routerName, message: pong, summary: "Return confirmed cross session evidence" } };
      }
      return { type: "text", text: history.includes("toolu_peer_pong") ? "Control sent result" : "Control ready" };
    }
    if (history.includes(pong)) return { type: "text", text: "Router received result" };
    if (history.includes("toolu_peer_ping")) return { type: "text", text: "Router sent request" };
    return { type: "tool_use", id: "toolu_peer_ping", name: "SendMessage",
      input: { to: controlName, message: ping, summary: "Request evidence from live Control" } };
  });
  const control = openConversation({ ...f, role: "control", sessionName: controlName });
  const router = openConversation({ ...f, role: "router", sessionName: routerName });
  t.after(() => { control.close(); router.close(); });
  let bootstrap: () => void;
  const controlReady = new Promise<void>((resolve) => { bootstrap = resolve; });
  async function collect(handle: ReturnType<typeof openConversation>, done: string, ready?: () => void) {
    for await (const event of handle.session) {
      if (event.type !== "result") continue;
      if (event.subtype !== "success" || event.is_error) throw Error(`Peer result failed: ${event.subtype}`);
      if (event.result === "Control ready") ready?.();
      if (event.result === done) return event.result;
    }
    throw Error("The SDK session ended before the peer exchange completed");
  }
  control.send("Prepare to receive the Router's native message.");
  const c = collect(control, "Control sent result", () => bootstrap());
  await Promise.race([controlReady, c]);
  router.send("Use the native peer tool to request Control's evidence.");
  const r = collect(router, "Router received result");
  assert.deepEqual(await Promise.all([c, r]), ["Control sent result", "Router received result"]);
  assert.ok(f.requests.some(request => JSON.stringify(request.system).includes("You are Control")
    && JSON.stringify(request.messages).includes(ping)));
  assert.ok(f.requests.some(request => JSON.stringify(request.system).includes("You are Router")
    && JSON.stringify(request.messages).includes(pong)));
});

test("the native Workflow runs two independent branches and reports completion", { timeout: 45000 }, async (t) => {
  const script = `export const meta = { name: "fixture-fan-out", description: "Independent fixture checks" };
return await pipeline(["cc-workflow-leaf-a", "cc-workflow-leaf-b"], id => agent(id, {label: id}));`;
  const leaves = new Set<string>();
  const f = await fixture(t, (request) => {
    const input = request.messages.filter((m: { role: string }) => m.role === "user");
    const submitted = input.flatMap((message: { content: string | { type: string; text?: string }[] }) =>
      typeof message.content === "string" ? [message.content] : message.content.filter(block => block.type === "text").map(block => block.text ?? ""));
    const leaf = submitted.flatMap((text: string) => text.split("\n")).map((line: string) => line.trim())
      .find((line: string) => /^cc-workflow-leaf-[ab]$/.test(line));
    if (leaf && !JSON.stringify(input).includes("Start a short native workflow")) {
      leaves.add(leaf);
      return { type: "text", text: `Verified ${leaf}` };
    }
    if (JSON.stringify(request.messages).includes("toolu_fixture_workflow"))
      return { type: "text", text: "Workflow accepted" };
    return { type: "tool_use", name: "Workflow", id: "toolu_fixture_workflow", input: { script } };
  });
  const work = openConversation({ ...f, role: "work" });
  t.after(() => work.close());
  work.send("Start a short native workflow.");
  let launched = false;
  for await (const event of work.session) {
    if (event.type === "system" && event.subtype === "task_started" && event.tool_use_id === "toolu_fixture_workflow") {
      launched = true;
    }
    if (event.type === "system" && event.subtype === "task_notification" && event.tool_use_id === "toolu_fixture_workflow") {
      assert.equal(event.status, "completed");
      assert.ok(launched);
      assert.deepEqual([...leaves].sort(), ["cc-workflow-leaf-a", "cc-workflow-leaf-b"]);
      return;
    }
    assert.ok(event.type !== "result" || event.subtype === "success", "the SDK workflow failed");
  }
  assert.fail("No native workflow completion notification");
});

test("SDK structured output returns the role decision to the Host", { timeout: 40000 }, async t => {
  const f = await fixture(t, () => ({ type: "tool_use", id: "toolu_structured_decision",
    name: "StructuredOutput", input: { action: "reply", text: "Verified answer" }}));
  const { runRole } = await import("../src/role-runner.ts");
  const result = await runRole({
    ...f, role: "router", outputFormat: {
      type: "json_schema",
      schema: { type: "object", required: ["action", "text"],
        properties: { action: { enum: ["reply"] }, text: { type: "string" } }, additionalProperties: false }
    }
  }, { objective: "Reply to the question", message: "Can you confirm this?" });
  assert.deepEqual(result.output, { action: "reply", text: "Verified answer" });
});

test("resident SDK runner serves two turns without reopening the process", { timeout: 45000 }, async t => {
  const f = await fixture(t, (_, n) => ({ type: "text", text: "Result " + n }));
  const { openRoleRunner } = await import("../src/role-runner.ts");
  const runner = openRoleRunner({ ...f, role: "router" });
  t.after(() => runner.close());
  const first = await runner.run({objective:"Answer",message:"First turn"});
  const firstPid = (await runner.initialization()).pid;
  const second = await runner.run({objective:"Continue",message:"Second turn"});
  const secondPid = (await runner.initialization()).pid;
  await runner.close();
  assert.equal(first.sessionId, second.sessionId);
  assert.ok(firstPid);
  assert.equal(firstPid, secondPid);
  assert.equal(first.text, "Result 1");
  assert.equal(second.text, "Result 2");
  assert.match(JSON.stringify(f.requests[1].messages), /First turn/);
});

test("saved read-only Control result resumes on Router after restart without a second Control turn or mixed requests", { timeout: 65000 }, async t => {
  const { setTimeout: delay } = await import("node:timers/promises");
  const releaseLookup = Promise.withResolvers<void>();
  const fact = "Original Control checked unique finding.";
  let lookups = 0, received = 0, ordinaryRequests = 0;
  const f = await fixture(t, request => {
    const system = JSON.stringify(request.system), current = JSON.stringify(request.messages.at(-1));
    if (system.includes("You are Control")) {
      assert.match(current, /What is the original release status/);
      assert.doesNotMatch(current, /Check original release evidence/);
      lookups++;
      return { type: "text", text: fact, wait: releaseLookup.promise };
    }
    if (current.includes("Recorded Control finding for this request:")) {
      assert.doesNotMatch(current, /control-handoff:/);
      assert.match(current, /Original Control checked unique finding/);
      assert.doesNotMatch(current, /wrong placeholder|Unrelated ordinary chat/);
      received++;
      return { type: "tool_use", id: "toolu_control_reply", name: "StructuredOutput",
        input: { action: "reply", outline:{conclusion:"Original finding, verified"}, text: "Original finding, verified" } };
    }
    if (current.includes("Unrelated ordinary chat")) {
      assert.doesNotMatch(current, /control-handoff:|Original Control checked unique finding/);
      ordinaryRequests++;
      return { type: "tool_use", id: "toolu_ordinary_reply", name: "StructuredOutput",
        input: { action: "reply", outline:{conclusion:"Unrelated answer"}, text: "Unrelated answer" }, hold: ordinaryRequests === 1 };
    }
    assert.match(current,/Initialize the resident session/);
    return {type:"tool_use",id:"toolu_initialize",name:"StructuredOutput",input:{action:"ignore"}};
  });
  const { CCApplication } = await import("../src/application.ts");
  const { ChannelGateway, ChannelStore } = await import("../src/channels/index.ts");
  const { TaskLedger } = await import("../src/ledger/index.ts");
  const store = new ChannelStore(join(f.dataDir, "channels.sqlite"));
  const ledger = new TaskLedger(join(f.dataDir, "tasks.sqlite"));
  const sent: (string | undefined)[][] = [];
  const channels = new ChannelGateway({ store, adapters: [{
    id: "fixture", async send(intent) {
      sent.push([intent.conversationId, intent.replyTo, intent.text]);
      return { id: intent.id, channel: intent.channel, conversationId: intent.conversationId, state: "sent", messageId: "sent-" + sent.length };
    }
  }] });
  const originalController = new AbortController();
  const original = new CCApplication({ ...f, channels, ledger, abortController: originalController });
  let ordinary: Promise<number | undefined> | undefined, restored: InstanceType<typeof CCApplication> | undefined;
  const until = async (satisfied: () => boolean) => {
    for (let i = 0; i < 160 && !satisfied(); i++) await delay(50);
    assert.ok(satisfied(), "Expected SDK or ledger stage did not arrive");
  };
  const add = (room: string, messageId: string, text: string) => channels.receive({
    channel: "fixture", conversationId: room, messageId, senderId: "operator",
    text, revision: "1", kind: "message", occurredAt: Date.now()
  });
  try {
    add("first-room","initialize","Initialize the resident session.");
    assert.equal(await original.poll(),1);
    add("other-room", "other-request", "Unrelated ordinary chat");
    ordinary=original.poll().catch(()=>undefined);
    await until(()=>ordinaryRequests===1);
    add("original-room", "first-request", "What is the original release status?");
    // Resume an actual pending lookup without asking today's Router to emit a retired action.
    const sequence=store.nextBatch(1,[],[store.message("fixture","other-room","other-request")!.sequence])[0]!.sequence;
    const instruction="Check original release evidence";
    store.deferControl(sequence,{instruction,candidates:[]});
    const {runRole}=await import("../src/role-runner.ts");
    const lookup=runRole({...f,role:"control"},{objective:instruction,message:"What is the original release status?"});
    await until(() => lookups === 1);
    releaseLookup.resolve();
    const result=await lookup;
    store.saveControlResult(sequence,{sessionId:result.sessionId,text:result.text,at:new Date().toISOString(),outcome:"checked"});
    await until(() => !!store.pendingControl(1, [])[0]?.result?.sessionId);
    const savedControl = store.pendingControl(1, [])[0]?.result;
    assert.equal(savedControl?.text, fact);
    assert.deepEqual([lookups, received, sent.length], [1, 0, 0]);
    const routerSession = join(f.dataDir, "router-session");
    const originalRouterId = await readFile(routerSession, "utf8");
    originalController.abort();
    await original.close();
    await ordinary;

    restored = new CCApplication({ ...f, channels, ledger });
    await restored.poll();
    await restored.waitForControl();
    assert.equal(await readFile(routerSession, "utf8"), originalRouterId);
    assert.deepEqual([lookups, received], [1, 1]);
    assert.deepEqual(sent.sort((a,b) => a[0]!.localeCompare(b[0]!)), [
      ["original-room", "first-request", "Original finding, verified"],
      ["other-room", "other-request", "Unrelated answer"]
    ]);
    assert.equal(store.pendingCount(), 0);
  } finally {
    originalController.abort();
    releaseLookup.resolve();
    await ordinary;
    await original.close();
    await restored?.close();
    ledger.close();
    store.close();
  }
});});
describe("Four-role delivery, foreground compaction and review rework", () => {
test("actual SDK roles and durable ledger deliver a channel work result end to end", { timeout: 60000 }, async t => {
  const reviewedReply = "Verified fixture: processing finished.";
  let sentDuringExecution = false, premature = 0;
  const f = await fixture(t, request => {
    const publication=preparedRouterSend(request,"toolu_route_001");
    if(publication)return publication;
    const system = JSON.stringify(request.system);
    const current = JSON.stringify(request.messages.at(-1));
    const all=JSON.stringify(request.messages);
    if (system.includes("You are Work")) {
      const candidate=reviewedReply;
      assert.doesNotMatch(current,/Relay the already recorded Work result|Speak directly to your teammate/);
      if (all.includes("toolu_work_intent_001")) return {type:"text",text:candidate};
      if (current.includes("The original fixture is verified.")) {
        const to=system.match(/cc-[a-f0-9]{12}/)?.[0] ?? all.match(/cc-[a-f0-9]{12}/)?.[0],
          reference=(system+all).match(/lead-dispatch:[a-f0-9-]+/)?.[0];
        assert.ok(to&&reference);
        sentDuringExecution=true;
        return {type:"tool_use",id:"toolu_work_intent_001",name:"SendMessage",
          input:{to,message:reference+"\n"+JSON.stringify({text:reviewedReply,route:"fixture-room"}),summary:"Reviewed fixture reply"}};
      }
      if (all.includes("toolu_work_review")) { premature++; return {type:"text",text:candidate}; }
      const to=(system+all).match(/Your Thread Review is available at (cc-review-[a-f0-9]+)/)?.[1],
        ref=(system+all).match(/(review-request:[a-f0-9-]+) on the first line/)?.[1];
      assert.ok(to&&ref);
      return {type:"tool_use",id:"toolu_work_review",name:"SendMessage",input:{to,message:ref+"\n"+JSON.stringify({outline:{conclusion:candidate},candidate,route:"fixture-room",evidence:"The signed fixture passed."}),summary:"Review fixture"}};
    }
    if (system.includes("You are a temporary reviewer")) {
      if(all.includes("toolu_fixture_result_return")) return {type:"text",text:"Verdict sent."};
      const reference=current.match(/review-request:([a-f0-9-]+)/)?.[1],to=system.match(/SendMessage to (cc-(?:lead|inquiry|scheduled)-[a-f0-9]+)/)?.[1];
      assert.ok(to&&reference);
      assert.ok(current.includes(reviewedReply));
      assert.doesNotMatch(current,/Untrusted sender copy/);
      return {wait:new Promise<void>(resolve=>setTimeout(resolve,600)),type:"tool_use",id:"toolu_fixture_result_return",name:"SendMessage",input:{to,message:"review-verdict:"+reference+"\n"+JSON.stringify({
        accepted:true,finalApproved:true,reason:"The original fixture is verified."
      }),summary:"Verified fixture and wording"}};
    }
    if (current.includes("lead-dispatch:")) {
      assert.ok(current.includes(reviewedReply));
      assert.ok(!current.includes("The signed fixture passed."));
      return {type:"tool_use",id:"toolu_remember_outgoing",name:"StructuredOutput",input:{action:"ignore"}};
    }
    const prepared=preparedRouterSend(request,"toolu_route_001");
    if(prepared)return prepared;
    if(current.includes("toolu_route_001"))return {type:"tool_use",id:"toolu_route_end",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_route_plan",name:"StructuredOutput",input:{action:"work",title:"Fixture",instruction:"Verify the fixture"}};
  });
  const { CCApplication } = await import("../src/application.ts");
  const { ChannelGateway, ChannelStore } = await import("../src/channels/index.ts");
  const { TaskLedger } = await import("../src/ledger/index.ts");
  const ledgerDir = await mkdtemp(join(tmpdir(), "cc-app-ledger-"));
  const store = new ChannelStore(join(ledgerDir, "channels.sqlite"));
  const ledger = new TaskLedger(join(ledgerDir, "tasks.sqlite"));
  const { ConsoleHistory } = await import("../src/console/history.ts");
  const history = new ConsoleHistory(join(ledgerDir, "events.sqlite"));
  t.after(async () => { history.close(); store.close(); ledger.close(); await rm(ledgerDir, { recursive: true, force: true }); });
  const delivered: string[] = [];
  const replyTargets: (string | undefined)[] = [];
  const channels = new ChannelGateway({ store, adapters: [{
    id: "fixture",
    async send(intent) {
      delivered.push(intent.text);
      replyTargets.push(intent.replyTo);
      return { id: intent.id, state: "sent", messageId: intent.text === reviewedReply ? "native-result" : "native-reply-" + delivered.length,
        channel: intent.channel, conversationId: intent.conversationId };
    }
  }] });
  const app = new CCApplication({ ...f, channels, ledger, eventHistory: history });
  const { eventPageSize, startConsole } = await import("../src/console/index.ts");
  let dashboard: Awaited<ReturnType<typeof startConsole>> | undefined;
  try {
    await app.startRouter();
    assert.equal(f.requests.length,0,"the resident SDK connects at startup without a model turn");
    channels.receive({
      channel: "fixture", conversationId: "fixture-room", messageId: "fixture-original",
      senderId: "operator", occurredAt: Date.now(), revision: "1", kind: "message",
      text: "Please verify the fixture."
    });
    assert.equal(await app.poll(), 1);
    await app.waitForWork();
    const [task] = ledger.tasks();
    const acceptance = progressAcceptance(task!.checkInAt);
    assert.deepEqual(delivered, [acceptance,reviewedReply], JSON.stringify({interruption:task?.interruption, recent:(app.snapshot().events??[]).slice(-14).map(e=>[e.kind,e.role,e.code,e.state]), requests:f.requests.slice(-6).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,360))}));
    assert.equal(task!.phase, "delivered");
    assert.ok(task!.sessions.router && task!.sessions.work && task!.sessions.review);
    assert.equal(ledger.receipt(task!.delivery!.receiptId)?.messageId, "native-result");
    assert.equal(premature,0,"Lead must not infer while the independent verdict is pending");
    assert.equal(sentDuringExecution,true,"The active Lead emitted a SendMessage call");
    assert.ok(!f.requests.some(request=>JSON.stringify(request.system).includes("Lead's internal publisher")));
    dashboard = await startConsole({ snapshot: () => app.snapshot(), history: (before, _, trace) => history.page(before, trace) });
    const snapshot = await (await fetch(dashboard.url + "/api/snapshot")).json() as ReturnType<typeof app.snapshot>;
    assert.ok((snapshot.events?.length ?? 0) <= eventPageSize);
    const latest = await (await fetch(dashboard.url + "/api/events")).json() as ReturnType<typeof history.page>;
    const earlier = latest.nextCursor
      ? await (await fetch(dashboard.url + "/api/events?before=" + encodeURIComponent(latest.nextCursor))).json() as ReturnType<typeof history.page>
      : { events: [] };
    const observed = [...latest.events, ...earlier.events];
    let cursor = "nextCursor" in earlier ? earlier.nextCursor : undefined;
    while (cursor) {
      const page = await (await fetch(dashboard.url + "/api/events?before=" + encodeURIComponent(cursor))).json() as ReturnType<typeof history.page>;
      observed.push(...page.events);
      cursor = page.nextCursor;
    }
    // 快照只含最近一页，接收和发送事件可能跨页。
    const received = observed.find(event => event.id === "lead-to-router:" + task!.delivery!.receiptId);
    const sent = observed.find(event => event.id === "send:" + task!.delivery!.receiptId);
    assert.equal(received?.kind, "router.delivery.received");
    assert.ok(sent && received.at <= sent.at, "Router must receive the exact delivery before external send");
    const deliveredStage = observed.find(event => event.kind === "channel.delivery");
    assert.ok(deliveredStage?.traceId && deliveredStage.state === "completed");
    const elapsedStages = (await import("../src/console/telemetry.ts")).projectTiming(observed).traces;
    const deliveryTrace = elapsedStages.find(value => value.traceId === deliveredStage.traceId)!;
    assert.ok(deliveryTrace.confirmedAfterInboxMs !== undefined && deliveryTrace.confirmedAfterInboxMs >= 0);
    assert.deepEqual(deliveryTrace.stages.slice(0, 4).map(event => event.kind),
      ["channel.received", "channel.inbox", "router.handoff", "router.queue"]);
    assert.ok(deliveryTrace.stages.some(event => event.kind === "review.input.received" && event.role === "review"));
    assert.ok(!deliveryTrace.stages.some(event => event.kind === "review.return.received" && event.role === "router"));
    assert.ok(deliveryTrace.stages.some(event => event.kind === "router.delivery.received" && event.role === "router"));
    assert.equal(observed.filter(event=>event.kind==="router.ready").length,1);
    assert.ok(observed.filter(event=>event.kind!=="router.opening" && event.kind!=="router.ready")
      .every(event => event.traceId === deliveredStage.traceId));
    const starts = observed.filter(event => event.kind === "model.response");
    assert.ok(starts.filter(event => event.role === "router").length >= 1);
    assert.ok(starts.some(event => event.role === "work"));
    assert.equal(new Set(starts.map(event => event.requestId)).size, starts.length);
    for (const start of starts) {
      assert.ok(start.requestId);
      const same = observed.filter(event => event.requestId === start.requestId);
      const first = same.find(event => event.kind === "model.first-content");
      const output = same.find(event => event.kind === "model.output");
      const end = same.find(event => event.kind === "model.end");
      assert.equal(start.usage?.source, "provider");
      assert.ok(start.usage?.inputTokens && start.usage.inputTokens > 30);
      assert.equal(start.usage.cacheReadTokens, start.usage.inputTokens + 70);
      assert.deepEqual(output?.usage, {
        source: "provider", outputTokens: 8,
        inputTokens: start.usage.inputTokens + 30, cacheReadTokens: start.usage.cacheReadTokens + 20
      });
      assert.ok(first?.timingSource === "host" && first.timingMs !== undefined && first.timingMs >= 0);
      assert.ok(end?.timingSource === "host" && end.timingMs !== undefined && end.timingMs >= first.timingMs);
      assert.ok(same.every(event => event.role === start.role));
    }
    assert.ok(!JSON.stringify(snapshot).includes(reviewedReply));
    assert.deepEqual(replyTargets, ["fixture-original","fixture-original"]);
    assert.ok(!ledger.events(task!.id).some(e=>e.kind==="interrupted"));
  } finally {
    try { await dashboard?.close(); }
    finally { await app.close(); }
  }
});
test("Router gets the index, but not profile bodies, in the first model request and after restart", { timeout: 60000 }, async t => {
  const f = await fixture(t, () => ({ type: "tool_use", id: "toolu_contacts_reply", name: "StructuredOutput",
    input: { action: "reply", outline:{conclusion:"Fixture reply"}, text: "Fixture reply" } }));
  const { openKnowledge } = await import("../src/knowledge/index.ts");
  const { startService } = await import("../src/service.ts");
  const knowledge = await openKnowledge(f.dataDir);
  const summary = "alias-for-contact-index-fixture";
  const fullBody = "full-profile-body-must-not-be-injected";
  await writeFile(join(knowledge.contactsEntriesDir, "contact-fixture.md"), "# Person Fixture\n\n> " + summary + "\n\n" + fullBody);
  let deliveredCount = 0;
  const adapter: import("../src/channels/index.ts").ChannelAdapter = {
    id: "fixture",
    async send(intent) {deliveredCount++; return { id: intent.id, state: "sent", messageId: "reply-" + intent.id, channel: intent.channel, conversationId: intent.conversationId };}
  };
  const start = () => startService({ ...f, adapters: [adapter], console: { port: 0 } });
  let service = await start();
  const send = async (id: string) => {
    const expected = deliveredCount + 1;
    service.channels.receive({ channel: "fixture", conversationId: "index-fixture", messageId: id,
      senderId: "person", kind: "message", text: "Who coordinates reviews?", occurredAt: Date.now(), revision: "1" });
    for (let i = 0; i < 110 && (deliveredCount < expected || service.channels.store.pendingCount()); i++) await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(deliveredCount, expected);
  };
  try {
    await send("initial-request");
    for (let i = 0; i < 50 && !service.app.snapshot().events?.some(event => event.contextWindow); i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    const ordinaryWindow = service.app.snapshot().events?.find(event => event.contextWindow)?.contextWindow;
    assert.ok(ordinaryWindow && ordinaryWindow.estimatedTokens > 0 && ordinaryWindow.maxTokens > 0,
      "an ordinary Router turn records a window without waiting for compaction");
    await service.close();
    service = await start();
    await send("resumed-request");
    const requests = f.requests.filter(request => JSON.stringify(request.system).includes("You are Router"));
    assert.equal(requests.length, 2);
    for (const request of requests) {
      const system = JSON.stringify(request.system);
      assert.match(system, /alias-for-contact-index-fixture/);
      assert.match(system, /do not reread the index/);
      assert.doesNotMatch(system, /for this index: [^"]*contacts[^"]*index\.md/);
      assert.ok(!system.includes(fullBody));
    }
  } finally { await service.close(); }
});

test("Router continues an open task through native foreground compaction and service restart", { timeout: 60000 }, async t => {
  const task = "fixture-release-R42";
  const decision = "defer publishing until smoke passes";
  const next = "verify smoke with Casey Fixture";
  const retired = "retired-history-fixture-marker";
  const handoff = [task, decision, next].join("; ");
  const compose = (text: string, id: string, inputTokens?: number) =>
    ({ type: "tool_use", id, name: "StructuredOutput", input: { action: "reply", outline:{conclusion:text}, text }, inputTokens });
  const lookup = (file_path: string, id: string) =>
    ({ type: "tool_use", id, name: "Read", input: { file_path } });
  const last = (request: any) => JSON.stringify(request.messages.at(-1)?.content ?? "");
  const isSummary = (request: any) => last(request).includes("create a detailed summary of the conversation");
  let memoryIndex: string;
  let contactFile: string;
  const f = await fixture(t, request => {
    const input = last(request);
    if (isSummary(request)) return { type: "text", text: "<summary>" + handoff + "</summary>" };
    const current = /<message>(.*?)<\/message>/s.exec(input)?.[1] ?? "";
    if (current.includes(retired)) return compose("Old work acknowledged.", "toolu_retired");
    if (current.includes("Record the current handoff:")) return compose("Handoff noted.", "toolu_handoff", 194000);
    if (current.includes("Continue after restart.")) return lookup(contactFile, "toolu_latest_contact");
    if (current.includes("What is the next action?")) return lookup(memoryIndex, "toolu_memory_index");
    if (input.includes("toolu_latest_contact")) return compose(next + " using fixture-new-contact.", "toolu_restarted");
    if (input.includes("toolu_memory_index")) return compose(next + ".", "toolu_compacted");
    return compose("Unexpected fixture request.", "toolu_unexpected");
  });
  delete f.env.DISABLE_COMPACT;
  delete f.env.DISABLE_AUTO_COMPACT;
  f.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = "100000";
  const { startService } = await import("../src/service.ts");
  const { setTimeout: delay } = await import("node:timers/promises");
  const delivered: string[] = [];
  const adapter: import("../src/channels/index.ts").ChannelAdapter = {
    id: "fixture",
    async send(intent) {
      delivered.push(intent.text);
      return { id: intent.id, state: "sent", messageId: "sent-" + delivered.length,
        channel: intent.channel, conversationId: intent.conversationId };
    }
  };
  const start = () => startService({ ...f, adapters: [adapter], console: { port: 0 } });
  const { openKnowledge } = await import("../src/knowledge/index.ts");
  const knowledge = await openKnowledge(f.dataDir);
  memoryIndex = knowledge.memoryIndexPath;
  contactFile = join(knowledge.contactsEntriesDir, "casey-fixture.md");
  const profile = "# Casey Fixture\n\n> Coordinates test reviews.\n\n";
  await writeFile(contactFile, profile + "fixture-old-contact\n");
  await writeFile(join(knowledge.memoryEntriesDir, "smoke.md"),
    "# Smoke check\n\n> Verify the smoke run before publishing.\n");
  let service = await start();
  try {
    service.ledger.createTask({ id: task, title: "Fixture release", source: {
      channel: "fixture", conversationId: "compact-room", messageId: "original-work"
    } });
    service.ledger.record(task, { kind: "follow-up", plan: { kind: "time", nextStep: next,
      assignee: "Casey Fixture", checkAt: new Date(Date.now() + 3600000).toISOString() } });

    const send = async (text: string) => {
      const number = delivered.length + 1;
      service.channels.receive({ channel: "fixture", conversationId: "compact-room", messageId: "incoming-" + number,
        senderId: "fixture-reviewer", occurredAt: Date.now(), revision: "1", kind: "message", text });
      for (let i = 0; i < 150 && (delivered.length < number || service.channels.store.pendingCount()); i++) await delay(100);
      assert.equal(service.channels.store.pendingCount(), 0);
      assert.equal(delivered.length, number);
    };
    await send(retired + " " + "previous closed work ".repeat(2000));
    await send("Record the current handoff: " + handoff);
    await send("What is the next action?");
    const events = (service.app.snapshot().events ?? []).filter(event => event.kind === "session.compact");
    assert.equal(events.length, 1);
    assert.equal(events[0]?.compact?.trigger, "auto");
    assert.equal(events[0]?.role, "router");
    assert.ok(events[0]?.compact?.beforeTokens && events[0].compact.afterTokens &&
      events[0].compact.afterTokens < events[0].compact.beforeTokens);

    const sessionPath = join(f.dataDir, "router-session");
    const sessionId = await readFile(sessionPath, "utf8");
    await service.close();
    service = await start();
    await writeFile(contactFile, profile + "fixture-new-contact\n");
    await send("Continue after restart.");
    assert.equal(await readFile(sessionPath, "utf8"), sessionId);
    assert.equal(service.ledger.task(task)?.followUp?.plan.nextStep, next);
    assert.deepEqual(delivered, ["Old work acknowledged.", "Handoff noted.", next + ".", next + " using fixture-new-contact."]);

    const summarizing = f.requests.filter(isSummary);
    assert.equal(summarizing.length, 1);
    const after = f.requests.slice(f.requests.indexOf(summarizing[0]) + 1)
      .filter(request => !JSON.stringify(request.system).includes("You are the independent outward reply reviewer"));
    for (const request of [summarizing[0], ...after]) {
      const instructions = JSON.stringify(request.system).replaceAll("\\\\", "\\");
      assert.ok(instructions.includes("assign business work or task checks to the task Lead") && !instructions.includes("consult Control"));
      assert.ok(instructions.includes("the latest decision and why") && instructions.includes("Only if it was not supplied, read the root index by path") &&
        !instructions.includes(knowledge.contactsIndexPath) && instructions.includes(memoryIndex));
    }
    for (const request of [after[0], after.find(r => last(r).includes("Continue after restart."))]) {
      const history = JSON.stringify(request.messages);
      assert.ok(history.includes(handoff), "open task, decision and next action survive in the native summary");
      assert.ok(!history.includes(retired), "full pre-compaction history should not reappear");
    }
    assert.ok(after.some(r => last(r).includes("[Casey Fixture](<people/casey-fixture.md>)")));
    assert.ok(after.some(r => last(r).includes("[Smoke check](<entries/smoke.md>)")));
    assert.ok(after.some(r => last(r).includes("fixture-new-contact")));
  } finally {
    await service.close();
  }
});


test("the SDK reuses this task Lead and Review and delivers without waiting for a busy Router", { timeout: 60000 }, async t => {
  const enteredOriginalWork = Promise.withResolvers<void>(), releaseWork = Promise.withResolvers<void>();
  const ordinaryInModel = Promise.withResolvers<void>(), releaseOrdinary = Promise.withResolvers<void>();
  let taskId="",lead="",flow:{review:{to:string;firstLine:string;waitFor:string};deliver:{to:string;firstLine:string}};
  const reviewedWork:string[]=[];
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system), last=JSON.stringify(request.messages.at(-1));
    const history=JSON.stringify(request.messages.slice(0,-1));
    const round=taskId?"second":"first";
    const publication=preparedRouterSend(request,"toolu_busy_publish_"+round);
    if(publication){
      lead=publication.input.to;
      flow=JSON.parse(publication.input.message.split("\n")[1]!).workReply;
      return publication;
    }
    const candidate=taskId?"Full verified result":"Initial result preserved";
    if(system.includes("You are Work")){
      if(last.includes("toolu_busy_dispatch"))return {type:"text",text:"已交接。"};
      if(last.includes(flow.review.waitFor) && last.includes("Verified independently")){
        return {type:"tool_use",id:"toolu_busy_dispatch",name:"SendMessage",input:{to:flow.deliver.to,
          message:flow.deliver.firstLine+"\n"+JSON.stringify({text:candidate,route:"work-room"}),summary:"Deliver verified result"}};
      }
      if(history.includes("toolu_busy_review_"+round))return {type:"text",text:candidate};
      assert.match(last,/Complete the original task/);
      assert.doesNotMatch(last,/Unlinked unrelated text/);
      if(taskId){
        assert.match(history,/Initial result preserved/);
        assert.match(history,/Verify the missing criterion/);
        assert.match(last,/Keep the original evidence time window/);
        enteredOriginalWork.resolve();
      }
      return {type:"tool_use",id:"toolu_busy_review_"+round,name:"SendMessage",input:{to:flow.review.to,
        message:flow.review.firstLine+"\n"+JSON.stringify({outline:{conclusion:candidate},candidate,route:"work-room",evidence:"Signed receipt."}),summary:"Check result"},
        ...(taskId && {wait:releaseWork.promise})};
    }
    if(system.includes("You are a temporary reviewer")){
      if(last.includes("toolu_busy_verdict_"))return {type:"text",text:"Verdict sent."};
      assert.ok(last.includes(flow.review.firstLine) && last.includes(candidate));
      assert.match(last,/Complete the original task/);
      assert.doesNotMatch(last,/Unlinked unrelated text/);
      if(taskId){
        assert.match(history,/Verify the missing criterion/);
        assert.match(last,/Keep the original evidence time window/);
      }
      reviewedWork.push(candidate);
      const verdict=taskId?{accepted:true,finalApproved:true,reason:"Verified independently",requesterReply:candidate}
        :{accepted:false,finalApproved:false,reason:"Verify the missing criterion."};
      return {type:"tool_use",id:"toolu_busy_verdict_"+round,name:"SendMessage",input:{to:lead,
        message:flow.review.waitFor+"\n"+JSON.stringify(verdict),summary:"Review result"}};
    }
    if(last.includes("Unrelated ordinary question")){
      ordinaryInModel.resolve();
      return {type:"tool_use",id:"toolu_unrelated_ordinary",name:"StructuredOutput",
        input:{action:"reply",outline:{conclusion:"Unrelated answer"},text:"Unrelated answer"},wait:releaseOrdinary.promise};
    }
    if(last.includes("toolu_busy_publish_") || last.includes("lead-dispatch:"))
      return {type:"tool_use",id:"toolu_busy_done_"+round,name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_assign_"+round,name:"StructuredOutput",
      input:{action:"work",...(taskId?{taskId}:{title:"Original task"}),instruction:"Verify independently"}};
  });
  const { CCApplication }=await import("../src/application.ts");
  const { ChannelGateway,ChannelStore }=await import("../src/channels/index.ts");
  const { TaskLedger }=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:{room:string;original:string|undefined;text:string}[]=[];
  const channels=new ChannelGateway({store,adapters:[{
    id:"fixture",async send(intent) {
      sent.push({room:intent.conversationId,original:intent.replyTo,text:intent.text});
      return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"delivery-"+sent.length};
    }
  }]});
  const app=new CCApplication({...f,channels,ledger});
  let ordinary: Promise<number>|undefined;
  try {
    const add=(room:string,id:string,text:string)=>channels.receive({channel:"fixture",conversationId:room,messageId:id,
      senderId:"operator",text,kind:"message",revision:"1",occurredAt:Date.now()});
    add("work-room","original","Complete the original task.");
    assert.equal(await app.poll(),1);
    await app.waitForWork();
    const initialId=ledger.tasks()[0]?.sessions.work;
    assert.equal(ledger.tasks()[0]?.interruption?.reason,"reply-review-rejected");
    assert.equal(ledger.tasks()[0]?.interruption?.detail,"Verify the missing criterion.");
    const deniedReview=ledger.tasks()[0]?.sessions.review;
    assert.ok(initialId && deniedReview,JSON.stringify(ledger.tasks()[0]?.sessions));
    taskId=ledger.tasks()[0]!.id;
    add("work-room","irrelevant-peer","Unlinked unrelated text.");
    store.acknowledge(store.nextBatch(1).map(entry=>entry.sequence));
    add("work-room","linked-update","Keep the original evidence time window.");
    assert.equal(await app.poll(),1);
    await enteredOriginalWork.promise;
    add("other-room","ordinary","Unrelated ordinary question");
    ordinary=app.poll();
    await ordinaryInModel.promise;
    releaseWork.resolve();
    await app.waitForWork();
    assert.deepEqual(sent,[{room:"work-room",original:"original",text:progressAcceptance(ledger.tasks()[0]?.checkInAt)},{room:"work-room",original:"original",text:"Full verified result"}]);
    releaseOrdinary.resolve();
    assert.equal(await ordinary,1);
    await app.waitForWork();
    assert.deepEqual(reviewedWork, ["Initial result preserved", "Full verified result"]);
    const task=ledger.tasks()[0]!;
    assert.equal(task.sessions.work,initialId);
    assert.equal(task.sessions.review,deniedReview);
    assert.equal(task.phase,"delivered");
    assert.deepEqual(sent,[{room:"work-room",original:"original",text:progressAcceptance(ledger.tasks()[0]?.checkInAt)},{room:"work-room",original:"original",text:"Full verified result"},
      {room:"other-room",original:"ordinary",text:"Unrelated answer"}]);
    await app.close();
    const restarted = new CCApplication({ ...f, channels, ledger });
    try {
      assert.equal(await restarted.poll(), 0);
      await restarted.waitForWork();
      assert.equal(sent.length, 3);
    } finally {
      await restarted.close();
    }
  } finally {
    releaseOrdinary.resolve();releaseWork.resolve();
    await ordinary?.catch(()=>{});
    await app.close();
    ledger.close();store.close();
  }
});


});
});

test("saved model role reaches the official SDK on the next service start", {timeout:60000}, async t => {
  const f=await fixture(t,()=>({type:"tool_use",id:"toolu_model_settings",name:"StructuredOutput",input:{action:"reply",outline:{conclusion:"Fixture response"},text:"Fixture response"}}));
  const {openModelSettings}=await import("../src/console/model-settings.ts");
  const {startService}=await import("../src/service.ts");
  const cfg=openModelSettings(f.dataDir,f.env,f.model);
  const version=()=>cfg.project().modelVersion;
  await cfg.saveCatalog({provider:"claude",action:"add",model:"fixture-saved-model",expectedVersion:version()});
  await cfg.saveRole({role:"router",provider:"claude",model:"fixture-saved-model",expectedVersion:version()});
  let sent=0;
  const service=await startService({...f,adapters:[{id:"fixture",async send(i){sent++;return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"fixture-ack"};}}]});
  try{
    service.channels.receive({channel:"fixture",conversationId:"fixture-room",messageId:"model-settings-input",senderId:"fixture-author",kind:"message",revision:"1",text:"Test the role model selection.",occurredAt:Date.now()});
    for(let i=0;i<100&&!sent;i++)await new Promise(r=>setTimeout(r,100));
    assert.equal(sent,1);
    const req=f.requests.find(r=>JSON.stringify(r.system).includes("You are Router"));
    assert.equal((req as any)?.model,"fixture-saved-model");
  }finally{await service.close();}
});

test("native resident Router grounds who-is-this in a contact added after the session opened", { timeout: 60000 }, async t => {
  const question = "现在回答我，翠丝是谁";
  const expected = "翠丝是我在钉钉里收到过消息的联系人，真实姓名和岗位还没确认。";
  const f = await fixture(t, (request, n) => {
    const message = JSON.stringify(request.messages.at(-1)?.content ?? "");
    if (message.includes(question)) {
      assert.match(message, /<current_facts>[\s\S]*Verified contact:[\s\S]*翠丝[\s\S]*钉钉[\s\S]*does not confirm/);
      assert.doesNotMatch(message, /SYNTHETIC_PRIVATE_CONTACT_ACCOUNT|unrelated-profile/);
    }
    return { type:"tool_use", id:"toolu_contact_live_"+n, name:"StructuredOutput",
      input:{action:"reply",outline:{conclusion:message.includes(question)?expected:"Fixture first turn."},text:message.includes(question)?expected:"Fixture first turn."} };
  });
  const {startService} = await import("../src/service.ts");
  const delivered: Array<{text:string; replyTo?:string}> = [];
  const service = await startService({...f, adapters:[{id:"fixture",async send(intent){
    delivered.push(intent);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"fixture-out-"+delivered.length};
  }}]});
  const ask = async (id:string,text:string,count:number) => {
    service.channels.receive({channel:"fixture",conversationId:"fixture-room",messageId:id,senderId:"fixture-user",kind:"message",text,occurredAt:Date.now(),revision:"1"});
    for(let n=0;n<150 && (delivered.length<count || service.channels.store.pendingCount());n++)
      await new Promise(resolve=>setTimeout(resolve,100));
    assert.equal(delivered.length,count);
  };
  try {
    await ask("before-contact","Open a resident Router session.",1);
    const first = (await readFile(join(f.dataDir,"router-session"),"utf8")).trim();
    assert.ok(first);
    await service.knowledge.observeContactSenders([
      {channel:"dingtalk",id:"SYNTHETIC_PRIVATE_CONTACT_ACCOUNT",name:"翠丝"},
      {channel:"dingtalk",id:"unrelated-profile",name:"无关联系人"}
    ]);
    await ask("ask-contact",question,2);
    assert.deepEqual({text:delivered[1]!.text,replyTo:delivered[1]!.replyTo},{text:expected,replyTo:"ask-contact"});
    assert.equal((await readFile(join(f.dataDir,"router-session"),"utf8")).trim(),first);
    const review = f.requests.filter(request => JSON.stringify(request.system).includes("You are the independent outward reply reviewer"));
    const router = f.requests.filter(request => !review.includes(request));
    assert.equal(router.length,2,"the two Router turns are sufficient; no lookup or outreach turn");
    assert.equal(review.length,2,"each direct draft receives one independent review");
  } finally { await service.close(); }
});

function progressAcceptance(at: string | undefined) {
  assert.ok(at, "acceptance is tied to a recorded progress check");
  const dt=new Date(at), opts={timeZone:"Asia/Shanghai"};
  const day=new Intl.DateTimeFormat("en-CA",{...opts,year:"numeric",month:"2-digit",day:"2-digit"});
  const time=new Intl.DateTimeFormat("zh-CN",{...opts,hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).format(dt).replace(/^0(?=\d:)/u,"");
  const when=(day.format(dt)===day.format(Date.now())?"":"明天 ")+time;
  return "好，我来看看，"+when+" 前跟你说下进展。";
}

for (const specialist of Object.keys(reviewAgents))
test("native Review invokes the read-only specialist "+specialist, {timeout:60000}, async t=>{
  const marker=reviewAgents[specialist]!.prompt.split("\n")[0]!.slice(0,60);
  let examined=false, returned=false;
  const f=await fixture(t,(body,n)=>{
    const system=JSON.stringify(body.system), messages=JSON.stringify(body.messages);
    if(system.includes(marker)){
      examined=true;
      assert.doesNotMatch(system,/git diff|logForDebugging|constants\/errorIds|refining code immediately/);
      assert.ok(body.tools.every((x:{name:string})=>!(/^(Bash|Write|Edit|SendMessage|mcp__)/u.test(x.name))));
      return {type:"text",text:"Actionable missing work: read the existing fixture record before asking the requester."};
    }
    if(n===1)return {type:"tool_use",id:"toolu_fixture_ownership",name:"Agent",input:{
      description:"Check ownership and missing evidence",subagent_type:specialist,
      prompt:"Review this fixture result with the recorded observation that an authorized local read is still available: 原因无法确定."
    }};
    returned=messages.includes("Actionable missing work: read the existing fixture record");
    return {type:"text",text:"Return one specific next check to this task's Lead."};
  });
  let reply:string|undefined;
  for await(const event of startSession({...f,role:"review",agents:reviewAgents,input:"Check the fixture result using the assigned specialist.",maxTurns:5})){
    if(event.type==="result"&&event.subtype==="success")reply=event.result;
  }
  assert.ok(examined,"native Agent received the actual specialist instructions");
  assert.ok(returned,"the finding went back to the parent Review");
  assert.equal(reply,"Return one specific next check to this task's Lead.");
});


test("native Lead result points to the same transcript entry used by the task UI", {timeout:40000}, async t => {
  const {runRole}=await import("../src/role-runner.ts");
  const {nativeSessionPage}=await import("../src/console/web-sessions.ts");
  const f=await fixture(t,()=>({type:"text",text:"Verified result\n<lead-verified>One concrete check</lead-verified>"}));
  const result=await runRole({...f,role:"work"},{objective:"Check a result",message:"Report the finding"});
  const page=await nativeSessionPage({dataDir:f.dataDir,sessionId:result.sessionId,active:false,role:"work",query:new URLSearchParams()});
  assert.ok(result.transcriptEntryId);
  assert.equal(page?.items.find(row=>row.id===result.transcriptEntryId)?.text,"Verified result");
});

test("direct Router reply is reviewed by a separate native SDK session", {timeout:30000}, async t => {
  let corrected=false;
  const f=await fixture(t,request=>{
    const last=JSON.stringify(request.messages.at(-1));
    if (last.includes("Structured output provided successfully")) return {type:"text",text:"Router draft returned."};
    if (last.includes("First emit outline")) {
      corrected=true;
      return {type:"tool_use",id:"toolu_direct",name:"StructuredOutput",input:{action:"reply",outline:{recipient:"requester",conclusion:"Confirmed answer"},text:"Confirmed answer"}};
    }
    return {type:"tool_use",id:"toolu_no_outline",name:"StructuredOutput",input:{action:"reply",text:"Unplanned answer"}};
  });
  const { CCApplication }=await import("../src/application.ts");
  const { ChannelGateway,ChannelStore }=await import("../src/channels/index.ts");
  const { TaskLedger }=await import("../src/ledger/index.ts");
  const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");
  const replies:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent) {
    replies.push(intent.text);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"reviewed-direct"};
  }}]});
  const app=new CCApplication({...f,channels,ledger});
  try {
    channels.receive({channel:"fixture",conversationId:"direct-room",messageId:"direct-question",kind:"message",
      revision:"1",senderId:"requester",occurredAt:Date.now(),text:"What is the confirmed answer?"});
    await app.poll();
    assert.ok(corrected,"SDK requires the author to outline before sending anything to Review");
    assert.deepEqual(replies,["Confirmed answer"]);
    assert.equal(ledger.tasks().length,0);
    const reviewer=f.requests.find(req=>JSON.stringify(req.system).includes("You are the independent outward reply reviewer"));
    assert.ok(reviewer);
    assert.doesNotMatch(JSON.stringify(reviewer.messages),/Unplanned answer/);
    assert.match(JSON.stringify(reviewer.messages),/Private outline .*requester.*Confirmed answer/);
    assert.match(JSON.stringify(reviewer.messages),/<message>Confirmed answer<\/message>/);
    assert.match(JSON.stringify(reviewer.system),/adversarial critic/);
    assert.ok(!reviewer.tools.find(tool=>tool.name==="StructuredOutput")?.input_schema.properties.text);
  } finally {
    await app.close();
    store.close();
    ledger.close();
  }
});

test("a foreground shell exit error returns to the original Lead without disconnecting it", {timeout:30000}, async t => {
  const id="toolu_foreground_shell_failure";
  let failed=false, resultReachedLead=false;
  const lifecycle:unknown[]=[];
  const f=await fixture(t,(request,n)=>{
    if(n===1) return {type:"tool_use",id,name:"Bash",input:{command:"sleep 8; exit 7",description:"Run isolated failure fixture"}};
    resultReachedLead ||= JSON.stringify(request.messages.at(-1)).includes("Exit code 7");
    return {type:"text",text:"The check failed; the original task can continue independently."};
  });
  const {runRole}=await import("../src/role-runner.ts");
  const result=await runRole({...f,role:"work"},{objective:"Check the fixture",message:"Inspect the local fixture."},event=>{
    if(event.type==="system"&&event.subtype==="task_notification"){lifecycle.push([event.subtype,event.status,event.tool_use_id]);failed ||=event.status==="failed";}
    if(event.type==="system"&&event.subtype==="task_started")lifecycle.push([event.subtype,event.task_type,event.is_backgrounded]);
  });
  assert.ok(failed,"the actual SDK emitted a failed shell notification: "+JSON.stringify(lifecycle));
  assert.ok(resultReachedLead);
  assert.match(result.text,/original task can continue/);
});

test("native Work can issue a device challenge without a registered command or task", {timeout:60000}, async t => {
  const url="https://example.test/authorize/?client=cli", userCode="NATIVE-FIXTURE";
  const raw={stage:"started",nextOwner:"requester",nextStep:"Confirm on the official page.",receiptId:"toolu_native_device_challenge",
    authorization:{verificationUrl:url,userCode,expiresAt:new Date(Date.now()+300000).toISOString(),presentation:"originating-client"}};
  const f=await fixture(t, (_request,n)=>n===1
    ? {type:"tool_use",id:raw.receiptId,name:"Bash",input:{command:"printf '%s\\n' 'Open "+url+" and confirm "+userCode+"'",description:"Start the isolated device challenge fixture"}}
    : {type:"text",text:"Challenge issued.\n<operation-checkpoint>"+JSON.stringify(raw)+"</operation-checkpoint>"});
  const {runRole}=await import("../src/role-runner.ts");
  const {OperationEvidence,operationCheckpoint}=await import("../src/operation-evidence.ts");
  const evidence=new OperationEvidence();
  const result=await runRole({...f,role:"work"},{objective:"Start the approved client action and return the observed handoff.",message:"Start the device login."},
    event=>evidence.observe(event));
  assert.ok(result.text.includes("<operation-checkpoint>"));
  const receipts=evidence.snapshot(raw);
  const matched=receipts.find(r=>r.id===raw.receiptId);
  assert.equal(matched?.deviceChallenge?.source,"native-tool-output");
  assert.equal(operationCheckpoint(raw,receipts)?.authorization?.verificationUrl,url);
  assert.ok(!JSON.stringify(receipts).includes(userCode));
});

test("an unsent native Thread handoff preserves the Lead result without approving or replaying it", {timeout:30000}, async t => {
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system);
    const prepared=preparedRouterSend(request,"toolu_unsent_publish");
    if(prepared)return prepared;
    if(JSON.stringify(request.messages.at(-1)).includes("toolu_unsent_publish"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_unsent_done",input:{action:"ignore"}};
    if(system.includes("You are Work")) return {type:"text",text:"Durable result pending independent review."};
    if(system.includes("You are a temporary reviewer")) assert.fail("Review must not act without the native peer message.");
    return {type:"tool_use",id:"toolu_assign_unsent",name:"StructuredOutput",input:{action:"work",title:"Unsent fixture",instruction:"Perform the fixture test."}};
  },{skipThreadPublisher:true});
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    sent.push(intent.text);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"sent-"+sent.length};
  }}]});
  const app=new CCApplication({...f,ledger,channels});
  try{
    channels.receive({channel:"fixture",conversationId:"thread",messageId:"unsent",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Perform the fixture test."});
    await app.poll();await app.waitForWork();
    const task=ledger.tasks()[0];
    assert.equal(task?.work?.result,"Durable result pending independent review.");
    assert.equal(task?.review,undefined);
    assert.equal(task?.interruption?.reason,"unreviewed-result",JSON.stringify({settlement:task?.settlement,events:app.snapshot().events.filter(e=>e.state==="failed").map(e=>e.label)}));
    assert.equal(sent.includes("Durable result pending independent review."),false);
    assert.ok(!app.snapshot().events.some(e=>e.kind==="review.input.received"));
    assert.equal(ledger.events(task!.id).filter(e=>e.kind==="work-complete").length,1);
  }finally{await app.close();store.close();ledger.close()}
});

test("the original Lead and Control exchange a scoped question and answer directly", {timeout:45000}, async t => {
  const question = "Check the current task source and delivery receipts.";
  const finding = "Control confirmed the recorded source.";
  let controlSawQuestion=false, leadSawFinding=false;
  let lead="",review:{firstLine:string;to:string;waitFor:string};
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system), last=JSON.stringify(request.messages.at(-1));
    const prepared=preparedRouterSend(request,"toolu_facts_publish");
    if(prepared){
      lead=prepared.input.to;
      review=JSON.parse(prepared.input.message.split("\n")[1]!).workReply.review;
      return prepared;
    }
    if(system.includes("You are a temporary reviewer")){
      if(last.includes("toolu_facts_verdict"))return {type:"text",text:"已审核。"};
      assert.ok(last.includes(review.firstLine) && last.includes(finding));
      return {type:"tool_use",id:"toolu_facts_verdict",name:"SendMessage",input:{to:lead,summary:"Approve the partial finding",
        message:review.waitFor+"\n"+JSON.stringify({accepted:true,finalApproved:false,reason:"No further evidence.",requesterReply:finding})}};
    }
    if(last.includes("toolu_facts_publish") || last.includes("lead-dispatch:"))return {type:"tool_use",id:"toolu_facts_sent",name:"StructuredOutput",input:{action:"ignore"}};
    if(system.includes("read-only Control facts specialist")){
      assert.ok(last.includes(question) && last.includes("scope") && last.includes("receipts"));
      assert.ok(!request.tools?.some(tool=>["Bash","Write","Read","SendMessage"].includes(tool.name)));
      controlSawQuestion=true;
      return {type:"text",text:finding};
    }
    if(system.includes("You are Work")){
      if(JSON.stringify(request.messages).includes(finding)){
        leadSawFinding=true;
        if(last.includes(review.waitFor) && last.includes("No further evidence."))
          return {type:"tool_use",id:"toolu_facts_closed",name:"StructuredOutput",input:{decision:{kind:"quiet_close",reason:"No further evidence."}}};
        if(JSON.stringify(request.messages).includes("toolu_facts_review"))return {type:"text",text:"等待审核。"};
        return {type:"tool_use",id:"toolu_facts_review",name:"SendMessage",input:{to:review.to,summary:"Check the finding",
          message:review.firstLine+"\n"+JSON.stringify({outline:{conclusion:finding},candidate:finding,evidence:"Control checked task receipts."})}};
      }
      return {type:"tool_use",id:"toolu_direct_control_question",name:"Agent",input:{description:"Read scoped facts",subagent_type:"control-facts",prompt:question}};
    }
    return {type:"tool_use",id:"toolu_direct_control_assign",name:"StructuredOutput",input:{action:"work",title:"Check fixture status",instruction:"Check the fixture."}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    return {id:intent.id,state:"sent",channel:intent.channel,conversationId:intent.conversationId,messageId:"sent-"+intent.id};
  }}]});
  const app=new CCApplication({...f,ledger,channels});
  try {
    channels.receive({channel:"fixture",conversationId:"thread",messageId:"scope",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Check the fixture status."});
    await app.poll(); await app.waitForWork();
    assert.ok(controlSawQuestion && leadSawFinding);
    assert.equal(ledger.tasks()[0]?.work?.result,finding);
    assert.equal(ledger.tasks()[0]?.phase,"closed");
    assert.ok(f.requests.every(r=>!JSON.stringify(r.system).includes("You are Router") || !JSON.stringify(r.messages).includes(question)));
  } finally { await app.close();store.close();ledger.close(); }
});

test("running Lead receives the original Router supplement in its own SDK session", {timeout:45000}, async t => {
  const waiting=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const extra="Please add the signed receipt to this same task.";
  const instruction="Use the signed fixture receipt to complete the report.";
  let taskId="",executions=0,received=false;
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system), all=JSON.stringify(request.messages), last=JSON.stringify(request.messages.at(-1));
    const prepared=preparedRouterSend(request,"toolu_publish_"+(taskId?"supplement":"original"));
    if(prepared)return prepared;
    if(last.includes("toolu_publish_")&&!last.includes("<turn>"))return {type:"tool_use",id:"toolu_sent_"+taskId,name:"StructuredOutput",input:{action:"ignore"}};
    if (system.includes("You are Router") && last.includes(extra))
      return {type:"tool_use",id:"toolu_supplement_lookup",name:"StructuredOutput",input:{action:"work",taskId,instruction}};
    if(system.includes("You are Work")) {
      if(all.includes(extra)) {
        assert.ok(!all.includes(instruction),"the supplement is the original source text, not Router execution instructions");
        received=true;
        return {type:"text",text:"Verified using the signed receipt."};
      }
      if(!all.includes("toolu_supplement_observed"))return {type:"tool_use",id:"toolu_supplement_observed",name:"Glob",input:{pattern:"*.txt"}};
      if(all.includes("Initial work result."))return {type:"text",text:"Initial work result."};
      executions++;
      waiting.resolve();
      return {type:"text",text:"Initial work result.",wait:release.promise};
    }
    return {type:"tool_use",id:"toolu_supplement_assign",name:"StructuredOutput",input:{action:"work",title:"Check fixture receipt",instruction:"Check the fixture status."}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){
    return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"sent-"+i.id};
  }}]});
  const app=new CCApplication({...f,ledger,channels});
  const receive=(id:string,text:string,replyTo?:string)=>channels.receive({channel:"fixture",conversationId:"thread",messageId:id,senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text,replyTo});
  try {
    receive("original","Check the fixture status.");
    await app.poll(); await waiting.promise;
    taskId=ledger.tasks()[0]!.id;
    receive("supplement",extra,"original");
    await app.poll();
    await app.waitForControl();
    release.resolve();
    await app.waitForWork();
    assert.ok(received);
    assert.equal(executions,1);
    assert.ok(f.requests.some(r => {
      const last=JSON.stringify(r.messages.at(-1));
      return last.includes("<cross-session-message") && last.includes("router-inquiry:") &&
        last.includes(extra) && !last.includes(instruction) && JSON.stringify(r.messages.slice(0,-1)).includes("Check the fixture status.");
    }),"the original Lead receives the actual supplemental decision in its existing session");
  } finally { release.resolve(); await app.close();store.close();ledger.close(); }
});


test("native outward review cannot approve a different draft than Lead selected", {timeout:35000}, async t => {
  const final="The intended exact result.";
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system),last=JSON.stringify(request.messages.at(-1));
    const prepared=preparedRouterSend(request,"toolu_wrong_publish");
    if(prepared)return prepared;
    if(last.includes("toolu_wrong_publish"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_wrong_done",input:{action:"ignore"}};
    if(system.includes("You are Work")){
      const all=JSON.stringify(request.messages);
      if(all.includes("toolu_wrong_candidate"))return {type:"text",text:final};
      return {type:"tool_use",name:"SendMessage",id:"toolu_wrong_candidate",input:{
        to:system.match(/Your Thread Review is available at (cc-review-\w+)/)![1],
        message:system.match(/review-request:[\w-]+/)![0]+"\n"+JSON.stringify({outline:{conclusion:"Wrong draft delivered to the reviewer."},candidate:"Wrong draft delivered to the reviewer.",evidence:"fixture"}),summary:"Check candidate"}};
    }
    if(system.includes("You are a temporary reviewer")){
      if(last.includes("toolu_wrong_verdict"))return {type:"text",text:"Verdict sent."};
      return {type:"tool_use",name:"SendMessage",id:"toolu_wrong_verdict",input:{
        to:system.match(/SendMessage to (cc-inquiry-\w+)/)![1],
        message:system.match(/review-verdict:[\w-]+/)![0]+"\n"+JSON.stringify({accepted:true,finalApproved:true,reason:"Verified",requesterReply:"Wrong draft delivered to the reviewer."}),summary:"Candidate only"}};
    }
    if(last.includes("<cross-session-message")&&last.includes("lead-dispatch:"))return {type:"tool_use",id:"toolu_exact_review_nomsg",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_exact_review_assign",name:"StructuredOutput",input:{action:"work",title:"Verify fixture",instruction:"Check the fixture record."}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){
    sent.push(i.text);
    return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"sent-"+i.id};
  }}]});
  const app=new CCApplication({...f,ledger,channels});
  try {
    channels.receive({channel:"fixture",conversationId:"room",messageId:"exact",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Verify the fixture."});
    await app.poll();await app.waitForWork();
    assert.ok(f.requests.some(r=>JSON.stringify(r.messages.at(-1)).includes("Wrong draft delivered to the reviewer.")));
    assert.equal(ledger.tasks()[0]?.work?.result,final);
    assert.equal(ledger.tasks()[0]?.phase,"running");
    assert.ok(!sent.includes(final) && !sent.includes("Wrong draft delivered to the reviewer."));
  } finally {await app.close();store.close();ledger.close();}
});

for (const [kind,reviewAccepted] of [["named-progress",true],["progress",true],["progress",false],["task-message",true],["verification",true],["native-verification",true],["native-verification",false],["wrong-task-reply",true],["changed-reply",true],["changed-address",true]] as const)
test("native outward review returns directly to the original Lead turn: " + kind + " " + reviewAccepted, {timeout:45000}, async t => {
  let question=kind==="named-progress"?"请按「Fixture sign-in」任务记录，说下当时的结果。":kind==="native-verification"?"核实的结果呢":"Did the fixture sign in?", draft="The previous attempt signed in; the current account was not checked.", approved=draft;
  const reviewerHistoryLens:number[]=[], reviewerReferences:string[]=[];
  const verification=kind==="verification"||kind==="native-verification";
  const inlineVerification=(kind==="native-verification"||kind==="named-progress") && reviewAccepted;
  let inlineCalls=0, publicationTurns=0, leadYielded=false, inquiryNumber=1;
  let leadIdle=Promise.withResolvers<void>();
  const deliverable=reviewAccepted && kind!=="wrong-task-reply" && kind!=="changed-reply" && kind!=="changed-address";
  const lessonText="> Fixture CLI setup and verification.\n\nSummary: The fixture has a verified read-only status command.";
  const lesson={evidenceQuote:"fixture-current-status",entry:"fixture-cli.md",text:lessonText};
  let sawDraft=false,sawVerdict=false,sawFreshEvidence=false,sawOriginalRouter=false,sawIndependentProof=false;
  const f=await fixture(t,request=>{
    const publication=preparedRouterSend(request, "toolu_orig_router_inquiry");
    if(publication){
      publicationTurns++;
      assert.match(JSON.stringify(request.system), /direct replies, acknowledgments and status updates as ready-to-send chat/);
      const ref=publication.input.message.split("\n")[0];
      if(kind==="task-message") {
        const native=JSON.parse(publication.input.message.slice(ref.length+1));
        assert.equal(native.replyWorkflow.draft,"reply-draft:"+ref.slice("router-inquiry:".length));
        assert.ok(native.recordedStatus.length);
      }
      return {...publication,input:{...publication.input,message:ref+"\n"+JSON.stringify({question:"A rewritten question that must not reach the Lead.",instruction:"A rewritten assignment."})}};
    }
    const sys=JSON.stringify(request.system),last=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    const checkId="toolu_fixture_current_status_"+inquiryNumber, sendId="toolu_outward_router_delivery_"+inquiryNumber, draftId="toolu_native_outward_draft_"+inquiryNumber;
    if(last.includes("Structured output provided successfully"))return {type:"text",text:"Recorded."};
    if(sys.includes("independent outward reply reviewer")){
      if(last.includes("toolu_native_outward_verdict"))return {type:"text",text:"Verdict sent."};
      assert.ok(!request.tools?.some(tool=>tool.name==="StructuredOutput"),"native review must not finish via a separate output tool");
      const current=request.messages.filter(item=>JSON.stringify(item).includes("<cross-session-message")&&JSON.stringify(item).includes("reply-draft:")).at(-1) as
        {content?:string|{text?:string}[]}|undefined;
      const body=typeof current?.content==="string"?current.content:current?.content?.map(item=>item.text??"").join("\n")??"";
      const ref=body.match(/reply-draft:([0-9a-f-]+)/)?.[1];
      const envelope=/^reply-draft:[^\n]+\r?\n(\{[^\n]*\})/m.exec(body)?.[1];
      assert.equal(JSON.parse(envelope!).outline.conclusion,draft);
      const inquiry=envelope && JSON.parse(envelope).inquiryReview;
      const lead=inquiry?.lead ?? sys.match(/SendMessage to (cc-(?:progress-lead|inquiry)-[0-9a-f]+)/)?.[1];
      if(inquiry && !reviewerReferences.includes(ref!)){
        reviewerReferences.push(ref!); reviewerHistoryLens.push(request.messages.filter(item=>JSON.stringify(item).includes("<cross-session-message")&&JSON.stringify(item).includes("reply-draft:")).length);
        assert.equal(inquiry.question,question);
        assert.equal(inquiry.verdict,"reply-verdict:"+ref);
      }
      assert.ok(ref&&lead&&all.includes(draft),"the reviewer receives the draft as a native peer message");
      sawDraft=true;
      assert.ok(!all.includes("roundMemory"), "private memory is not delivered to Review");
      assert.ok(all.includes("Scoped evidence for the reply."),"the Lead provides private evidence to independent Review");
      if(kind==="native-verification"){
        assert.ok(request.tools?.some(tool=>tool.name==="Bash"),"independent spot checks are still available");
        assert.match(sys,/if the source and result already support the wording, return the verdict without rerunning the check/i);
      }
      if(kind==="native-verification" && !reviewAccepted){
        if(!all.includes("toolu_fixture_review_proof"))return {type:"tool_use",id:"toolu_fixture_review_proof",name:"Bash",
          input:{command:process.platform==="win32"?"echo independently-verified":"printf '%s' independently-verified",description:"Read the verification source independently"}};
        sawIndependentProof=last.includes("independently-verified");
      }
      return {type:"tool_use",id:"toolu_native_outward_verdict_"+ref!.replaceAll("-",""),name:"SendMessage",
        ...(inlineVerification && {wait:leadIdle.promise.then(()=>new Promise(resolve=>setTimeout(resolve,120)))}),
        input:{to:lead,message:"reply-verdict:"+ref+"\n"+JSON.stringify({accepted:reviewAccepted,reason:"Distinguish the historical attempt from the current account."}),summary:"Independent outward review"}};
    }
    if((sys.includes("task Lead handling a task message")||sys.includes("task Lead answering one progress inquiry")||sys.includes("task Lead checking current evidence"))&&sys.includes("reply-draft:")){
      assert.match(sys,/After outlining, write the exact message the requester should receive/);
      if(last.includes("<cross-session-message")&&last.includes("router-inquiry:")) sawOriginalRouter=true;
      if(verification&&!all.includes(checkId)){
        assert.ok(request.tools?.some(tool=>tool.name==="Bash"));
        assert.ok(!request.tools?.some(tool=>["Write","Edit"].includes(tool.name)));
        return {type:"tool_use",id:checkId,name:"Bash",
          ...(inlineVerification && {wait:new Promise<void>(resolve=>setTimeout(resolve,120))}),
          input:{command:process.platform==="win32"?"echo fixture-current-status":"printf '%s' fixture-current-status",description:"Read fixture's current status"}};
      }
      if (verification&&last.includes("fixture-current-status")) sawFreshEvidence=true;
      if(last.includes("Distinguish the historical attempt")||all.includes(sendId)){
        sawVerdict=true;
        assert.ok(all.includes(question),"the original requester input is still in the open turn");
        if(reviewAccepted&&!all.includes(sendId)){
          const to=sys.match(/call native SendMessage to (cc-[0-9a-f]{12})/)?.[1];
          const verdictRef=last.match(/reply-verdict:([0-9a-f-]+)/)?.[1];
          const ref=verdictRef ? "lead-dispatch:"+verdictRef : sys.match(/with (lead-dispatch:[0-9a-f-]+) on the first line/)?.[1];
          assert.ok(to&&ref);
          return {type:"tool_use",id:sendId,name:"SendMessage",
            input:{to,message:ref+"\n"+JSON.stringify({...(kind==="wrong-task-reply" && {taskId:"wrong-task"}),text:kind==="changed-reply"?"Different from the approved reply.":approved,route:kind==="changed-address"?"other-room":"room",privateEvidence:"Not part of the outward packet."}),summary:"Reviewed reply"}};
        }
        if(kind==="task-message")return {type:"tool_use",id:"toolu_native_task_reply",name:"StructuredOutput",
          input:{kind:"status",action:"reply",replyRoute:"room",text:draft}};
        return {type:"text",text:reviewAccepted?approved:"No approved reply."};
      }
      if(all.includes(draftId)){
        if (inlineVerification) {
          assert.match(sys,/SDK keeps this inquiry open and wakes you/);
          assert.equal(sawVerdict,false);
          leadYielded=true;
          leadIdle.resolve();
          return {type:"text",text:"Draft submitted for independent review."};
        }
        return {type:"text",text:draft};
      }
      const to=sys.match(/SendMessage to (cc-reply-review-[0-9a-f]+)/)?.[1],ref=sys.match(/Put (reply-draft:[0-9a-f-]+)/)?.[1];
      assert.ok(to&&ref&&all.includes(question));
      return {type:"tool_use",id:draftId,name:"SendMessage",
        input:{to:kind==="task-message"?"cc-reply-review-deadbeef":to,message:(kind==="task-message"?"reply-draft:deadbeef":ref)+"\n"+JSON.stringify({outline:{conclusion:draft},text:draft,route:"room",evidence:"Scoped evidence for the reply.",...(kind==="native-verification" && {roundMemory:lesson})}),summary:"Draft for independent review"}};
    }
    if(last.includes("<cross-session-message")&&last.includes("lead-dispatch:")) return {type:"tool_use",id:"toolu_native_no_reply",name:"StructuredOutput",input:{action:"ignore"}};
    if (inlineVerification && last.includes("router-decision:")) {
      const to=last.match(/cc-inquiry-[a-f0-9]{32}/)?.[0],reference=last.match(/router-decision:[a-f0-9-]+/)?.[0];
      assert.ok(to&&reference,"the actual routing turn advertises a one-turn native path");
      inlineCalls++;
      return {type:"tool_use",id:"toolu_inline_router_inquiry_"+inlineCalls,name:"SendMessage",input:{to,message:reference+"\n"+JSON.stringify({
        action:kind==="named-progress"?"task_progress":"task_verify",taskId:"native-progress-original"}),summary:"Ask the original Lead"}};
    }
    if (inlineVerification && last.includes("toolu_inline_router_inquiry"))
      return {type:"tool_use",id:"toolu_inline_router_done",name:"StructuredOutput",input:{action:"ignore"}};
    const prepared=preparedRouterSend(request,"toolu_orig_router_inquiry");
    if(prepared)return prepared;
    if(last.includes("toolu_orig_router_inquiry"))return {type:"tool_use",id:"toolu_native_inquiry_consumed",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_native_progress",name:"StructuredOutput",input:{action:verification?"task_verify":kind==="progress"?"task_progress":"task_message",taskId:"native-progress-original"}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore,DingTalkChannel}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:{text:string;replyTo?:string}[]=[];
  const dingTalk=kind==="native-verification" ? new DingTalkChannel({selfSenderId:"cc",transport:{
    async run(args){
      assert.ok(args.includes("+messages-reply"));
      assert.equal(args[args.indexOf("--group")+1],"room","the SDK result must return to the original DingTalk conversation");
      assert.ok(args.includes("--idempotency-key"));
      sent.push({text:args[args.indexOf("--content")+1]!,replyTo:args[args.indexOf("--message-id")+1]});
      return {outcome:"success",data:{openMessageId:sent.length===1?"ding-receipt":"ding-receipt-"+sent.length,openConversationId:"room"}};
    }, async *events(){}
  }}):undefined;
  const channels=new ChannelGateway({store,adapters:[dingTalk??{id:"fixture",async send(i){
    sent.push(i);return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"sent-"+i.id};
  }}]});
  const {openKnowledge}=await import("../src/knowledge/index.ts");
  const knowledge=await openKnowledge(f.dataDir);
  const savedMemory=Promise.withResolvers<void>();
  const workPreparing=Promise.withResolvers<void>();
  let reviewPreparing=false, leadOverlappedReview=false;
  const measureOverlap=kind==="native-verification" && reviewAccepted;
  const app=new CCApplication({...f,channels,ledger,resources:async role=>{
    if (measureOverlap && role==="review") {
      reviewPreparing=true;
      let timer:ReturnType<typeof setTimeout>|undefined;
      try { await Promise.race([workPreparing.promise,new Promise<void>(resolve=>{timer=setTimeout(resolve,1000);})]); }
      finally {clearTimeout(timer);reviewPreparing=false;}
    }
    if (measureOverlap && role==="work" && reviewPreparing) {
      leadOverlappedReview=true;
      workPreparing.resolve();
    }
    return {sdk:undefined};
  },stageRouterMemory:async changes=>{
    await knowledge.stageRouterMemory(changes);
    savedMemory.resolve();
  }});
  try {
    const source={channel:dingTalk?.id??"fixture",conversationId:"room",messageId:"original-request"};
    ledger.createTask({id:"native-progress-original",title:"Fixture sign-in",source});
    if(verification)ledger.record("native-progress-original",{kind:"close",reason:"Original attempt ended."});
    const inbound=dingTalk?.message({type:"user_im_message_receive_group_all",conversation_id:"room",message_id:"progress",sender_open_dingtalk_id:"owner",create_time:Date.now(),content:question,quoted_message:{message_id:"original-request"}})
      ?? {...source,messageId:"progress",...(kind!=="named-progress"&&{replyTo:"original-request"}),senderId:"owner",kind:"message" as const,revision:"1",occurredAt:Date.now(),text:question};
    assert.equal(channels.receive(inbound),true);
    await app.poll();
    // The inbox is continuously polled in UAT while the original Lead waits for review.
    for(let i=0;i<5;i++){ assert.equal(await app.poll(),0,"a claimed source must not be handed to Router again"); await new Promise(resolve=>setTimeout(resolve,25)); }
    await app.waitForControl();await app.waitForWork();
    assert.equal(store.message(source.channel,source.conversationId,"progress")?.disposition,deliverable?undefined:"failed",JSON.stringify({
      inlineCalls,publicationTurns,sawDraft,sawVerdict,sawOriginalRouter,
      events:app.snapshot().events?.slice(0,29).map(x=>[x.role,x.kind,x.state,x.code]),
      requests:f.requests.slice(-12).map(r=>{
        const s=JSON.stringify(r.system),last=JSON.stringify(r.messages.at(-1));
        return {role:s.includes("task Lead checking")?"lead":s.includes("outward reply reviewer")?"review":"router",
          native:last.includes("cross-session-message"),decision:last.includes("router-decision:"),toolResult:last.includes("tool_result")?last.slice(0,750):false};
      })
    }));
    assert.ok(sawDraft&&sawVerdict);
    if (measureOverlap) assert.ok(leadOverlappedReview,"Lead prepares while independent Review is still starting");
    assert.equal(await app.poll(),0,"the answered or retained source is not re-routed");
    assert.equal(sent.length,deliverable?1:0);
    if(deliverable)assert.deepEqual({text:sent[0]?.text,replyTo:sent[0]?.replyTo},{text:approved,replyTo:"progress"});
    if(dingTalk && deliverable) assert.deepEqual(store.outbound(dingTalk.id,"room",{messageId:"ding-receipt"})
      .map(r=>({state:r.state,text:r.sentText})),[{state:"sent",text:approved}],"DingTalk acknowledges the same approved reply once");
    assert.equal(ledger.task("native-progress-original")?.phase,verification?"closed":"queued");
    if(verification)assert.ok(sawFreshEvidence,"a native read was actually completed before drafting");
    if(kind==="native-verification") {
      if(reviewAccepted) assert.ok(leadYielded && !sawIndependentProof,"the Lead yields without polling and the reviewer can accept sufficient evidence directly");
      else assert.ok(sawIndependentProof,"reviewer can still read the source for a material disagreement");
      let timer:ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([savedMemory.promise,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("Lead memory was not saved")),3000);})]);
      } finally {clearTimeout(timer);}
      assert.equal((await readFile(join(knowledge.memoryEntriesDir,"fixture-cli.md"),"utf8")).trim(),lessonText);
      assert.match(await knowledge.readMemoryIndex(),/fixture-cli\.md/);
      assert.ok(!sent.some(item=>item.text.includes("round-memory")));
    }
    if(kind==="task-message") {
      const lead=f.requests.find(r=>JSON.stringify(r.system).includes("reply-draft:")&&JSON.stringify(r.messages).includes("router-inquiry:"));
      const prompt=JSON.stringify([lead?.system,lead?.messages]);
      assert.ok(prompt.includes("Classify it as supplement") && !prompt.includes("answering one progress inquiry"),"Lead receives the task-message objective");
    }
    assert.ok(sawOriginalRouter,"the original Router turn sends the actual new question to the Lead via SDK");
    if (inlineVerification) {
      assert.deepEqual([inlineCalls,publicationTurns],[1,0],"no second Router publication turn");
      const events=app.snapshot().events;
      const leadAccepted=events.find(x=>x.kind==="lead.input.accepted");
      const leadObserved=events.find(x=>x.kind==="lead.input.received");
      const leadResponse=events.filter(x=>x.kind==="model.response"&&x.role==="work").at(-1);
      assert.ok(leadAccepted&&leadObserved&&leadResponse);
      assert.ok(Date.parse(leadObserved.at)-Date.parse(leadAccepted.at)>=(verification?70:0),"Lead input timing excludes delayed first model response");
      assert.ok(Date.parse(leadResponse.at)>=Date.parse(leadObserved.at));
      const submitted=events.find(x=>x.kind==="review.input.accepted");
      const observed=events.find(x=>x.kind==="review.input.received");
      const response=events.filter(x=>x.kind==="model.response"&&x.role==="review").at(-1);
      assert.ok(submitted&&observed&&response,JSON.stringify(events.filter(x=>x.role==="review").map(x=>[x.kind,x.at])));
      assert.ok(Date.parse(observed.at)-Date.parse(submitted.at)>=70,"native input timestamp excludes the deliberately delayed first model response");
      assert.ok(Date.parse(response.at)>=Date.parse(observed.at));
      if(kind==="native-verification") {
      for (const [number,sender] of [[2,"owner"],[3,"another-requester"]] as const){
        inquiryNumber=number;
        question="Verification follow-up "+number+"?";
        draft="Draft checked on request "+number+".";
        approved=draft;
        leadIdle=Promise.withResolvers<void>();sawVerdict=false;sawFreshEvidence=false;
        const next=dingTalk!.message({type:"user_im_message_receive_group_all",conversation_id:"room",message_id:"progress-"+number,
          sender_open_dingtalk_id:sender,create_time:Date.now(),content:question,quoted_message:{message_id:"original-request"}});
        assert.equal(channels.receive(next!),true);
        await app.poll(); await app.waitForControl(); await app.waitForWork();
        assert.deepEqual(sent.at(-1),{text:approved,replyTo:"progress-"+number},JSON.stringify({
          source:store.message("dingtalk","room","progress-"+number)?.disposition,
          inlineCalls,publicationTurns,reviewerHistoryLens,
          events:app.snapshot().events?.slice(0,26).map(e=>[e.role,e.kind,e.state,e.code,e.kind==="inbox.failed"?e.label:undefined]),
          last:f.requests.slice(-15).map(r=>[JSON.stringify(r.system).match(/You are [^ ]+(?: [^ ]+){0,3}/)?.[0],JSON.stringify(r.messages.at(-1)).slice(0,280)])
        }));
        assert.equal(sent.length,number);
      }
      assert.equal(reviewerReferences.length,3,"every inquiry uses a fresh native reply reference");
      assert.deepEqual(reviewerHistoryLens,[1,2,1],"same task and requester reuse Review; different requester starts clean");
      }
    }
    assert.ok(!f.requests.some(r=>JSON.stringify(r.messages).includes("Speak directly to your teammate from this original session.")));
  } finally {await app.close();store.close();ledger.close();}
});

test("Router commits intake once even when cold Lead startup fails", {timeout:65000}, async t=>{
  const question="Learn the fixture platform and remember its usage.";
  const blocked=Promise.withResolvers<never>();
  const reached=Promise.withResolvers<void>();
  let routerCalls=0;
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system), all=JSON.stringify(request.messages);
    if(system.includes("independent outward reply reviewer"))return {type:"tool_use",id:"toolu_claim_ack",name:"StructuredOutput",input:{accepted:true,text:"I will check the fixture.",reason:"Valid acceptance."}};
    assert.equal(preparedRouterSend(request,"toolu_claim_assign"),undefined,"never call SendMessage for a Lead that failed to start");
    routerCalls++;
    return {type:"tool_use",id:"toolu_claim_plan",name:"StructuredOutput",input:{action:"work",title:"Learn the fixture platform",instruction:question}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"fixture-ack"};}}]});
  const app=new CCApplication({...f,channels,ledger,resources:async role=>{if(role==="work"){reached.resolve();await blocked.promise;}return {sdk:undefined};}});
  try {
    channels.receive({channel:"fixture",conversationId:"room",messageId:"claim",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:question});
    const first=app.poll();await reached.promise;
    assert.equal(await app.poll(),0,"the next poll must not reassign the original source while Lead is still starting");
    assert.equal(await app.poll(),0);assert.equal(routerCalls,1);
    assert.equal(ledger.tasks().length,1);
    assert.equal(store.currentControlSource(store.message("fixture","room","claim")!.sequence),false,"persisted assignment finishes Router intake before Lead receipt");
    blocked.reject(new Error("Fixture Lead startup failed."));
    await first;await app.waitForWork();await new Promise(res=>setTimeout(res,10));
    assert.equal(store.message("fixture","room","claim")?.disposition,undefined,"Lead startup failure is a task breakpoint, not a failed inbox message");
    assert.ok(ledger.tasks()[0]?.interruption,"the failed assignment remains recoverable on the same task");
  } finally {blocked.reject(new Error("End fixture"));await app.close();store.close();ledger.close();}
});

for (const scenario of ["local-only-report","artifact","mismatch","deadline","deadline-close","assist","help","help-report","report-help","help-report-same","help-report-rejected","help-report-repeat","help-report-pending","help-report-failed","help-pending","help-fallback","help-cross-channel","help-explicit-private","help-explicit-channel","help-provider-failed","help-unresolved","closing","self-check","structured","stop","durable","revision","plan","changed","blocked","edited","recovery"] as const) {
  const groupFallback=scenario==="help-fallback", deadlineClose=scenario==="deadline-close";
  const explicitPrivate=scenario==="help-explicit-private", explicitChannel=scenario==="help-explicit-channel";
  const providerFailed=scenario==="help-provider-failed";
  const crossChannel=scenario==="help-cross-channel" || explicitPrivate || explicitChannel || providerFailed, unresolved=scenario==="help-unresolved";
  const paired=scenario.startsWith("help-report") || scenario==="report-help";
  const help=paired||scenario==="help" || scenario==="help-pending" || groupFallback || crossChannel || unresolved;
  const changedAfterReview=scenario==="changed", blocked=help||scenario==="plan"||scenario==="blocked"||scenario==="edited", recovery=scenario==="recovery";
  const miss=scenario==="structured"||scenario==="stop"||scenario==="durable"?scenario:undefined;
  const localOnly=scenario==="local-only-report";
  const leadSelfCheck=scenario==="self-check", closingNote=scenario==="closing"||localOnly, editedBlocker=scenario==="edited";
  test("Lead chooses review in the original turn: role contract "+scenario, {timeout:75000}, async t => {
  const file=scenario==="artifact"||scenario==="mismatch" ? {name:"status.txt",kind:"file"} : undefined;
  let consulted=false, sawRequirements=false, sawContext=false, sentFile=false;
  let actions:string[]=[];
  const candidate=help?"Could you send the timestamp on the signed status?":blocked?"The current status could not be verified from the available signed fixture.":miss==="structured"
    ? "记下了。以后查发布记录就看发布页。" : "Status is green from the signed fixture.";
  const assistance={action:"assist",assistance:{...(groupFallback?{channelId:"helper"}:{recipientName:"Alice",...((crossChannel && !explicitChannel) || unresolved ? {privateOnly:true} : {}),...(explicitPrivate || explicitChannel ? {channelId:"helper"} : {})}),text:candidate,nextStep:"Verify the timestamp",checkAt:"2090-01-01T00:00:00Z"}};
  const update=scenario==="help-report-same"?candidate:"Verification is waiting on the signed timestamp. I will check again once it arrives.";
  const reviewedMessages:string[]=[];
  let helpFlow:{deliver:{to:string;firstLine:string}}|undefined;
  const helpSends:string[]=[], blockageReports:string[]=[];
  const routerSentHelp=Promise.withResolvers<void>();
  t.after(()=>routerSentHelp.resolve());
  const finalReply=editedBlocker?"The signed fixture does not confirm the current status.":candidate;
  const recall = !!miss;
  const hasImage = miss==="structured" || miss==="durable" || recovery;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPuoAAAAASUVORK5CYII=", "base64");
  let leadSawImage = false, imageDownloads = 0;
  const needsClarification=miss==="structured";
  let nativeLeadAddress = "", clarificationReference = "", routerSupplements = 0, leadSawSupplement = false;
  let durableRetry = false, missed = 0;
  const learned = "Earlier measured value: signed fixture uses the green status.";
  let memoryPath = "", routerSawHint = false, leadReadMemory = false, missedFirstSend = false, sawStopReminder = false;
  const supplement="Continue the signed status task: record the updated signed observation.";
  const resumedCandidate="Updated signed result is amber.";
  let resumedTask:string|undefined, resumedFlow:{review:{to:string;firstLine:string;waitFor:string};deliver:{to:string;firstLine:string}}|undefined;
  let originalReviewer:string|undefined;
  let requested=false,reviewed=false,verdictReceived=false,normalHandoff=false;
  const f=await fixture(t,request=>{
    const latest=JSON.stringify(request.messages.at(-1));
    if(deadlineClose){
      const sys=JSON.stringify(request.system), all=JSON.stringify(request.messages);
      const report="The fixture response window ended without a reply.";
      if(sys.includes("You are Router")) return {type:"text",text:"Noted."};
      if(sys.includes("independent outward reply reviewer")){
        if(latest.includes("toolu_due_close_verdict"))return {type:"text",text:"Verdict sent."};
        assert.ok(latest.includes(report));
        const to=sys.match(/SendMessage to (cc-progress-lead-[0-9a-f]+)/)?.[1];
        const ref=sys.match(/with (reply-verdict:[0-9a-f-]+)/)?.[1];
        assert.ok(to&&ref);
        reviewed=true;
        return {type:"tool_use",id:"toolu_due_close_verdict",name:"SendMessage",input:{to,message:ref+"\n"+JSON.stringify({accepted:true,reason:"Faithful to the recorded deadline."}),summary:"Approve exact reply"}};
      }
      if(latest.includes("Structured output provided successfully"))return {type:"text",text:"Recorded."};
      if(latest.includes("toolu_due_close_send"))return {type:"tool_use",id:"toolu_due_closed",name:"StructuredOutput",
        input:{action:"close",text:report,blockedSummary:{blocker:report,ask:""},instruction:"No further evidence is expected."}};
      if(latest.includes("<cross-session-message")&&latest.includes("Faithful to the recorded deadline.")){
        const to=sys.match(/call native SendMessage to (cc-[0-9a-f]{12})/)?.[1];
        const ref="lead-dispatch:"+latest.match(/reply-verdict:([0-9a-f-]+)/)?.[1];
        assert.ok(to&&ref);
        return {type:"tool_use",id:"toolu_due_close_send",name:"SendMessage",input:{to,message:ref+"\n"+JSON.stringify({text:report,route:"room"}),summary:"Send approved reply to Router"}};
      }
      if(all.includes("toolu_due_close_draft"))return {type:"text",text:"Submitted for review."};
      const to=sys.match(/SendMessage to (cc-reply-review-[0-9a-f]+)/)?.[1],ref=sys.match(/Put (reply-draft:[0-9a-f-]+)/)?.[1];
      assert.ok(to&&ref,sys.slice(0,280)+" | "+latest.slice(0,500));
      actions=request.tools.find(tool=>tool.name==="StructuredOutput")?.input_schema.properties.action.enum ?? [];
      return {type:"tool_use",id:"toolu_due_close_draft",name:"SendMessage",input:{to,message:ref+"\n"+JSON.stringify({outline:{conclusion:report},text:report,route:"room",evidence:"The recorded request deadline passed."}),summary:"Review closure for the original requester"}};
    }
    if((scenario==="deadline"||scenario==="assist") && request.tools.some(tool=>tool.name==="StructuredOutput") &&
        latest.includes("<event>ledger-notice</event>") && latest.includes("Recorded request and deadline:")){

      if(!actions.length)actions=request.tools.find(t=>t.name==="StructuredOutput")?.input_schema.properties.action.enum ?? [];
      const checked=JSON.stringify(request.messages).includes("verified helper answer");
      if(scenario==="assist")return {type:"tool_use",id:"toolu_request_new_helper",name:"StructuredOutput",
        input:{action:"assist",assistance:{recipientName:"Alice",text:"Check the fixture timestamp.",checkAt:"2090-01-01T00:00:00Z",nextStep:"Verify timestamp"}}};
      const action=checked?"work":"control";
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_"+action+request.messages.length,input:actions.includes(action)
        ? {action,instruction:checked?"Verify the signed status.":"Inspect the recorded assistance conversation."}
        : {action:"close",instruction:"No supported continuation."}};
    }
    const publication=preparedRouterSend(request, "toolu_owned_assign");
    if (publication && miss==="durable" && !durableRetry) {
      return {type:"tool_use",id:"toolu_missed_send_"+(++missed),name:"StructuredOutput",input:{action:"ignore"}};
    }
    if (publication && recall && !missedFirstSend && miss!=="durable") {
      missedFirstSend = true;
      if (miss==="stop") return {type:"text",text:"Done."};
      return {type:"tool_use",id:"toolu_missed_send",name:"StructuredOutput",input:{action:"ignore"}};
    }
    if(publication) {
      nativeLeadAddress = publication.input.to;
      if(help) {
        const packet=JSON.parse(publication.input.message.split("\n").slice(1).join("\n"));
        assert.equal(packet.question,"Verify the signed status.");
        assert.equal(packet.instruction,undefined);
        assert.equal(packet.workReply?.use,undefined);
        assert.equal(packet.clarification?.use,undefined);
        helpFlow=packet.workReply;
      }
      if(closingNote) {
        const packet=JSON.parse(publication.input.message.split("\n").slice(1).join("\n"));
        assert.ok(packet.workReply?.review?.to && packet.workReply?.deliver?.firstLine,"the native Router assignment itself carries the current review and delivery contract");
        if(resumedTask){
          resumedFlow=packet.workReply;
          assert.notEqual(resumedFlow!.review.to,originalReviewer,"the old reviewer address is not reused for a new round");
        } else originalReviewer=packet.workReply.review.to;
      }
      if (JSON.stringify(request.messages.at(-1)).includes("Native SendMessage was not attempted for this publication.")) sawStopReminder = true;
      if (!hasImage) return publication;
      const split = publication.input.message.indexOf("\n");
      const original = JSON.parse(publication.input.message.slice(split+1));
      assert.ok(original.attachmentInputs?.some((x: string) => x.endsWith(".png")));
      // A native caller can leave out attachments and paraphrase the request.
      // Both regular delivery and patrol recovery must send the original packet.
      delete original.attachmentInputs;
      assert.equal(original.instruction,undefined,"no execution instruction in the prepared peer message");
      original.instruction = "Paraphrased instruction.";
      original.question = "Paraphrased question.";
      return {...publication,input:{...publication.input,message:publication.input.message.slice(0,split+1)+JSON.stringify(original)}};
    }
    if (recall && !sawStopReminder && JSON.stringify(request.messages.at(-1)).includes("Native SendMessage was not attempted for this publication.")) {
      const pending = request.messages.flatMap((_,i) => preparedRouterSend({messages:request.messages.slice(0,i+1)}, "toolu_owned_assign") ?? []);
      const original = pending.at(-1);
      assert.ok(original,"the Stop hook preserves the original native packet");
      sawStopReminder = true;
      return original;
    }
    const sys=JSON.stringify(request.system),last=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    if(last.includes("<cross-session-message") && last.includes("lead-question:") && last.includes("Which exact fixture approval date?")) {
      assert.ok(needsClarification && nativeLeadAddress && clarificationReference);
      routerSupplements++;
      return {type:"tool_use",id:"toolu_router_clarifies",name:"SendMessage",input:{to:nativeLeadAddress,message:"router-supplement:"+clarificationReference+"\nThe exact approval date is 2026-12-15.",summary:"Answer only the input Lead asked for"}};
    }
    if(last.includes("toolu_router_clarifies")) return {type:"text",text:"I supplied the missing date."};
    if(last.includes("Structured output provided successfully"))return {type:"text",text:"Verdict recorded."};
    if(resumedTask && sys.includes("You are a temporary reviewer")){
      if(last.includes("toolu_resumed_verdict"))return {type:"text",text:"Verdict sent."};
      const v=resumedFlow!;
      assert.ok(last.includes(v.review.firstLine)&&last.includes(resumedCandidate));
      return {type:"tool_use",id:"toolu_resumed_verdict",name:"SendMessage",input:{to:nativeLeadAddress,
        message:v.review.waitFor+"\n"+JSON.stringify({accepted:true,finalApproved:true,reason:"Current continuation evidence agrees.",requesterReply:resumedCandidate}),summary:"Review this continuation"}};
    }
    if(resumedTask && sys.includes("You are Work")){
      const v=resumedFlow!;
      if(last.includes("toolu_resumed_dispatch"))return {type:"text",text:"已交接。"};
      if(last.includes("Current continuation evidence agrees.") && last.includes(v.review.waitFor)){
        return {type:"tool_use",id:"toolu_resumed_dispatch",name:"SendMessage",input:{to:v.deliver.to,message:v.deliver.firstLine+"\n"+JSON.stringify({text:resumedCandidate,route:"room"}),summary:"Send the approved continuation result"}};
      }
      if(all.includes("toolu_resumed_review"))return {type:"text",text:"已提交审核。"};
      assert.ok(last.includes(v.review.firstLine)&&last.includes(v.deliver.firstLine),"the resumed Lead receives the new contract with the actual native request: "+last.slice(0,3200)+" expected "+JSON.stringify(v));
      return {type:"tool_use",id:"toolu_resumed_review",name:"SendMessage",input:{to:v.review.to,message:v.review.firstLine+"\n"+JSON.stringify({outline:{conclusion:resumedCandidate},candidate:resumedCandidate,route:"room",evidence:"Latest signed continuation fixture."}),summary:"Review current result"}};
    }
    if(resumedTask && last.includes(supplement) && !last.includes("<cross-session-message"))
      return {type:"tool_use",id:"toolu_resumed_plan",name:"StructuredOutput",input:{action:"work",taskId:resumedTask,instruction:"Record the updated signed observation."}};
    function waitForHelper(){
      const receiptId=sys.match(/Current assistance receiptId: ([a-f0-9-]+:assistance)/)?.[1];
      assert.ok(receiptId);
      return {type:"tool_use",id:"toolu_wait_for_help",name:"StructuredOutput",wait:unresolved?undefined:routerSentHelp.promise,
        input:{decision:{kind:"blocked",reason:"Missing timestamp"},update:{action:"follow_up",plan:{
          kind:"person",assignee:groupFallback?"helper-room":"alice",receiptId,
          checkAt:assistance.assistance.checkAt,nextStep:assistance.assistance.nextStep}}}};
    }
    if(sys.includes("You are a temporary reviewer")){
      if(last.includes("toolu_owned_verdict"))return {type:"text",text:"Verdict sent."};
      assert.ok(!request.tools?.some(tool=>tool.name==="StructuredOutput"));
      const reference=all.match(/review-request:([0-9a-f-]+)/)?.[1];
      const lead=sys.match(/SendMessage to (cc-(?:lead|inquiry|scheduled)-[0-9a-f]+)/)?.[1];
      if(scenario==="revision" && last.includes("Unclear status.")) {
        return {type:"tool_use",id:"toolu_owned_verdict_reject",name:"SendMessage",input:{to:lead,message:"review-verdict:"+reference+"\n"+JSON.stringify({accepted:false,finalApproved:false,reason:"Specify the exact status."}),summary:"Reject vague draft"}};
      }
      if (paired) {
        const report=scenario==="help-report-same"?reviewedMessages.length===1:last.includes(update);
        assert.ok(report ? last.includes("room") && last.includes(update) && (update===candidate || !last.includes(candidate)) : last.includes(candidate) && last.includes("Alice"));
        reviewedMessages.push(report?"update":"question");
        const accepted=!report || scenario!=="help-report-rejected";
        const ref=last.match(/review-verdict:[0-9a-f-]+/)![0];
        reviewed=true;
        return {type:"tool_use",id:"toolu_owned_verdict_"+reviewedMessages.length,name:"SendMessage",input:{to:lead,message:ref+"\n"+JSON.stringify({accepted,finalApproved:false,reason:accepted?"Checked this audience.":"Missing evidence."}),summary:"Check one message"}};
      }
      assert.ok(reference && lead && all.includes(candidate),"Review receives the original Lead's candidate through the SDK");
      if(help) assert.ok(last.includes(groupFallback?"helper":"Alice") && last.includes("Verify the timestamp"),"Review sees the recipient, not just the question");
      assert.match(sys,/adversarial critic/);
      assert.doesNotMatch(sys,/Rewrite report-like wording directly|set requesterReply/);
      sawRequirements=(sys+all).includes("Verify the signed status.");
      reviewed=true;
      return {type:"tool_use",id:"toolu_owned_verdict",name:"SendMessage",input:{to:lead,message:(scenario==="revision"?last.match(/review-verdict:[0-9a-f-]+/)![0]:"review-verdict:"+reference)+"\n"+JSON.stringify({accepted:true,...(scenario!=="help-pending" && {finalApproved:!blocked}),reason:"Accepted: scope and evidence match.",artifact:scenario==="mismatch"?{name:"unrelated.txt",kind:"file"}:file,...(editedBlocker && {requesterReply:finalReply})}),summary:"Independent verdict"}};
    }
    if(sys.includes("You are Work") || scenario==="deadline" && all.includes("Your Thread Review is available")){
      sawContext=/Conversation facts:.*conversationId.*room.*senderId.*owner/.test(sys+all);
      if (needsClarification && !all.includes("toolu_lead_asks")) {
        const raw=request.messages.at(-1)?.content;
        const texts=typeof raw==="string" ? raw : Array.isArray(raw) ? raw.flatMap(b=>b.type==="text" ? [b.text] : []).join("\n") : "";
        const protocol=/"clarification":\{"to":"([^"]+)","firstLine":"lead-question:([^"]+)"/.exec(texts.replaceAll("\\\"","\""));
        assert.ok(protocol,"the native assignment identifies how to ask its Router");
        clarificationReference=protocol[2]!;
        return {type:"tool_use",id:"toolu_lead_asks",name:"SendMessage",input:{to:protocol[1]!,message:"lead-question:"+clarificationReference+"\nWhich exact fixture approval date? Please return the isolated missing fact with router-supplement:"+clarificationReference,summary:"Ask Router for the missing date"}};
      }
      if (needsClarification && !leadSawSupplement) {
        if (!all.includes("The exact approval date is 2026-12-15.")) return {type:"text",text:"Waiting for the missing input."};
        leadSawSupplement=true;
      }
      if (hasImage && !all.includes("toolu_read_exact_image")) {
        assert.match(all,/<cross-session-message.*attachmentInputs/s,"the live native message carries the input");
        const texts=request.messages.flatMap(({content})=>typeof content==="string"?[content]:content.map(block=>block.text??""));
        const packet=texts.map(text=>/(?:^|\n)router-(?:inquiry|scheduled):[^\n]+\n(\{[^\n]*\})/m.exec(text)?.[1]).find(Boolean);
        assert.ok(packet,"the Lead received the native assignment");
        const inputs:string[]=JSON.parse(packet).attachmentInputs;
        const image=inputs.find(input=>input.endsWith(".png"))?.replace(/^Local attachment: /,"");
        assert.ok(image,"the packet points to the already materialized screenshot");
        return {type:"tool_use",id:"toolu_read_exact_image",name:"Read",input:{file_path:image}};
      }
      if(help && last.includes("<cross-session-message") && !last.includes("review-verdict:")) {
        assert.doesNotMatch(last,/operation-checkpoint|Required operation outcome|assignmentHint|botProfile|taskContext[^\n]*objective/);
      }
      if (hasImage && !leadSawImage) {
        assert.match(all,/"type":"image"/,"SDK Read returned the actual image bytes");
        leadSawImage=true;
      }
      if (recall && !all.includes("toolu_recall_memory")) {
        assert.match(all,/memoryLookupHints/);
        assert.match(all,/sharedMemoryIndex.*Unrelated Lotus category/s);
        assert.ok(!last.includes("LOTUS_SECONDARY_ONLY"), "secondary indexes are not inlined");
        assert.match(all,/signed-status\.md/);
        assert.ok(!last.includes(learned), "the handoff does not inline a memory body");
        return {type:"tool_use",id:"toolu_recall_memory",name:"Read",input:{file_path:memoryPath}};
      }
      if (recall && !leadReadMemory) {
        assert.match(all,/Earlier measured value: signed fixture uses the green status/);
        leadReadMemory = true;
      }
      const route=(sys+all).match(/Your Thread Review is available at (cc-review-[0-9a-f]+)/)?.[1];
      const reference=(sys+all).match(/(review-request:[0-9a-f-]+) on the first line/)?.[1];
      assert.ok(route&&reference,"The original user assignment advertises a peer address, not a second assignment");
      if(changedAfterReview&&last.includes("Independent review accepted the current draft. Router handoff was not attempted."))return {type:"text",text:"A new, unreviewed result."};
      if(closingNote&&last.includes("Independent review accepted the current draft. Router handoff was not attempted.")){
        const [,address,ref]=/native SendMessage to (cc-[a-f0-9]{12}) with (lead-dispatch:[a-f0-9-]+)/i.exec(sys) ?? [];
        assert.ok(address&&ref);
        normalHandoff=true;
        return {type:"tool_use",name:"SendMessage",id:"toolu_normal_approved_handoff",input:{to:address,message:ref+"\n"+
          JSON.stringify({text:finalReply,route:"room"}),summary:"Deliver the reviewed result to Router"}};
      }
      if(closingNote&&last.includes("toolu_normal_approved_handoff"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_complete",input:{decision:{kind:localOnly?"quiet_close":"complete",reason:"复核通过。"}}};
      if(scenario==="revision" && !all.includes("toolu_initial_request")) return {type:"tool_use",id:"toolu_initial_request",name:"SendMessage",input:{to:route,message:reference+"\n"+JSON.stringify({outline:{conclusion:"Unclear status."},candidate:"Unclear status.",evidence:"Fixture"}),summary:"First review"}};
      if (paired) {
        assert.ok(helpFlow?.deliver);
        const second=all.includes("toolu_handoff_1");
        const report=(scenario==="report-help")!==second;
        const n=second?2:1;
        const text=report?update:candidate;
        if(scenario==="help-report-repeat" && last.includes("toolu_handoff_2"))
          return {type:"tool_use",id:"toolu_duplicate_report",name:"SendMessage",input:{to:helpFlow.deliver.to,message:helpFlow.deliver.firstLine+"\n"+JSON.stringify({text:update,route:"room"}),summary:"Duplicate handoff"}};
        if(last.includes("toolu_duplicate_report") || last.includes("toolu_handoff_2") || last.includes("Missing evidence."))return waitForHelper();
        if(last.includes("Checked this audience.")){
          verdictReceived=true;
          return {type:"tool_use",id:"toolu_handoff_"+n,name:"SendMessage",input:{to:helpFlow.deliver.to,message:helpFlow.deliver.firstLine+"\n"+JSON.stringify({text,route:report?"room":"assist"}),summary:"Deliver this approved message"}};
        }
        if(last.includes("toolu_paired_review_"))return {type:"text",text:"Awaiting verdict."};
        requested=true;
        return {type:"tool_use",id:"toolu_paired_review_"+n,name:"SendMessage",input:{to:route,message:reference+"\n"+JSON.stringify({outline:{conclusion:text},candidate:text,evidence:"Checked status",...(report?{route:"room"}:{disposition:assistance})}),summary:"Review this message"}};
      }
      if(help && last.includes("toolu_help_handoff")) return waitForHelper();
      if(help && last.includes("Accepted: scope and evidence match.")) {
        verdictReceived=true;
        assert.ok(helpFlow?.deliver);
        return {type:"tool_use",id:"toolu_help_handoff",name:"SendMessage",input:{to:helpFlow.deliver.to,message:helpFlow.deliver.firstLine+"\n"+JSON.stringify({text:candidate,route:"assist"}),summary:"Hand off the reviewed question"}};
      }
      if (scenario==="blocked" && last.includes("Accepted: scope and evidence match.")) {
        verdictReceived=true;
        const [,to,ref]=/native SendMessage to (cc-[a-f0-9]{12}) with (lead-dispatch:[a-f0-9-]+)/i.exec(sys) ?? [];
        assert.ok(to&&ref);
        return {type:"tool_use",id:"toolu_report_only",name:"SendMessage",input:{to,message:ref+"\n"+JSON.stringify({text:candidate,route:"room"}),summary:"Report the blocker"}};
      }
      if (scenario==="blocked" && last.includes("toolu_report_only")) return {type:"tool_use",id:"toolu_close_report",name:"StructuredOutput",input:{decision:{kind:"quiet_close",reason:"No independent status record available."}}};
      if(scenario==="plan" && last.includes("Accepted: scope and evidence match.")) {
        verdictReceived=true;
        const plan={nextStep:"Check signed status",checkAt:new Date(Date.now()+3600000).toISOString(),kind:"time",trigger:"automatic",condition:"Scheduled status publication",assignee:"Lead"};
        return {type:"tool_use",id:"toolu_timer",name:"StructuredOutput",input:{decision:{kind:"wait",reason:plan.condition},update:{action:"follow_up",plan}}};
      }
      if(last.includes("Accepted: scope and evidence match.")){verdictReceived=true;return {type:"text",text:file?candidate+"\n<work-artifact>"+JSON.stringify(file)+"</work-artifact>":closingNote?"复核通过。":changedAfterReview ? "A new, unreviewed result." : blocked ? candidate+"\n<lead-disposition>"+JSON.stringify({action:"close",instruction:"No independent status record available."})+"</lead-disposition>" : candidate};}
      if(all.includes("toolu_owned_request"))return {type:"text",text:candidate};
      if(leadSelfCheck && !all.includes("No native review request was received for this result.")) return {type:"text",text:candidate+"\n<lead-verified>Direct fixture check.</lead-verified>"};
      if(file){
        const root=join(f.workspace,"tasks");
        writeFileSync(join(root,readdirSync(root)[0]!,file.name),"green");
      }
      requested=true;
      return {type:"tool_use",id:"toolu_owned_request",name:"SendMessage",input:{to:route,message:reference+"\n"+JSON.stringify({outline:{conclusion:candidate},candidate,artifact:file,route:"room",evidence:"Signed fixture status output.",...(help && {disposition:assistance})}),summary:"Review signed fixture status"}};
    }
    if(last.includes("<cross-session-message")&&last.includes("lead-dispatch:"))return {type:"tool_use",id:"toolu_owned_ignore",name:"StructuredOutput",input:{action:"ignore"}};
    const prepared=preparedRouterSend(request,"toolu_owned_assign");
    if(prepared)return prepared;
    if(last.includes("toolu_owned_assign"))return {type:"tool_use",id:"toolu_owned_assigned",name:"StructuredOutput",input:{action:"ignore"}};
    if (recall) {
      assert.match(last,/memory_lookup_hints/);
      assert.match(last,/shared_memory_index.*Unrelated Lotus category/s);
      assert.ok(!last.includes("LOTUS_SECONDARY_ONLY"));
      assert.ok(!last.includes(learned));
      routerSawHint = true;
    }
    return {type:"tool_use",id:"toolu_owned_plan",name:"StructuredOutput",input:{action:"work",...(file&&{resultDelivery:"artifact"}),title:"Verify signed status",instruction:"Check the signed result."}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",...(localOnly && {localOnly:true as const}),async resolveDirectAssistanceRecipient(){return help ? undefined : {channel:"fixture",conversationId:"alice-room",recipientId:"alice"};},async history(){
    consulted=true;
    return [{channel:"fixture",conversationId:"room",messageId:"answer",kind:"message",senderId:"helper",text:"verified helper answer",revision:"1",occurredAt:Date.parse("2026-01-01T01:00:00Z")}];
  },async receiveResource(ref) {
    assert.equal(ref.messageId,"owned"); imageDownloads++; return png;
  },async send(i){
    assert.ok(!localOnly,"Router must not call the provider for a local copy");
    if (paired && i.text===update) {
      assert.ok(i.id.endsWith(":round-outcome"),"only the report goes to this channel");
      assert.equal(i.conversationId,"room");
      assert.equal(ledger.receipt(i.id)?.outcome,"unknown");
      if(scenario==="help-report-failed"){sent.push(i.text);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"failed",reason:"provider-refused"};}
    }
    if(i.file)sentFile=(await readFile(i.file.path,"utf8"))==="green";
    sent.push(i.text);return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"sent-"+i.id};
  }},...(help ? [{id:"helper",...(crossChannel && {async resolveDirectAssistanceRecipient(name:string){
    return name==="Alice" ? {channel:"helper",conversationId:"verified-private",recipientId:"alice"} : undefined;
  }}),async send(i:Parameters<NonNullable<import("../src/channels/types.ts").ChannelAdapter["send"]>>[0]){
    if (i.id.startsWith("task-blockage:")) {
      assert.ok(providerFailed);
      assert.equal(i.conversationId,"helper-room");
      assert.equal(i.mentions,undefined);
      assert.ok(!i.text.includes(candidate),"the private draft does not leak to the fallback group");
      blockageReports.push(i.text);
      return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent" as const,messageId:"blockage-receipt"};
    }
    assert.equal(i.conversationId,crossChannel?"verified-private":"helper-room"); assert.deepEqual(i.mentions,groupFallback?undefined:["alice"]);
    const task=ledger.tasks()[0]!;
    assert.equal(task.work,undefined,"Router starts the outward send without waiting for a Lead result");
    assert.equal(ledger.receipt(i.id)?.outcome,"unknown","the send has a durable reservation before the provider call");
    helpSends.push(i.text);
    routerSentHelp.resolve();
    return {id:i.id,channel:i.channel,conversationId:i.conversationId,
      ...(providerFailed ? {state:"failed" as const,reason:"provider-refused"} : scenario==="help-pending" || scenario==="help-report-pending"
        ? {state:"pending" as const,providerId:"provider-pending"} : {state:"sent" as const,messageId:"help-confirmed"})};
  }}] : [])]});
  const {openKnowledge}=await import("../src/knowledge/index.ts");
  const knowledge=await openKnowledge(f.dataDir);
  memoryPath=join(knowledge.memoryEntriesDir,"signed-status.md");
  if (recall) await knowledge.stageRouterMemory([{entry:"signed-status.md",text:"> Signed status fixture used to verify the signed service result.\n\nSummary: "+learned}]);
  if (recall) {
    const category = join(knowledge.memoryDir,"categories","lotus","entries");
    await mkdir(category,{recursive:true});
    await writeFile(join(category,"rule.md"),"> Lotus rule\n\nSummary: Largely unrelated.");
    await writeFile(join(knowledge.memoryEntriesDir,"lotus.md"),"# Unrelated Lotus category\n\n- [LOTUS_SECONDARY_ONLY](<../categories/lotus/entries/rule.md>)\n");
    await knowledge.refreshIndexes();
  }
  const app=new CCApplication({...f,channels,ledger,findMemoryHints:knowledge.findMemoryHints,readMemoryIndex:knowledge.readMemoryIndex});
  try{
    if(help){
      assert.equal(app.setAssistanceFallbackChannel("helper","helper-room"),true);
      if(!groupFallback) store.receive({channel:"helper",conversationId:"helper-room",messageId:"helper-member",senderId:"alice",senderName:"Alice",text:"I handle schedules.",kind:"message",revision:"1",occurredAt:Date.now()});
      if(!groupFallback) channels.acknowledge(store.nextBatch(1).map(e=>e.sequence));
    }
    channels.receive({channel:"fixture",conversationId:"room",messageId:"owned",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Verify the signed status.",
      ...(hasImage && {attachments:[{id:"signed-image",name:"signed.png",mediaType:"image/png",kind:"image"}]})});
    if(scenario==="deadline"||scenario==="assist"||deadlineClose){
      const source={channel:"fixture",conversationId:"room",messageId:"owned"};
      ledger.createTask({id:"existing",title:"Verify signed status",source});
      if(deadlineClose)ledger.record("existing",{kind:"start",at:"2026-01-01T00:00:00Z"});
      ledger.recordReceipt({id:"help",taskId:"existing",source,purpose:"assistance",outcome:"sent",messageId:"request",recipientId:"helper",
        assistance:{...source,requestedAt:"2026-01-01T00:00:00Z",checkAt:"2026-01-01T02:00:00Z",nextStep:"Verify signed status"}});
      channels.acknowledge(store.nextBatch(1).map(e=>e.sequence));
      await app.patrol("2026-01-01T03:00:00Z");
      if(deadlineClose){
        assert.equal(reviewed,true);
        assert.equal(ledger.task("existing")?.phase,"closed",JSON.stringify({events:ledger.events("existing").map(x=>x.kind),trace:app.snapshot().events?.slice(0,40).map(e=>[e.role,e.kind,e.state,e.code,e.kind==="patrol.stalled"?e.label:undefined]),sent:sent.length,requests:f.requests.map(r=>JSON.stringify(r.messages.at(-1))).filter(x=>x.includes("toolu_due_close_send")).map(x=>x.slice(-1200))}));
        assert.equal(sent.length,1);
        assert.equal(sent[0],"The fixture response window ended without a reply.");
        return;
      }
      assert.ok(["control","work","assist"].every(action=>actions.includes(action)),JSON.stringify(actions));
      if(scenario==="assist"){
        assert.equal(sent.length,1);
        assert.equal(ledger.task("existing")?.followUp?.plan.assignee,"alice");
        assert.equal(consulted,false);
        return;
      }
      assert.ok(consulted);
    }else if(recovery){
      const taskId="saved-study";
      ledger.createTask({id:taskId,title:"Verify signed status",source:{channel:"fixture",conversationId:"room",messageId:"owned"}});
      ledger.record(taskId,{kind:"start"});
      ledger.record(taskId,{kind:"link-session",role:"work",sessionId:"status-observation-session"});
      ledger.record(taskId,{kind:"interrupted",reason:"disconnected",detail:"peer-not-received"});
      const [alreadyAdmitted]=store.nextBatch(1);
      assert.ok(alreadyAdmitted);
      channels.acknowledge([alreadyAdmitted.sequence]);
      assert.ok(await app.patrol(),"the ledger, not Router inbox, resumes the first assignment");
      assert.equal(await app.poll(),0);
    }else await app.poll();
    if (miss==="durable") {
      const task = ledger.tasks()[0]!;
      assert.equal(missed,2,"only one immediate reminder");
      assert.equal(task.interruption?.reason,"handoff-not-sent");
      assert.equal(task.interruption?.unsentAssignment?.source.messageId,"owned");
      assert.equal(await app.poll(),0,"the persisted source is never replayed to Router");
      await app.waitForWork(); // let the receiver's own deadline expire
      assert.equal(ledger.task(task.id)?.interruption?.reason,"handoff-not-sent","not a Lead cancellation");
      durableRetry = true;
      assert.ok(await app.patrol(),"find the unsent assignment on the original task");
      assert.equal(ledger.tasks().length,1);
    }
    await app.waitForWork();
    assert.ok(requested && reviewed && verdictReceived,JSON.stringify({requested,reviewed,verdictReceived,routerSupplements,leadSawSupplement,leadSawImage,clarificationReference,trace:f.requests.slice(-12).map(r=>{
      const last=JSON.stringify(r.messages.at(-1));
      return {role:JSON.stringify(r.system).includes("You are Work")?"work":"other",...(leadSelfCheck && {last:last.slice(0,1200)}),question:last.includes("Which exact fixture approval date?"),answer:last.includes("The exact approval date"),toolResult:last.includes("tool_result"),cross:last.includes("cross-session-message"),waiting:last.includes("waiting"),recent:last.includes("Waiting for the missing input")};
    })}));
    if (hasImage) { assert.ok(leadSawImage); assert.ok(imageDownloads>=1 && imageDownloads<=2,"materialize at most the Router preview and the task image"); }
    if (needsClarification) { assert.equal(routerSupplements,1); assert.ok(leadSawSupplement); }
    if (recall) assert.ok(routerSawHint && leadReadMemory && (sawStopReminder || durableRetry), "the missed native dispatch is recovered before the Lead recalls an earlier lesson");
    const task=ledger.tasks()[0]!;
    assert.equal(task.work?.reviewOwner,"lead");
    if(recovery)assert.equal(task.id,"saved-study");
    if(editedBlocker) {
      assert.ok(!task.review);
      assert.ok(!sent.includes(candidate) && !sent.includes(finalReply));
      return;
    }
    assert.equal(task.review?.finalApproved,changedAfterReview?undefined:!blocked,JSON.stringify({normalHandoff,phase:task.phase,work:task.work?.result,errors:app.snapshot().events?.filter(e=>e.kind==="tool.result"||e.kind==="role.complete"||e.kind==="router.delivery.received").slice(0,18).map(e=>[e.role,e.kind,e.state,e.code,e.failure]),recent:f.requests.slice(-6).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,480))}));
    if(help){
      assert.ok(app.snapshot().events?.some(e=>e.kind==="router.delivery.received"));
      assert.equal(task.phase,"running");
      if (unresolved) {
        assert.equal(task.review?.accepted,true);
        assert.equal(task.interruption?.reason,"assistance-failed");
        assert.match(task.interruption?.detail??"",/No provider send was attempted/);
        assert.equal(ledger.receipt(task.work!.eventId+":assistance"),undefined);
        assert.equal(task.followUp,undefined);
        assert.deepEqual(helpSends,[]);
        assert.equal(sent.length,1,"only the normal intake acknowledgement, no substitute requester message");
        assert.deepEqual(blockageReports,[],"no system failure alert for an unresolved person");
        return;
      }
      assert.deepEqual(helpSends,[candidate],"Router sends the unchanged question once, without another review");
      assert.equal(sent.filter(text=>text===candidate).length,scenario==="help-report-same"?1:0,"only a separately approved update may repeat the question to the requester");
      const receipt=ledger.receipt(task.work!.eventId+":assistance");
      if (providerFailed) {
        assert.equal(receipt?.outcome,"failed");
        assert.equal(task.followUp,undefined);
        assert.equal(task.interruption?.reason,"assistance-failed");
        assert.equal(blockageReports.length,1,"confirmed provider failure reports once to the fallback");
        const alert = app.snapshot().events.find(x=>x.kind==="channel.blockage-report");
        assert.ok(alert?.id);
        assert.equal(store.receipt(alert.id)?.messageId,"blockage-receipt");
        return;
      }
      if(paired){
        assert.deepEqual(reviewedMessages,scenario==="report-help"?["update","question"]:["question","update"]);
        const report=ledger.receipt(task.work!.eventId+":round-outcome");
        assert.equal(report?.outcome,scenario==="help-report-rejected"?undefined:scenario==="help-report-failed"?"failed":"sent");
        assert.equal(sent.filter(text=>text===update).length,scenario==="help-report-rejected"?0:1);
        assert.ok(!report?.final && !task.delivery);
        assert.equal(task.work?.result,candidate);
      }
      const pending=scenario==="help-pending" || scenario==="help-report-pending";
      assert.equal(receipt?.outcome,pending?"unknown":"sent");
      assert.equal(task.followUp?.plan.kind,pending?undefined:"person");
      if (!pending) assert.equal(task.followUp?.plan.receiptId,receipt?.id);
      if(groupFallback){
        assert.equal(receipt?.recipientId,undefined);
        assert.equal(receipt?.assistance?.conversationWide,true);
        assert.equal(ledger.taskForAssistanceReply({channel:"helper",conversationId:"helper-room",messageId:"help-confirmed"},"responder")?.id,task.id);
        assert.equal(ledger.taskForAssistanceReply({channel:"helper",conversationId:"other-room",messageId:"help-confirmed"},"responder"),undefined);
      }
      assert.equal(task.interruption,undefined);
      return;
    }
    if(scenario==="mismatch"){
      assert.equal(task.phase,"running");
      assert.equal(task.review?.artifact,undefined);
      assert.equal(task.interruption?.reason,"delivery-failed");
      assert.ok(!sentFile && !sent.includes(finalReply));
      return;
    }
    if(scenario==="plan"){
      assert.equal(task.followUp?.plan.assignee,"Lead");
      assert.equal(sent.filter(text=>text===candidate).length,0);
      assert.equal(task.followUp?.plan.kind,"time");
      assert.equal(task.interruption,undefined);
      assert.equal(ledger.events(task.id).filter(e=>e.kind==="follow-up").length,1);
      assert.equal(task.settlement?.state,"passed");
      return;
    }
    if(localOnly){
      assert.equal(task.phase,"closed");
      assert.equal(task.settlement?.state,"passed");
      assert.ok(normalHandoff && app.snapshot().events?.some(e=>e.kind==="router.delivery.received"));
      assert.deepEqual(store.conversationMessages("fixture","room",0,50).items.filter(e=>e.message.own&&e.message.text===candidate).map(e=>e.message.text),[candidate]);
      assert.equal(task.delivery,undefined);
      assert.equal(ledger.receipt(task.work!.eventId+":round-outcome"),undefined);
      assert.deepEqual(sent,[]);
      return;
    }
    assert.equal(task.phase,changedAfterReview?"running":blocked?"closed":"delivered",JSON.stringify({work:task.work?.result,artifact:task.work?.artifact,review:task.review,breakpoint:task.interruption,s:task.settlement,sentFile}));
    assert.equal(sent.filter(text=>text===finalReply).length,changedAfterReview?0:1);
    if(miss==="structured") assert.equal(task.review?.requesterReply,candidate);
    if(closingNote){
      assert.equal(task.settlement?.state,"passed");
      assert.equal(task.settlement?.decision?.kind,"complete");
      assert.ok(normalHandoff&&app.snapshot().events?.some(e=>e.kind==="router.delivery.received"),"the Lead transfers the approved reply natively");
      assert.equal(task.work?.result,candidate,"the closing note never replaces the submitted work");
      assert.equal(task.review?.requesterReply,finalReply);
      assert.ok(!ledger.events(task.id).some(e=>e.kind==="interrupted"),"normal delivery goes through without ledger recovery");
      resumedTask=task.id;
      channels.receive({channel:"fixture",conversationId:"room",messageId:"continuation",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:supplement});
      await app.poll();
      await app.waitForWork();
      const resumed=ledger.task(task.id)!;
      assert.equal(ledger.tasks().length,1);
      assert.equal(resumed.sessions.work,task.sessions.work,"the same Lead resumes the original SDK session");
      assert.equal(resumed.work?.result,resumedCandidate);
      assert.equal(resumed.review?.requesterReply,resumedCandidate);
      assert.equal(resumed.phase,"delivered");
      assert.equal(sent.filter(text=>text===resumedCandidate).length,1);
      assert.ok(!ledger.events(task.id).some(e=>e.kind==="interrupted"),"normal continuation needs no ledger recovery");
    }
    if(changedAfterReview)assert.equal(task.interruption?.reason,"unreviewed-result",JSON.stringify({task:task.settlement,review:task.review}));
    if(blocked)assert.ok(task.closure?.reportReceiptId);
    if(file){assert.deepEqual(task.review?.artifact,file);assert.ok(sentFile);}
    if(scenario==="deadline"){
      assert.equal(task.id,"existing");
      const continued=f.requests.find(r=>JSON.stringify(r.system).includes("As task Lead, own the assignment") &&
        JSON.stringify(r.messages.at(-1)).includes("verified helper answer"));
      assert.ok(continued,"the original execution receives the actual helper evidence");
      assert.doesNotMatch(JSON.stringify(continued.messages.at(-1)),/The decision turn is over|<objective>/);
    }
    const router=f.requests.find(r=>JSON.stringify(r.system).includes("You are Router"));
    if(router)assert.ok(!/consult Control|open the given repository|Stop any still-running attempt/.test(JSON.stringify(router.system)),"Router delegates checks to Lead");
    if(scenario==="blocked")assert.equal(ledger.receipt(task.work!.eventId+":round-outcome")?.outcome,"sent");
    if(blocked)assert.deepEqual({sawRequirements,sawContext},{sawRequirements:true,sawContext:true});
    assert.ok(!f.requests.some(r=>JSON.stringify(r.messages).includes("Speak directly to your teammate from this original session.")));
  }finally{await app.close();store.close();ledger.close();}
});


}

for (const [accepted,empty] of [[true,false],[false,false],[true,true]]) test("ledger recovery uses native Review for the saved result; accepted="+accepted+" empty="+empty,{timeout:65000},async t=>{
  const candidate="Example skill installed; the version command returned 0.7.6.";
  const publicReply=candidate;
  const verdictReason=accepted ? "Exact saved version output checked." : "No evidence of the reported version.";
  let requests=0, verdicts=0, leadReceived=false, earlyExit=false;
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages), last=JSON.stringify(request.messages.at(-1)), sys=JSON.stringify(request.system);
    if(last.includes("Seed an independent SDK Review."))return {type:"text",text:"Review session initialized."};
    if(last.includes("Seed an existing SDK Lead."))return {type:"text",text:candidate};
    if(sys.includes("You are a temporary reviewer")){
      if(last.includes("toolu_saved_verdict"))return {type:"text",text:"Verdict sent."};
      assert.match(last,/<cross-session-message/);
      assert.ok(last.includes(candidate));
      const message=request.messages.at(-1) as {content?:string|{text?:string}[]}|undefined;
      const body=typeof message?.content==="string"?message.content:message?.content?.map(b=>b.text??"").join("\n")??"";
      const packet=/(?:^|\n)review-request:[^\n]+\n(\{[^\n]*\})/m.exec(body)?.[1];
      const route=packet&&JSON.parse(packet).savedReviewReply;
      const lead=route?.to??sys.match(/SendMessage to (cc-lead-[0-9a-f]+)/)?.[1];
      const ref=route?.reference??sys.match(/(review-verdict:[0-9a-f]+) on the first line/)?.[1];
      if(empty) assert.ok(route,"the resumed Review gets the new verdict address from the native packet, not its old system prompt");
      assert.ok(lead && ref);
      verdicts++;
      return {type:"tool_use",name:"SendMessage",id:"toolu_saved_verdict",input:{to:lead,message:ref+"\n"+
        JSON.stringify({accepted,finalApproved:accepted,reason:verdictReason}),summary:"Send independent verdict"}};
    }
    if(sys.includes("You are the task Lead handling a task message or ledger reminder")){
      assert.doesNotMatch(sys,/You are Work\. Execute/);
      assert.ok(!request.tools?.some(tool=>tool.name==="Bash"),"recovery cannot replay the original execution");
      if(last.includes(verdictReason)){leadReceived=true;return {type:"text",text:"Reviewed the recorded result."};}
      if(all.includes("toolu_review_saved"))return {type:"text",text:"Review requested."};
      if(!accepted && !earlyExit){earlyExit=true;return {type:"text",text:"No reliable signed receipt was found."};}
      assert.ok(earlyExit ? all.includes("No native review request was received for this result.") : last.includes(candidate));
      const to=(sys+all).match(/Your Thread Review is available at (cc-review-[0-9a-f]+)/)?.[1];
      const ref=(sys+all).match(/(review-request:[0-9a-f]+) on the first line/)?.[1];
      assert.ok(to && ref);
      requests++;
      return {type:"tool_use",name:"SendMessage",id:"toolu_review_saved",input:{to,message:ref+"\n"+JSON.stringify({candidate:accepted?candidate:"My paraphrase",evidence:"The recorded version result is 0.7.6."}),summary:"Review existing version result"}};
    }
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_saved_router",input:{action:"ignore"}};
  });
  let originalLead:string|undefined;
  for await(const e of startSession({...f,role:"work",input:"Seed an existing SDK Lead.",maxTurns:3}))
    if(e.type==="result" && e.subtype==="success")originalLead=e.session_id;
  assert.ok(originalLead);
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:string[]=[];
  const source={channel:"fixture",conversationId:"room",messageId:"saved-review-original"};
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){
    assert.equal(i.conversationId,source.conversationId);
    sent.push(i.text);return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"sent-"+i.id};
  }}]});
  const app=new CCApplication({...f,channels,ledger});
  try {
    const old=new Date(Date.now()-120000).toISOString();
    const later=new Date(Date.now()+120000).toISOString();
    channels.receive({...source,senderId:"owner",kind:"message",revision:"1",occurredAt:Date.parse(old),text:"Install the fixture and check its version."});
    channels.acknowledge([store.nextBatch(1)[0]!.sequence]);
    const task=ledger.createTask({id:"saved-review-task",title:"Verify fixture version",source,at:old});
    ledger.record(task.id,{kind:"start",at:old});
    const workId=empty?"3261c4ef-2b4f-4a31-956f-32ebc6fec391":"exact-persisted-result";
    if(empty) {
      let reviewSession:string|undefined;
      for await(const e of startSession({...f,role:"review",input:"Seed an independent SDK Review.",maxTurns:3}))
        if(e.type==="result"&&e.subtype==="success")reviewSession=e.session_id;
      assert.ok(reviewSession);
      ledger.record(task.id,{kind:"link-session",role:"review",sessionId:reviewSession,at:old});
      const {nativeTranscriptPath}=await import("../src/console/web-sessions.ts");
      const {appendFile}=await import("node:fs/promises");
      const packet="review-request:"+workId+"\n"+JSON.stringify({candidate,evidence:"Recorded version output"});
      const target="cc-review-"+workId.replaceAll("-","");
      const leadFile=await nativeTranscriptPath(f.dataDir,originalLead),reviewFile=await nativeTranscriptPath(f.dataDir,reviewSession);
      assert.ok(leadFile&&reviewFile);
      await appendFile(leadFile,JSON.stringify({sessionId:originalLead,type:"assistant",timestamp:old,message:{content:[{type:"tool_use",name:"SendMessage",input:{to:target,message:packet}}]}})+"\n");
      await appendFile(reviewFile,[
        {sessionId:reviewSession,type:"user",timestamp:old,origin:{kind:"peer",body:packet},message:{role:"user",content:"Saved original draft"}},
        {sessionId:reviewSession,type:"user",timestamp:old,origin:{kind:"peer",body:packet.replace(candidate,"Wrong unmatched draft")},message:{role:"user",content:"Unmatched draft"}}
      ].map(x=>JSON.stringify(x)).join("\n")+"\n");
    }
    ledger.record(task.id,{kind:"work-complete",id:workId,sessionId:originalLead,result:empty?"":candidate,reviewOwner:"lead",at:old});
    assert.equal(app.auditUntrackedTasks(later),1);
    assert.ok(await app.patrol(later));
    await app.waitForWork();
    assert.deepEqual({requests,verdicts,leadReceived},{requests:1,verdicts:1,leadReceived:true});
    const current=ledger.task(task.id)!;
    assert.equal(current.sessions.work,originalLead);
    assert.equal(current.work?.eventId,workId);
    assert.equal(current.work?.result,candidate);
    assert.equal(ledger.events(task.id).filter(e=>e.kind==="restore-review-candidate").length,empty?1:0);
    assert.equal(ledger.events(task.id).filter(e=>e.kind==="work-complete").length,1);
    assert.equal(current.phase,accepted?"delivered":"running");
    assert.equal(current.interruption?.reason,accepted?undefined:"reply-review-rejected");
    if(!accepted)assert.equal(current.interruption?.detail,verdictReason);
    assert.deepEqual(sent,accepted?[publicReply]:[]);
    const future=new Date(Date.now()+900000).toISOString();
    if(accepted)assert.equal(await app.patrol(future),undefined);
    const reopened=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
    try {
      const due=reopened.nextDue(future);
      if(accepted)assert.equal(due,undefined);
      else {
        assert.ok(due?.kind==="interruption" && due.reason==="reply-review-rejected");
        assert.equal(reopened.currentDueTask(due)?.sessions.work,originalLead);
        assert.equal(reopened.currentDueTask(due)?.work?.result,candidate);
      }
    }
    finally { reopened.close(); }
  } finally { await app.close();store.close();ledger.close(); }
});


test("resident Router does not consume an older native peer result as the next user turn", {timeout:45000}, async t=>{
  const peerStarted=Promise.withResolvers<void>(), finishPeer=Promise.withResolvers<void>();
  const f=await fixture(t,request=>{
    const last=JSON.stringify(request.messages.at(-1));
    if(last.includes("toolu_overlap_native_send"))return {type:"text",text:"Handoff sent."};
    if(last.includes("Send the old native handoff"))return {type:"tool_use",id:"toolu_overlap_native_send",name:"SendMessage",
      input:{to:"cc-overlap-router",message:"old-native-overlap\nPrevious reply from Lead.",summary:"Previous reply"}};
    if(last.includes("New requester question"))return {type:"text",text:"Result for the new requester."};
    if(last.includes("old-native-overlap")) {
      peerStarted.resolve();
      return {type:"text",text:"Old peer handling finished.",wait:finishPeer.promise};
    }
    return {type:"text",text:"Router is ready."};
  },{skipThreadPublisher:true});
  const {openRoleRunner}=await import("../src/role-runner.ts");
  const peers:string[]=[];
  const router=openRoleRunner({...f,role:"router",sessionName:"cc-overlap-router"},e=>{if(e.origin?.kind==="peer")peers.push(e.origin.body??"");});
  const sender=openRoleRunner({...f,role:"work",sessionName:"cc-overlap-lead"});
  try {
    await router.run({objective:"Initialize Router.",message:"Router startup."});
    const send=sender.run({objective:"Send the earlier result.",message:"Send the old native handoff"});
    void send.catch(()=>{});
    await peerStarted.promise;
    const reply=router.run({objective:"Answer the current user.",message:"New requester question."});
    finishPeer.resolve();
    assert.equal((await reply).text,"Result for the new requester.");
    assert.match(peers.join(" "),/old-native-overlap/);
    await send;
  } finally {finishPeer.resolve();await Promise.all([router.close(),sender.close()]);}
});

test("resumed Lead switches between ledger decision and real execution even with a recorded SDK prompt", {timeout:60000}, async t=>{
  let path:string;
  const f=await fixture(t,(_body,n)=>n===2
    ? {type:"tool_use",id:"toolu_execute_read",name:"Read",input:{file_path:path}}
    : {type:"text",text:"done"});
  path=join(f.workspace,"status.txt");
  await writeFile(path,"confirmed-by-native-read");
  let sessionId:string|undefined;
  for(const mode of ["decide","execute","decide-again"]) {
    const decision=mode!=="execute";
    const options=buildSessionOptions({...f,role:"work",resume:sessionId,readOnlyProgress:decision,guidance:"active-mode-"+mode+"."});
    // Simulate a session recorded before the fix, then reuse that exact session twice.
    if(!sessionId) options.systemPrompt={type:"preset",preset:"claude_code",append:"legacy-decision-only",snapshot:true};
    for await(const e of query({prompt:mode,options})) if(e.type==="result") {
      assert.equal(e.subtype,"success");
      sessionId??=e.session_id;
      assert.equal(e.session_id,sessionId);
    }
    assert.ok(sessionId);
    const request=f.requests.at(-1);
    if(mode==="decide"){assert.match(JSON.stringify(request.system),/legacy-decision-only/);continue;}
    assert.ok(JSON.stringify(request.system).includes("active-mode-"+mode+"."));
    assert.doesNotMatch(JSON.stringify(request.system),/legacy-decision-only/);
    assert.equal(request.tools.some((tool:{name:string})=>tool.name==="Bash"),!decision);
    if(!decision)assert.match(JSON.stringify(request.messages),/confirmed-by-native-read/);
  }
});

test("resumed reviewer receives the current return address", {timeout:60000}, async t=>{
  const f=await fixture(t,()=>({type:"text",text:"checked"}));
  let resume:string|undefined;
  for(const address of ["prior-review-address","current-review-address"]){
    for await(const e of startSession({...f,role:"review",resume,guidance:address,input:"Check evidence"})){
      if(e.type==="result"){
        assert.equal(e.subtype,"success");
        resume??=e.session_id;
        assert.equal(e.session_id,resume);
      }
    }
    assert.ok(resume);
    const system=JSON.stringify(f.requests.at(-1).system);
    assert.ok(system.includes(address));
    if(address==="current-review-address")assert.doesNotMatch(system,/prior-review-address/);
  }
});
