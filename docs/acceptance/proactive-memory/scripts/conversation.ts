import {startService} from "../../../../src/service.ts";
import {mkdtemp, rm, readFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as wait} from "node:timers/promises";
import assert from "node:assert/strict";

const dataDir = await mkdtemp(join(tmpdir(), "cc-direct-learning-"));
const sent:string[]=[];
const app=await startService({dataDir,workspace:join(dataDir,"work"),model:process.env.ANTHROPIC_DEFAULT_SONNET_MODEL,
  adapters:[{id:"fixture",async send(intent){
    sent.push(intent.text);
    return {id:intent.id,state:"sent",messageId:"reply-"+sent.length,channel:intent.channel,conversationId:intent.conversationId};
  }}]});
try{
  app.channels.receive({channel:"fixture",conversationId:"local",senderId:"operator",messageId:"c1",kind:"message",
    text:"纠正一下，以后白松园区的巡检周报统一按照厂区编号排序，不要按报送时间排。报送时间受网络延迟影响。今天不用生成周报，简单确认就行。",
    revision:"1",occurredAt:Date.now()});
  const until=Date.now()+120000;
  while(Date.now()<until && !sent.length)await wait(500);
  const report=app.ledger.learning!.snapshot();
  console.log("direct",sent.length,report.changed,report.failed,report.recent.map(x=>x.state));
  assert.equal(report.changed,1);
  const item=report.recent.find(x=>x.state==="changes")!;
  const body=await readFile(join(app.knowledge.memoryDir,item.result.writes[0].entry),"utf8");
  console.log(body);
  assert(body.includes("厂区编号")&&body.includes("白松")&&body.includes("延迟")&&!body.includes("今天不用"));
  assert.equal(sent.length,1);
  assert.equal(app.ledger.tasks().length,0);
  console.log("PASS direct correction");
}finally{
  await app.close();
  await rm(dataDir,{recursive:true,force:true,maxRetries:5,retryDelay:500});
}
