import test from "node:test";
import assert from "node:assert/strict";
import { runRole } from "../src/role-runner.ts";
import { windowCategories } from "../src/console/context-window.ts";
import type { SDKControlGetContextUsageResponse } from "@anthropic-ai/claude-agent-sdk";
import { fixture } from "./sdk-fixture.ts";

test("completed task Lead reports real SDK context categories before its session closes", {timeout:20000}, async t=>{
  const f=await fixture(t,()=>({type:"text",text:"Verified the fixture."}));
  let sampled: Promise<SDKControlGetContextUsageResponse> | undefined;
  let resultRecorded=false;
  const result=await runRole({...f,role:"work"},{message:"Check the report.",objective:"Verify the fixture."},(event,readContext)=>{
    if(event.type==="result" && event.subtype==="success" && readContext) sampled=readContext();
  },undefined,()=>{resultRecorded=true;});
  assert.match(result.text,/Verified the fixture/);
  assert.equal(resultRecorded,true);
  assert.ok(sampled,"settled Lead rounds must expose the SDK context reader");
  const usage=await sampled;
  const categories=windowCategories(usage);
  assert.ok(usage.totalTokens>0);
  assert.ok(categories.some(item=>item.key==="messages"||item.key==="system"),JSON.stringify(categories));
  assert.ok(categories.reduce((sum,item)=>sum+item.tokens,0)<=usage.totalTokens);
});
