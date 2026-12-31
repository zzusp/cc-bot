import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {readFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const mode of ["contact-suggestion","contact-finding","multiline","self-check"] as const)test("Lead verifies privately and keeps exact internal evidence out of direct final reply: "+mode,{timeout:90000},async t=>{
 const self=mode==="self-check",suggestion=mode==="contact-suggestion",multiline=mode==="multiline";
 const final=self?"Updated the agreed fixture item.":multiline?"Contact confirmed and updated.":"Confirmed with the release contact and updated the roster.";
 const record=self?"Fixture value was saved and returned on readback.":multiline?"Source: fixture log query, 10:00-10:05 UTC\nResponse status: success\nRedacted response: one matching record.":"Internal verification path /opt/cc-bot/data/knowledge/contacts/index.md:8\nSource message msgFixtureMint==\nRole: release contact";
 const finding=suggestion?"Verified internally. Suggested wording: "+final:"The actual readback satisfies the scope. No different outward wording is necessary.";
 let path="",readbacks=0,writes=0,reviews=0,received=false,sentReceipt=false;const sent:{text:string;replyTo?:string}[]=[];
 const f=await fixture(t,r=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1)),sys=JSON.stringify(r.system);
  if(sys.includes("independent team member")){
   if(all.includes("toolu_private_finding"))return {type:"text",text:"Finding returned."};
   reviews++;for(const line of record.split("\n"))assert.ok(all.includes(line),line);
   assert.ok(!r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send"));const to=sys.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);
   return {type:"tool_use",name:"SendMessage",id:"toolu_private_finding",input:{to,message:finding,summary:"Independent finding, not an outward delivery"}};
  }
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   if(!all.includes("toolu_private_write")){writes++;return {type:"tool_use",name:"Write",id:"toolu_private_write",input:{file_path:path,content:record}};}
   if(!all.includes("toolu_private_read")){readbacks++;return {type:"tool_use",name:"Read",id:"toolu_private_read",input:{file_path:path}};}
   for(const line of record.split("\n"))assert.ok(all.includes(line),line);
   if(!self&&!all.includes("toolu_private_review")){const prefix=sys.match(/cc-member-[a-f0-9-]+-/)?.[0];assert.ok(prefix);return {type:"tool_use",name:"SendMessage",id:"toolu_private_review",input:{to:prefix+"goal-review",message:"Check the actual readback:\n"+record+"\nMy proposed outward answer: "+final,summary:"Verify goal with private evidence"}};}
   if(!self&&!all.includes(finding))return {type:"text",text:"Continue on independent evidence."};
   if(!self)received=true;
   if(!all.includes("toolu_private_final"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_private_final",input:{packet:JSON.stringify({text:final,route:"room",replyTo:"request",final:true,disposition:{action:"reply"}})}};
   assert.match(last,/final-confirmed/);sentReceipt=true;return {type:"tool_use",name:"StructuredOutput",id:"toolu_private_complete",input:{decision:{kind:"complete",reason:final}}};
  }
  const pub=preparedRouterSend(r,"toolu_private_assign");if(pub)return pub;
  if(last.includes("toolu_private_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_private_idle",input:{action:"ignore"}};
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_private_route",input:{action:"lead",title:"Update the agreed fixture item",instruction:"Write and verify the scoped fixture; report only the useful result.",resultDelivery:"text"}};
 });
 path=join(f.workspace,"private-readback.txt");
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
 const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({text:i.text,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"final-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  channels.receive({channel:"fixture",conversationId:"room",messageId:"request",senderId:"owner",text:"Update the agreed fixture item.",kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForWork();
  const task=ledger.tasks()[0]!;assert.equal(task.phase,"delivered",JSON.stringify({task,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(writes,1);assert.equal(readbacks,1);assert.equal(reviews,self?0:1);assert.equal(received,!self);assert.ok(sentReceipt);
  assert.equal(await readFile(path,"utf8"),record);assert.equal(task.work?.result,final);assert.deepEqual(sent,[{text:final,replyTo:"request"}]);assert.equal(ledger.receipt(task.delivery!.receiptId)?.messageId,"final-confirmed");assert.ok(!task.sessions.review&&!task.sessions["goal-review"]);assert.ok(!sent[0]!.text.includes(record));assert.ok(!sent[0]!.text.includes("msgFixtureMint")&&!sent[0]!.text.includes("/opt/"));assert.equal(task.interruption,undefined);
 }finally{await app.close();store.close();ledger.close();}
});
