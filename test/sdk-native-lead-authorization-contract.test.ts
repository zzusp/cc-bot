import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {readFile,writeFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";
import {createWebAPI} from "../src/console/web-api.ts";

const collect=(x:unknown):string[]=>typeof x==="string"?[x]:Array.isArray(x)?x.flatMap(collect):x&&typeof x==="object"?Object.values(x).flatMap(collect):[];

for(const presentation of ["private-message","originating-client"] as const)
for(const outcome of ["verified-checkpoint","verified","unbound-proof","not-verified","provider-error","deadline","deadline-pending"] as const)test("native official confirmation continues the same task: "+presentation+"/"+outcome,{timeout:60000},async t=>{
  const owner={channel:"fixture",conversationId:"group",messageId:"request"};
  const start="Start and verify the synthetic official client using my account.";
  const confirmation="I approved the synthetic provider request";
  const url="https://example.test/confirmation/?client=fixture#approve",code="SYNTHETIC-A9";
  const expiresAt=new Date(Date.now()+600000).toISOString();
  const operation={stage:"started",nextOwner:"requester",nextStep:"Verify the existing attempt.",receiptId:"toolu_native_auth_start",authorization:{verificationUrl:url,userCode:code,expiresAt,presentation}};
  const verified=outcome.startsWith("verified"), deadline=outcome.startsWith("deadline");
  const draft="Confirm the existing synthetic provider request.";
  const final=verified?"The existing synthetic client is authenticated.":deadline?"The confirmation deadline passed; authentication was not verified.":outcome==="unbound-proof"?"The current provider result has no matching authentication evidence. No login was restarted.":outcome==="provider-error"?"The read of the original provider state failed. No login was restarted.":"The existing synthetic client is not authenticated. No login was restarted.";
  let taskId="",starts=0,checks=0,reviews=0,expiry=0,statusCalls=0,routerConfirmationCalls=0,firstVerified=false,receiptId="",marker="",stateFile="";
  const sent:{room:string;text:string;id:string;messageId:string;replyTo?:string}[]=[];
  const f=await fixture(t,(request)=>{
    const sys=JSON.stringify(request.system),last=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    const schema=request.tools?.find((tool:any)=>tool.name==="StructuredOutput")?.input_schema;
    const decision=(id:string,input:object)=>({type:"tool_use",name:"StructuredOutput",id,input});
    if(schema?.properties?.authorizationHandoffApproved){
      reviews++;
      assert.ok(!last.includes(code)&&!last.includes(url),"specialist authorization review does not receive private fields");
      return decision("toolu_auth_private_review",{accepted:true,authorizationHandoffApproved:true,finalApproved:false,reason:"Verified synthetic provider issue."});
    }
    if(schema?.properties?.goalStatus)throw Error("Ordinary task ending does not need an automatic Goal Review");
    const pub=preparedRouterSend(request,"toolu_auth_publish");if(pub)return pub;
    if(schema?.properties?.kind&&schema.properties.kind.enum?.includes("supplement"))return decision("toolu_auth_classify",{kind:"supplement",action:"work",instruction:"Verify the original synthetic client without starting it again.",operationGoal:"verified"});
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      if(last.includes("Structured output provided successfully")&&!last.includes("<cross-session-message"))return {type:"text",text:"Recorded."};
      const resumed=firstVerified&&(last.includes(confirmation)||all.includes(confirmation)||all.includes("Ledger notice")||all.includes("follow-up"));
      if(resumed){
        if(deadline){
          if(!all.includes("toolu_auth_expiry_reply")){expiry++;return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_auth_expiry_reply",input:{packet:JSON.stringify({text:final,route:"owner-dm",final:false,disposition:{action:"reply"}})}};}
          assert.match(last,/fixture-receipt/);return decision("toolu_auth_expiry_close",{decision:{kind:"close",reason:final}});
        }
        if(!all.includes("toolu_native_check")){
          checks++;assert.ok(all.includes("toolu_native_auth_start"),"verification sees the exact original native operation");
          return {type:"tool_use",name:"Bash",id:"toolu_native_check",input:{command:"cat "+JSON.stringify(outcome==="provider-error"?stateFile+".missing":stateFile),description:"Read the original synthetic client state"}};
        }
        if(!all.includes("toolu_auth_final")){
          assert.match(last,verified?/FIXTURE_AUTHENTICATED/:outcome==="unbound-proof"?/STALE_PROVIDER_PROOF/:outcome==="provider-error"?/No such file/:/FIXTURE_NOT_AUTHENTICATED/);
          return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_auth_final",input:{packet:JSON.stringify({text:final,route:"owner-dm",replyTo:"approved",final:verified,disposition:{action:"reply"},...(outcome==="verified-checkpoint"&&{operation:{stage:"verified",nextOwner:"none",nextStep:"Read of the original authenticated client succeeded.",receiptId:"toolu_native_check"}})})}};
        }
        assert.match(last,/fixture-receipt/);
        return decision("toolu_auth_finish",{decision:{kind:verified?"complete":"close",reason:final}});
      }
      if(last.includes("toolu_auth_dispatch")){
        const json=collect(request.messages.at(-1)).find(x=>x.startsWith('{"state":'));assert.ok(json,last);
        const result=JSON.parse(json);
        assert.equal(result.state,"sent");receiptId=result.receiptId;firstVerified=true;
        return decision("toolu_auth_person_wait",{decision:{kind:"blocked",reason:"Waiting for confirmation."},update:{action:"follow_up",plan:{kind:"person",assignee:"owner",receiptId,nextStep:operation.nextStep,checkAt:expiresAt}}});
      }
      if(last.includes(operation.receiptId))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_auth_dispatch",input:{packet:JSON.stringify({text:draft,route:"assist",final:false,operation,disposition:{action:"assist",assistance:{text:draft,nextStep:operation.nextStep,checkAt:expiresAt}}})}};
      assert.equal(starts++,0,"the authorization operation starts once");
      return {type:"tool_use",name:"Bash",id:operation.receiptId,input:{command:"printf '%s\\n' 'started' >> "+JSON.stringify(marker)+"; printf '%s\\n' 'Open "+url+" and confirm "+code+"'",description:"Start a harmless synthetic operation"}};
    }
    if(last.includes("<message>"+confirmation+"</message>")){routerConfirmationCalls++;return decision("toolu_auth_continue",{action:"lead",taskId,instruction:"Verify the original synthetic client without starting it again.",operationGoal:"verified"});}
    if(last.includes("toolu_auth_publish")||last.includes("Structured output provided successfully")||last.includes("<cross-session-message"))return decision("toolu_auth_ignore",{action:"ignore"});
    return decision("toolu_auth_assign",{action:"lead",title:"Verify official client",instruction:start,operationGoal:"verified"});
  });
  marker=join(f.workspace,"start-count.txt");stateFile=join(f.workspace,"client-state.txt");
  await writeFile(stateFile,"FIXTURE_NOT_AUTHENTICATED");
  const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",privateRecipient(actor){if(actor==="owner")return {channel:"fixture",conversationId:"owner-dm",recipientId:"owner"};},async send(i){const messageId="fixture-receipt-"+(sent.length+1);sent.push({room:i.conversationId,text:i.text,id:i.id,messageId,replyTo:i.replyTo});return outcome==="deadline-pending"&&i.text===final?{id:i.id,channel:i.channel,conversationId:i.conversationId,state:"pending",providerId:"pending-deadline"}:{id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId};},async status(r){statusCalls++;assert.equal(r.providerId,"pending-deadline");return {...r,state:"sent",messageId:"fixture-receipt-2"};}}]});
  const app=new CCApplication({...f,channels,ledger});
  try{
    app.setAssistanceFallbackChannel("fixture","owner-dm",true);
    channels.receive({...owner,senderId:"owner",occurredAt:Date.now(),text:start,kind:"message",revision:"1"});
    await app.poll();await app.waitForWork();
    const task=ledger.tasks()[0]!;taskId=task.id;const original=task.sessions.lead;
    assert.ok(original);assert.equal(task.followUp?.plan.kind,"person",JSON.stringify({task,events:app.snapshot().events.filter(e=>e.state==="failed")}));
    assert.equal(task.followUp?.plan.checkAt,expiresAt);assert.equal(task.followUp?.plan.receiptId,receiptId);
    const challenged=sent.filter(s=>s.text.includes(code)||s.text.includes(url));assert.equal(challenged.length,1);assert.equal(challenged[0]!.room,"owner-dm");
    assert.equal(reviews,1);assert.equal(task.delivery,undefined);
    const {api}=createWebAPI({app,channels,ledger,history:{leadExecutionMilliseconds:()=>null},dataDir:f.dataDir,workspace:f.workspace,knowledge:{skillsDir:"."},adapters:[],options:{}} as unknown as Parameters<typeof createWebAPI>[0]);
    const detail=(await api({path:"/tasks/"+task.id,query:new URLSearchParams(),method:"GET",base:"http://127.0.0.1",sessionId:"test",body:async()=>({})}))?.value as Record<string,unknown>;
    assert.equal(detail.pendingFollowUp,true);assert.ok(!JSON.stringify(detail).includes(code)&&!JSON.stringify(detail).includes(url),"do not expose authorization fields to task detail");
    if(deadline){await app.patrol(new Date(Date.parse(expiresAt)+1000).toISOString());await app.waitForWork();assert.equal(expiry,1);assert.equal(checks,0);}
    else{
      if(verified)await writeFile(stateFile,"FIXTURE_AUTHENTICATED");
      if(outcome==="unbound-proof")await writeFile(stateFile,"STALE_PROVIDER_PROOF");
      channels.receive({channel:"fixture",conversationId:"owner-dm",messageId:"approved",replyTo:challenged[0]!.messageId,senderId:"owner",occurredAt:Date.now(),text:confirmation,kind:"message",revision:"1"});
      await app.poll();await app.waitForWork();
      assert.equal(checks,1,JSON.stringify({task:ledger.task(taskId),events:app.snapshot().events.filter(e=>e.state==="failed"),requests:f.requests.slice(-8).map(r=>({tools:r.tools?.filter((t:any)=>["StructuredOutput","mcp__channel_gateway__send"].includes(t.name)).map((t:any)=>[t.name,Object.keys(t.input_schema?.properties??{})]),last:JSON.stringify(r.messages.at(-1)).slice(0,800)}))}));
    }
    const done=ledger.task(taskId)!;
    assert.equal(ledger.tasks().length,1);
    assert.equal(done.phase,verified?"delivered":"closed",JSON.stringify({done,sent,events:app.snapshot().events.filter(e=>e.state==="failed"),requests:f.requests.slice(-10).map(r=>({tools:r.tools?.filter((t:any)=>["StructuredOutput","mcp__channel_gateway__send"].includes(t.name)).map((t:any)=>[t.name,Object.keys(t.input_schema?.properties??{})]),last:JSON.stringify(r.messages.at(-1)).slice(0,1800)}))}));
    assert.equal(done.followUp,undefined);assert.equal(starts,1);assert.equal((await readFile(marker,"utf8")).trim(),"started");
    assert.equal(sent.filter(s=>s.text.includes(code)||s.text.includes(url)).length,1);assert.equal(sent.filter(s=>s.text===final).length,1);
    assert.equal(reviews,1,"no ordinary content review after the outcome");
    assert.equal(routerConfirmationCalls,0,"an exact authorization receipt already identifies the original Lead");
    if(verified)assert.ok(done.delivery&&ledger.receipt(done.delivery.receiptId)?.messageId);
    else assert.equal(done.delivery,undefined);
    await app.patrol(new Date(Date.parse(expiresAt)+10000).toISOString());await app.waitForWork();
    assert.equal(starts,1);assert.equal(checks,deadline?0:1);
    if(outcome==="deadline-pending")assert.ok(statusCalls>0,"pending deadline notification reconciles its original receipt");
    assert.equal(sent.find(s=>s.text===final)?.room,"owner-dm");
  }finally{await app.close();store.close();ledger.close();}
});


for(const [privateAvailable,ownerVerified] of [[false,true],[true,false],[true,true]] as const)test("native cross-channel account confirmation uses the configured verified private route: "+privateAvailable+"/"+ownerVerified,{timeout:60000},async t=>{
  const verifiedPrivate=privateAvailable&&ownerVerified;
  const taskId="cross-channel-operation",source={channel:"web",conversationId:"primary",messageId:"web-original"},start="Use the existing synthetic account operation through its official confirmation.";
  const originalSeed="Seed the existing synthetic Lead; do not initiate any provider operation.";
  const auth={verificationUrl:"https://example.test/confirm?fixture=2",userCode:"SYNTHETIC-CROSS",expiresAt:new Date(Date.now()+600000).toISOString(),presentation:"originating-client"};
  const operation={stage:"started",nextOwner:"requester",nextStep:"Confirm the original client.",receiptId:"toolu_cross_auth",authorization:auth};
  const candidate="Please confirm this synthetic official provider request.";
  let starts=0,reviews=0;
  const sent:{room:string;channel:string;text:string;id:string;replyTo?:string}[]=[];
  const f=await fixture(t,request=>{
    const last=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    const schema=request.tools?.find((tool:any)=>tool.name==="StructuredOutput")?.input_schema;
    const d=(id:string,input:object)=>({type:"tool_use",name:"StructuredOutput",id,input});
    if(last.includes(originalSeed))return {type:"text",text:"Ready."};
    if(schema?.properties?.authorizationHandoffApproved){reviews++;assert.ok(!last.includes(auth.userCode)&&!last.includes(auth.verificationUrl));return d("toolu_cross_review",{accepted:true,authorizationHandoffApproved:true,finalApproved:false,reason:"The intended configured private route is authorized."});}
    if(schema?.properties?.goalStatus)throw Error("Ordinary continuation has no automatic Goal Review");
    const pub=preparedRouterSend(request,"toolu_cross_publish");if(pub)return pub;
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      assert.match(all,/Seed the existing synthetic Lead/);
      assert.match(all,/ding-current/);
      if(last.includes("Structured output provided successfully")&&!last.includes("<cross-session-message"))return {type:"text",text:"Recorded."};
      if(last.includes("toolu_cross_send")){
        const json=collect(request.messages.at(-1)).find(x=>x.startsWith('{"state":'));assert.ok(json,last);const receipt=JSON.parse(json);assert.equal(receipt.state,"sent");return d("toolu_cross_wait",{decision:{kind:"blocked",reason:"Waiting for official confirmation."},update:{action:"follow_up",plan:{kind:"person",assignee:"owner",receiptId:receipt.receiptId,nextStep:operation.nextStep,checkAt:auth.expiresAt}}});
      }
      if(last.includes(operation.receiptId))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_cross_send",input:{packet:JSON.stringify({text:candidate,route:"assist",final:false,operation,disposition:{action:"assist",assistance:{text:candidate,nextStep:operation.nextStep,checkAt:auth.expiresAt,...(verifiedPrivate&&{replyTo:"ding-request"})}}})}};
      assert.equal(starts++,0);return {type:"tool_use",name:"Bash",id:operation.receiptId,input:{command:"printf '%s\\n' 'Open "+auth.verificationUrl+" and confirm "+auth.userCode+"'",description:"Print a synthetic provider confirmation"}};
    }
    if(last.includes("<message>"+start+"</message>"))return d("toolu_cross_route",{action:"lead",taskId,instruction:start,operationGoal:"verified"});
    return d("toolu_cross_ignore",{action:"ignore"});
  });
  const {startSession}=await import("../src/runtime.ts");
  let original:string|undefined;
  for await(const e of startSession({...f,role:"lead",input:originalSeed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")original=e.session_id;
  assert.ok(original);
  const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:"); 
  const adapter=(id:string)=>({id,privateRecipient(actor:string){if(id==="web"&&actor==="console-operator")return {channel:id,conversationId:"primary",recipientId:actor};if(id==="dingtalk"&&privateAvailable&&actor==="ding-self")return {channel:id,conversationId:"ding-current",recipientId:actor};},async send(i:any){sent.push({room:i.conversationId,channel:id,text:i.text,id:i.id,replyTo:i.replyTo});return {id:i.id,conversationId:i.conversationId,channel:id,state:"sent" as const,messageId:"cross-receipt-"+sent.length};}});
  const channels=new ChannelGateway({store,adapters:[adapter("web"),adapter("dingtalk")]});
  const app=new CCApplication({...f,env:{...f.env,CC_DINGTALK_SELF_ID:"ding-self"},channels,ledger});
  try{
    const old=new Date(Date.now()-30000).toISOString();
    store.receive({...source,senderId:"console-operator",text:"Use my synthetic account",kind:"message",revision:"1",occurredAt:Date.parse(old)},Date.parse(old),true);
    ledger.createTask({id:taskId,title:"Official synthetic operation",source,at:old});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:original,at:old});
    assert.ok(app.setAssistanceFallbackChannel(verifiedPrivate?"dingtalk":"web",verifiedPrivate?"ding-current":"primary",true));
    channels.receive({channel:"dingtalk",conversationId:"ding-current",messageId:"ding-request",senderId:"ding-self",...(ownerVerified&&{fromChannelAccount:true,verifiedInbound:true}),text:start,kind:"message",revision:"1",occurredAt:Date.now()});
    await app.poll();await app.waitForWork();
    const done=ledger.task(taskId)!;assert.equal(ledger.tasks().length,1);assert.equal(done.sessions.lead,original);
    assert.equal(done.followUp?.plan.kind,"person",JSON.stringify({done,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));
    assert.equal(starts,1);assert.equal(reviews,1);assert.equal(sent.length,1);
    assert.equal(sent[0]!.channel,verifiedPrivate?"dingtalk":"web");assert.equal(sent[0]!.room,verifiedPrivate?"ding-current":"primary");assert.ok(sent[0]!.text.includes(auth.userCode));
    if(verifiedPrivate)assert.equal(sent[0]!.replyTo,"ding-request");
    assert.equal(done.delivery,undefined);assert.equal(ledger.receipt(done.followUp!.plan.receiptId!)?.outcome,"sent");
  }finally{await app.close();store.close();ledger.close();}
});


for(const operation of [true,false])test("a short explicitly selected console input reaches the original native Lead without Router: "+operation, {timeout:60000},async t=>{
  const taskId="selected-operation",source={channel:"fixture",conversationId:"original-room",messageId:"original-request"},input=operation?"Login Example":"Continue the calculation",seedText="Seed the selected operation Lead; do not execute.";
  const report=operation?"Missing the official confirmation route. Identify an approved confirmation route.":"The verified synthetic calculation is 27.";
  let routerCalls=0,reads=0,docsPath="";
  const sent:{channel:string;room:string;text:string;replyTo?:string}[]=[];
  const f=await fixture(t,request=>{
    const last=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    const d=(id:string,input:object)=>({type:"tool_use",name:"StructuredOutput",id,input});
    if(last.includes(seedText))return {type:"text",text:"Ready."};
    if(request.tools?.some((t:any)=>t.name==="mcp__channel_gateway__send")){
      assert.ok(all.includes(input));assert.match(all,/Seed the selected operation Lead/);
      if(!all.includes("toolu_selected_docs")){reads++;return {type:"tool_use",name:"Read",id:"toolu_selected_docs",input:{file_path:docsPath}};}
      assert.match(all,operation?/The fixture has no authorized confirmation route/:/Verified fixture calculation: 27/);
      if(!all.includes("toolu_selected_report"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_selected_report",input:{packet:JSON.stringify({text:report,route:"primary",replyTo:"short-operation",final:!operation,disposition:{action:"reply"}})}};
      assert.match(last,/selected-receipt/);return d("toolu_selected_close",{decision:{kind:operation?"close":"complete",reason:operation?"Identify an approved confirmation route.":report}});
    }
    if(last.includes(input))routerCalls++;
    return d("toolu_selected_router_ignore",{action:"ignore"});
  });
  docsPath=join(f.workspace,"synthetic-provider-docs.txt");await writeFile(docsPath,operation?"The fixture has no authorized confirmation route. No provider operation was launched.":"Verified fixture calculation: 27");
  const {startSession}=await import("../src/runtime.ts");let original:string|undefined;
  for await(const e of startSession({...f,role:"lead",input:seedText,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")original=e.session_id;
  assert.ok(original);
  const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");
  const adapter=(id:string)=>({id,async send(i:any){sent.push({channel:id,room:i.conversationId,text:i.text,replyTo:i.replyTo});return {id:i.id,channel:id,conversationId:i.conversationId,state:"sent" as const,messageId:"selected-receipt"};}});
  const channels=new ChannelGateway({store,adapters:[adapter("fixture"),adapter("web")]});const app=new CCApplication({...f,channels,ledger});
  try{
    const old=new Date(Date.now()-30000).toISOString();
    store.receive({...source,senderId:"owner",text:"Use my own account",occurredAt:Date.parse(old),kind:"message",revision:"1"},Date.parse(old),true);
    ledger.createTask({id:taskId,title:"Verify Example CLI",source,at:old});if(operation)ledger.record(taskId,{kind:"operation-goal",goal:"verified",at:old});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:original,at:old});
    channels.receive({channel:"web",conversationId:"primary",messageId:"short-operation",senderId:"console-operator",text:input,operatorTaskInput:{taskId,sessionId:original},occurredAt:Date.now(),kind:"message",revision:"1"});
    await app.poll();await app.waitForWork();
    const done=ledger.task(taskId)!;assert.equal(routerCalls,0);assert.equal(reads,1,JSON.stringify({done,events:app.snapshot().events.filter(e=>e.state==="failed"),requests:f.requests.map(r=>({tools:r.tools?.filter((t:any)=>["StructuredOutput","mcp__channel_gateway__send"].includes(t.name)).map((t:any)=>t.name),last:JSON.stringify(r.messages.at(-1)).slice(0,500),hasInput:JSON.stringify(r.messages).includes(input),hasSeed:JSON.stringify(r.messages).includes(seedText)}))}));assert.equal(ledger.tasks().length,1);assert.equal(done.sessions.lead,original);
    assert.equal(done.phase,operation?"closed":"delivered",JSON.stringify({done,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));
    if(operation)assert.equal(done.closure?.reason,"Identify an approved confirmation route.");assert.deepEqual(sent,[{channel:"web",room:"primary",text:report,replyTo:"short-operation"}]);if(operation)assert.equal(done.delivery,undefined);else assert.equal(ledger.receipt(done.delivery!.receiptId)?.messageId,"selected-receipt");
    assert.ok(done.work?.toolReceipts?.some(x=>x.tool==="Read"&&x.outcome==="tool-returned"));
  }finally{await app.close();store.close();ledger.close();}
});


test("private authorization updates never replace the original business recipient", {timeout:60000}, async t=>{
  const origin={channel:"web",conversationId:"primary",messageId:"business-request"};
  const businessRequest="Verify the synthetic business result using the separate authorized synthetic account; send me the final result here.";
  const confirmed="I confirmed the synthetic account operation.";
  const privateRoom="authorizer-dm",ask="Please confirm the synthetic provider request.",status="The synthetic operation is waiting for your confirmation.",final="Verified synthetic business total: 73.";
  const auth={verificationUrl:"https://example.test/confirm?fixture=split",userCode:"SYNTHETIC-SPLIT",expiresAt:new Date(Date.now()+600000).toISOString(),presentation:"private-message"};
  const operation={stage:"started",nextOwner:"requester",nextStep:"Verify the original account and calculate the result.",receiptId:"toolu_split_auth",authorization:auth};
  const sent:{channel:string;room:string;text:string;id:string;messageId:string;replyTo?:string}[]=[];
  let taskId="",assistanceId="",starts=0,checks=0,reviewed=0,routerConfirmation=0,verifiedState="";
  const f=await fixture(t,request=>{
    const last=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    const schema=request.tools?.find((tool:any)=>tool.name==="StructuredOutput")?.input_schema;
    const d=(id:string,input:object)=>({type:"tool_use",name:"StructuredOutput",id,input});
    const send=(id:string,packet:object)=>({type:"tool_use",name:"mcp__channel_gateway__send",id,input:{packet:JSON.stringify(packet)}});
    if(schema?.properties?.authorizationHandoffApproved){reviewed++;assert.ok(!last.includes(auth.userCode)&&!last.includes(auth.verificationUrl));return d("toolu_split_auth_review",{accepted:true,authorizationHandoffApproved:true,finalApproved:false,reason:"Only the separate synthetic authorizer receives the official confirmation."});}
    if(schema?.properties?.goalStatus)throw Error("No automatic Goal Review");
    const pub=preparedRouterSend(request,"toolu_split_publish");if(pub)return pub;
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      if(last.includes("Structured output provided successfully")&&!last.includes("<cross-session-message"))return {type:"text",text:"Recorded."};
      const receipt=()=>{const raw=collect(request.messages.at(-1)).find(value=>value.startsWith('{"state":'));assert.ok(raw,last);return JSON.parse(raw);};
      if(all.includes(confirmed)){
        assert.ok(all.includes("toolu_split_auth"),"the verification carries the original provider attempt");
        if(!all.includes("toolu_split_check")){checks++;return {type:"tool_use",name:"Bash",id:"toolu_split_check",input:{command:"cat "+JSON.stringify(verifiedState),description:"Read the existing synthetic client and business result"}};}
        if(!all.includes("toolu_split_business")){assert.match(last,/AUTHENTICATED; TOTAL=73/);return send("toolu_split_business",{text:final,route:origin.conversationId,replyTo:origin.messageId,final:true,disposition:{action:"reply"}});}
        assert.equal(receipt().state,"sent");return d("toolu_split_finish",{decision:{kind:"complete",reason:final}});
      }
      if(last.includes("toolu_split_status")){const r=receipt();assert.equal(r.state,"sent");assert.notEqual(r.receiptId,assistanceId);return d("toolu_split_wait",{decision:{kind:"blocked",reason:"Waiting for the separate authorizer."},update:{action:"follow_up",plan:{kind:"person",assignee:"authorizer",receiptId:assistanceId,nextStep:operation.nextStep,checkAt:auth.expiresAt}}});}
      if(last.includes("toolu_split_send")){const r=receipt();assert.equal(r.state,"sent");assistanceId=r.receiptId;return send("toolu_split_status",{text:status,route:privateRoom,final:false,disposition:{action:"reply"}});}
      if(last.includes(operation.receiptId))return send("toolu_split_send",{text:ask,route:"assist",final:false,operation,disposition:{action:"assist",assistance:{text:ask,recipientName:"Synthetic Authorizer",channelId:"dingtalk",nextStep:operation.nextStep,checkAt:auth.expiresAt}}});
      assert.equal(starts++,0);return {type:"tool_use",name:"Bash",id:operation.receiptId,input:{command:"printf '%s\\n' 'Open "+auth.verificationUrl+" and confirm "+auth.userCode+"'",description:"Start the isolated synthetic client"}};
    }
    if(last.includes("<message>"+confirmed+"</message>")){routerConfirmation++;return d("toolu_split_continue",{action:"lead",taskId,instruction:"Verify existing result and report it to the original requester.",operationGoal:"verified"});}
    if(last.includes("<message>"+businessRequest+"</message>"))return d("toolu_split_route",{action:"lead",title:"Verified split recipient fixture",instruction:businessRequest,operationGoal:"verified",resultDelivery:"text"});
    return d("toolu_split_ignore",{action:"ignore"});
  });
  verifiedState=join(f.workspace,"split-client-state.txt");await writeFile(verifiedState,"NOT_AUTHENTICATED");
  const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");
  const adapter=(id:string)=>({id,async resolveDirectAssistanceRecipient(name:string){if(id==="dingtalk"&&name==="Synthetic Authorizer")return {channel:id,conversationId:privateRoom,recipientId:"authorizer-id"};},async send(i:any){const messageId="split-receipt-"+(sent.length+1);sent.push({channel:id,room:i.conversationId,text:i.text,id:i.id,messageId,replyTo:i.replyTo});return {id:i.id,channel:id,conversationId:i.conversationId,state:"sent" as const,messageId};}});
  const channels=new ChannelGateway({store,adapters:[adapter("web"),adapter("dingtalk")]});const app=new CCApplication({...f,channels,ledger});
  try{
    app.setAssistanceFallbackChannel("dingtalk",privateRoom,true);
    channels.receive({...origin,senderId:"console-operator",text:businessRequest,kind:"message",revision:"1",occurredAt:Date.now()});
    await app.poll();await app.waitForWork();const task=ledger.tasks()[0]!;taskId=task.id;
    assert.equal(sent.length,2,JSON.stringify({task,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));
    assert.equal(store.conversationAnchor("dingtalk",privateRoom),undefined,"no private inbound exists when the follow-up status sends");
    assert.ok(sent[0]!.text.includes(auth.userCode));assert.deepEqual(sent.map(s=>[s.channel,s.room]),[["dingtalk",privateRoom],["dingtalk",privateRoom]]);
    assert.equal(sent[1]!.text,status);assert.equal(task.followUp?.plan.receiptId,assistanceId);assert.equal(ledger.receipt(assistanceId)?.recipientId,"authorizer-id");assert.equal(task.delivery,undefined);
    await writeFile(verifiedState,"AUTHENTICATED; TOTAL=73");
    channels.receive({channel:"dingtalk",conversationId:privateRoom,messageId:"authorizer-response",replyTo:sent[0]!.messageId,senderId:"authorizer-id",senderName:"Synthetic Authorizer",text:confirmed,kind:"message",revision:"1",occurredAt:Date.now()});
    await app.poll();await app.waitForWork();
    const done=ledger.task(taskId)!;assert.equal(ledger.tasks().length,1);assert.equal(starts,1);assert.equal(checks,1);assert.equal(reviewed,1);assert.equal(routerConfirmation,0);
    assert.equal(done.phase,"delivered",JSON.stringify({done,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));
    assert.equal(sent.length,3);assert.deepEqual([sent[2]!.channel,sent[2]!.room,sent[2]!.replyTo,sent[2]!.text],["web","primary","business-request",final]);
    const result=ledger.receipt(done.delivery!.receiptId)!;assert.equal(result.messageId,sent[2]!.messageId);assert.equal(result.source.channel,origin.channel);assert.equal(result.source.conversationId,origin.conversationId);assert.notEqual(result.id,assistanceId);assert.equal(result.final,true);assert.equal(done.followUp,undefined);
    assert.ok(sent.slice(1).every(s=>!s.text.includes(auth.userCode)&&!s.text.includes(auth.verificationUrl)));
  }finally{await app.close();store.close();ledger.close();}
});
