import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { NativeUsageHistory, indexNativeUsage, readNativeUsage, validUsageDate, usageDate } from "../src/console/usage-history.ts";
import { ConsoleHistory, consoleHistoryLimit } from "../src/console/history.ts";
import { fixture } from "./sdk-fixture.ts";
import { startSession } from "../src/runtime.ts";

const usage = (input: number, output: number, cacheRead: number, cacheWrite: number) => ({
  input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite
});
const row = (id: string, timestamp: string, amounts: Record<string, number>, extras: object = {}, model = "fixture") =>
  JSON.stringify({ type: "assistant", timestamp, ...extras, message: { id, model, usage: amounts, content: [{type:"text",text:"not indexed"}] } }) + "\n";

test("global usage indexes original SDK responses across roles, forks and subagents independently of console trimming", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "cc-global-usage-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const project = join(dataDir, "claude", "projects", "fixture");
  const agentDir = join(project, "parent", "subagents");
  await mkdir(agentDir, { recursive: true });
  const main = join(project, "router.jsonl"), fork = join(project, "fork.jsonl"), child = join(agentDir, "agent-child.jsonl");
  const day1 = "2026-12-18", day2 = "2026-12-19", older = row("earlier", "2026-12-18T15:59:59Z", usage(1,2,3,4));
  const boundary = row("r1", "2026-12-18T16:00:00Z", usage(10,1,20,3));
  const partial = row("r2", "2026-12-19T01:09:00Z", usage(100,20,30,40));
  await writeFile(main, older + boundary + row("r1", "2026-12-18T16:00:01Z", { output_tokens: 7 }) +
    row("synthetic", "2026-12-19T02:00:00Z", usage(1000,1000,1000,1000), {}, "<synthetic>") + partial.slice(0,-1));
  await writeFile(fork, older + boundary);
  await writeFile(child, row("child", "2026-12-19T02:15:00Z", usage(2,4,6,8), {isSidechain:true}));
  const consoleHistory = new ConsoleHistory(join(dataDir, "console.sqlite"));
  consoleHistory.append([{ id: "ring-usage", kind: "model.output", label:"usage", at:"2026-12-18T16:00:00Z", usage:{source:"provider",inputTokens:10} },
    ...Array.from({length: consoleHistoryLimit+2}, (_,i) => ({id:"filler-"+i,kind:"tool.result",label:"new",at:"2026-12-19T03:00:00Z"} as const))]);
  assert.equal(consoleHistory.event("ring-usage"),undefined); consoleHistory.close();

  const history = new NativeUsageHistory(dataDir);
  const [before, yesterday] = await Promise.all([history.read(day2),history.read(day1)]);
  assert.equal(before.firstDate,day1);
  assert.equal(before.day.totalTokens,60);
  assert.equal(before.day.requests,2);
  assert.equal(before.week.totalTokens,70);
  assert.equal(before.lifetime.totalTokens,70);
  assert.equal(yesterday.day.totalTokens,10);
  assert.equal(yesterday.hourly[23]?.tokens,10);
  assert.equal(before.hourly[0]?.tokens,40);
  assert.equal(before.hourly[10]?.tokens,20);
  assert.equal(before.hourly[23]?.tokens,0);
  assert.equal(before.hourly.length,24); assert.equal(before.daily.length,7);
  assert.equal(before.daily.at(-1)?.at,day2); assert.equal(before.daily.at(-1)?.tokens,60);
  assert.equal(before.day.incompleteRequests,0);

  await appendFile(main,"\n"+row("r1","2026-12-18T16:00:02Z",{output_tokens:8}));
  await appendFile(child,row("unknown-cache","2026-12-19T03:00:00Z",{input_tokens:2,output_tokens:3,cache_read_input_tokens:0}));
  // Restart/index again: only new complete records and the final cumulative usage may change accounting.
  await indexNativeUsage(dataDir);
  const after = readNativeUsage(dataDir,day2);
  assert.equal(after.day.totalTokens,256); assert.equal(after.day.requests,4); assert.equal(after.day.incompleteRequests,1);
  assert.equal(after.lifetime.totalTokens,266);
  assert.equal(after.hourly.reduce((sum,v)=>sum+v.tokens,0),after.day.totalTokens);
  assert.equal(after.daily.reduce((sum,v)=>sum+v.tokens,0),after.week.totalTokens);
  await indexNativeUsage(dataDir);
  assert.deepEqual(readNativeUsage(dataDir,day2),after);
  const db=new DatabaseSync(join(dataDir,"token-usage.sqlite"),{readOnly:true});
  try {assert.equal(db.prepare("select count(*) n from native_usage_requests").get()?.n,5);assert.equal(db.prepare("select count(*) n from native_usage_files").get()?.n,3);assert.equal(db.prepare("select count(*) n from native_usage_files where typeof(device)=\u0027text\u0027 and typeof(inode)=\u0027text\u0027 and typeof(modified)=\u0027text\u0027").get()?.n,3);}
  finally {db.close();}
  // Removing an archived transcript must not decrease historical consumption.
  await rm(fork); await indexNativeUsage(dataDir); assert.deepEqual(readNativeUsage(dataDir,day2),after);
});

test("date selection uses Beijing calendar days, rejects invalid or future dates and exposes no fabricated history",async t=>{
  assert.equal(usageDate(Date.parse("2026-12-18T16:00:00Z")),"2026-12-19");
  assert.equal(validUsageDate("2026-12-19"),true); assert.equal(validUsageDate("2026-02-31"),false);
  assert.equal(validUsageDate("9999-01-01"),false); assert.equal(validUsageDate("2026-12-19T00:00:00Z"),false);
  const dataDir=await mkdtemp(join(tmpdir(),"cc-token-empty-"));t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const result=await new NativeUsageHistory(dataDir).read("2026-12-19");
  assert.equal(result.firstDate,null);assert.equal(result.day.totalTokens,0);assert.equal(result.lifetime.totalTokens,0);
  assert.equal(result.hourly.length,24);assert.equal(result.daily.length,7);assert.ok(result.hourly.every(v=>v.tokens===0));
});

test("global usage reads actual committed Agent SDK model usage",{timeout:60000},async t=>{
  const f=await fixture(t,()=>({type:"text",text:"Fixture reply",inputTokens:321}));
  for await(const event of startSession({...f,role:"work",input:"A native usage check",maxTurns:2})) {
    if(event.type==="result") break;
  }
  const stats=await new NativeUsageHistory(f.dataDir).read();
  assert.ok(stats.day.requests>0);assert.equal(stats.day.inputTokens,321);
  assert.equal(stats.day.totalTokens,stats.day.inputTokens+stats.day.outputTokens+stats.day.cacheReadTokens+stats.day.cacheWriteTokens);
});