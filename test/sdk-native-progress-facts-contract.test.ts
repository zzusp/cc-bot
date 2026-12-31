import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";
import {taskWorkspacePath} from "../src/task-workspace.ts";
import {mkdir} from "node:fs/promises";

for(const mode of ["permission-progress","permission-retry","closed-progress","queued-progress"] as const)test("original Lead progress uses current evidence without restarting the denied or completed operation: "+mode,{timeout:90000},async t=>{
 const source={channel:"fixture",conversationId:"room",messageId:"original"},taskId="original-progress",oldAsk="Need an independently verifiable log response",seed="Preserve this original independent execution context.";
 const denial=mode.startsWith("permission"),retry=mode==="permission-retry",closed=mode==="closed-progress",queued=mode==="queued-progress";
 const historical=closed?"The validation log says the total field was missing.":denial?"One repository read succeeded. A previous Bash operation was denied; no approval request is pending.":"The first attempt worked. The later check did not identify the current account.";
 const question=retry?"Try the access check again.":closed?"What specific data is missing?":queued?"Did it work?":"Fixture inspection progress?";
 const report=retry?"Workspace metadata is readable. Bash is not verified.":closed?"The validation log says the total field was missing. We still need to compare the calculation output with the submitted payload; that comparison has not been run.":denial?"The repository read is complete. The UAT check is blocked; no approval is pending.":historical;
 let sid:string|undefined,path="",leadReplies=0,verificationReads=0,routerSawDenial=false;const sent:{text:string;replyTo?:string}[]=[];
 const f=await fixture(t,r=>{
  const last=JSON.stringify(r.messages.at(-1)),all=JSON.stringify(r.messages),sys=JSON.stringify(r.system);
  if(last.includes(seed)&&!all.includes(question))return {type:"text",text:historical};
  if(sys.includes("independent outward reply reviewer"))assert.fail("A progress reply does not need content Review");
  const pub=preparedRouterSend(r,"toolu_readonly_status_assign");if(pub)return pub;
  if(last.includes("toolu_readonly_status_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_readonly_status_ignore",input:{action:"ignore"}};
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   assert.ok(all.includes(seed)&&all.includes(historical),"native original Lead session retains its real historical context");assert.ok(all.includes(question));
   if(retry&&!all.includes("toolu_current_metadata")){verificationReads++;return {type:"tool_use",name:"Read",id:"toolu_current_metadata",input:{file_path:path}};}
   if(retry)assert.match(all,/CURRENT_WORKSPACE_METADATA readable/);
   if(!all.includes("toolu_readonly_status_reply")){leadReplies++;return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_readonly_status_reply",input:{packet:JSON.stringify({text:report,route:"room",replyTo:"progress",final:false,disposition:{action:"reply"}})}};}
   assert.match(last,/status-confirmed/);return {type:"text",text:report};
  }
  if(last.includes("<message>"+question+"</message>")){
   if(denial){assert.match(last,/runtimePermissionDenials/);assert.match(last,/Bash/);routerSawDenial=true;}
   if(retry){assert.ok(last.includes(taskId));assert.match(last,/Shell operation did not run/);assert.match(last,/The environment changed/); }
   return {type:"tool_use",name:"StructuredOutput",id:"toolu_readonly_status_route",input:{action:retry?"task_verify":"task_progress",taskId}};
  }
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_readonly_status_other",input:{action:"ignore"}};
 });
 for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
 const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({text:i.text,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"status-confirmed"};}}]});
 const app=new CCApplication({...f,channels,ledger,resources:async role=>{assert.notEqual(role,"review");return {sdk:undefined};}});
 try{
  const at=Date.now();store.receive({...source,senderId:"owner",text:"Verify the fixture",kind:"message",revision:"1",occurredAt:at},at,true);
  ledger.createTask({id:taskId,source,title:"Fixture inspection"});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:sid});
  if(!queued){ledger.record(taskId,{kind:"start",roundId:"historic-run"});ledger.record(taskId,{kind:"work-complete",id:"historic-result",sessionId:sid,result:historical,...(denial&&{permissionDenials:[{tool:"Bash",count:1}]})});}
  if(closed)ledger.record(taskId,{kind:"close",reason:oldAsk});
  if(denial){ledger.record(taskId,{kind:"follow-up",plan:{kind:"time",trigger:"automatic",assignee:"Fixture provider",condition:"Independent evidence becomes available",nextStep:"Check authorized source",checkAt:"2090-01-01T00:00:00Z"}});}
  if(retry){path=join(taskWorkspacePath(f.workspace,taskId),"current-status.txt");await mkdir(taskWorkspacePath(f.workspace,taskId),{recursive:true});await writeFile(path,"CURRENT_WORKSPACE_METADATA readable");
   for(const [messageId,replyTo,text,own] of [["first-bot","original","Prior approval wording",true],["requester-aside","first-bot","The environment changed",false],["second-bot","requester-aside","Shell operation did not run",true]] as const){store.receive({...source,messageId,replyTo,senderId:own?"bot":"owner",text,own,kind:"message",revision:"1",occurredAt:Date.now()},Date.now(),true);}
  }
  const previous=ledger.task(taskId)!;const starts=ledger.events(taskId).filter(e=>e.kind==="start").length;
  channels.receive({...source,messageId:"progress",replyTo:retry?"second-bot":source.messageId,senderId:"owner",text:question,kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForControl();await app.waitForWork();
  const done=ledger.task(taskId)!;
  assert.equal(leadReplies,1,JSON.stringify({done,sent,events:app.snapshot().events.filter(e=>e.state==="failed"),last:f.requests.slice(-3).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,500))}));assert.deepEqual(sent,[{text:report,replyTo:"progress"}]);assert.equal(done.sessions.lead,sid);assert.equal(done.phase,previous.phase);assert.equal(done.delivery,undefined);assert.equal(ledger.events(taskId).filter(e=>e.kind==="start").length,starts);assert.equal(ledger.tasks().length,1);assert.equal(await app.poll(),0);
  if(denial){assert.ok(routerSawDenial);assert.deepEqual(done.work?.permissionDenials,[{tool:"Bash",count:1}]);assert.equal(done.followUp?.eventId,previous.followUp?.eventId);}
  assert.equal(verificationReads,retry?1:0);assert.ok(!f.requests.some(r=>JSON.stringify(r.messages).includes('"name":"Bash","input"')));if(closed)assert.equal(done.closure?.reason,oldAsk);
 }finally{await app.close();store.close();ledger.close();}
});
