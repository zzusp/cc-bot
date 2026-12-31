import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {readFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore,DingTalkChannel} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";
import {taskWorkspacePath} from "../src/task-workspace.ts";

for(const [route,actor] of [["new-room","same-owner"],["new-room","other-owner"],["old-room","same-owner"],["old-room","other-owner"]] as const)test("native Lead selects the exact result room and source independently of sender: "+route+"/"+actor,{timeout:60000},async t=>{
 const taskId="route-original",origin={channel:"fixture",conversationId:"old-room",messageId:"original"},fresh={channel:"fixture",conversationId:"new-room",messageId:"update"},seed="Seed the original completed task.",question="Continue the original fixture and send the verified result to "+route+".",answer="Verified result: green.";
 const sent:{room:string;text:string;replyTo?:string}[]=[];
 const f=await fixture(t,r=>{
  const last=JSON.stringify(r.messages.at(-1)),all=JSON.stringify(r.messages);
  if(last.includes(seed)&&!all.includes(question)&&!r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send"))return {type:"text",text:"Ready."};
  const pub=preparedRouterSend(r,"toolu_routed_assign");if(pub)return pub;
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   assert.ok(all.includes(seed));assert.ok(all.includes(question));assert.match(all,/new-room/);assert.match(all,/old-room/);
   if(!all.includes("toolu_routed_send"))return {type:"tool_use",id:"toolu_routed_send",name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:answer,route,replyTo:route==="new-room"?fresh.messageId:origin.messageId,final:true,disposition:{action:"reply"}})}};
   assert.match(last,/routed-confirmed/);return {type:"tool_use",id:"toolu_routed_complete",name:"StructuredOutput",input:{decision:{kind:"complete",reason:answer}}};
  }
  if(last.includes("<message>"+question+"</message>"))return {type:"tool_use",id:"toolu_routed_continue",name:"StructuredOutput",input:{action:"lead",taskId,resume:true,instruction:question}};
  return {type:"tool_use",id:"toolu_routed_ignore",name:"StructuredOutput",input:{action:"ignore"}};
 });
 let sid:string|undefined;for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);
 const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({room:i.conversationId,text:i.text,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"routed-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  const at=Date.now()-30000;store.receive({...origin,senderId:"same-owner",text:seed,occurredAt:at,kind:"message",revision:"1"},at,true);
  ledger.createTask({id:taskId,title:"Original fixture",source:origin,at:new Date(at).toISOString()});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:sid});ledger.record(taskId,{kind:"close",reason:"Previous fixture round ended."});
  channels.receive({...fresh,senderId:actor,text:question,occurredAt:Date.now(),kind:"message",revision:"1"});await app.poll();await app.waitForWork();
  const done=ledger.task(taskId)!;assert.equal(ledger.tasks().length,1);assert.equal(done.sessions.lead,sid);assert.deepEqual(done.source,origin);assert.equal(done.phase,"delivered",JSON.stringify({done,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));
  assert.deepEqual(sent,[{text:answer,room:route,replyTo:route==="new-room"?fresh.messageId:origin.messageId}]);assert.equal(ledger.receipt(done.delivery!.receiptId)?.messageId,"routed-confirmed");
 }finally{await app.close();store.close();ledger.close();}
});

