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
    const beforeReplay=await successor.contextUsage();
    const requestsBeforeReplay=f.requests.length;
    assert.equal(await successor.appendTranscript(["Replay delta one. "+"long delta abcdefghi ".repeat(1500), "Replay delta two. "+"other delta abcdefghi ".repeat(1500)]),true);
    const afterReplay=await successor.contextUsage();
    assert.ok(afterReplay.totalTokens > beforeReplay.totalTokens + 12000, JSON.stringify({before:beforeReplay.totalTokens,after:afterReplay.totalTokens}));
    assert.equal(f.requests.length,requestsBeforeReplay, "Reading the replayed SDK window is not a model turn");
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
import { ConsoleHistory } from "../src/console/history.ts";
import { createWebAPI } from "../src/console/web-api.ts";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

test("Router crosses its SDK 80% watermark, keeps foreground live, then promotes compacted successor with deltas", {timeout:60000}, async t=>{
  const compactStarted=Promise.withResolvers<void>(), compactRelease=Promise.withResolvers<void>();
  const isCompact=(last:string)=>/summary of (?:the|this) conversation|summariz[eing]+ (?:the|this) conversation|detailed summary/i.test(last);
  const f=await fixture(t,(req,n)=>{
    const all=JSON.stringify(req.messages);
    const last=JSON.stringify(req.messages.at(-1));
    if(isCompact(last)){
      compactStarted.resolve();
      return {type:"text",text:"Native summary of first Router turn.",wait:compactRelease.promise};
    }
    if(last.includes("Structured output provided successfully")) return {type:"text",text:"Recorded.",inputTokens: last.includes("cross-watermark") ? 165000 : 100};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_shadow_"+n,input:{action:"ignore"},inputTokens:all.includes("cross-watermark")&&!all.includes("during-shadow")?165000:100};
  });
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){return {id:intent.id,state:"sent",messageId:"sent",channel:intent.channel,conversationId:intent.conversationId};}}]});
  const eventHistory=new ConsoleHistory(join(f.dataDir,"console.sqlite"));
  const app=new CCApplication({...f,shadowRouterCompaction:true,channels,ledger,eventHistory});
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
    const requestsBeforeSwap=f.requests.length;
    compactRelease.resolve();
    for(let i=0;i<150 && !(app.snapshot().events.some(x=>x.kind==="router.shadow.swapped"));i++) await delay(100);
    const swapped=app.snapshot().events.find(x=>x.kind==="router.shadow.swapped");
    assert.ok(swapped,JSON.stringify(app.snapshot().events.filter(x=>x.kind.startsWith("router.shadow"))));
    assert.match(swapped.label,/replayed=1/);
    const successor=await session();
    assert.notEqual(successor,base);
    // The console must show the successor's actual SDK window before another model turn.
    for(let i=0;i<60 && !eventHistory.contextEvents("router").some(x=>x.kind==="session.context"&&x.traceId===swapped.traceId);i++) await delay(100);
    const activated=eventHistory.contextEvents("router").find(x=>x.kind==="session.context"&&x.traceId===swapped.traceId);
    assert.ok(activated, "Missing SDK context sample for the activated successor");
    const {api}=createWebAPI({dataDir:f.dataDir,workspace:f.workspace,knowledge:{skillsDir:f.dataDir},options:{},adapters:[],ledger,history:eventHistory} as unknown as Parameters<typeof createWebAPI>[0]);
    const current=(await api({method:"GET",path:"/router/context-window",query:new URLSearchParams(),base:"http://localhost",sessionId:"test",body:async()=>null}))?.value as {tokens:number;basis:string};
    assert.equal(current.tokens,activated.contextWindow?.estimatedTokens);
    assert.equal(current.basis,"sdk-session-estimate");
    assert.ok(current.tokens < 160000, JSON.stringify(current));
    // Native compaction may retry its own summary request; only those requests are expected.
    assert.ok(f.requests.slice(requestsBeforeSwap).every(r=>isCompact(JSON.stringify(r.messages.at(-1)))), "Swap sampling must not issue a Router model turn");
    await ask("after-shadow");
    assert.equal(await session(),successor);
    const final=f.requests.findLast(r=>JSON.stringify(r.messages.at(-1)).includes("after-shadow"));
    assert.ok(final);
    assert.match(JSON.stringify(final.messages),/during-shadow/);
    await app.close();
    const beforeRestart=eventHistory.contextEvents("router").find(x=>x.kind==="session.context");
    const requestCount=f.requests.length;
    const restarted=new CCApplication({...f,shadowRouterCompaction:true,channels,ledger,eventHistory});
    try {
      await restarted.startRouter();
      const resumed=eventHistory.contextEvents("router").find(x=>x.kind==="session.context");
      assert.ok(resumed?.contextWindow);
      assert.notEqual(resumed.id,beforeRestart?.id);
      assert.equal(await session(),successor);
      assert.equal(f.requests.length,requestCount, "Activation sampling must not issue a model turn");
    } finally { await restarted.close(); }
  }finally{
    compactRelease.resolve();
    await app.close();
    ledger.close();store.close();eventHistory.close();
  }
});
