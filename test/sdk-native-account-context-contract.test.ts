import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {writeFile,readFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const mode of ["supported","unsupported","short-unquoted","headless-info"] as const)test("original account task uses the requester's actual intent and official provider capability: "+mode,{timeout:90000},async t=>{
 const supported=mode==="supported",short=mode==="short-unquoted",info=mode==="headless-info",explicit=!short&&!info,taskId=short?"old-cli":"original-account";
 const source={channel:"fixture",conversationId:short?"another-room":"room",messageId:"original"},seed="Preserve the original account-task Lead and scope.";
 const hypothetical="Can my own account be used for read-only authorization?",consent="Use my own account for read-only lookup. I will confirm the provider sign-in.",shortAsk="用我的账号试试登录",headless="Explain the headless sign-in method.";
 const request=info?headless:short?shortAsk:consent,privateContext=info?"Handler: I authorize my exclusive account; I will confirm the sign-in." :short?"如果使用我的账号，是否可以使用 Example CLI 查询只读数据":"Example CLI uses my account for read-only lookup.";
 const other="Someone else says: use a public shared account instead.";
 const preReply="First check whether the provider supports read-only account authorization.";
 const report=info?"Use your authorized account; the provider confirmation must be completed on your device. I have not started login.":short?"I checked Example CLI; a private official confirmation surface is missing.":supported?"Confirm the synthetic official request on the provider surface.":"Your account can be used, but this environment has no supported private confirmation surface. I did not start login.";
 const url="https://example.test/confirmation/?fixture=account",code="SYNTHETIC-ACCOUNT-7",expiresAt=new Date(Date.now()+600000).toISOString();
 const operation={stage:"started",nextOwner:"requester",nextStep:"Verify the original synthetic attempt",receiptId:"toolu_account_start",authorization:{verificationUrl:url,userCode:code,expiresAt,presentation:"private-message"}};
 const evidence=supported?"OFFICIAL_PRIVATE_CONFIRMATION supported for the authorized account":info?"Official headless method requires provider confirmation on the user's device":"NO_PRIVATE_CONFIRMATION_SURFACE";
 let path="",marker="",reads=0,starts=0,reviewed=0,routes=0,hypotheticalRoutes=0;const sent:{text:string;room:string;replyTo?:string}[]=[];
 const f=await fixture(t,r=>{
  const last=JSON.stringify(r.messages.at(-1)),all=JSON.stringify(r.messages),sys=JSON.stringify(r.system),schema=r.tools?.find((x:any)=>x.name==="StructuredOutput")?.input_schema;
  if(last.includes(seed)&&!all.includes(request))return {type:"text",text:"Original account task was saved."};
  if(schema?.properties?.authorizationHandoffApproved){reviewed++;assert.ok(!last.includes(code)&&!last.includes(url));return {type:"tool_use",name:"StructuredOutput",id:"toolu_account_review",input:{accepted:true,authorizationHandoffApproved:true,finalApproved:false,reason:"Synthetic provider-issued confirmation."}};}
  const pub=preparedRouterSend(r,"toolu_account_assign");if(pub)return pub;
  if(last.includes("toolu_account_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_account_idle",input:{action:"ignore"}};
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   assert.ok(all.includes(seed)&&all.includes(request));
   if(short||info)assert.ok(all.includes(privateContext));
   if(!all.includes("toolu_account_read")){reads++;return {type:"tool_use",name:"Read",id:"toolu_account_read",input:{file_path:path}};}
   assert.ok(all.includes(evidence));
   if(supported&&!all.includes("toolu_account_start")){starts++;return {type:"tool_use",name:"Bash",id:"toolu_account_start",input:{command:"printf '%s\\n' started >> "+JSON.stringify(marker)+"; printf '%s\\n' 'Open "+url+" and confirm "+code+"'",description:"Start exactly one authorized harmless synthetic provider attempt"}};}
   if(!all.includes("toolu_account_report")){
    const packet=supported?{text:report,route:"assist",final:false,operation,disposition:{action:"assist",assistance:{text:report,recipientRef:{...source,messageId:"last-request"},privateOnly:true,nextStep:operation.nextStep,checkAt:expiresAt}}}:{text:report,route:"room",replyTo:"last-request",final:info,disposition:{action:"reply"}};
    return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_account_report",input:{packet:JSON.stringify(packet)}};
   }
   const collect=(x:any):string[]=>typeof x==="string"?[x]:Array.isArray(x)?x.flatMap(collect):x&&typeof x==="object"?Object.values(x).flatMap(collect):[];
   const observed=JSON.parse(collect(r.messages.at(-1)).find(x=>x.startsWith('{"state":'))!);assert.equal(observed.state,"sent");
   return {type:"tool_use",name:"StructuredOutput",id:"toolu_account_end",input:supported?{decision:{kind:"wait",reason:"Wait for official holder confirmation."},update:{action:"follow_up",plan:{kind:"person",assignee:"owner",receiptId:observed.receiptId,nextStep:operation.nextStep,checkAt:expiresAt}}}:{decision:{kind:info?"complete":"close",reason:report}}};
  }
  if(last.includes("<message>"+hypothetical+"</message>")){hypotheticalRoutes++;return {type:"tool_use",name:"StructuredOutput",id:"toolu_account_question",input:{action:"reply",text:preReply}};}
  if(last.includes("<message>"+request+"</message>")){routes++;if(short||info)assert.ok(last.includes(privateContext));return {type:"tool_use",name:"StructuredOutput",id:"toolu_account_route",input:{action:"lead",taskId,resume:true,instruction:info?"Explain the official method only; do not start login.":"Verify the requester's authorized account through the actual provider-supported flow.",...(info?{resultDelivery:"text"}:{operationGoal:"verified"})}};}
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_account_other",input:{action:"ignore"}};
 });
 path=join(f.workspace,"provider-capability.txt");marker=join(f.workspace,"starts.txt");await writeFile(path,evidence);
 let sid:string|undefined;for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const channels=new ChannelGateway({store,adapters:[{id:"fixture",privateRecipient(actor){return actor==="owner"?{channel:"fixture",conversationId:"owner-dm",recipientId:"owner"}:undefined;},async send(i){sent.push({text:i.text,room:i.conversationId,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"account-confirmed-"+sent.length};}}]});const app=new CCApplication({...f,channels,ledger});
 const input=(messageId:string,text:string,replyTo?:string,senderId="owner")=>channels.receive({channel:"fixture",conversationId:"room",messageId,senderId,text,replyTo,kind:"message",revision:"1",occurredAt:Date.now()});
 try{
  const at=Date.now();store.receive({...source,senderId:"owner",text:info?"Handler supports which sign-in methods?":short?"Read-only lookup with Example CLI":"Can you check the read-only result?",kind:"message",revision:"1",occurredAt:at},at,true);
  ledger.createTask({id:taskId,source,title:info?"Handler CLI official sign-in methods":short?"登录并验证 Example CLI":"Existing read-only check"});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:sid});ledger.record(taskId,{kind:"close",reason:"Earlier attempt ended."});
  if(short){ledger.createTask({id:"old-web",title:"排查 Example 平台无法登录",source:{...source,messageId:"old-web"}});ledger.record("old-web",{kind:"link-session",role:"lead",sessionId:"untouched-web-lead"});ledger.record("old-web",{kind:"close",reason:"Earlier web attempt ended."});}
  if(explicit){input("hypothetical",hypothetical,"original");await app.poll();await app.waitForWork();assert.equal(ledger.task(taskId)?.phase,"closed");assert.equal(reads,0);assert.equal(starts,0);assert.equal(hypotheticalRoutes,1);}
  if(info||short){input("account-context",privateContext);await app.poll();if(short){input("account-context-2","Example 平台使用自己的身份登录就行");await app.poll();}input("other-account",other,undefined,"other");await app.poll();}
  if(info){store.receive({channel:"fixture",conversationId:"room",messageId:"earlier-answer",senderId:"bot",own:true,text:"First check the supported login method.",replyTo:"original",kind:"message",revision:"1",occurredAt:Date.now()},Date.now(),true);}
  input("last-request",request,explicit?"hypothetical":info?"earlier-answer":undefined);await app.poll();await app.waitForControl();await app.waitForWork();
  for(let i=0;i<10&&reads===0;i++){await new Promise(resolve=>setTimeout(resolve,100));await app.poll();await app.waitForWork();}
  const task=ledger.task(taskId)!;assert.equal(task.phase,supported?"running":info?"delivered":"closed",JSON.stringify({task,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(task.sessions.lead,sid);assert.equal(ledger.tasks().length,short?2:1);assert.equal(reads,1,JSON.stringify({task,sent,routes,reads,starts,reviewed}));assert.equal(starts,supported?1:0,JSON.stringify({task,sent,routes,reads,starts,reviewed}));assert.equal(reviewed,supported?1:0,JSON.stringify({task,sent,routes,reads,starts,reviewed}));
  if(short){assert.equal(ledger.task("old-web")?.sessions.lead,"untouched-web-lead");assert.equal(ledger.task("old-web")?.phase,"closed");}else assert.equal(routes,1);
  if(supported){assert.equal(await readFile(marker,"utf8"),"started\n");assert.equal(sent.at(-1)?.room,"owner-dm");assert.match(sent.at(-1)?.text??"",/SYNTHETIC-ACCOUNT-7/);assert.equal(task.followUp?.plan.kind,"person");assert.equal(task.delivery,undefined);}else{assert.equal(sent.at(-1)?.text,report);assert.equal(sent.at(-1)?.room,"room");assert.ok(!sent.some(x=>x.text.includes(other)));if(!info)assert.equal(task.delivery,undefined);}
  assert.equal(sent.length,explicit?2:1);
 }finally{await app.close();store.close();ledger.close();}
});
