import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskLedger } from "../src/ledger/index.ts";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { OperationEvidence, operationCheckpoint } from "../src/operation-evidence.ts";

test("evidence uses current native results, distinguishes tool error from missing result, and retains no arguments", () => {
  const evidence=new OperationEvidence();
  const push=(event:object)=>evidence.observe(event as SDKMessage);
  push({type:"assistant",message:{content:[
    {type:"tool_use",id:"a",name:"Bash",input:{command:"secret command"}},
    {type:"tool_use",id:"b",name:"Read",input:{}},{type:"tool_use",id:"c",name:"Read",input:{}}
  ]}});
  push({type:"user",isReplay:true,message:{content:[{type:"tool_result",tool_use_id:"c",is_error:false}]}});
  push({type:"user",message:{content:[{type:"tool_result",tool_use_id:"a",is_error:false,content:"secret output"},{type:"tool_result",tool_use_id:"b",is_error:true}]}});
  assert.deepEqual(evidence.snapshot(),[{id:"a",tool:"Bash",outcome:"tool-returned"},{id:"b",tool:"Read",outcome:"tool-error"},{id:"c",tool:"Read",outcome:"no-result"}]);
});

test("an operation can hand off an issued challenge without claiming the requested result", () => {
  const receipts = [{id:"provider",tool:"Bash",outcome:"tool-returned" as const},
    {id:"failed",tool:"Bash",outcome:"tool-error" as const}];
  const started=operationCheckpoint({stage:"started",nextOwner:"requester",nextStep:"Confirm in the official portal",receiptId:"provider"},receipts);
  assert.equal(started?.nextOwner,"requester");
  assert.equal(started?.stage,"started");
  assert.equal(operationCheckpoint({stage:"verified",nextOwner:"none",nextStep:"Done",receiptId:"failed"},receipts),undefined);
  assert.equal(operationCheckpoint({stage:"verified",nextOwner:"none",nextStep:"Done",receiptId:"not-observed"},receipts),undefined);
  assert.equal(operationCheckpoint({stage:"verified",nextOwner:"none",nextStep:"Result read back",receiptId:"provider"},receipts)?.stage,"verified");
});

test("after restart a task retains operation evidence and the independent verdict without requiring a checkpoint for delivery", async t => {
  const dir=await mkdtemp(join(tmpdir(),"cc-operation-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,"tasks.sqlite");
  const ledger=new TaskLedger(path);
  const source={channel:"fixture",conversationId:"room",messageId:"request"};
  ledger.createTask({id:"external",title:"Connect external service",source});
  ledger.record("external",{kind:"operation-goal",goal:"verified"});
  ledger.record("external",{kind:"start"});
  ledger.record("external",{kind:"work-complete",id:"work",sessionId:"lead",result:"Waiting for requester",
    operation:{stage:"started",nextOwner:"requester",nextStep:"Confirm on provider screen",receiptId:"call"},
    toolReceipts:[{id:"call",tool:"Bash",outcome:"tool-returned"}]});
  ledger.record("external",{kind:"review",sessionId:"review",accepted:true,finalApproved:true,requesterReply:"All done"});
  ledger.close();
  const restored=new TaskLedger(path);
  try {
    assert.equal(restored.task("external")?.operationGoal,"verified");
    assert.equal(restored.task("external")?.work?.operation?.nextOwner,"requester");
    assert.equal(restored.task("external")?.review?.finalApproved,true);
    assert.throws(()=>restored.record("external",{kind:"delivered",receiptId:"unknown"}),/No confirmed reply receipt/);
    restored.recordReceipt({id:"work:delivery",taskId:"external",source,outcome:"sent",messageId:"final",final:true,workEventId:"work"},true);
    restored.record("external",{kind:"delivered",receiptId:"work:delivery"});
    assert.equal(restored.task("external")?.phase,"delivered");
  } finally {restored.close();}
});

test("authorization requires exact URL and user code in the same observed receipt", () => {
  const e=new OperationEvidence();
  const push=(event:object)=>e.observe(event as SDKMessage);
  const url="https://example.test/verify/?client=cli#confirm", verificationCode="FIXTURE-USER-CODE";
  const raw={stage:"started",nextOwner:"requester",nextStep:"Confirm",receiptId:"official",
    authorization:{verificationUrl:url,userCode:verificationCode,expiresAt:"2027-04-05T09:10:00+08:00"}};
  push({type:"assistant",message:{content:[{type:"tool_use",id:"official",name:"Bash"}]}});
  push({type:"user",message:{content:[{type:"tool_result",tool_use_id:"official",content:`Visit ${url} and confirm ${verificationCode}. DO_NOT_PERSIST`}]}});
  const evidence=e.snapshot(raw);
  assert.ok(!JSON.stringify(evidence).includes("DO_NOT_PERSIST"));
  const checkpoint=operationCheckpoint(raw,evidence);
  assert.equal(checkpoint?.authorization?.verificationUrl,url);
  assert.equal(checkpoint?.authorization?.userCode,verificationCode);
  assert.equal(checkpoint?.nextOwner,"requester");
  const misformatted = {...raw,receiptId:"model-selected-wrong-call",authorization:{...raw.authorization,presentation:"private"}};
  const recovered = operationCheckpoint(misformatted,e.snapshot(misformatted));
  assert.equal(recovered?.receiptId,"official");
  assert.equal(recovered?.authorization?.presentation,"originating-client");
  const changed={...raw,authorization:{...raw.authorization,verificationUrl:"https://example.test/verify/"}};
  assert.equal(operationCheckpoint(changed,e.snapshot(changed)),undefined);
  assert.equal(operationCheckpoint({...raw,authorization:{...raw.authorization,userCode:"invented"}},evidence),undefined);
});