for(const scenario of ["client-dm","team-room","unknown","missing-route","legacy-dm","legacy-corrected"] as const)test("native Lead file delivery uses the verified DingTalk target and observes rejection: "+scenario,{timeout:60000},async t=>{
 const taskId="artifact-route-original",seed="Seed the original file task without sending.",answer="Verified fixture report.",question="Finish the original file task on its explicitly selected route.",legacy=scenario.startsWith("legacy-"),corrected=scenario==="legacy-corrected";
 const origin={channel:"dingtalk",conversationId:legacy?"legacy-dm":"team-room",messageId:"original"},fresh={channel:"dingtalk",conversationId:legacy?"legacy-dm":"support",messageId:"finish"};
 let rejected=false,writes=0;const wire:{args:string[];body:string}[]=[];
 const f=await fixture(t,r=>{
  const last=JSON.stringify(r.messages.at(-1)),all=JSON.stringify(r.messages);
  if(last.includes(seed)&&!all.includes(question)&&!r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send"))return {type:"text",text:"Ready."};
  const pub=preparedRouterSend(r,"toolu_file_route_assign");if(pub)return pub;
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   assert.ok(all.includes(seed));assert.ok(all.includes(question));
   if(!legacy)assert.match(all,/privateRecipientId[^a-zA-Z]{1,24}client/);
   if(!all.includes("toolu_file_route_write")){
    writes++;return {type:"tool_use",id:"toolu_file_route_write",name:"Write",input:{file_path:join(taskWorkspacePath(f.workspace,taskId),"report.txt"),content:"actual artifact content"}};
   }
   const send=(id:string,route:string)=>({type:"tool_use",id,name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:answer,route,final:true,disposition:{action:"reply"},artifact:{name:"report.txt",kind:"file"}})}});
   if(!all.includes("toolu_file_route_send"))return send("toolu_file_route_send",scenario==="missing-route"?"":legacy?"legacy-dm":scenario);
   if(scenario==="unknown"||scenario==="missing-route"){
    if(!all.includes("toolu_file_corrected")){assert.match(last,/failed|unavailable|destination|handoff needs/i);assert.equal(wire.length,0);rejected=true;return send("toolu_file_corrected","team-room");}
   }
   if(legacy&&!all.includes("toolu_file_corrected")){assert.match(last,/state[^a-zA-Z]{1,16}failed/);assert.match(last,/file-destination-unavailable/);assert.doesNotMatch(last,/receiptId/);assert.equal(wire.length,0);rejected=true;if(corrected)return send("toolu_file_corrected","team-room");return {type:"tool_use",name:"StructuredOutput",id:"toolu_file_blocked",input:{decision:{kind:"wait",reason:"No verified file destination is available."},update:{action:"follow_up",plan:{kind:"time",assignee:"Fixture requester",condition:"Verified file destination becomes available",nextStep:"Check the file destination before sending",checkAt:"2090-01-01T00:00:00.000Z"}}}};}
   assert.match(last,/fixture-file-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_file_done",input:{decision:{kind:"complete",reason:answer}}};
  }
  if(last.includes("<message>"+question+"</message>"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_file_route_continue",input:{action:"lead",taskId,instruction:question,resultDelivery:"artifact"}};
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_file_route_ignore",input:{action:"ignore"}};
 });
 let sid:string|undefined;for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);
 const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");
 const ding=new DingTalkChannel({selfSenderId:"self",...(legacy&&!corrected?{}:{directPeers:{"client-dm":"client"},groups:["team-room","support"]}),transport:{async *events(){},async run(args,cwd){assert.ok(args.includes("--file"));const body=await readFile(join(cwd!,args[args.indexOf("--file")+1]!),"utf8");wire.push({args:[...args],body});return {outcome:"success",data:{openMessageId:"fixture-file-confirmed"}};}}});
 const channels=new ChannelGateway({store,adapters:[ding]});const app=new CCApplication({...f,channels,ledger});
 try{
  const at=Date.now()-30000;const add=(source:any,senderId:string,text:string,extra={})=>store.receive({...source,senderId,text,occurredAt:at,kind:"message",revision:"1",...extra},at,true);
  add(origin,"manager",seed);ledger.createTask({id:taskId,title:"Original file task",source:origin,at:new Date(at).toISOString()});ledger.record(taskId,{kind:"add-source",source:origin,requirement:true,resultDelivery:{kind:"artifact",source:origin,revision:"1"}});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:sid});
  if(!legacy||corrected)for(const [room,actor,id] of [["client-dm","client","client-anchor"],["client-dm","self","self-anchor"],["support","helper","support-anchor"]]){const source={channel:ding.id,conversationId:room,messageId:id};add(source,actor,id,{privateConversation:room==="client-dm"});ledger.record(taskId,{kind:"add-source",source});}
  if(corrected){const source={channel:ding.id,conversationId:"team-room",messageId:"approved-team-route"};add(source,"manager","Approved team-room for this artifact.");ledger.record(taskId,{kind:"add-source",source});}
  channels.receive({...fresh,senderId:"helper",text:question,occurredAt:Date.now(),kind:"message",revision:"1",privateConversation:legacy});await app.poll();await app.waitForWork();
  const done=ledger.task(taskId)!;assert.equal(ledger.tasks().length,1);assert.equal(done.sessions.lead,sid);assert.equal(writes,1,JSON.stringify({done,wire,events:app.snapshot().events.filter(e=>e.state==="failed"),requests:f.requests.map(r=>({last:JSON.stringify(r.messages.at(-1)).slice(0,900),gateway:r.tools?.some((t:any)=>t.name==="mcp__channel_gateway__send"),hasQuestion:JSON.stringify(r.messages).includes(question),hasPeer:JSON.stringify(r.messages).includes("privateRecipientId")}))}));
  if(legacy&&!corrected){assert.equal(rejected,true,JSON.stringify({done,wire,events:app.snapshot().events.filter(e=>e.state==="failed"),requests:f.requests.slice(-10).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,800))}));assert.deepEqual(wire,[]);assert.equal(done.phase,"running");assert.equal(done.delivery,undefined);assert.equal(done.interruption,undefined);return;}
  assert.equal(done.phase,"delivered",JSON.stringify({done,wire,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(wire.length,1);assert.deepEqual(wire[0]!.args.slice(4,6),scenario==="client-dm"?["--chat-id","client-dm"]:["--group","team-room"]);assert.equal(wire[0]!.body,"actual artifact content");assert.equal(ledger.receipt(done.delivery!.receiptId)?.fileAttached,true);
  if(scenario==="unknown"||scenario==="missing-route"||corrected)assert.equal(rejected,true);assert.equal(done.interruption,undefined);
 }finally{await app.close();store.close();ledger.close();}
});
