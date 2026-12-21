import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway, ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";
import {ConsoleHistory} from "../src/console/history.ts";

test("running Lead receives consecutive native supplements without waiting for the first receipt", {timeout:55000}, async t=>{
 const original="Local original onboarding question";
 const first="Local first build update";
 const second="Local second build update";
 let taskId="", step=0, phase="initial"; const publications:string[]=[]; const routed:string[]=[];
 const reached=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
 const f=await fixture(t,(req,i)=>{
  const sys=JSON.stringify(req.system), last=JSON.stringify(req.messages.at(-1)), all=JSON.stringify(req.messages);
  const pub=preparedRouterSend(req,"toolu_fx_pub_"+i);
  if(pub){publications.push(JSON.parse(pub.input.message.split("\n").slice(1).join("\n")).question);return pub;}
  if(last.includes("toolu_fx_pub_")&&!last.includes("<turn>"))
    return {type:"tool_use",id:"toolu_fx_sent_"+i,name:"StructuredOutput",input:{action:"ignore"}};
  if(last.includes("Structured output provided successfully"))return {type:"text",text:"Recorded."};
  if(sys.includes("You are Work")){
   if(all.includes(first)&&all.includes(second))return {type:"text",text:"Applied both updates."};
   if(all.includes(first)||all.includes(second))return {type:"tool_use",id:"toolu_fx_drain_"+i,name:"Glob",input:{pattern:"*.txt"}};
   if(!all.includes("toolu_fx_glob"))return {type:"tool_use",id:"toolu_fx_glob",name:"Glob",input:{pattern:"*.txt"}};
   if(phase==="initial"){phase="held";reached.resolve();return {type:"text",text:"Local initial result.",wait:release.promise};}
   return {type:"text",text:"Local initial result."};
  }
  if(sys.includes("You are Router")){
   const input=all.includes(second)?second:all.includes(first)?first:original;
   routed.push(input);
   const decision={action:"work",...(taskId?{taskId}:{title:"Local fixture build"}),instruction:"Check local fixture."};
   return {type:"tool_use",id:"toolu_fx_decision_"+(++step),name:"StructuredOutput",input:taskId?{action:"batch",decisions:[{position:1,decision}],memoryChanges:[]}:decision};
  }
  return {type:"text",text:"Fixture finished."};
 });
 const cfile=join(f.dataDir,"channels.sqlite");
 const store=new ChannelStore(cfile),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
 const channels=new ChannelGateway({store,adapters:["dingtalk","fixer"].map(id=>({id,async send(i){return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"local-"+i.id}}}))});
 const efile=join(f.dataDir,"console.sqlite");
 const eventHistory=new ConsoleHistory(efile);
 const app=new CCApplication({...f,ledger,channels,eventHistory});
 const edb=new DatabaseSync(efile,{readOnly:true});
 const ro=new DatabaseSync(cfile,{readOnly:true});
 const receive=(id:string,text:string,channel="fixer")=>channels.receive({channel,conversationId:channel==="dingtalk"?"local-dm":"local-case",messageId:id,senderId:"local-owner",kind:"message",revision:"1",occurredAt:Date.now(),text});
 const get=()=>ro.prepare("SELECT message_id,acknowledged FROM channel_inbox WHERE message_id IN ('original','first','second') ORDER BY sequence").all();
 try{
  receive("original",original,"dingtalk");await app.poll();await reached.promise;
  taskId=ledger.tasks()[0]!.id;
  receive("first",first);await app.poll();
  const afterFirst=get();
  receive("second",second);await app.poll();
  const beforeRelease=get(), beforePublications=[...publications];
  release.resolve();await app.waitForWork();
  await app.poll();
  const afterRelease=get();
  const events=edb.prepare("SELECT event FROM console_events ORDER BY seq").all().map(x=>JSON.parse(String(x.event)));
  assert.ok(routed.includes(first)&&routed.includes(second));
  assert.ok(!events.some(e=>e.kind==="inbox.failed" || e.kind==="router.output.incomplete"));
  assert.ok(!ledger.events(taskId).some(e=>e.kind==="interrupted"&&e.reason==="unknown-effect"));
  assert.ok(beforePublications.includes(first),"a busy Lead with a free slot accepts the initial supplement");
  assert.equal(afterFirst.find(e=>e.message_id==="first")?.acknowledged,0,"the first native message is still awaiting Lead receipt when the second is sent");
  assert.equal(beforeRelease.find(e=>e.message_id==="second")?.acknowledged,0,"the second was sent but not acknowledged before the Lead read it");
  assert.deepEqual(beforePublications,[original,first,second],"each source is published exactly once before the held turn continues");
  assert.deepEqual(afterRelease.map(e=>e.acknowledged),[1,1,1],"both messages receive independent native Lead receipts");
  assert.equal(ledger.tasks().length,1);
  assert.deepEqual(publications,[original,first,second],"polling after delivery does not resend either source");
  assert.deepEqual(ledger.events(taskId).flatMap(e=>e.kind==="add-source"&&(e.source.messageId==="first"||e.source.messageId==="second")?[e.source.messageId]:[]),["first","second"]);
  assert.ok(f.requests.some(r=>JSON.stringify(r.messages).includes(first)&&JSON.stringify(r.messages).includes(second)&&JSON.stringify(r.system).includes("You are Work")));
 }finally{release.resolve();await app.close();ro.close();edb.close();eventHistory.close();store.close();ledger.close();}
});