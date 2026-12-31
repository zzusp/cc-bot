import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import test from "node:test";
import { fixture, preparedRouterSend } from "./sdk-fixture.ts";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import type { SendIntent } from "../src/channels/types.ts";
import { TaskLedger } from "../src/ledger/index.ts";
import { taskWorkspacePath } from "../src/task-workspace.ts";

// Delivery is an ordinary Lead tool call. These cases use the actual SDK,
// actual file materialisation, and independently observed provider results.
for (const scenario of ["local-only-report","artifact","native-artifact","mismatch","quiet-close-final","quiet-close-lead-draft","quiet-close-operation","quiet-close-artifact","quiet-close-unknown","quiet-close-failed","quiet-close-pending","closing","revision"] as const) test("native Lead delivery contract: "+scenario,{timeout:90000},async t=>{
  const local=scenario==="local-only-report", artifact=scenario==="artifact"||scenario==="native-artifact"||scenario==="quiet-close-artifact"||scenario==="mismatch";
  const delayed=scenario.startsWith("quiet-close-");
  const unknown=scenario==="quiet-close-unknown", failed=scenario==="quiet-close-failed", pending=scenario==="quiet-close-pending";
  const evidence=scenario==="revision"||scenario==="quiet-close-operation";
  const result=scenario==="quiet-close-lead-draft"?"The Lead selected this final status.":"Status is green from the signed fixture.";
  const second="Updated signed result is amber.", follow="Continue the signed status task: record the updated signed observation.";
  const start=Promise.withResolvers<SendIntent>(),release=Promise.withResolvers<void>();
  t.signal.addEventListener("abort",()=>release.resolve(),{once:true});
  t.after(()=>release.resolve());
  let taskId:string|undefined, sawResult=false, checkedBadArtifact=false, statusCalls=0;
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1)),sys=JSON.stringify(request.system);
    const send=(id:string,text:string,final:boolean,file?:{name:string;kind:"file"})=>({type:"tool_use",id,name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text,route:"signed-room",replyTo:all.includes(follow)?"continuation":"original",final,disposition:{action:"reply"},...(file&&{artifact:file})})}});
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      if(all.includes(follow)){
        if(!all.includes("toolu_continued_result"))return send("toolu_continued_result",second,true);
        assert.match(last,/actual-continuation/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_continued_complete",input:{decision:{kind:"complete",reason:second}}};
      }
      if(evidence&&!all.includes("toolu_signed_evidence"))return {type:"tool_use",name:"Bash",id:"toolu_signed_evidence",input:{command:"node -e \"console.log('Exact signed status is green.')\"",description:"Read the signed fixture evidence"}};
      if(evidence)assert.match(all,/Exact signed status is green/);
      if(artifact&&!all.includes("toolu_write_artifact")){
        taskId=ledger.tasks()[0]!.id;
        const path=join(taskWorkspacePath(f.workspace,taskId),"artifacts","status.txt");mkdirSync(dirname(path),{recursive:true});
        return {type:"tool_use",name:"Write",id:"toolu_write_artifact",input:{file_path:path,content:"green"}};
      }
      if(scenario==="mismatch"&&!all.includes("toolu_wrong_artifact"))return send("toolu_wrong_artifact",result,true,{name:"unrelated.txt",kind:"file"});
      if(scenario==="mismatch"&&!all.includes("toolu_final_result")){assert.match(last,/approved-artifact-unavailable/);assert.equal(actual.filter(i=>i.text===result).length,0);checkedBadArtifact=true;}
      if(!all.includes("toolu_final_result"))return send("toolu_final_result",result,!local,artifact?{name:"artifacts/status.txt",kind:"file"}:undefined);
      sawResult=true;
      if(unknown||failed){
        assert.match(last,unknown?/unknown/:/failed/);
        return {type:"tool_use",name:"StructuredOutput",id:"toolu_delivery_wait",input:{decision:{kind:"wait",reason:"The provider maintenance window has not ended"},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",assignee:"Fixture provider",condition:"Provider maintenance ends",nextStep:"Resume after the provider maintenance window ends",checkAt:"2090-01-01T00:00:00Z"}}}};
      }
      assert.match(last,local?/local|sent/:/actual-result/);
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_delivery_done",input:{decision:{kind:local?"close":"complete",reason:local?"Stored in the local conversation.":result}}};
    }
    const pub=preparedRouterSend(request,"toolu_signed_assign");if(pub)return pub;
    if(last.includes("toolu_signed_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_signed_ignore",input:{action:"ignore"}};
    if(taskId&&last.includes(follow))return {type:"tool_use",name:"StructuredOutput",id:"toolu_signed_continue",input:{action:"lead",taskId,instruction:follow}};
    if(sys.includes("You are the independent authorization operation reviewer"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_signed_operation_review",input:{accepted:true,reason:"Fixture evidence independently verified",finalApproved:true}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_signed_route",input:{action:"lead",title:"Verify signed status",instruction:"Verify the signed fixture and report the result",...(artifact?{resultDelivery:"artifact"}:!local?{resultDelivery:"text"}:{}),...(scenario==="quiet-close-operation"?{operationGoal:"verified"}:{})}};
  });
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const actual:SendIntent[]=[];let artifactBytes:string|undefined;
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",...(local&&{localOnly:true as const}),async send(i){
    assert.ok(!local,"A local conversation must not call the provider"); actual.push(i);
    if(i.text===result){
      assert.equal(i.conversationId,"signed-room");assert.equal(i.replyTo,"original");
      if(artifact){assert.ok(i.file);artifactBytes=await readFile(i.file.path,"utf8");}
      if(delayed){assert.equal(ledger.tasks()[0]!.phase,"running");assert.equal(ledger.receipt(i.id)?.outcome,"unknown");start.resolve(i);await release.promise;}
      if(unknown||failed)return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:unknown?"unknown":"failed",reason:"fixture-provider-no-confirmation"};
      if(pending)return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"pending",providerId:"accepted-final"};
    }
    return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:i.text===second?"actual-continuation":"actual-result"};
  },async status(r){statusCalls++;assert.equal(r.providerId,"accepted-final");return {...r,state:"sent",messageId:"actual-result"};}}]});
  const app=new CCApplication({...f,channels,ledger});
  try{
    await app.startRouter();channels.receive({channel:"fixture",conversationId:"signed-room",messageId:"original",kind:"message",senderId:"owner",revision:"1",occurredAt:Date.now(),text:"Verify the signed fixture and report its status."});
    await app.poll();const done=app.waitForWork();
    if(delayed){const intent=await Promise.race([start.promise,done.then(()=>undefined)]);assert.ok(intent,"Lead invoked the provider before returning the final decision");assert.equal(ledger.tasks()[0]!.phase,"running");assert.equal(store.receipt(intent.id)?.state,"unknown");release.resolve();}
    await done;
    const task=ledger.tasks()[0]!;taskId=task.id;assert.ok(task.sessions.lead);assert.equal(sawResult,true,JSON.stringify({task,events:app.snapshot().events.filter(e=>e.state==="failed")}));
    assert.equal(ledger.tasks().length,1);assert.ok(!app.snapshot().events.some(e=>e.kind==="router.delivery.received"||e.kind==="router.intent.queued"));
    if(local){assert.equal(task.phase,"closed");assert.deepEqual(actual,[]);assert.equal(task.delivery,undefined);assert.equal(store.conversationMessages("fixture","signed-room",0,30).items.filter(e=>e.message.own&&e.message.text===result).length,1);return;}
    const sends=actual.filter(i=>i.text===result);assert.equal(sends.length,1);
    if(artifact){assert.equal(artifactBytes,"green");assert.equal(ledger.receipt(sends[0]!.id)?.fileAttached,true);}
    if(scenario==="mismatch")assert.ok(checkedBadArtifact);
    if(pending)assert.ok(statusCalls>=1);
    if(unknown||failed){assert.notEqual(task.phase,"delivered");assert.equal(task.delivery,undefined);assert.equal(ledger.receipt(sends[0]!.id)?.outcome,unknown?"unknown":"failed");assert.notEqual(task.settlement?.decision?.kind,"complete");return;}
    assert.equal(task.phase,"delivered",JSON.stringify({task,sends}));assert.equal(task.settlement?.decision?.kind,"complete");assert.equal(task.delivery?.receiptId,sends[0]!.id);assert.equal(ledger.receipt(sends[0]!.id)?.messageId,"actual-result");assert.equal(ledger.receipt(sends[0]!.id)?.final,true);assert.equal(task.work?.result,result);
    if(scenario==="quiet-close-operation")assert.equal(task.operationGoal,"verified");
    if(scenario==="closing"){
      const lead=task.sessions.lead;channels.receive({channel:"fixture",conversationId:"signed-room",messageId:"continuation",kind:"message",senderId:"owner",revision:"1",occurredAt:Date.now(),text:follow});await app.poll();await app.waitForWork();
      const next=ledger.task(task.id)!;assert.equal(next.sessions.lead,lead);assert.equal(ledger.tasks().length,1);assert.equal(next.phase,"delivered");assert.equal(next.work?.result,second);assert.equal(actual.filter(i=>i.text===second).length,1);
    }
  }finally{release.resolve();await app.close();store.close();ledger.close();}
});

