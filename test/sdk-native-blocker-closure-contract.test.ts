import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {writeFile,readFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const mode of ["linked-interruption","control-blocker","unfinished","repeated"] as const)test("Lead reports only the concrete blocker and settles without repeating the original operation: "+mode,{timeout:90000},async t=>{
 const historical=mode==="linked-interruption",control=mode==="control-blocker",repeat=mode==="repeated",waiting=mode==="unfinished"||repeat;
 const source={channel:"fixture",conversationId:"room",messageId:"request"},update={...source,messageId:"update"},taskId="blocker-original";
 const seed="Seed original interrupted Lead.",history="The client reported no usable session.";
 const noisy="CLI help succeeded on isolated source, PATH configuration checked, installers checked, startup flags and session history recorded.";
 const evidence=historical?history:control?noisy+" The authorized account operator is not identified.":"The endpoint responded; account identity unavailable.";
 const report=historical?"The portal accepted your confirmation, but the client has no usable session.":control?"The CLI starts, but authorization is incomplete.\nPlease identify the operator who can authorize the Bot's account.\nOnce authorized, I can verify read access.":"The client answers, but its output does not identify the signed-in account.";
 const closure=historical?"No usable client session.":control?"Authorization incomplete.":"Account identity was not observable.";
 const checkAt=new Date(Date.now()+120000).toISOString();
 let path="",operationPath="",controlReads=0,initialChecks=0,repeatChecks=0,decisions=0,resumed=false;const sent:{text:string;replyTo?:string}[]=[];
 const f=await fixture(t,r=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1)),sys=JSON.stringify(r.system);
  if(last.includes(seed)&&!all.includes("Ledger notice"))return {type:"text",text:history};
  const schema=r.tools?.find((x:any)=>x.name==="StructuredOutput")?.input_schema;
  if(historical&&!r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")&&schema?.properties?.action?.enum?.includes("work")&&last.includes("Observed interruption")){assert.ok(last.includes("Verify the connection")&&last.includes("I approved it in the portal")&&last.includes(history));return {type:"tool_use",name:"StructuredOutput",id:"toolu_blocker_continue_original",input:{action:"work",instruction:"Report the concrete blocker from the linked original evidence without rerunning the operation."}};}
  const pub=preparedRouterSend(r,"toolu_blocker_assign");if(pub)return pub;
  if(last.includes("toolu_blocker_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_blocker_idle",input:{action:"ignore"}};
  if(sys.includes("independent team member")){
   assert.ok(control);assert.ok(all.includes("Check who can authorize the account"));
   if(all.includes("toolu_blocker_control_return"))return {type:"text",text:"Facts returned"};
   if(!all.includes("toolu_blocker_control_read")){controlReads++;return {type:"tool_use",name:"Read",id:"toolu_blocker_control_read",input:{file_path:path}};}
   assert.ok(all.includes("startup flags")&&all.includes("operator is not identified"));const to=sys.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);
   return {type:"tool_use",name:"SendMessage",id:"toolu_blocker_control_return",input:{to,message:evidence,summary:"Read-only authorized account facts"}};
  }
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   if(historical){assert.ok(all.includes(seed)&&all.includes(history)&&all.includes("Verify the connection")&&all.includes("I approved it in the portal"));assert.ok(all.includes("The original client stopped"));resumed=true;}
   if(control&&!all.includes("toolu_blocker_control_request")){const prefix=sys.match(/cc-member-[a-f0-9-]+-/)?.[0];assert.ok(prefix);return {type:"tool_use",name:"SendMessage",id:"toolu_blocker_control_request",input:{to:prefix+"control-facts",message:"Check who can authorize the account. Read facts only.",summary:"Resolve authorized operator"}};}
   if(control&&!all.includes(evidence))return {type:"text",text:"Continue when current authorized evidence returns."};
   if(waiting&&!all.includes("toolu_blocker_operation")){initialChecks++;return {type:"tool_use",name:"Write",id:"toolu_blocker_operation",input:{file_path:operationPath,content:"original operation occurred once"}};}
   if(waiting&&!all.includes("toolu_blocker_read"))return {type:"tool_use",name:"Read",id:"toolu_blocker_read",input:{file_path:path}};
   if(waiting)assert.ok(all.includes(evidence));
   if(!all.includes("toolu_blocker_report"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_blocker_report",input:{packet:JSON.stringify({text:report,route:"room",replyTo:"request",final:false,disposition:{action:"reply"}})}};
   if(waiting&&all.includes("Ledger notice")){
    resumed=true;
    if(repeat&&!all.includes("toolu_blocker_recheck")){repeatChecks++;return {type:"tool_use",name:"Read",id:"toolu_blocker_recheck",input:{file_path:path}};}
    decisions++;return {type:"tool_use",name:"StructuredOutput",id:"toolu_blocker_close_after_due",input:{decision:{kind:"close",reason:closure}}};
   }
   assert.match(last,/blocker-confirmed/);decisions++;
   if(waiting)return {type:"tool_use",name:"StructuredOutput",id:"toolu_blocker_wait",input:{decision:{kind:"wait",reason:report},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",condition:"Synthetic account provider completes scheduled identity publication",assignee:"Fixture provider",nextStep:"Inspect the existing identity result without repeating the operation",checkAt}}}};
   return {type:"tool_use",name:"StructuredOutput",id:"toolu_blocker_close",input:{decision:{kind:"close",reason:closure}}};
  }
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_blocker_route",input:{action:"lead",title:"Verify the current account",instruction:"Check the current authorized account and report the blocker, if any.",...(waiting&&{operationGoal:"verified"})}};
 });
 path=join(f.workspace,"identity-source.txt");operationPath=join(f.workspace,"operation.txt");await writeFile(path,evidence);
 let sid:string|undefined;if(historical){for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);}
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({text:i.text,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"blocker-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  if(historical){const old=new Date(Date.now()-120000).toISOString();for(const [ref,text] of [[source,"Verify the connection"],[update,"I approved it in the portal"]] as const)store.receive({...ref,senderId:"owner",text,kind:"message",revision:"1",occurredAt:Date.parse(old)},Date.parse(old),true);ledger.createTask({id:taskId,title:"Verify connection",source,at:old});ledger.record(taskId,{kind:"add-source",source:update,requirement:true,at:old});ledger.record(taskId,{kind:"start",at:old});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:sid!,at:old});ledger.record(taskId,{kind:"work-complete",id:"historical-result",sessionId:sid!,result:history,reviewOwner:"lead",at:old});ledger.record(taskId,{kind:"interrupted",reason:"disconnected",detail:"The original client stopped.",at:old});await app.patrol();await app.waitForWork();await app.waitForPatrol();}
  else{channels.receive({...source,senderId:"owner",text:"Verify the current account.",kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForWork();}
  const task=ledger.tasks()[0]!;assert.ok(task);sid??=task.sessions.lead;
  assert.equal(task.phase,waiting?"running":"closed",JSON.stringify({task,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(task.delivery,undefined);assert.deepEqual(sent,[{text:report,replyTo:"request"}]);assert.equal(controlReads,control?1:0);
  if(waiting){assert.equal(initialChecks,1);assert.equal(task.followUp?.plan.kind,"time");assert.equal(task.interruption,undefined);assert.equal(await readFile(operationPath,"utf8"),"original operation occurred once");await app.patrol(task.followUp!.plan.checkAt);await app.waitForWork();await app.waitForPatrol();assert.ok(resumed);assert.equal(initialChecks,1);assert.equal(repeatChecks,repeat?1:0);}
  await app.patrol("2090-01-01T00:00:00Z");await app.waitForWork();await app.waitForPatrol();
  const done=ledger.task(task.id)!;assert.equal(done.phase,"closed");assert.equal(done.sessions.lead,sid);assert.equal(done.closure?.reason,closure);assert.equal(done.delivery,undefined);assert.equal(done.interruption,undefined);assert.equal(ledger.tasks().length,1);assert.equal(sent.length,1);assert.equal(decisions,waiting?2:1);assert.ok(!done.sessions.review&&!done.sessions["goal-review"]);assert.ok(!sent[0]!.text.includes(noisy));
 }finally{await app.close();store.close();ledger.close();}
});
