import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {readFile} from "node:fs/promises";
import {fixture} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";
import {OperationEvidence} from "../src/operation-evidence.ts";

test("explicit fresh console input sees the expired prior operation as history and starts a new synthetic attempt once",{timeout:90000},async t=>{
 const taskId="expired-operation",source={channel:"web",conversationId:"primary",messageId:"original"},old={...source,messageId:"expired-instruction"},seed="Seed the original task Lead with the previous login context.";
 const prior="Do not start a second attempt until I approve this code.",fresh="Start the login",report="I started a new synthetic attempt; no verification response is available.";
 const expiresAt="2025-01-01T00:00:00.000Z";
 let path="",router=0,attempts=0;
 const sent:{text:string;replyTo?:string}[]=[];
 const f=await fixture(t,r=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1));
  if(all.includes(seed)&&!all.includes(fresh)&&!r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){if(!all.includes("toolu_expired_old"))return {type:"tool_use",name:"Bash",id:"toolu_expired_old",input:{command:"printf '%s\\n' 'Open https://example.test and confirm EXPIRED-FIXTURE'",description:"Synthetic previous provider challenge"}};return {type:"text",text:"Historical expired account task retained."};}
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   assert.ok(all.includes(seed)&&all.includes(fresh));assert.match(all,/Previous operation attempt: expired/);assert.match(all,/requester can view the original native tool output/);assert.match(all,/Current requester instruction: Start the login/);assert.match(all,/Do not start a second attempt until I approve this code/);const actualTurn=r.messages.at(-1).content.map((x:any)=>x.text??"").join("\n");const h=actualTurn.match(/<history>([\s\S]*?)<\/history>/)?.[1]??"";assert.doesNotMatch(h,/Do not start a second attempt/,"the fresh request history contains current instructions only");assert.match(all,/operation_attempt/);assert.ok(all.includes(expiresAt));
   if(!all.includes("toolu_new_authorized_attempt")){attempts++;return {type:"tool_use",name:"Write",id:"toolu_new_authorized_attempt",input:{file_path:path,content:"fresh synthetic attempt only"}};}
   if(!all.includes("toolu_fresh_operation_report"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_fresh_operation_report",input:{packet:JSON.stringify({text:report,route:"primary",replyTo:"fresh-operation",final:false,disposition:{action:"reply"}})}};
   assert.match(last,/fresh-attempt-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_fresh_operation_close",input:{decision:{kind:"close",reason:report}}};
  }
  router++;throw Error("Selected original task must not be re-decided by Router");
 });
 path=join(f.workspace,"new-operation.txt");const evidence=new OperationEvidence();let sid:string|undefined;for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:4})){evidence.observe(e);if(e.type==="result"&&e.subtype==="success")sid=e.session_id;}assert.ok(sid);const operation={stage:"started" as const,nextOwner:"requester" as const,nextStep:"Confirm the prior request.",receiptId:"toolu_expired_old",authorization:{verificationUrl:"https://example.test",userCode:"EXPIRED-FIXTURE",expiresAt,presentation:"originating-client" as const}};const toolReceipts=evidence.snapshot(operation);assert.ok(toolReceipts.some(r=>r.userHandoffFingerprint));
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const channels=new ChannelGateway({store,adapters:[{id:"web",async send(i){sent.push({text:i.text,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"fresh-attempt-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  const at=Date.parse("2024-12-31T23:55:00Z");store.receive({...source,senderId:"console-operator",text:"Use my own account and do not query business data.",kind:"message",revision:"1",occurredAt:at},at,true);store.receive({...old,senderId:"console-operator",text:prior,kind:"message",revision:"1",occurredAt:at},at,true);
  ledger.createTask({id:taskId,title:"Log in to the official client",source,at:new Date(at).toISOString()});ledger.record(taskId,{kind:"operation-goal",goal:"verified"});ledger.record(taskId,{kind:"add-source",source:old,requirement:true});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:sid});ledger.record(taskId,{kind:"start"});ledger.record(taskId,{kind:"work-complete",id:"old-operation",sessionId:sid,result:"Prior device challenge.",operation,toolReceipts});assert.equal(ledger.task(taskId)?.work?.operation?.authorization?.expiresAt,expiresAt);ledger.record(taskId,{kind:"close",reason:"Expired."});
  channels.receive({...source,messageId:"fresh-operation",senderId:"console-operator",text:fresh,operatorTaskInput:{taskId,sessionId:sid},kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForWork();
  const task=ledger.task(taskId)!;assert.equal(task.phase,"closed",JSON.stringify({task,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(task.sessions.lead,sid);assert.equal(ledger.tasks().length,1);assert.equal(attempts,1);assert.equal(router,0);assert.equal(await readFile(path,"utf8"),"fresh synthetic attempt only");assert.deepEqual(sent,[{text:report,replyTo:"fresh-operation"}]);assert.ok(!sent[0]!.text.includes("EXPIRED-FIXTURE"));assert.equal(task.delivery,undefined);assert.equal(task.interruption,undefined);
 }finally{await app.close();store.close();ledger.close();}
});