test("a proven pre-provider route failure can be retried after the route becomes available",{timeout:90000},async t=>{
  const ask="Please confirm the fixture timestamp.", final="The confirmation request was sent.";
  let available=false, sawFailure=false, sawReceipt=false;
  const f=await fixture(t,request=>{
    const last=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      const packet={text:ask,route:"assist",final:false,disposition:{action:"assist",assistance:{text:ask,recipientName:"Alice",privateOnly:true,channelId:"helper",nextStep:"Confirm timestamp",checkAt:"2090-01-01T00:00:00Z"}}};
      const send=(id:string,value:object)=>({type:"tool_use",name:"mcp__channel_gateway__send",id,input:{packet:JSON.stringify(value)}});
      if(!all.includes("toolu_route_first"))return send("toolu_route_first",packet);
      if(!all.includes("toolu_route_retry")){assert.match(last,/route-unavailable/);assert.match(last,/failed/);assert.equal(actual.filter(i=>i.text===ask).length,0);sawFailure=true;available=true;return send("toolu_route_retry",packet);}
      if(!all.includes("toolu_route_final")){assert.match(last,/helper-confirmed/);sawReceipt=true;return send("toolu_route_final",{text:final,route:"owner-room",final:true,disposition:{action:"reply"}});}
      assert.match(last,/owner-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_route_complete",input:{decision:{kind:"complete",reason:final}}};
    }
    const pub=preparedRouterSend(request,"toolu_route_assign");if(pub)return pub;
    if(last.includes("toolu_route_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_route_ignore",input:{action:"ignore"}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_route_begin",input:{action:"lead",title:"Locate a recipient and report the request",instruction:"Send the assistance to Alice once and report the confirmed send."}};
  });
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));const actual:SendIntent[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){actual.push(i);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"owner-confirmed"};}},{id:"helper",async resolveDirectAssistanceRecipient(name){if(available&&name==="Alice")return {channel:"helper",conversationId:"alice-dm",recipientId:"alice"};},async send(i){actual.push(i);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"helper-confirmed"};}}]});
  const app=new CCApplication({...f,channels,ledger});
  try{await app.startRouter();channels.receive({channel:"fixture",conversationId:"owner-room",messageId:"original",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Ask Alice for the timestamp and report the send status."});await app.poll();await app.waitForWork();const task=ledger.tasks()[0]!;assert.ok(sawFailure&&sawReceipt,JSON.stringify({sawFailure,sawReceipt,available,actual:actual.map(i=>[i.channel,i.text]),events:app.snapshot().events.filter(e=>e.state==="failed").slice(0,8),last:f.requests.slice(-4).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,800))}));assert.equal(task.phase,"delivered");assert.deepEqual(actual.filter(i=>i.text===ask||i.text===final).map(i=>[i.channel,i.conversationId,i.text]),[["helper","alice-dm",ask],["fixture","owner-room",final]]);assert.equal(ledger.assistanceReceipts(task.id).filter(r=>r.outcome==="sent").length,1);assert.equal(ledger.tasks().length,1);}finally{await app.close();store.close();ledger.close();}
});
