import assert from "node:assert/strict";
import {mkdtemp, mkdir, readFile, writeFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as wait} from "node:timers/promises";
import {startService} from "../../../../src/service.ts";
import {runRole} from "../../../../src/role-runner.ts";
import {TaskLedger} from "../../../../src/ledger/index.ts";
import {DatabaseSync} from "node:sqlite";

const dataDir=await mkdtemp(join(tmpdir(),"cc-resume-learning-"));
const workspace=join(dataDir,"workspace");
const model=process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
const path=join(dataDir,"tasks.sqlite");
let app: Awaited<ReturnType<typeof startService>> | undefined;
try {
  await mkdir(workspace);
  await writeFile(join(workspace,"guide.txt"),"青杉站《放行制度》第八条规定，长期以质检回执中的 release_at 时间为放行依据。列表绿色图标只表示扫描完成。本次订单 X8503 图标绿色、release_at 为空。");
  const lead=await runRole({role:"work",workspace,dataDir,model,maxTurns:6},
    {objective:"只读本地样单，用 Read 查询，不做外部操作。",message:"根据 guide.txt 判断这笔订单能否放行，只回答结论，不解释原因。"});
  const ledger=new TaskLedger(path);
  ledger.enableLearning();
  ledger.createTask({id:"audit",title:"青杉站放行复核",source:{channel:"demo",messageId:"q",conversationId:"r"}});
  ledger.record("audit",{kind:"start"});
  ledger.record("audit",{kind:"work-complete",sessionId:lead.sessionId,result:lead.text,transcriptEntryId:lead.transcriptEntryId});
  ledger.record("audit",{kind:"close",reason:"样单复核结束"});
  ledger.close();
  await rm(join(workspace,"guide.txt"));
  const db=new DatabaseSync(path);
  db.exec("UPDATE learning SET state='reviewing'");
  db.close();
  app=await startService({dataDir,workspace,model,adapters:[]});
  const learning=app.ledger.learning!;
  const deadline=Date.now()+150000;
  while(Date.now()<deadline && !learning.snapshot().failed && learning.snapshot().completed!==2)await wait(500);
  const report=learning.snapshot();
  console.log("closed-task",lead.text.slice(0,60),report.completed,report.changed,report.failed,report.recent[0].error);
  assert.equal(report.completed,2);
  assert.equal(report.changed,1);
  const output=await readFile(join(app.knowledge.memoryDir,report.recent[0].result.writes[0].entry),"utf8");
  console.log(output);
  assert(!lead.text.includes("release_at")&&output.includes("release_at")&&!output.includes("X8503"));
  assert.equal(app.ledger.events("audit").filter(e=>e.kind==="work-complete").length,1);
  assert.equal(app.ledger.task("audit")?.phase,"closed");
  console.log("PASS recovered from native evidence");
} finally {
  await app?.close();
  await rm(dataDir,{recursive:true,force:true,maxRetries:5,retryDelay:500});
}
