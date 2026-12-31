import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { buildSessionOptions } from "../src/runtime.ts";

const dataDir = resolve("fixture-data");
const workspace = resolve("fixture-task");
const clue = /^CC Bot runtime data index \(read on demand\): (.+)\.$/mu;
const base = { dataDir, workspace, env: {} };
function prompt(role: "router" | "lead" | "work" | "control" | "review", opts = {}) {
  const result = buildSessionOptions({ ...base, role, ...opts }).systemPrompt;
  assert.ok(result && typeof result !== "string");
  return result.append ?? "";
}

test("fresh, resident and resumed work sessions get a single readable runtime index clue", () => {
  for (const role of ["router", "lead", "work", "control", "review"] as const) {
    for (const resume of [undefined, "existing-sdk-session"]) {
      const text = prompt(role, { resume });
      const match = text.match(clue);
      assert.ok(match, role);
      assert.equal(text.split("CC Bot runtime data index").length, 2);
      const index = readFileSync(JSON.parse(match[1]!), "utf8");
      for (const location of ["channels.sqlite", "tasks.sqlite", "console.sqlite", "<SDK session ID>.jsonl", "work-log/"]) {
        assert.ok(index.includes(location), location);
        assert.ok(!text.includes(location), location);
      }
    }
  }
});

test("read-capable SDK children get the same clue without changing their tools", () => {
  const agents = {
    reviewer: { description: "review", prompt: "Inspect the assigned work.", tools: ["Read"] },
    facts: { description: "facts", prompt: "Use supplied facts only.", tools: [] }
  };
  const options = buildSessionOptions({ ...base, role: "review", agents });
  assert.match(options.agents!.reviewer!.prompt, clue);
  assert.deepEqual(options.agents!.reviewer!.tools, ["Read"]);
  assert.deepEqual(options.agents!.facts, agents.facts);
  assert.equal(agents.reviewer.prompt, "Inspect the assigned work.");
});

test("only substantive Lead turns get the runtime index; mechanical and memory-only turns do not", () => {
  for (const options of [{relayOnly:true}, {threadSend:true}, {reviewScope:"memory"}]) {
    assert.doesNotMatch(prompt("lead", options), clue);
  }
  assert.match(prompt("lead", {readOnlyProgress:true}), clue);
  assert.match(prompt("lead", {readOnlyProgress:true, nativeReplyPeer:true, readTaskEvidence:true}), clue);
});

test("all substantive Lead turns keep the same tools, capabilities and resources", () => {
  const resources = { additionalDirectories:[dataDir], plugins:[{type:"local" as const,path:workspace}], skills:["example"] };
  const defaults = {...base, role:"lead" as const, resources, env:{GH_TOKEN:"fixture-not-a-real-token"}, resume:"lead"};
  const execution = buildSessionOptions(defaults);
  for (const mode of [
    {readOnlyProgress:true},
    {readOnlyProgress:true,readTaskEvidence:true},
    {readOnlyProgress:true,readTaskEvidence:true,nativeReplyPeer:true},
    {readOnlyProgress:true,liveVerification:true},
    {readOnlyProgress:true,liveVerification:true,nativeReplyPeer:true}
  ]) {
    const options = buildSessionOptions({...defaults,...mode});
    assert.deepEqual(options.tools,execution.tools);
    assert.deepEqual(options.allowedTools,execution.allowedTools);
    assert.deepEqual(options.additionalDirectories,resources.additionalDirectories);
    assert.deepEqual(options.plugins,resources.plugins);
    assert.deepEqual(options.skills,resources.skills);
    const text=JSON.stringify(options.systemPrompt);
    assert.match(text,/authenticated GitHub credential is available/);
    assert.match(text,/Capability is not authorization/);
    assert.match(text,/For authorized business schedules/);
    assert.ok(!text.includes("fixture-not-a-real-token"));
    if(mode.liveVerification) assert.match(text,/Never run a mutating command, start login or repeat the original action/);
    else assert.match(text,/Do not execute business actions/);
  }
  for (const name of ["Read","Glob","Grep","Skill","Bash","Write","Edit","Agent","Workflow","ListAgents","SendMessage","TaskCreate","TaskList","TaskGet","TaskUpdate","TaskStop"]) {
    assert.ok(execution.tools?.includes(name),name);
    assert.ok(execution.allowedTools?.includes(name),name);
  }
  assert.match(prompt("lead", {readOnlyProgress:true,readTaskEvidence:true}), /continue as Lead in the same task round/);
  for (const mode of [{relayOnly:true},{threadSend:true}]) {
    const relay=buildSessionOptions({...defaults,...mode});
    assert.deepEqual(relay.tools,["SendMessage"]);
    assert.deepEqual(relay.allowedTools,["SendMessage"]);
    assert.equal(relay.additionalDirectories,undefined);
  }
});


test("Thread roles share their tools but keep their own responsibilities",()=>{
  const work=buildSessionOptions({...base,role:"work"});
  for(const role of ["control","review","goal-review"] as const) {
    const options=buildSessionOptions({...base,role});
    assert.deepEqual(options.tools,work.tools);
    assert.deepEqual(options.allowedTools,work.allowedTools);
  }
  const outward=buildSessionOptions({...base,role:"review",reviewScope:"outward"});
  assert.deepEqual(outward.tools,work.tools);
  assert.deepEqual(outward.allowedTools,work.allowedTools);
  assert.match(JSON.stringify(outward.systemPrompt),/authorization operation reviewer/);
  const memory=buildSessionOptions({...base,role:"review",reviewScope:"memory"});
  assert.deepEqual(memory.tools,["Read","Grep","Glob"]);
  assert.deepEqual(memory.allowedTools,["Read","Grep","Glob"]);
  assert.match(JSON.stringify(memory.systemPrompt),/Independently extract durable knowledge/);
});



test("factual disagreement guidance reaches decision-making roles without changing tools", () => {
  const modes = [
    ["router", {}], ["work", {}], ["control", {}], ["review", {}],
    ["work", {thinkingPeer:true}], ["work", {readOnlyProgress:true,readTaskEvidence:true}],
    ["work", {liveVerification:true,readOnlyProgress:true}], ["review", {replyReview:true}], ["review", {reviewScope:"memory"}]
  ] as const;
  for (const [role, opts] of modes) {
    const text = prompt(role, {resume:"existing-sdk-session", ...opts, guidance:"Operator Bot setting:\nResponsible for fixture product support."});
    assert.ok(text.includes("Operator Bot setting (including user-defined responsibilities and boundaries)"));
    assert.match(text, /current request and authorization, relevant memory and factual evidence together/);
    assert.match(text, /Responsible for fixture product support/);
    assert.match(text, /Neither the newest message nor an existing memory is automatically true/);
    assert.match(text, /original records or direct observations/);
    assert.match(text, /preserve the existing memory, distinguish reported claims from verified findings/);
    assert.match(text, /explicit preference, instruction or decision is evidence of what they want or have decided, not proof of a claimed external result/);
  }
  for (const opts of [{relayOnly:true}, {threadSend:true}]) {
    assert.doesNotMatch(prompt("work",opts), /Neither the newest message nor an existing memory is automatically true/);
  }
});

test("Lead final lifecycle guidance distinguishes completion from withdrawal", () => {
  for (const resume of [undefined, "existing-sdk-session"]) {
    const text = prompt("lead", { resume });
    assert.match(text, /choose complete when the goal is fulfilled and any required outward result is confirmed/);
    assert.match(text, /choose close when ending without claiming completion/);
    assert.doesNotMatch(text, /For a final lifecycle decision, use close rather than/);
  }
});
