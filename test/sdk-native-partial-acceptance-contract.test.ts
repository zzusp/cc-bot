import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

test("actual partial Goal Review finding leaves one original task open; full and revised acceptance deliver through the same Lead",{timeout:90000},async t=>{
 const initial="Verify all acceptance criteria.",follow="Continue verifying the outstanding items.",reopen="Reopen and verify the updated acceptance criteria.";
 const values=["Only one item passed; the other acceptance criteria remain.","All acceptance criteria verified.","Updated acceptance criteria verified."],findings=["Independent partial finding: acceptance item B remains.","Independent full finding: all criteria verified.","Independent revised finding: updated criteria verified."];
 let taskId:string|undefined,path="",reads=0,reviews=0;const sent:{text:string;replyTo?:string}[]=[];
 const f=await fixture(t,(r,i)=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1)),sys=JSON.stringify(r.system);
  const pub=preparedRouterSend(r,"toolu_accept_assign_"+i);if(pub)return pub;
  if(last.includes("toolu_accept_assign_"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_accept_idle_"+i,input:{action:"ignore"}};
  if(sys.includes("independent team member")){
   const n=values.findLastIndex(v=>all.includes(v));assert.ok(n>=0);const id="toolu_accept_finding_"+n;if(all.includes(id))return {type:"text",text:"Finding returned."};reviews++;const to=sys.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);return {type:"tool_use",name:"SendMessage",id,input:{to,message:findings[n],summary:"Independent goal finding"}};
  }
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   const n=all.includes(reopen)?2:all.includes(follow)?1:0,rd="toolu_accept_read_"+n,rev="toolu_accept_review_"+n,send="toolu_accept_send_"+n;
   if(!all.includes(rd)){reads++;return {type:"tool_use",name:"Read",id:rd,input:{file_path:path}};}
   assert.ok(all.includes(values[n]!));
   if(!all.includes(rev)){const prefix=sys.match(/cc-member-[a-f0-9-]+-/)?.[0];assert.ok(prefix);return {type:"tool_use",name:"SendMessage",id:rev,input:{to:prefix+"goal-review",message:"Verify the actual readback: "+values[n],summary:"Check the effective goal"}};}
   if(!all.includes(findings[n]!))return {type:"text",text:"Continue after the independent finding."};
   if(n===0)return {type:"tool_use",name:"StructuredOutput",id:"toolu_accept_wait",input:{decision:{kind:"wait",reason:values[0]},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",assignee:"Fixture provider",condition:"Acceptance item B becomes available",nextStep:"Verify acceptance item B",checkAt:"2090-01-01T00:00:00Z"}}}};
   if(!all.includes(send))return {type:"tool_use",name:"mcp__channel_gateway__send",id:send,input:{packet:JSON.stringify({text:values[n],route:"room",replyTo:n===1?"full":"reopen",final:true,disposition:{action:"reply"}})}};
   assert.match(last,/accept-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_accept_complete_"+n,input:{decision:{kind:"complete",reason:values[n]}}};
  }
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_accept_route_"+i,input:{action:"lead",...(taskId&&{taskId,resume:true}),title:"Verify all acceptance criteria",instruction:last.includes(reopen)?reopen:last.includes(follow)?follow:initial,resultDelivery:"text"}};
 });
 path=join(f.workspace,"acceptance-evidence.txt");await writeFile(path,values[0]!);
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({text:i.text,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"accept-confirmed-"+sent.length};}}]});const app=new CCApplication({...f,channels,ledger});
 const receive=(id:string,text:string)=>channels.receive({channel:"fixture",conversationId:"room",messageId:id,senderId:"owner",text,kind:"message",revision:"1",occurredAt:Date.now()});
 try{
  receive("initial",initial);await app.poll();await app.waitForWork();const first=ledger.tasks()[0]!;taskId=first.id;assert.equal(first.phase,"running");assert.equal(first.delivery,undefined);assert.equal(first.followUp?.plan.nextStep,"Verify acceptance item B");assert.ok(!ledger.events(taskId).some(e=>e.kind==="close"||e.kind==="delivered"));assert.deepEqual(sent,[]);
  await writeFile(path,values[1]!);receive("full",follow);await app.poll();await app.waitForWork();assert.equal(ledger.task(taskId)?.phase,"delivered");assert.equal(ledger.task(taskId)?.sessions.lead,first.sessions.lead);
  await writeFile(path,values[2]!);receive("reopen",reopen);await app.poll();await app.waitForWork();const done=ledger.task(taskId)!;assert.equal(done.phase,"delivered",JSON.stringify({done,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(done.sessions.lead,first.sessions.lead);assert.equal(ledger.tasks().length,1);assert.equal(reads,3);assert.equal(reviews,3);assert.ok(!done.sessions["goal-review"]);const ev=ledger.events(taskId);assert.ok(ev.findLastIndex(e=>e.kind==="resume")<ev.findLastIndex(e=>e.kind==="start"));assert.deepEqual(sent,[{text:values[1],replyTo:"full"},{text:values[2],replyTo:"reopen"}]);assert.equal(done.interruption,undefined);
 }finally{await app.close();store.close();ledger.close();}
});
