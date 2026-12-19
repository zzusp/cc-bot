import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskLedger } from "../src/ledger/index.ts";
import { createWorkLog } from "../src/console/work-log.ts";
import { openKnowledge, revisionOf } from "../src/knowledge/index.ts";
import { applyDecision, reviewMemory } from "../src/knowledge/review.ts";
import { DatabaseSync } from "node:sqlite";

const date = "2026-12-18";
const before = new Date("2026-12-18T15:58:59Z");
const cutoff = new Date("2026-12-18T15:59:00Z");
const afterRestart = new Date("2026-12-18T16:01:00Z");
const target = "categories/deployments/entries/bluebird-receipt.md";
const options = (dir: string) => ({ role: "review" as const, workspace: dir, dataDir: dir });
const run = (references: string[]) => async () => ({
  sessionId: "test-daily", text: "", durationMs: 1,
  usage: {inputTokens: 4, outputTokens: 4},
  output: {outcome:"changes", use:"applied", changes:[{
    action:"create", entry:target, evidenceRefs:references, reason:"Both independent tasks exposed the same verification gap.",
    content:{
      lookup:"Bluebird deployment receipt verification for release acceptance.",
      summary:"Confirm the Bluebird receipt before treating a deployment as ready.",
      why:"A queued job in both release checks was not proof of readiness.",
      how:"Open the original Bluebird receipt and check its terminal status.",
      clues:"Bluebird release Alpha and Bluebird release Beta, acceptance records on 2026-12-18.",
    },
  }]},
});
function seed(ledger: TaskLedger, id: string, at: string, result: string) {
  ledger.createTask({id, title:"Bluebird release "+id, source:{channel:"fixture",conversationId:id,messageId:"assignment"}});
  ledger.record(id,{kind:"start",at});
  const workEventId=id+"-work";
  ledger.record(id,{id:workEventId,kind:"work-complete",sessionId:id,at,result});
  ledger.record(id,{kind:"review",sessionId:id,accepted:true,workEventId,reason:"Readback supported",at});
}

test("daily review uses the work-log cutoff, resumes once, and exposes a cross-task lesson to later work", async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-daily-"));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:5}));
  const path=join(dir,"tasks.sqlite");
  let ledger=new TaskLedger(path);
  seed(ledger,"Alpha","2026-12-17T16:00:00.000Z","Bluebird Alpha queued but the original receipt later confirmed success.");
  seed(ledger,"Beta","2026-12-18T15:50:00.000Z","Bluebird Beta needed the same terminal receipt readback.");
  seed(ledger,"Previous","2026-12-17T15:59:59.000Z","Outside the Beijing work date.");
  seed(ledger,"Next","2026-12-18T16:00:00.000Z","Outside the Beijing work date.");
  seed(ledger,"Sensitive","2026-12-18T07:00:00.000Z","password=example-private-value");
  let learning=ledger.enableLearning();
  const k=await openKnowledge(dir);
  let log=await createWorkLog(dir,ledger,(d,z)=>learning.enqueueDaily(d,z));
  await log.tick(before); // previous day has just one reviewed task; it should not run the model
  await learning.tick(k,()=>options(dir),async()=>{throw Error("single task cannot run daily synthesis");});
  assert.equal(learning.snapshot().recent[0].state,"insufficient-evidence");
  await log.tick(cutoff);
  const diary=await readFile(join(dir,"work-log",date+".md"),"utf8");
  assert.match(diary,/Bluebird release Alpha/);
  assert.doesNotMatch(diary,/Bluebird release Next/);
  await log.close();
  // Simulate termination during the review before any memory file is written.
  const db=new DatabaseSync(path);
  db.prepare("UPDATE learning SET state='reviewing' WHERE marker=?").run("daily-review:"+date);
  db.close();
  ledger.close();
  ledger=new TaskLedger(path);
  try {
    learning=ledger.enableLearning();
    learning.recover();
    log=await createWorkLog(dir,ledger,(d,z)=>learning.enqueueDaily(d,z));
    await log.tick(afterRestart);
    let calls=0;
    await learning.tick(k,()=>options(dir),async (knowledge,role,evidence,_runner,daily)=>{
      calls++;
      assert.equal(daily,true);
      assert.deepEqual(new Set(evidence.map(x=>x.id)),new Set(["Alpha","Beta"]));
      assert.ok(evidence.every(x=>!x.text.includes("password")));
      await assert.rejects(reviewMemory(knowledge,role,evidence,run(["E1","E1"]),true),/invalid-lesson/);
      assert.doesNotMatch(await knowledge.readMemoryIndex(),/deployments/);
      return reviewMemory(knowledge,role,evidence,run(["E1","E2"]),true);
    });
    await log.tick(new Date("2026-12-18T16:02:00Z"));
    assert.equal(learning.tick(k,()=>options(dir)),undefined);
    assert.equal(calls,1);
    const daily=learning.snapshot().recent.find(r=>r.task==="day:"+date)!;
    assert.equal(daily.state,"changes");
    assert.equal(daily.result?.use,"unknown");
    assert.equal(daily.result?.writes[0].status,"created");
    assert.equal(ledger.tasks().length,5,"do not create or change business tasks");
    const fresh=await openKnowledge(dir);
    const hints = (await fresh.findMemoryHints("Is the Bluebird deployment ready for release acceptance?")).map(x=>JSON.parse(x) as {path: string});
    assert.ok(hints.some(x=>x.path.replaceAll("\\","/").endsWith(target)),JSON.stringify(hints));
    assert.match(await readFile(join(fresh.memoryDir,target),"utf8"),/terminal status/);
    await log.close();
  } finally { ledger.close(); }
});


