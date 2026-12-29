import assert from "node:assert/strict";
import test from "node:test";
import { tmpdir } from "node:os";
import { buildSessionOptions, startSession } from "../src/runtime.ts";
import { fixture } from "./sdk-fixture.ts";

const tasks = ["TaskCreate", "TaskGet", "TaskUpdate", "TaskList"];

test("substantive Thread sessions opt into the SDK's native task tracking tools", () => {
  const common = { workspace: tmpdir(), dataDir: tmpdir(), env: {} };
  for (const role of ["work", "review", "goal-review", "control"] as const) {
    const options = buildSessionOptions({...common,role});
    for (const tool of tasks) {
      assert.ok(options.tools?.includes(tool));
      assert.ok(options.allowedTools?.includes(tool));
    }
  }
  for (const role of ["router", "contact", "watch"] as const) {
    const options = buildSessionOptions({ ...common, role });
    for (const tool of tasks) assert.ok(!options.tools?.includes(tool));
  }
});

test("native Lead TODO survives SDK resume and can be completed", {timeout: 60000}, async t => {
  const subject = "Return the result to the original requester";
  let taskId: string | undefined;
  const f = await fixture(t, (body, n) => {
    const current = JSON.stringify(body.messages.at(-1));
    if (n === 1) {
      for (const tool of tasks) assert.ok(body.tools.some((entry: {name: string}) => entry.name === tool), tool);
      return {type:"tool_use",id:"toolu_todo_create",name:"TaskCreate",input:{subject,description:"Wait for the other member, then report the verified result."}};
    }
    if (n === 2) {
      assert.match(current, /created/i);
      assert.match(current, /Return the result to the original requester/);
      const match = current.match(/Task #(\d+) created/i);
      assert.ok(match, current);
      taskId = match[1];
      return {type:"text",text:"Waiting for the other member."};
    }
    if (n === 3)
      return {type:"tool_use",id:"toolu_todo_list",name:"TaskList",input:{}};
    if (n === 4) {
      assert.match(current, /Return the result to the original requester/);
      assert.ok(taskId);
      return {type:"tool_use",id:"toolu_todo_get",name:"TaskGet",input:{taskId}};
    }
    if (n === 5) {
      assert.match(current, /Wait for the other member/);
      return {type:"tool_use",id:"toolu_todo_update",name:"TaskUpdate",input:{taskId,status:"completed"}};
    }
    if (n === 6) return {type:"tool_use",id:"toolu_todo_completed",name:"TaskGet",input:{taskId}};
    assert.equal(n,7);
    assert.match(current, /completed/);
    return {type:"text",text:"Completed the remaining TODO."};
  });
  let sessionId: string | undefined;
  for await (const event of startSession({...f,role:"work",input:"Track the outstanding collaborative action",maxTurns:5})) {
    if (event.type === "system" && event.subtype === "init") sessionId = event.session_id;
    if (event.type === "result") assert.equal(event.subtype, "success");
  }
  assert.ok(sessionId);
  let result: string | undefined;
  for await (const event of startSession({...f,role:"work",resume:sessionId,input:"The other member has replied; resolve the remaining TODO",maxTurns:8})) {
    if (event.type === "system" && event.subtype === "init") assert.equal(event.session_id, sessionId);
    if (event.type === "result" && event.subtype === "success") result = event.result;
  }
  assert.equal(result,"Completed the remaining TODO.");
});