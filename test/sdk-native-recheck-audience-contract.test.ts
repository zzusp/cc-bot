import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const mode of ["direct","background","foreign"] as const)test("native partial recheck follows Lead's audience decision and preserves its follow-up: "+mode,{timeout:90000},async t=>{
 const source={channel:"fixture",conversationId:"owner-room",messageId:"original"},taskId="original-recheck",seed="Seed original recheck owner.";
 const partial=mode==="foreign"?"Private partial result: VERIFIED-OWNER-ONLY-37.":"Verified the repository. The UAT result is still pending.";
 const request=mode==="foreign"?"Recheck the private fixture now.":"Check the repository and UAT now.";
 const finding="Repository evidence is verified; UAT acceptance remains outstanding.";
 const due=new Date(Date.now()+120000).toISOString(),next="2090-01-01T00:00:00.000Z";let path="",checks=0,reviews=0,received=false;const sent:{text:string;room:string;replyTo?:string}[]=[];
 const f=await fixture(t,r=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1)),sys=JSON.stringify(r.system);
  if(last.includes(seed)&&!all.includes(request)&&!all.includes("Ledger notice"))return {type:"text",text:"Saved the original partial investigation."};
  const schema=r.tools?.find((x:any)=>x.name==="StructuredOutput")?.input_schema;
  if(mode==="background"&&!r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")&&schema?.properties?.action?.enum?.includes("work"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_recheck_due_continue",input:{action:"work",instruction:"Check the scheduled UAT result; report only if useful."}};
  const pub=preparedRouterSend(r,"toolu_recheck_assign");if(pub)return pub;
  if(last.includes("toolu_recheck_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_recheck_idle",input:{action:"ignore"}};
  if(sys.includes("independent team member")){
   if(all.includes("toolu_recheck_finding"))return {type:"text",text:"Finding returned."};
   reviews++;assert.ok(all.includes(partial));assert.ok(!r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send"));const to=sys.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);
   return {type:"tool_use",name:"SendMessage",id:"toolu_recheck_finding",input:{to,message:finding,summary:"Scope of the actual partial result"}};
  }
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   assert.ok(all.includes(seed));assert.ok(all.includes(mode==="background"?"Ledger notice":request));
   if(!all.includes("toolu_recheck_read")){checks++;return {type:"tool_use",name:"Read",id:"toolu_recheck_read",input:{file_path:path}};}
   assert.ok(all.includes(partial));
   if(!all.includes("toolu_recheck_review")){const prefix=sys.match(/cc-member-[a-f0-9-]+-/)?.[0];assert.ok(prefix);return {type:"tool_use",name:"SendMessage",id:"toolu_recheck_review",input:{to:prefix+"goal-review",message:"Actual partial readback: "+partial,summary:"Review the outstanding UAT goal"}};}
   if(!all.includes(finding))return {type:"text",text:"Wait for its finding before deciding."};
   received=true;
   if(mode==="direct"&&!all.includes("toolu_recheck_report"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_recheck_report",input:{packet:JSON.stringify({text:partial,route:"owner-room",replyTo:"recheck-now",final:false,disposition:{action:"reply"}})}};
   if(mode==="direct")assert.match(last,/recheck-confirmed/);
   return {type:"tool_use",name:"StructuredOutput",id:"toolu_recheck_wait",input:{decision:{kind:"wait",reason:partial},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",condition:"UAT provider publishes the signed result",assignee:"UAT provider",nextStep:"Check the UAT result.",checkAt:next}}}};
  }
  if(last.includes("<message>"+request+"</message>")){if(mode==="foreign")assert.ok(!last.includes("VERIFIED-OWNER-ONLY-37"));return {type:"tool_use",name:"StructuredOutput",id:"toolu_recheck_route",input:{action:"lead",taskId,instruction:"Check the scoped result without disclosing it to an unrelated conversation."}};}
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_recheck_other",input:{action:"ignore"}};
 });
 path=join(f.workspace,"partial-result.txt");await writeFile(path,partial);
 let sid:string|undefined;for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({text:i.text,room:i.conversationId,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"recheck-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  const at=Date.now();store.receive({...source,senderId:"owner",text:"Perform fixture inspection.",kind:"message",revision:"1",occurredAt:at},at,true);ledger.createTask({id:taskId,source,title:"Fixture inspection"});ledger.record(taskId,{kind:"start"});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:sid});ledger.record(taskId,{kind:"follow-up",plan:{kind:"time",trigger:"automatic",condition:"UAT provider publishes the signed result",assignee:"UAT provider",nextStep:"Check the UAT result.",checkAt:due}});
  if(mode==="background"){await app.patrol(due);await app.waitForPatrol();}else{channels.receive({...source,conversationId:mode==="foreign"?"other-room":source.conversationId,messageId:"recheck-now",replyTo:mode==="foreign"?undefined:"original",senderId:mode==="foreign"?"other":"owner",text:request,kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForControl();}
  await app.waitForWork();const task=ledger.task(taskId)!;assert.equal(task.sessions.lead,sid);assert.equal(task.phase,"running");assert.equal(task.followUp?.plan.checkAt,next);assert.equal(task.followUp?.plan.nextStep,"Check the UAT result.");assert.equal(task.delivery,undefined);assert.equal(task.interruption,undefined);assert.equal(ledger.tasks().length,1);assert.equal(checks,1);assert.equal(reviews,1);assert.ok(received);
  assert.deepEqual(sent,mode==="direct"?[{text:partial,room:"owner-room",replyTo:"recheck-now"}]:[]);assert.equal(await app.poll(),0);assert.equal(sent.length,mode==="direct"?1:0);
 }finally{await app.close();store.close();ledger.close();}
});
