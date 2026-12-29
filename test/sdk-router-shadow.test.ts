import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./sdk-fixture.ts";
import { openRoleRunner } from "../src/role-runner.ts";
import { latestTranscriptEntry } from "../src/knowledge/history.ts";

test("native Router reads its actual transcript chain from the dedicated SDK directory and forks it", {timeout:60000}, async t=>{
  const original=process.env.CLAUDE_CONFIG_DIR;
  delete process.env.CLAUDE_CONFIG_DIR;
  t.after(()=>{ if(original!==undefined) process.env.CLAUDE_CONFIG_DIR=original; });
  const f=await fixture(t,()=>({type:"text",text:"Native fixture summary or answer."}));
  const runner=openRoleRunner({...f,role:"router",autoCompactEnabled:false});
  let successor: ReturnType<typeof openRoleRunner> | undefined;
  try {
    await runner.initialization();
    const result=await runner.run({objective:"Read the fixture",message:"Initial native turn"},()=>{});
    const entry=await runner.latestTranscriptEntry();
    assert.ok(entry);
    assert.equal(entry,await latestTranscriptEntry(f.dataDir,result.sessionId));
    assert.equal(process.env.CLAUDE_CONFIG_DIR,undefined);
    const compacted=await runner.shadowCompact(entry);
    successor=compacted.runner;
    assert.notEqual(compacted.sessionId,result.sessionId);
    assert.match(compacted.summary,/Native fixture summary or answer/);
    assert.ok(await successor.latestTranscriptEntry());
    const final=await successor.run({objective:"Continue",message:"Next native turn"},()=>{});
    assert.equal(final.sessionId,compacted.sessionId);
    assert.match(final.text,/Native fixture summary or answer/);
  } finally {
    await successor?.close();
    await runner.close();
  }
});
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

test("Router crosses its SDK 80% watermark, keeps foreground live, then promotes compacted successor with deltas", {timeout:60000}, async t=>{
  const compactStarted=Promise.withResolvers<void>(), compactRelease=Promise.withResolvers<void>();
  const f=await fixture(t,(req,n)=>{
    const all=JSON.stringify(req.messages);
    const last=JSON.stringify(req.messages.at(-1));
    if(/summary of (?:the|this) conversation|summariz[eing]+ (?:the|this) conversation|detailed summary/i.test(last)){
      compactStarted.resolve();
      return {type:"text",text:"Native summary of first Router turn.",wait:compactRelease.promise};
    }
    if(last.includes("Structured output provided successfully")) return {type:"text",text:"Recorded.",inputTokens: last.includes("cross-watermark") ? 165000 : 100};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_shadow_"+n,input:{action:"ignore"},inputTokens:all.includes("cross-watermark")&&!all.includes("during-shadow")?165000:100};
  });
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){return {id:intent.id,state:"sent",messageId:"sent",channel:intent.channel,conversationId:intent.conversationId};}}]});
  const app=new CCApplication({...f,shadowRouterCompaction:true,channels,ledger});
  const session=async()=>(await readFile(join(f.dataDir,"router-session"),"utf8")).trim();
  const ask=async(text:string)=>{
    channels.receive({channel:"fixture",conversationId:"room",messageId:text,senderId:"operator",kind:"message",text,occurredAt:Date.now(),revision:"1"});
    await app.poll();
  };
  try{
    await ask("below-watermark");
    const base=await session();
    assert.ok(base);
    assert.ok(!app.snapshot().events.some(x=>x.kind==="router.shadow.start"));
    await ask("cross-watermark");
    const started=app.snapshot().events.find(x=>x.kind==="router.shadow.start");
    assert.ok(started,JSON.stringify(app.snapshot().events.slice(-12)));
    assert.match(started.label,/threshold=160000/);
    await Promise.race([compactStarted.promise,delay(7000).then(()=>assert.fail("Native compact request did not start: "+JSON.stringify(f.requests.map(r=>r.messages.at(-1)).slice(-3))))]);
    assert.equal(await session(),base);
    await ask("during-shadow");
    assert.equal(await session(),base);
    compactRelease.resolve();
    for(let i=0;i<150 && !(app.snapshot().events.some(x=>x.kind==="router.shadow.swapped"));i++) await delay(100);
    const swapped=app.snapshot().events.find(x=>x.kind==="router.shadow.swapped");
    assert.ok(swapped,JSON.stringify(app.snapshot().events.filter(x=>x.kind.startsWith("router.shadow"))));
    assert.match(swapped.label,/replayed=1/);
    const successor=await session();
    assert.notEqual(successor,base);
    await ask("after-shadow");
    assert.equal(await session(),successor);
    const final=f.requests.findLast(r=>JSON.stringify(r.messages.at(-1)).includes("after-shadow"));
    assert.ok(final);
    assert.match(JSON.stringify(final.messages),/during-shadow/);
  }finally{
    compactRelease.resolve();
    await app.close();
    ledger.close();store.close();
  }
});
