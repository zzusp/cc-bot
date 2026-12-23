import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { buildSessionOptions } from "../src/runtime.ts";

const dataDir = resolve("fixture-data");
const workspace = resolve("fixture-task");
const clue = /^CC Bot runtime data index \(read on demand\): (.+)\.$/mu;
const base = { dataDir, workspace, env: {} };
function prompt(role: "router" | "work" | "control" | "review", opts = {}) {
  const result = buildSessionOptions({ ...base, role, ...opts }).systemPrompt;
  assert.ok(result && typeof result !== "string");
  return result.append ?? "";
}

test("fresh, resident and resumed work sessions get a single readable runtime index clue", () => {
  for (const role of ["router", "work", "control", "review"] as const) {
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

test("mechanical send, no-read progress and memory-only modes do not gain a new capability", () => {
  for (const options of [{relayOnly:true}, {threadSend:true}, {readOnlyProgress:true}, {reviewScope:"memory"}]) {
    assert.doesNotMatch(prompt("work", options), clue);
  }
  assert.match(prompt("work", {readOnlyProgress:true, nativeReplyPeer:true, readTaskEvidence:true}), clue);
});

test("a task continuation decision can read evidence without gaining execution tools", () => {
  for (const nativeReplyPeer of [true,false]) {
    const options = buildSessionOptions({ ...base, role:"work", readOnlyProgress:true, readTaskEvidence:true, nativeReplyPeer, resume:"lead" });
    for(const name of ["Read","Glob","Grep"]) assert.ok(Array.isArray(options.tools) && options.tools.includes(name));
    for(const name of ["Bash","Write","Edit","Workflow"]) assert.ok(Array.isArray(options.tools) && !options.tools.includes(name));
    assert.match(prompt("work", {readOnlyProgress:true,readTaskEvidence:true}), /choose work so the original Lead continues/);
  }
  const execution = buildSessionOptions({ ...base, role:"work", resume:"lead" });
  assert.ok(Array.isArray(execution.tools) && execution.tools.includes("Bash"));
  assert.match(prompt("work"), /Capability is not authorization/);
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
