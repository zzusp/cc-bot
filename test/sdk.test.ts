import { query } from "@anthropic-ai/claude-agent-sdk";
import { writeFileSync, readFileSync, readdirSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";
import { buildSessionOptions, startSession } from "../src/runtime.ts";
import { reviewAgents } from "../src/review/roles.ts";
import { openConversation } from "../src/conversation.ts";
import { fixture } from "./sdk-fixture.ts";
import { fileURLToPath } from "node:url";
import { ChannelGateway, ChannelStore, DingTalkChannel } from "../src/channels/index.ts";
import { startChannelLookup, queryChannelLookup } from "../src/channels/lookup.ts";

test("all four roles use native SDK bypass and Router can query its runtime data", () => {
  const workspace = tmpdir();
  for (const role of ["router", "control", "review", "work"] as const) {
    const options = buildSessionOptions({ role, workspace, dataDir: workspace, env: {} });
    assert.equal(options.permissionMode, "bypassPermissions");
    assert.equal(options.extraArgs?.autocompact,"193000");
    assert.equal(options.allowDangerouslySkipPermissions, true);
    assert.ok(Array.isArray(options.tools) && options.tools.includes("Bash"));
  }
});

test("temporary Contact role is read-only and returns a route without peer tools", () => {
  const options = buildSessionOptions({ role: "contact", workspace: tmpdir(), dataDir: tmpdir(), env: {} });
  assert.ok(options.tools?.includes("Bash"));
  assert.ok(!options.tools?.includes("SendMessage"));
  assert.ok(!options.allowedTools?.includes("SendMessage"));
  assert.ok(!options.allowedTools?.includes("Agent"));
  assert.match(JSON.stringify(options.systemPrompt), /temporary Contact session/);
});

test("native Contact independently queries live Bot channels through one operator", {timeout:30000}, async t => {
  const operator=fileURLToPath(new URL("../src/operators/channels.ts",import.meta.url)).replaceAll("\\","/");
  const command=(args:string)=>"node "+JSON.stringify(operator)+" "+args;
  const wire:string[][]=[], extensionQueries:string[]=[];
  const resolved: {channel:string;conversationId:string;recipientId:string}[]=[];
  const f=await fixture(t,body=>{
    const system=JSON.stringify(body.system);
    assert.match(system,/Use the Bot channel operator/);
    assert.doesNotMatch(system,/CC_DINGTALK_BINARY|conversation-info --open-dingtalk-id/);
    const result=body.messages.at(-1)?.content?.find((block:any)=>block.type==="tool_result");
    if(!result) return {type:"tool_use",name:"Bash",id:"toolu_channel_list",input:{command:command("list"),description:"List Bot lookup channels"}};
    assert.ok(!result.is_error);
    const text=typeof result.content==="string"?result.content:result.content?.find((block:any)=>block.type==="text")?.text;
    const value=JSON.parse(text.split(/\r?\n/)[0].trim());
    if(result.tool_use_id==="toolu_channel_list"){
      assert.deepEqual(value.channels,["dingtalk","extension"]);
      return {type:"tool_use",name:"Bash",id:"toolu_channel_ding",input:{command:command('lookup dingtalk "Exact name"'),description:"Look up selected person"}};
    }
    assert.equal(value.status,"resolved");
    const {channel,conversationId,recipientId}=value;
    resolved.push({channel,conversationId,recipientId});
    if(result.tool_use_id==="toolu_channel_ding") return {type:"tool_use",name:"Bash",id:"toolu_channel_extension",input:{command:command('lookup extension "Exact name"'),description:"Look up selected person through the other configured channel"}};
    return {type:"text",text:"Both live routes checked."};
  });
  const ding=new DingTalkChannel({selfSenderId:"fixture-self",transport:{
    async *events(){throw Error("lookup must not subscribe")},
    async run(args){
      wire.push([...args]);
      if(args.includes("+search-user"))return {outcome:"success",data:{count:1,users:[{name:"Exact name",openDingTalkId:"named-peer"}]}};
      if(args.includes("+conversation-info"))return {outcome:"success",data:{conversationInfo:{openConversationId:"private-room",singleChat:true}}};
      if(args.includes("+messages-send"))return {outcome:"success",data:{sendReceipt:{openTaskId:"pending"}}};
      if(args.includes("+messages-query-send-status"))return {outcome:"success",data:{result:{sendStatus:"SUCCESS",openMessageId:"confirmed",openConversationId:"private-room"}}};
      throw Error("unhandled fixture query");
    }
  }});
  const store=new ChannelStore(":memory:");
  const gateway=new ChannelGateway({store,adapters:[ding,{
    id:"extension",
    async resolveDirectAssistanceRecipient(name){extensionQueries.push(name); return {channel:"extension",conversationId:"ext-room",recipientId:"ext-peer"};},
    async send(intent){return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"ext-confirmed"};}
  }]});
  const lookup=await startChannelLookup(f.dataDir,gateway);
  try{
    for await(const e of startSession({...f,role:"contact",input:"Find the selected Exact name on available Bot channels."})){
      if(e.type==="result") assert.equal(e.subtype,"success");
    }
    assert.deepEqual(resolved,[
      {channel:"dingtalk",conversationId:"private-room",recipientId:"named-peer"},
      {channel:"extension",conversationId:"ext-room",recipientId:"ext-peer"}
    ]);
    assert.deepEqual(extensionQueries,["Exact name"]);
    assert.ok(wire[0]?.includes("+search-user")&&wire[1]?.includes("+conversation-info"));
    // Lookup ran on the live adapter: its resolved peer is already available
    // for the existing send path, not merely an address from a separate process.
    const receipt=await gateway.send({...resolved[0]!,id:"fixture-ding-send",text:"Fixture only"});
    assert.equal(receipt.state,"pending");
    assert.equal((await gateway.refresh(receipt.id))?.messageId,"confirmed");
    assert.ok(wire.find(args=>args.includes("+messages-send"))?.includes("--chat-id"));
    assert.equal((await gateway.send({...resolved[1]!,id:"fixture-extension-send",text:"Fixture only"})).messageId,"ext-confirmed");
  } finally {
    await lookup.close();
    store.close();
  }
  await assert.rejects(queryChannelLookup(f.dataDir));
});

test("native peer receipt timeout starts after SendMessage submission", { timeout: 10000 }, async t => {
  const f = await fixture(t, () => ({ type: "text", text: "ready" }));
  const { openRoleRunner } = await import("../src/role-runner.ts");
  const runner = openRoleRunner({ ...f, role: "review", sessionName: "cc-receipt-timeout-" + process.pid });
  try {
    const pending = runner.receivePeer("receipt-required", async (_publisher, progress) => {
      progress.submitted();
    }, undefined, 25);
    await assert.rejects(pending, (error: unknown) =>
      error instanceof Error && (error as Error & { code?: string }).code === "peer-not-received");
  } finally {
    await runner.close();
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
    const lead = prompt({ ...common, role: "lead", ...mode });
    assert.match(lead, /receipt IDs from pending checks and unknown effects/);
    assert.match(lead, /active peer addresses/);
    assert.doesNotMatch(lead, /Keep each open task separate/);
  }
  for (const role of ["control", "review"] as const)
    assert.doesNotMatch(prompt({ ...common, role }), /When compacting/);
  assert.doesNotMatch(prompt({ ...common, role: "lead", threadSend: true }), /When compacting/);
});