test("daily review retires only a fully read obsolete entry backed by a verified Bot change", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-freshness-"));
  t.after(() => rm(dir, {recursive:true, force:true, maxRetries:5}));
  const k = await openKnowledge(dir);
  const body = "> Obsolete Bluebird tool lookup.\n\nSummary: Old tool.\n\n**Why:** Historical.\n\n**How to apply:** Use the old tool.\n\n**Clues:** Bluebird release instructions.\n";
  const seedEntry = async (entry: string) => k.stageRouterMemory([{entry,text:body}]);
  const keep = "categories/deployments/entries/keep.md";
  await seedEntry(target);
  await seedEntry(keep);
  const proof = [{id:"E1",kind:"daily-bot-change",text:"CC Bot deployed a replacement verified from commit abcdef1."}];
  const retire = {outcome:"changes",use:"unknown",changes:[{action:"retire",entry:target,evidenceRefs:["E1"],reason:"Obsolete mechanism verified",content:""}]} as const;
  const decision = {...retire,changes:retire.changes.map(c=>({...c,evidenceRefs:[...c.evidenceRefs]}))};
  const baseline = new Map([[target,revisionOf(body)]]);
  await assert.rejects(applyDecision(k,decision,proof,baseline), /invalid-lesson/);
  await assert.rejects(applyDecision(k,decision,[{...proof[0],kind:"daily-task"}],baseline,true), /invalid-lesson/);
  await assert.rejects(applyDecision(k,decision,proof,new Map(),true), /unverified-target/);
  await assert.rejects(applyDecision(k,decision,proof,new Map([[target,revisionOf("prior")]]),true), /conflict/);
  await access(join(k.memoryDir,target));
  const result = await applyDecision(k,decision,proof,baseline,true);
  assert.equal(result[0].status,"removed");
  await assert.rejects(access(join(k.memoryDir,target)), {code:"ENOENT"});
  await access(join(k.memoryDir,keep));
  assert.doesNotMatch(await readFile(join(k.memoryEntriesDir,"category-deployments-index.md"),"utf8"), /bluebird-receipt\.md/);
});

test("one source-backed Bot change reaches the same daily review without creating a new task", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-one-bot-change-"));
  t.after(() => rm(dir, {recursive:true, force:true, maxRetries:5}));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  try {
    seed(ledger, "cc-bot", "2026-12-18T15:50:00.000Z", "CC Bot deployed and verified a new reply mechanism at commit abcdef1.");
    const learning = ledger.enableLearning();
    learning.enqueueDaily(date,"Asia/Shanghai");
    const k = await openKnowledge(dir);
    let calls = 0;
    await learning.tick(k,()=>options(dir),async (_k,_o,evidence,_runner,daily)=>{
      calls++;
      assert.equal(daily,true);
      assert.equal(evidence.length,1);
      assert.equal(evidence[0].kind,"daily-bot-change");
      return {outcome:"unchanged",use:"unknown",writes:[],reads:0,tokens:0};
    });
    assert.equal(calls,1);
    assert.equal(ledger.tasks().length,1);
  } finally {ledger.close();}
});

test("an approved but undeployed Bot PR cannot drive daily freshness on its own", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-pending-bot-change-"));
  t.after(() => rm(dir, {recursive:true, force:true, maxRetries:5}));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  try {
    seed(ledger,"cc-bot","2026-12-18T15:50:00.000Z","CC Bot 提示词更新已提交 PR，尚未部署，UAT 沿用现行版。");
    const learning = ledger.enableLearning();
    learning.enqueueDaily(date,"Asia/Shanghai");
    const k = await openKnowledge(dir);
    let calls = 0;
    await learning.tick(k,()=>options(dir),async () => {
      calls++;
      return {outcome:"unchanged",use:"unknown",writes:[],reads:0,tokens:0};
    });
    assert.equal(calls,0);
    assert.equal(learning.snapshot().recent[0].state,"insufficient-evidence");
  } finally {ledger.close();}
});
