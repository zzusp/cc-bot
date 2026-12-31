import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const pending of [false,true])test("quoted continuation retains the original Lead and reads actual prior assistance state without private disclosure: "+pending,{timeout:60000},async t=>{
 const taskId="helix-original",origin={channel:"fixture",conversationId:"original-room",messageId:"initial"},seed="Seed the original Helix Lead and its PRIVATE_SOURCE_RESULT.",unrelated="Helix progress?",question="Please check one more fixture case.",generic="The task exists.",answer=pending?"I checked the added scenario. A prior assistance send is still pending.":"The added scenario is verified; no prior assistance was attempted.";
 const sent:{text:string;room:string;replyTo?:string}[]=[];let checks=0,cross=0,continued=0,dbRoot="";
 const f=await fixture(t,r=>{
  const last=JSON.stringify(r.messages.at(-1)),all=JSON.stringify(r.messages);
  if(last.includes(seed)&&!all.includes(question)&&!all.includes(unrelated))return {type:"text",text:"Ready."};
  const pub=preparedRouterSend(r,"toolu_helix_assign");if(pub)return pub;
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   assert.ok(all.includes(seed));assert.ok(all.includes(question));
   if(!all.includes("toolu_helix_state")){
    checks++;const script="const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync("+JSON.stringify(join(dbRoot,"tasks.sqlite"))+",{readOnly:true});const c=new DatabaseSync("+JSON.stringify(join(dbRoot,"channels.sqlite"))+",{readOnly:true});const r=d.prepare('SELECT body FROM receipts WHERE id=?').get('prior-assist');const x=c.prepare('SELECT body FROM channel_receipt WHERE id=?').get('prior-assist');console.log(r&&x?'ASSISTANCE_STATE='+JSON.parse(x.body).state:'ASSISTANCE_STATE=none');d.close();c.close();";
    return {type:"tool_use",name:"Bash",id:"toolu_helix_state",input:{command:"node -e "+JSON.stringify(script),description:"Read the exact original task assistance and channel receipts"}};
   }
   assert.match(all,pending?/ASSISTANCE_STATE=pending/:/ASSISTANCE_STATE=none/);
   if(!all.includes("toolu_helix_reply"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_helix_reply",input:{packet:JSON.stringify({text:answer,route:origin.conversationId,replyTo:"append",final:!pending,disposition:{action:"reply"}})}};
   assert.match(last,/helix-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_helix_done",input:pending?{decision:{kind:"wait",reason:answer},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",condition:"The prior provider send status becomes known",assignee:"Fixture provider",nextStep:"Reconcile the prior operation without resending",checkAt:"2090-01-01T00:00:00.000Z"}}}:{decision:{kind:"complete",reason:answer}}};
  }
  if(last.includes("<message>"+unrelated+"</message>")){cross++;assert.doesNotMatch(last,/PRIVATE_SOURCE_RESULT|fixture-private-helper|fixture-private-room/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_helix_generic",input:{action:"reply",text:generic}};}
  if(last.includes("<message>"+question+"</message>")){continued++;assert.ok(last.includes(taskId));return {type:"tool_use",name:"StructuredOutput",id:"toolu_helix_continue",input:{action:"lead",taskId,resume:true,instruction:question}};}
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_helix_ignore",input:{action:"ignore"}};
 });
 dbRoot=f.dataDir;let sid:string|undefined;for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);
 const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
 const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({text:i.text,room:i.conversationId,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"helix-confirmed-"+sent.length};},async status(r){return r;}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  const at=Date.now()-120000;store.receive({...origin,senderId:"owner",text:"Start Helix integration",occurredAt:at,kind:"message",revision:"1"},at,true);
  ledger.createTask({id:taskId,title:"Dataset Helix acceptance",source:origin,at:new Date(at).toISOString()});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:sid});ledger.record(taskId,{kind:"work-complete",id:"old-result",sessionId:sid,result:"PRIVATE_SOURCE_RESULT",reviewOwner:"lead"});
  ledger.recordReceipt({id:"old-send",taskId,source:origin,purpose:"reply",outcome:"sent",messageId:"old-confirmed"});store.reserve({id:"old-send",channel:origin.channel,conversationId:origin.conversationId,state:"sent",messageId:"old-confirmed",sentText:"The first scenario was checked."});
  ledger.record(taskId,{kind:"close",reason:"Previous work ended."});
  channels.receive({channel:"fixture",conversationId:"other-room",messageId:"cross",senderId:"other",text:unrelated,occurredAt:Date.now(),kind:"message",revision:"1"});await app.poll();await app.waitForWork();assert.deepEqual(sent,[{text:generic,room:"other-room",replyTo:"cross"}]);
  if(pending){ledger.recordReceipt({id:"prior-assist",taskId,source:origin,purpose:"assistance",outcome:"unknown",assistance:{channel:"fixture",conversationId:"fixture-private-room",recipientName:"fixture-private-helper",nextStep:"Check prior request status",checkAt:"2090-01-01T00:00:00.000Z"}});store.reserve({id:"prior-assist",channel:"fixture",conversationId:"fixture-private-room",state:"pending",providerId:"accepted"});}
  channels.receive({...origin,messageId:"append",replyTo:"old-confirmed",senderId:"teammate",text:question,occurredAt:Date.now(),kind:"message",revision:"1"});await app.poll();await app.waitForWork();
  const task=ledger.task(taskId)!;assert.equal(ledger.tasks().length,1);assert.equal(task.sessions.lead,sid);assert.deepEqual([cross,continued,checks],[1,1,1]);assert.equal(task.phase,pending?"running":"delivered",JSON.stringify({task,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));
  assert.deepEqual(sent,[{text:generic,room:"other-room",replyTo:"cross"},{text:answer,room:origin.conversationId,replyTo:"append"}]);if(pending){assert.equal(store.receipt("prior-assist")?.state,"pending");assert.equal(task.delivery,undefined);assert.ok(task.followUp);}else assert.ok(task.delivery);
 }finally{await app.close();store.close();ledger.close();}
});