test("Lead collaboration uses a direct session register instead of lifecycle protocol", () => {
  const options = buildSessionOptions({ role: "lead", workspace: tmpdir(), dataDir: tmpdir(), env: {} });
  const prompt = JSON.stringify(options.systemPrompt);
  assert.match(prompt, /simple collaboration register/);
  assert.match(prompt, /native session identifier/);
  assert.match(prompt, /ask that peer directly/);
  assert.doesNotMatch(prompt, /goal-review-verdict:/);
  assert.match(prompt, /Do not wait for program callbacks/);
  assert.match(prompt, /Before every outward message/);
  assert.match(prompt, /matching channel receipt/);
});

test("Goal Review returns a direct finding to Lead without a routing prefix", () => {
  const options = buildSessionOptions({ role: "goal-review", workspace: tmpdir(), dataDir: tmpdir(), env: {} });
  const prompt = JSON.stringify(options.systemPrompt);
  assert.match(prompt, /Return your independent finding directly to the assigning Lead/);
  assert.match(prompt, /through native SendMessage in natural language/);
  assert.doesNotMatch(prompt, /goal-review-verdict:/);
  assert.match(prompt, /Do not use StructuredOutput, fixed JSON, routing prefixes, work IDs or lifecycle decisions/);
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
  const runner = openRoleRunner({ ...f, role: "lead", abortController: controller });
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
  assert.equal(retainedOperationDeadline(task,"candidate",pending),expiresAt,"the approved attempt survives until the external confirmation expires even if delivery is pending");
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
  const result = await runRole({ ...f, role: "lead", abortController: controller }, {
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
    assert.ok(system.includes("Use the shared Bot setting for identity and tone"));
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

for (const role of ["control","review","goal-review"] as const)
test(role+" can directly verify evidence with the Thread's native tools", {timeout:60000}, async t=>{
  const f=await fixture(t,(request,n)=>{
    const names=request.tools.map((tool:{name:string})=>tool.name);
    for(const name of ["Read","Bash","Edit","Write","Skill","Agent","Workflow","SendMessage","ListAgents","TaskCreate","TaskList","TaskGet","TaskUpdate","TaskStop"])
      assert.ok(names.includes(name),name+" in "+role);
    if(n===1) return {type:"tool_use",id:"toolu_thread_read",name:"Bash",input:{command:"echo confirmed-thread-evidence",description:"Check fixture evidence"}};
    assert.match(JSON.stringify(request.messages.at(-1)),/confirmed-thread-evidence/);
    return {type:"text",text:"Evidence verified."};
  });
  let result:string|undefined;
  for await(const event of startSession({...f,role,input:"Verify the recorded evidence."})) {
    if(event.type==="result"&&event.subtype==="success") result=event.result;
  }
  assert.equal(result,"Evidence verified.");
});


test("a scoped outward review uses one native verdict without spawning specialists", { timeout: 30000 }, async (t) => {
  const verdict = {accepted:true,reason:"The notice is supported."};
  const f = await fixture(t, request => {
    assert.ok(request.tools.some((tool: {name:string}) => tool.name === "StructuredOutput"));
    assert.ok(request.tools.some((tool: {name:string}) => tool.name === "Read"));
    for(const name of ["Agent","Workflow","Write","Edit","Bash","SendMessage","TaskCreate","TaskGet","TaskList","TaskUpdate"])
      assert.ok(request.tools.some((tool:{name:string})=>tool.name===name),name);
    assert.match(JSON.stringify(request.system),/independent authorization operation reviewer/);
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
    if((options.role === "review" || options.role === "goal-review")) return fixtureResult("fixture-review",{accepted:true,finalApproved:false,reason:"Sample checked; wait for export."});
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

for(const followUpSocket of [false,true]) test("Lead sizes its team on demand, reuses a member and grows beyond two; follow-up socket="+followUpSocket, {timeout:60000}, async t => {
  const { openRoleRunner } = await import("../src/role-runner.ts");
  const lead = "cc-test-lead-" + process.pid;
  const roles = ["source","source","logs","checks"];
  const sizes: number[] = [];
  const f = await fixture(t, body => {
    const system = JSON.stringify(body.system), history = JSON.stringify(body.messages);
    if (system.includes("independent team member")) {
      assert.doesNotMatch(system,/or delegate further/);
      for(const name of ["Read","Agent","Workflow","Bash","Edit","Write","TaskCreate","TaskList","TaskGet","TaskUpdate"])
        assert.ok(body.tools.some((tool:{name:string})=>tool.name===name),name+" in Team member");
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
    let to=prefix+roles[i];
    if(followUpSocket && i===1) {
      const dir=join(f.dataDir,"claude","sessions");
      const registered=readdirSync(dir).filter(x=>x.endsWith(".json")).map(x=>JSON.parse(readFileSync(join(dir,x),"utf8"))).find(row=>row.name===to);
      assert.ok(registered?.messagingSocketPath);
      to="uds:"+registered.messagingSocketPath;
    }
    return {type:"tool_use",id,name:"SendMessage",
      input:{to,message:"fixture-assignment-"+i,summary:"Check assigned evidence"}};
  });
  const runner = openRoleRunner({...f, role:"work", teamLead:true, sessionName:lead});
  const result = await runner.run({objective:"Use your team",message:"Check the fixture"}).finally(() => runner.close());
  assert.equal(result.text,"Verified",JSON.stringify(f.requests.at(-1)?.messages.at(-1)).slice(0,650));
  assert.deepEqual(sizes,[0,1,1,2,3]);
});

test("Think uses the full Work capability with its own advisory role", () => {
  const common={workspace:tmpdir(),dataDir:tmpdir(),env:{},role:"work" as const};
  const work=buildSessionOptions(common), think=buildSessionOptions({...common,thinkingPeer:true});
  assert.deepEqual(think.tools,work.tools);
  assert.deepEqual(think.allowedTools,work.allowedTools);
  assert.deepEqual(think.settings,work.settings);
  assert.equal(think.permissionMode,work.permissionMode);
  assert.match(JSON.stringify(think.systemPrompt),/You are Think, the independent thinking member/);
  assert.match(JSON.stringify(think.systemPrompt),/alternatives and their tradeoffs/);
  const system=JSON.stringify(think.systemPrompt);
  for(const phrase of ["actual intent and business need","problem or root cause","proposed change is necessary or the best solution","Analyze the full impact","other issues with the same root cause","potential regressions","what could stop working","actionable recommendations","Lead owns decisions, implementation and outward replies"])
    assert.ok(system.includes(phrase),phrase);
  assert.match(system,/not the independent completion or authorization reviewer/);
  assert.doesNotMatch(JSON.stringify(think.systemPrompt),/You are Work\. Execute/);
});

test("native peer messaging Think investigates during Lead work and resumes the same task member", {timeout:60000}, async t=>{
  const {openRoleRunner}=await import("../src/role-runner.ts");
  const lead="cc-think-test-lead-"+process.pid, address="cc-think-test-"+process.pid;
  let session:string|undefined, phase=1, begin!:()=>void, independentStarted:Promise<void>;
  let overlap=false, resumed=false;
  const starts:string[]=[];
  const reset=()=>{independentStarted=new Promise<void>(resolve=>{begin=resolve;});};
  reset();
  const f=await fixture(t,body=>{
    const system=JSON.stringify(body.system), history=JSON.stringify(body.messages);
    if(system.includes("You are Think, the independent thinking member")){
      for(const name of ["Read","Agent","Workflow","Bash","Edit","Write","TaskCreate","TaskList","TaskGet","TaskUpdate"])
        assert.ok(body.tools.some((tool:{name:string})=>tool.name===name),name+" in Think");
      assert.ok(history.includes("original-request-"+phase),history.slice(-1000));
      assert.ok(history.includes("business-background-"+phase));
      const latest=JSON.stringify(body.messages.at(-1));
      if(latest.includes("Analyze the motivation and alternatives")) {
        assert.ok(latest.includes("Task record location:"));
        assert.doesNotMatch(latest,/<turn>|<current_facts>|<history>/);
      }
      if(phase===2 && history.includes("original-request-1")) resumed=true;
      const readId="toolu_think_read_"+phase, sendId="toolu_think_result_"+phase;
      if(history.includes(sendId)) return {type:"text",text:"Advisory findings sent"};
      if(!history.includes(readId)) return {type:"tool_use",name:"Read",id:readId,input:{file_path:join(f.workspace,"requirements.txt")}};
      assert.ok(history.includes("Traceability requires a single source of truth"));
      return {type:"tool_use",name:"SendMessage",id:sendId,wait:independentStarted, input:{
        to:lead,message:"Think-finding-"+phase+": prefer one canonical source",summary:"Share alternative and rationale"
      }};
    }
    if(history.includes("simple-task")) return {type:"text",text:"Handled directly"};
    const askId="toolu_ask_think_"+phase, workId="toolu_parallel_work_"+phase;
    const result="Think-finding-"+phase;
    if(!history.includes(askId)) return {type:"tool_use",name:"SendMessage",id:askId,input:{
      to:address,message:"Analyze the motivation and alternatives",summary:"Consult Think"
    }};
    if(!history.includes(workId)){
      begin();
      return {type:"tool_use",name:"Bash",id:workId,input:{
        command:'node -e "setTimeout(()=>console.log(12345),2500)"',description:"Advance independent fixture work"
      }};
    }
    if(history.includes(result)){
      const actual=body.messages.flatMap((m:any)=>Array.isArray(m.content)?m.content:[]).find((c:any)=>c.type==="tool_result"&&c.tool_use_id===workId);
      if(actual){assert.match(JSON.stringify(actual),/12345/);overlap=true;return {type:"text",text:"Lead integrated independent work and Think findings"};}
    }
    const extra="toolu_continue_"+phase;
    if(!history.includes(extra)) return {type:"tool_use",name:"Bash",id:extra,input:{
      command:'node -e "setTimeout(()=>console.log(67890),1500)"',description:"Continue separate fixture work"
    }};
    assert.fail("Lead did not receive Think's native message alongside its work");
  });
  await writeFile(join(f.workspace,"requirements.txt"),"Traceability requires a single source of truth");
  for(phase=1;phase<=2;phase++){
    reset();
    const previous=session;
    const turn={objective:"Understand the requested feature",message:"original-request-"+phase,task:"fixture-task",history:["business-background-"+phase]};
    const runner=openRoleRunner({...f,role:"work",sessionName:lead,thinkMember:{
      address,task:"fixture-task",resume:session,context:turn,onSession:id=>{session=id;starts.push(id);}
    }});
    try{
      const result=await runner.run(turn);
      assert.equal(result.text,"Lead integrated independent work and Think findings");
      assert.ok(session);
      if(previous) assert.equal(session,previous);
    } finally {await runner.close();}
  }
  assert.ok(overlap);
  assert.ok(resumed,"second round should reuse the Think conversation");
  assert.equal(new Set(starts).size,1);
  const simple={objective:"Simple request",message:"simple-task"};
  const runner=openRoleRunner({...f,role:"work",sessionName:lead,thinkMember:{
    address,task:"fixture-task",context:simple,onSession:()=>assert.fail("Think was not requested")
  }});
  try{assert.equal((await runner.run(simple)).text,"Handled directly");}finally{await runner.close();}
});

for(const mode of ["multiple", "no-advice", "failed-send", "disconnected", "follow-up", "team", "team-early"] as const) test("Think lifecycle after Lead yields: "+mode, {timeout:60000}, async t=>{
  const {openRoleRunner}=await import("../src/role-runner.ts");
  const lead="cc-think-yield-lead-"+mode+"-"+process.pid, address="cc-think-yield-"+mode+"-"+process.pid;
  const leadYield=Promise.withResolvers<void>(), firstAdviceYield=Promise.withResolvers<void>();
  const evidenceConsumed=Promise.withResolvers<void>(), alternativeConsumed=Promise.withResolvers<void>(), firstMemberYield=Promise.withResolvers<void>();
  let leadYields=0, thinkCompleted=false;
  const f=await fixture(t,body=>{
    const system=JSON.stringify(body.system), history=JSON.stringify(body.messages);
    const send=(id:string,to:string,message:string,wait?:Promise<void>)=>({type:"tool_use" as const,name:"SendMessage",id,input:{to,message,summary:"Return useful evidence"},wait});
    if(system.includes("independent team member")){
      const member=system.match(/Your address is (cc-member-[a-z0-9-]+)/)![1];
      const prefix=member.replace(/(?:evidence|alternatives)$/u,"");
      if(member.endsWith("evidence")) {
        if(history.includes("toolu_think_team_final_a")) return {type:"text",text:"Evidence complete"};
        if(history.includes("Independent alternative: compare original event")) return send("toolu_think_team_final_a",address,"Team evidence: historical report omits original event",mode==="team-early"?alternativeConsumed.promise:undefined);
        if(!history.includes("toolu_think_team_ask")) return send("toolu_think_team_ask",prefix+"alternatives","What alternative source avoids circular evidence?");
        return {type:"text",text:"Waiting for independent alternative"};
      }
      if(!history.includes("What alternative source avoids circular evidence?")) {
        firstMemberYield.resolve();
        return {type:"text",text:"Awaiting evidence question"};
      }
      if(!history.includes("toolu_think_team_reply")) return send("toolu_think_team_reply",prefix+"evidence","Independent alternative: compare original event");
      if(!history.includes("toolu_think_team_final_b")) return send("toolu_think_team_final_b",address,"Team alternative: compare original event directly",mode==="team"?evidenceConsumed.promise:undefined);
      return {type:"text",text:"Alternative complete"};
    }
    if(system.includes("You are Think, the independent thinking member")){
      assert.doesNotMatch(system,/沿能力边界分派可独立交付和验收的 Goal/);
      if(mode==="no-advice") {thinkCompleted=true;return {type:"text",text:"No additional useful insight",wait:leadYield.promise};}
      if(mode==="failed-send") {
        if(!history.includes("toolu_think_failed_advice")) return send("toolu_think_failed_advice","cc-unavailable-peer-"+process.pid,"This native send will fail",leadYield.promise);
        const receipt=body.messages.flatMap((m:any)=>m.content).find((x:any)=>x.tool_use_id==="toolu_think_failed_advice");
        assert.ok(receipt?.is_error || /fail|not found|not reachable|no live|not running|no session/i.test(JSON.stringify(receipt)),JSON.stringify(receipt));
        thinkCompleted=true;return {type:"text",text:"Could not return advice"};
      }
      if(mode==="disconnected") {
        const wait=leadYield.promise.then(()=>{
          const dir=join(f.dataDir,"claude","sessions");
          const registered=readdirSync(dir).filter(x=>x.endsWith(".json")).map(x=>JSON.parse(readFileSync(join(dir,x),"utf8"))).find(row=>row.name===address);
          assert.ok(registered?.pid);
          thinkCompleted=true;process.kill(registered.pid);
        });
        return {type:"text",text:"Advisor lost",wait};
      }
      if(mode==="follow-up"){
        if(!history.includes("toolu_think_initial_advice")) return send("toolu_think_initial_advice",lead,"First material insight",leadYield.promise);
        if(!history.includes("Follow-up consultation")) return {type:"text",text:"First consultation finished"};
        if(!history.includes("toolu_think_second_advice")) return send("toolu_think_second_advice",lead,"Second independent material insight",firstAdviceYield.promise);
        thinkCompleted=true;return {type:"text",text:"Follow-up finished"};
      }
      if(mode==="team" || mode==="team-early"){
        const prefix=system.match(/cc-member-[a-f0-9-]+-/)![0];
        if(!history.includes("toolu_think_team_start_b")) return send("toolu_think_team_start_b",prefix+"alternatives","Investigate independent alternatives",leadYield.promise);
        if(!history.includes("toolu_think_team_start_a")) return send("toolu_think_team_start_a",prefix+"evidence","Challenge the evidence",firstMemberYield.promise);
        if(history.includes("Team evidence: historical report omits original event")) evidenceConsumed.resolve();
        if(history.includes("Team alternative: compare original event directly")) alternativeConsumed.resolve();
        if(!history.includes("Team evidence: historical report omits original event") || !history.includes("Team alternative: compare original event directly")) return {type:"text",text:"Yield to member evidence"};
        if(!history.includes("toolu_think_team_advice")) return send("toolu_think_team_advice",lead,"Think synthesized the two member outcomes");
        thinkCompleted=true;return {type:"text",text:"Advisor finished"};
      }
      if(!history.includes("toolu_think_initial_advice")) return send("toolu_think_initial_advice",lead,"First material insight",leadYield.promise);
      if(!history.includes("toolu_think_second_advice")) return send("toolu_think_second_advice",lead,"Second independent material insight",firstAdviceYield.promise);
      thinkCompleted=true;return {type:"text",text:"Advisor finished"};
    }
    if(!history.includes("toolu_consult_yield")) return send("toolu_consult_yield",address,"Challenge the objective and verify alternatives");
    if(history.includes("Second independent material insight")) return {type:"text",text:"Lead integrated both insights"};
    if(mode==="follow-up" && history.includes("First material insight") && !history.includes("toolu_consult_followup")) {
      const dir=join(f.dataDir,"claude","sessions");
      const registered=readdirSync(dir).filter(x=>x.endsWith(".json")).map(x=>JSON.parse(readFileSync(join(dir,x),"utf8"))).find(row=>row.name===address);
      assert.ok(registered?.messagingSocketPath);
      return send("toolu_consult_followup","uds:"+registered.messagingSocketPath,"Follow-up consultation");
    }
    if(history.includes("Think synthesized the two member outcomes")) return {type:"text",text:"Lead integrated team advice"};
    return {type:"text",text:history.includes("First material insight")?"Lead integrated first insight only":"Lead advanced independently and yielded"};
  });
  const turn={objective:"Advise without blocking independent work",message:"Check underlying goal",task:"fixture-think"};
  const runner=openRoleRunner({...f,role:"work",sessionName:lead,thinkMember:{address,task:turn.task,context:turn,onSession:()=>{}}});
  try{
    const result=await runner.run(turn,event=>{
      if(event.type==="result" && event.subtype==="success" && event.result?.includes("Lead advanced independently")){leadYields++;leadYield.resolve();}
      if(event.type==="result" && event.subtype==="success" && event.result?.includes("Lead integrated first insight only")){leadYields++;firstAdviceYield.resolve();}
    });
    assert.ok(thinkCompleted,"Lead must allow Think's actual work to complete: "+result.text+"\n"+f.requests.map(r=>[JSON.stringify(r.system).includes("independent team member")?"member":JSON.stringify(r.system).includes("You are Think,")?"think":"lead",JSON.stringify(r.messages.at(-1)).slice(-450)]).map(x=>x.join(": ")).join("\n"));
    assert.equal(result.text,(mode==="multiple" || mode==="follow-up")?"Lead integrated both insights":(mode==="team" || mode==="team-early")?"Lead integrated team advice":"Lead advanced independently and yielded");
    assert.equal(leadYields,(mode==="multiple" || mode==="follow-up")?2:1);
  }finally{await runner.close();}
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

test("resumed Lead can directly read evidence and maintain TODO in every substantive turn", {timeout:60000}, async t=>{
  let path:string;
  const modes=[
    {name:"execute",options:{}},
    {name:"ledger-decision",options:{readOnlyProgress:true}},
    {name:"task-message",options:{readOnlyProgress:true,readTaskEvidence:true,nativeReplyPeer:true}},
    {name:"verification",options:{readOnlyProgress:true,liveVerification:true,nativeReplyPeer:true}},
    {name:"settlement",options:{readOnlyProgress:true}}
  ];
  let i=0;
  let taskId:string|undefined;
  let toolNames:string[]|undefined;
  const f=await fixture(t,(body)=>{
    const mode=modes[i]!.name, all=JSON.stringify(body.messages);
    // Every actual model request, including resume from an older prompt,
    // uses the same set of ordinary Work tools.
    const names=body.tools.map((tool:{name:string})=>tool.name).sort();
    toolNames??=names;
    assert.deepEqual(names,toolNames);
    for(const name of ["Read","Bash","Edit","Write","Skill","Agent","Workflow","SendMessage","ListAgents","TaskCreate","TaskList","TaskGet","TaskUpdate","TaskStop"])
      assert.ok(names.includes(name),name+" in "+mode);
    if(!all.includes("toolu_fixture_read_"+mode)) return {type:"tool_use",id:"toolu_fixture_read_"+mode,name:"Read",input:{file_path:path}};
    assert.match(all,/confirmed-by-native-read/);
    if(!all.includes("toolu_fixture_todo_"+mode)) {
      if(mode==="execute") return {type:"tool_use",id:"toolu_fixture_todo_"+mode,name:"TaskCreate",input:{subject:"Return the verified result",description:"Unresolved until checked."}};
      if(mode==="ledger-decision"||mode==="task-message") return {type:"tool_use",id:"toolu_fixture_todo_"+mode,name:"TaskList",input:{}};
      assert.ok(taskId);
      if(mode==="settlement")return {type:"tool_use",id:"toolu_fixture_todo_"+mode,name:"TaskUpdate",input:{taskId,status:"completed"}};
      return {type:"tool_use",id:"toolu_fixture_todo_"+mode,name:"TaskGet",input:{taskId}};
    }
    const result=JSON.stringify(body.messages.at(-1));
    if(mode==="execute"){
      taskId=result.match(/Task #(\d+) created/i)?.[1];
      assert.ok(taskId);
    } else if(mode==="settlement") assert.match(result,/updated/i);
    else assert.match(result,/Return the verified result/);
    return {type:"text",text:"done"};
  });
  path=join(f.workspace,"status.txt");
  await writeFile(path,"confirmed-by-native-read");
  let sessionId:string|undefined;
  for(i=0;i<modes.length;i++){
    const mode=modes[i]!;
    const options=buildSessionOptions({...f,role:"work",resume:sessionId,...mode.options,guidance:"active-mode-"+mode.name+"."});
    // The actual session was created before the current prompt.
    if(!sessionId) options.systemPrompt={type:"preset",preset:"claude_code",append:"legacy-decision-only",snapshot:true};
    for await(const e of query({prompt:mode.name,options})) if(e.type==="result") {
      assert.equal(e.subtype,"success");
      sessionId??=e.session_id;
      assert.equal(e.session_id,sessionId);
    }
    assert.ok(sessionId);
    const request=f.requests.at(-1);
    if(i===0){assert.match(JSON.stringify(request.system),/legacy-decision-only/);continue;}
    assert.ok(JSON.stringify(request.system).includes("active-mode-"+mode.name+"."));
    assert.doesNotMatch(JSON.stringify(request.system),/legacy-decision-only/);
  }
  assert.ok(f.requests.every(r=>!r.messages.some(m=>JSON.stringify(m).includes('"name":"Agent","input"'))),"Lead used its own evidence and task tools");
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

test("native message observation accepts every SDK member in a grouped event", async ()=>{
  const {nativePeerMembers,nativePeerBodies}=await import("../src/native-peer.ts");
  const first={name:"Lead A",from:"a",body:"lead-dispatch:a\n原文 A"};
  const second={name:"Lead B",from:"b",body:"lead-dispatch:b\n原文 B"};
  assert.deepEqual(nativePeerMembers(first),[first]);
  const grouped={kind:"peer",members:[first,second]};
  assert.deepEqual(nativePeerMembers(grouped),[first,second]);
  assert.deepEqual(nativePeerBodies(grouped),[first.body,second.body]);
});

test("two native peers can send while the Router is busy and both bodies are received", {timeout:45000}, async t=>{
  const busy=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  const seen:string[]=[];
  const routerName="cc-batch-router-"+process.pid;
  const f=await fixture(t, request=>{
    const last=JSON.stringify(request.messages.at(-1));
    const all=JSON.stringify(request.messages);
    if(last.includes("Send peer A") || last.includes("Send peer B")) {
      const letter=last.includes("Send peer A")?"A":"B";
      return {type:"tool_use",id:"toolu_peer_"+letter,name:"SendMessage",
        input:{to:routerName,message:"batch-native-"+letter,summary:"Native peer batch"}};
    }
    if(last.includes("toolu_peer_A")||last.includes("toolu_peer_B"))return {type:"text",text:"Sent"};
    if(last.includes("Keep Router busy")){busy.resolve();return {type:"text",text:"Original result",wait:release.promise};}
    if(all.includes("batch-native-A")||all.includes("batch-native-B")) return {type:"text",text:"Received"};
    return {type:"text",text:"Ready"};
  },{skipThreadPublisher:true});
  const {openRoleRunner}=await import("../src/role-runner.ts");
  const {nativePeerBodies}=await import("../src/native-peer.ts");
  const router=openRoleRunner({...f,role:"router",sessionName:routerName},event=>{
    if(event.origin?.kind==="peer")for(const body of nativePeerBodies(event.origin))if(body)seen.push(body);
  });
  const a=openRoleRunner({...f,role:"work",sessionName:"cc-batch-a-"+process.pid});
  const b=openRoleRunner({...f,role:"work",sessionName:"cc-batch-b-"+process.pid});
  try {
    await router.run({objective:"Initialize Router",message:"Router ready"});
    const original=router.run({objective:"Keep Router busy",message:"Keep Router busy"});
    await busy.promise;
    await Promise.all([a.run({objective:"Send peer A",message:"Send peer A"}),b.run({objective:"Send peer B",message:"Send peer B"})]);
    release.resolve();
    assert.equal((await original).text,"Original result");
    await router.run({objective:"Next user message",message:"New user message"});
    assert.deepEqual(seen.filter(x=>x.startsWith("batch-native-")).sort(),["batch-native-A","batch-native-B"]);
  } finally {release.resolve();await Promise.all([router.close(),a.close(),b.close()]);}
});


test("Router native Bash can query the original SQLite record from a compact task index", {timeout:30000}, async t=>{
  let called=false, originalResult="", lookupCommand="";
  const marker="ORIGINAL_RECORD_FOUND";
  const f=await fixture(t,body=>{
    const last=JSON.stringify(body.messages.at(-1));
    if(last.includes('"tool_use_id":"toolu_router_sqlite_lookup"')){
      originalResult=last;
      called=last.includes(marker);
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_router_sqlite_answer",input:{
        action:"reply",outline:{conclusion:called?"Found the original record.":"Could not read the record."},text:called?"Found the original record.":"Could not read the record."
      }};
    }
    if(last.includes("What was recorded for Fixture lookup?")){
      assert.ok(body.tools?.some((tool:{name:string})=>tool.name==="Bash"));
      assert.ok(last.includes("indexed-task"),"the actual Router receives the compact ID");
      assert.ok(!last.includes(marker),"the detailed past result is not auto-injected");
      return {type:"tool_use",name:"Bash",id:"toolu_router_sqlite_lookup",input:{command:lookupCommand,description:"Read the indexed task record"}};
    }
    return {type:"text",text:"Recorded."};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const dbPath=join(f.dataDir,"tasks.sqlite");
  lookupCommand=`node -e "const {DatabaseSync}=require('node:sqlite'); const p=Buffer.from('${Buffer.from(dbPath).toString("hex")}','hex').toString(); const db=new DatabaseSync(p,{readOnly:true});console.log(db.prepare('SELECT body FROM tasks WHERE id=?').get('indexed-task').body);db.close()"`;
  const ledger=new TaskLedger(dbPath),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const source={channel:"fixture",conversationId:"lookup-room",messageId:"original"};
  ledger.createTask({id:"indexed-task",title:"Fixture lookup",source});
  ledger.record("indexed-task",{kind:"start"});
  ledger.record("indexed-task",{kind:"work-complete",sessionId:"lead",result:marker});
  ledger.record("indexed-task",{kind:"close",reason:"Previous work finished"});
  const replies:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    replies.push(intent.text);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"lookup-answer"};
  }}]});
  const app=new CCApplication({...f,channels,ledger});
  try{
    channels.receive({...source,messageId:"ask-original",senderId:"requester",revision:"1",kind:"message",occurredAt:Date.now(),text:"What was recorded for Fixture lookup?"});
    await app.poll();
    assert.ok(called,"real SQLite read returned the missing detail: "+originalResult);
    assert.deepEqual(replies,["Found the original record."]);
    assert.equal(ledger.task("indexed-task")?.work?.result,marker);
  }finally{await app.close();store.close();ledger.close();}
});


for(const configured of [200000,272000]) test("native SDK applies 80 percent auto-compaction to the configured context window: "+configured, {timeout:30000}, async t=>{
  const f=await fixture(t,()=>({type:"text",text:"OK"}));
  const env={...f.env,CLAUDE_CODE_AUTO_COMPACT_WINDOW:String(configured),CLAUDE_CODE_MAX_CONTEXT_TOKENS:String(configured)};
  const opt=buildSessionOptions({...f,role:"router",model:"local-fixture-model",env});
  assert.equal(opt.extraArgs?.autocompact,String(Math.floor(configured*0.8)+33000));
  const q=query({prompt:"Respond briefly",options:opt});
  try{
    for await(const event of q){
      if(event.type==="system"&&event.subtype==="init"){
        const usage=await q.getContextUsage({detail:"summary"});
        assert.equal(usage.autoCompactThreshold,Math.floor(configured*0.8),JSON.stringify({max:usage.maxTokens,threshold:usage.autoCompactThreshold,raw:usage.rawMaxTokens}));
        return;
      }
    }
    assert.fail("SDK did not initialize");
  }finally{q.close();}
});

for(const bySocket of [false,true]) test("native Team members exchange dependent evidence directly and return verified outcomes to Lead; socket="+bySocket, {timeout:60000}, async t=>{
  const {openRoleRunner}=await import("../src/role-runner.ts");
  const lead="cc-team-peer-lead-"+process.pid;
  const request="Please provide the verified source digest for my comparison.";
  const answer="Verified source digest sha256:fixture-alpha; compare against this value.";
  const resultA="Member A verified the matching digest after receiving source evidence.";
  const resultB="Member B verified the source digest.";
  const leadWaiting=Promise.withResolvers<void>(), memberWaiting=Promise.withResolvers<void>(), peerReceived=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  let prefix="", aReceived=false, bReceived=false, listed=false;
  const addressFor=(name:string)=>{
    if(!bySocket)return name;
    const dir=join(f.dataDir,"claude","sessions");
    const row=readdirSync(dir).filter(x=>x.endsWith(".json")).map(x=>JSON.parse(readFileSync(join(dir,x),"utf8"))).find(x=>x.name===name);
    assert.ok(row?.messagingSocketPath,"existing native peer has its registered socket");
    return "uds:"+row.messagingSocketPath;
  };
  const send=(id:string,to:string,message:string)=>({type:"tool_use",id,name:"SendMessage",input:{to,message,summary:"Coordinate dependent evidence"}});
  const f=await fixture(t,body=>{
    const sys=JSON.stringify(body.system), history=JSON.stringify(body.messages);
    if(sys.includes("independent team member")){
      assert.match(sys,/use native ListAgents to discover existing members of this Team and SendMessage to collaborate with them directly/);
      assert.doesNotMatch(sys,/沿能力边界分派可独立交付和验收的 Goal/);
      assert.match(sys,/Share only a new fact, decision, request or correction that advances the work/);
      if(sys.includes("Your address is "+prefix+"source")){
        if(history.includes(request)){
          bReceived=true;peerReceived.resolve();
          if(!history.includes("toolu_source_final")) return {...send("toolu_source_final",addressFor(lead),resultB),wait:release.promise};
          if(!history.includes("toolu_peer_answer")) {
            const target=addressFor(prefix+"compare");
            if(bySocket){
              const incoming=body.messages.flatMap((m:any)=>typeof m.content==="string"?[m.content]:m.content.map((b:any)=>b.text??"")).find((value:string)=>value.includes(request)&&value.includes("from-name=\""+prefix+"compare\""));
              assert.ok(incoming?.includes('from="'+target+'"'),"peer reply uses the actual sender socket in the native envelope");
            }
            return send("toolu_peer_answer",target,answer);
          }
          return {type:"text",text:"Source outcome returned."};
        }
        assert.ok(history.includes("verify-source"));
        return {type:"text",text:"Source ready to coordinate."};
      }
      assert.ok(sys.includes("Your address is "+prefix+"compare"));
      if(history.includes(answer)){
        aReceived=true;
        if(!history.includes("toolu_compare_final")) return send("toolu_compare_final",addressFor(lead),resultA);
        return {type:"text",text:"Comparison outcome returned."};
      }
      if(!history.includes("toolu_member_discover"))
        return {type:"tool_use",id:"toolu_member_discover",name:"ListAgents",input:{}};
      if(!history.includes("toolu_peer_request")){
        listed=body.messages.flatMap((m:any)=>m.content).some((c:any)=>c.tool_use_id==="toolu_member_discover"&&JSON.stringify(c).includes(prefix+"source"));
        assert.ok(listed,"ListAgents discovers the existing native team member");
        return send("toolu_peer_request",addressFor(prefix+"source"),request);
      }
      memberWaiting.resolve();
      return {type:"text",text:"Waiting for the source member's reply."};
    }
    assert.match(sys,/确定跨成员共用的设计决策、接口约定及共同验收事实/);
    assert.match(sys,/沿能力边界分派可独立交付和验收的 Goal/);
    for(const phrase of ["简单或能直接查证的事项自己处理","自主实现、自验并返回证据","可独立推进的并行","有实际依赖时直接协作","不要按开发、测试、文档等阶段或操作步骤机械拆分","高度耦合时保留为一个 Goal","根据成果和依赖动态调整分工","整合验证整体结果"])
      assert.ok(sys.includes(phrase),phrase);
    assert.equal(sys.split("沿能力边界分派可独立交付和验收的 Goal").length,2);
    assert.doesNotMatch(sys,/Wait for each member's evidence before assigning it more work/);
    prefix=sys.match(/cc-member-[a-f0-9-]+-/)![0];
    if(history.includes(resultA)&&history.includes(resultB)) return {type:"text",text:"Verified combined team outcome"};
    if(!history.includes("toolu_assign_source")) return send("toolu_assign_source",prefix+"source","verify-source");
    if(!history.includes("toolu_assign_compare")) return send("toolu_assign_compare",prefix+"compare","verify-comparison; coordinate directly with source for its digest");
    leadWaiting.resolve();
    return {type:"text",text:"Waiting for the two verified member outcomes."};
  });
  const runner=openRoleRunner({...f,role:"work",teamLead:true,sessionName:lead});
  try {
    const running=runner.run({objective:"Verify source and comparison using independent team members",message:"Verify the fixture."});
    await Promise.all([leadWaiting.promise,memberWaiting.promise,peerReceived.promise]);
    // Both Lead and requesting member yielded while the second member is still working.
    const endedEarly=await Promise.race([running.then(()=>true),new Promise<boolean>(resolve=>setTimeout(()=>resolve(false),1500))]);
    assert.equal(endedEarly,false,"Lead must not finish before its member's peer dependency is resolved");
    release.resolve();
    const out=await running;
    assert.equal(out.text,"Verified combined team outcome");
    assert.equal(listed,true);
    assert.equal(aReceived,true);
    assert.equal(bReceived,true);
    const leadRequests=f.requests.filter(r=>!JSON.stringify(r.system).includes("independent team member"));
    assert.ok(leadRequests.some(r=>JSON.stringify(r.messages).includes(resultA)&&JSON.stringify(r.messages).includes(resultB)));
    assert.ok(!leadRequests.some(r=>JSON.stringify(r.messages).includes(request)||JSON.stringify(r.messages).includes(answer)),"peer conversation does not pass through Lead");
  } finally {release.resolve();await runner.close();}
});

test("native Team one-way facts wake an idle member repeatedly without requiring a reply", {timeout:45000}, async t=>{
  const {openRoleRunner}=await import("../src/role-runner.ts");
  const lead="cc-team-oneway-"+process.pid;
  const bDone="B completed its independent evidence check.";
  let phase=1, prefix="", factConsumed=0, receiverFinished=0;
  let observed=Promise.withResolvers<void>(), leadResult=Promise.withResolvers<void>();
  const send=(id:string,to:string,message:string)=>({type:"tool_use",id,name:"SendMessage",input:{to,message,summary:"Return useful evidence"}});
  const f=await fixture(t,body=>{
    const sys=JSON.stringify(body.system),history=JSON.stringify(body.messages);
    // Derive the phase from the actual delivered input, not the outer test loop.
    // A member can still finish its previous native turn after Lead has received its outcome.
    const inputPhase=Number([...history.matchAll(/(?:Check fixture phase |Check the schema phase |Verified schema fact )(\d+)/g)].at(-1)?.[1] ?? 1);
    const fact="Verified schema fact "+inputPhase+" uses a stable key.";
    const aDone="A completed schema check "+inputPhase+".";
    if(sys.includes("independent team member")){
      assert.match(sys,/A one-way fact does not require a reply/);
      if(sys.includes("Your address is "+prefix+"receiver")){
        if(history.includes(fact)){
          factConsumed++;
          observed.resolve();
          return {type:"text",text:"Fact noted; no response needed.",wait:leadResult.promise.then(()=>{receiverFinished++;})};
        }
        if(!history.includes("toolu_receiver_done")) return send("toolu_receiver_done",lead,bDone);
        return {type:"text",text:"My outcome is returned."};
      }
      if(!history.includes("toolu_oneway_fact_"+inputPhase)) return send("toolu_oneway_fact_"+inputPhase,prefix+"receiver",fact);
      if(!history.includes("toolu_sender_done_"+inputPhase)) return {...send("toolu_sender_done_"+inputPhase,lead,aDone),wait:observed.promise};
      return {type:"text",text:"My outcome is returned."};
    }
    prefix=sys.match(/cc-member-[a-f0-9-]+-/)![0];
    if(!history.includes("toolu_assign_receiver")) return send("toolu_assign_receiver",prefix+"receiver","Check the independent evidence.");
    if(!history.includes(bDone))return {type:"text",text:"Waiting for receiver outcome."};
    if(!history.includes("toolu_assign_sender_"+inputPhase)) return send("toolu_assign_sender_"+inputPhase,prefix+"sender","Check the schema phase "+inputPhase+"; share relevant findings with receiver.");
    if(!history.includes(aDone))return {type:"text",text:"Waiting for sender outcome."};
    return {type:"text",text:"Both independent outcomes verified "+inputPhase};
  });
  const runner=openRoleRunner({...f,role:"work",teamLead:true,sessionName:lead});
  try {
    for(phase=1;phase<=2;phase++){
      observed=Promise.withResolvers<void>();leadResult=Promise.withResolvers<void>();
      const result=await runner.run({objective:"Verify two independent items",message:"Check fixture phase "+phase},event=>{
        if(event.type==="result" && event.subtype==="success" && event.result==="Both independent outcomes verified "+phase) leadResult.resolve();
      });
      assert.equal(result.text,"Both independent outcomes verified "+phase);
      assert.equal(factConsumed,phase);
      assert.equal(receiverFinished,phase,"A completed Lead outcome must not close an already woken member before its native result");
    }
    const leadRequests=f.requests.filter(r=>!JSON.stringify(r.system).includes("independent team member"));
    assert.ok(!leadRequests.some(r=>JSON.stringify(r.messages).includes("Verified schema fact")));
  } finally {observed.resolve();leadResult.resolve();await runner.close();}
});

test("explicit Lead close does not wait for an unfinished Team assignment", {timeout:45000}, async t=>{
  const {openRoleRunner}=await import("../src/role-runner.ts");
  const {settlementSchema}=await import("../src/ledger/settlement.ts");
  const lead="cc-team-close-"+process.pid;
  const assigned=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
  t.after(()=>release.resolve());
  let lateSent=false;
  const f=await fixture(t,body=>{
    const sys=JSON.stringify(body.system),history=JSON.stringify(body.messages);
    if(sys.includes("independent team member")){
      assigned.resolve();
      if(!history.includes("toolu_late_peer")) return {type:"tool_use",id:"toolu_late_peer",name:"SendMessage",input:{to:lead,message:"Late evidence",summary:"Late result"},wait:release.promise.then(()=>{lateSent=true;})};
      return {type:"text",text:"Done"};
    }
    const prefix=sys.match(/cc-member-[a-f0-9-]+-/)![0];
    if(!history.includes("toolu_assign_late")) return {type:"tool_use",id:"toolu_assign_late",name:"SendMessage",input:{to:prefix+"late",message:"Return a later result",summary:"Assign independent task"}};
    return {type:"tool_use",id:"toolu_owner_close",name:"StructuredOutput",input:{decision:{kind:"close",reason:"Stop now; later evidence is not required."}},wait:assigned.promise};
  });
  const runner=openRoleRunner({...f,role:"lead",teamLead:true,sessionName:lead,outputFormat:{type:"json_schema",schema:settlementSchema}});
  let timeout:ReturnType<typeof setTimeout>|undefined;
  try{
    const result=await Promise.race([runner.run({objective:"Close the task without waiting",message:"Close immediately after assigning the independent check."}),new Promise<never>((_,reject)=>{timeout=setTimeout(()=>reject(new Error("Lead close waited for an unfinished member: "+JSON.stringify(f.requests.map(r=>({system:JSON.stringify(r.system).includes("independent team member")?"member":"lead",last:JSON.stringify(r.messages.at(-1)).slice(-320)}))))),25000);})]);
    assert.equal((result.output as {decision:{kind:string}}).decision.kind,"close");
    assert.equal(lateSent,false,"The Lead decision must return before the member sends its result");
  }finally{
    clearTimeout(timeout);
    release.resolve();
    await runner.close();
  }
});

test("a failed native Team peer send does not leave an assignment waiting", {timeout:45000}, async t=>{
  const {openRoleRunner}=await import("../src/role-runner.ts");
  const lead="cc-team-failed-peer-"+process.pid;
  let prefix="", failed=false;
  const f=await fixture(t,body=>{
    const sys=JSON.stringify(body.system),history=JSON.stringify(body.messages);
    if(sys.includes("independent team member")){
      if(!history.includes("toolu_unknown_peer"))return {type:"tool_use",id:"toolu_unknown_peer",name:"SendMessage",input:{to:prefix+"not-started",message:"Check a possible dependency.",summary:"Check unavailable peer"}};
      const toolResult=body.messages.flatMap((m:any)=>m.content).find((c:any)=>c.tool_use_id==="toolu_unknown_peer");
      assert.ok(toolResult);
      assert.equal(JSON.parse(toolResult.content[0].text).success,false);
      failed=true;
      return {type:"text",text:"No peer is reachable; no message returned."};
    }
    prefix=sys.match(/cc-member-[a-f0-9-]+-/)![0];
    if(!history.includes("toolu_assign_failed_peer"))return {type:"tool_use",id:"toolu_assign_failed_peer",name:"SendMessage",input:{to:prefix+"check",message:"Verify the available evidence.",summary:"Check fixture"}};
    return {type:"text",text:"No further assigned result"};
  });
  const runner=openRoleRunner({...f,role:"work",teamLead:true,sessionName:lead});
  const result=await runner.run({objective:"Verify available evidence",message:"Check fixture."}).finally(()=>runner.close());
  assert.equal(result.text,"No further assigned result");
  assert.equal(failed,true);
});

test("native Team member addresses select configured model profiles without changing Lead or peer messages", {timeout:60000},async t=>{
  const {openRoleRunner}=await import("../src/role-runner.ts");
  const lead="cc-model-team-lead-"+process.pid;
  const f=await fixture(t,body=>{
    const sys=JSON.stringify(body.system),history=JSON.stringify(body.messages);
    if(sys.includes("independent team member")){
      assert.doesNotMatch(sys,/Available Team model profiles:/);
      const fast=sys.includes("--fast");
      assert.equal(body.model,fast?"fixture-fast-team":"fixture-deep-team");
      assert.equal(body.output_config?.effort,fast?"low":"high");
      if(!history.includes("toolu_team_model_result"))return {type:"tool_use",id:"toolu_team_model_result",name:"SendMessage",input:{to:lead,message:fast?"fast result":"deep result",summary:"Verified goal completed"}};
      return {type:"text",text:"Done"};
    }
    assert.equal(body.model,"local-fixture-model");
    assert.match(sys,/Available Team model profiles:/);
    assert.match(sys,/fixture-fast-team/);assert.match(sys,/text and image implementation/);assert.match(sys,/100000/);
    assert.match(sys,/reasoningEffort.*(?:low|high)/);assert.match(sys,/reasoningEfforts\\":null/);
    const prefix=sys.match(/cc-member-[a-f0-9-]+-/)![0];
    if(!history.includes("toolu_team_model_fast"))return {type:"tool_use",id:"toolu_team_model_fast",name:"SendMessage",input:{to:prefix+"implementation--fast",message:"Implement bounded goal",summary:"Delegate implementation"}};
    if(!history.includes("toolu_team_model_deep"))return {type:"tool_use",id:"toolu_team_model_deep",name:"SendMessage",input:{to:prefix+"analysis--deep",message:"Verify distinct goal",summary:"Delegate verification"}};
    if(history.includes("fast result")&&history.includes("deep result"))return {type:"text",text:"Both profile-specific outcomes received"};
    return {type:"text",text:"Waiting for member results"};
  });
  const runner=openRoleRunner({...f,role:"work",model:"local-fixture-model",teamLead:true,sessionName:lead,teamModels:[
    {id:"fast",provider:"fixture",label:"Fast",description:"text and image implementation",input:["text","image"],contextWindow:100000,reasoningEfforts:["low"],model:"fixture-fast-team",effort:"low",env:f.env},
    {id:"deep",provider:"fixture",label:"Deep",description:"complex analysis",input:["text"],contextWindow:200000,reasoningEfforts:null,model:"fixture-deep-team",effort:"high",env:f.env}
  ]});
  try{
    const result=await runner.run({objective:"Delegate independent goals using appropriate profiles",message:"Execute both goals."});
    assert.equal(result.text,"Both profile-specific outcomes received");
    assert.ok(f.requests.some(r=>r.model==="fixture-fast-team"));
    assert.ok(f.requests.some(r=>r.model==="fixture-deep-team"));
    assert.ok(f.requests.some(r=>r.model==="local-fixture-model"));
  }finally{await runner.close()}
});
