import assert from "node:assert/strict";
import {join} from "node:path";
import test from "node:test";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import type {SendIntent} from "../src/channels/types.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const scenario of ["feishu-private-p2p","feishu-private-group","feishu-ref-group","feishu-ref-p2p","feishu-private-unknown","feishu-public-group","feishu-fallback-p2p","feishu-fallback-group","feishu-fallback-unknown"] as const)test("native Lead Feishu assistance audience: "+scenario,{timeout:90000},async t=>{
  const fallback=scenario.includes("fallback"),ref=scenario.includes("-ref-"),privateOnly=scenario!=="feishu-public-group",type=scenario.endsWith("-p2p")?"chat":scenario.endsWith("-group")?"chat-room":undefined;
  const allowed=!privateOnly||type==="chat",ask="Could you confirm the fixture timestamp?",checkAt="2090-01-01T00:00:00Z";
  const room=fallback?"fallback-room":"source-room",source={channel:"feishu",conversationId:"source-room",messageId:"original"};
  let observed:{state:string;receiptId?:string;messageId?:string;reason?:string}|undefined;
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      if(!all.includes("toolu_feishu_assist"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_feishu_assist",input:{packet:JSON.stringify({text:ask,route:fallback?"assist":"source-room",final:false,disposition:{action:"assist",assistance:{text:ask,privateOnly,nextStep:"Verify timestamp",checkAt,...(fallback?{channelId:"feishu"}:{recipientRef:ref?source:"owner"})}}})}};
      const collect=(x:any):string[]=>typeof x==="string"?[x]:Array.isArray(x)?x.flatMap(collect):x&&typeof x==="object"?Object.values(x).flatMap(collect):[];
      const response=collect(request.messages.at(-1)).find(x=>x.startsWith('{"state":'));assert.ok(response);observed=JSON.parse(response);
      assert.equal(observed!.state,allowed?"sent":"failed");
      if(!allowed){assert.equal(observed!.reason,"route-unavailable");assert.equal(observed!.receiptId,undefined);return {type:"tool_use",name:"StructuredOutput",id:"toolu_feishu_stop",input:{decision:{kind:"close",reason:"A genuine private route could not be found."}}};}
      assert.equal(observed!.messageId,"feishu-confirmed");return {type:"tool_use",name:"StructuredOutput",id:"toolu_feishu_wait",input:{decision:{kind:"blocked",reason:"Waiting for the timestamp"},update:{action:"follow_up",plan:{kind:"person",assignee:fallback?room:"owner",receiptId:observed!.receiptId,nextStep:"Verify timestamp",checkAt}}}};
    }
    const pub=preparedRouterSend(request,"toolu_feishu_assign");if(pub)return pub;
    if(last.includes("toolu_feishu_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_feishu_ignore",input:{action:"ignore"}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_feishu_route",input:{action:"lead",title:"Check timestamp",instruction:"Ask the selected audience for the missing fixture timestamp"}};
  });
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const actual:SendIntent[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"feishu",async resolveDirectAssistanceRecipient(){return undefined;},async send(i){actual.push(i);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"feishu-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
  const message=(conversationId:string,messageId:string,conversationType:typeof type)=>({channel:"feishu",conversationId,messageId,senderId:"owner",senderName:"Owner",conversationType,kind:"message" as const,revision:"1",occurredAt:Date.now(),text:"Fixture conversation history"});
  try{
    store.receive(message(room,"previous",type),Date.now(),true);
    if(fallback)assert.equal(app.setAssistanceFallbackChannel("feishu",room,type==="chat"),true);
    await app.startRouter();channels.receive({...message(source.conversationId,source.messageId,type),text:"Check the fixture timestamp"});await app.poll();await app.waitForWork();const task=ledger.tasks()[0]!;
    assert.ok(observed,JSON.stringify({task,actual,errors:app.snapshot().events.filter(e=>e.state==="failed")}));
    const expected=JSON.stringify({conversationType:type??"unknown",privateConversation:type?type==="chat":null}).slice(1,-1);
    for(const [isLead,label] of [[false,"Current message routing evidence:"],[true,"Conversation facts:"]] as const){
      const packets=f.requests.filter(r=>isLead?r.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send"):JSON.stringify(r.system).includes("You are Router")).map(r=>JSON.stringify(r.messages).replaceAll("\\",""));
      assert.ok(packets.some(packet=>packet.includes(label)&&packet.slice(packet.indexOf(label),packet.indexOf(label)+900).includes(expected)),label+" missing the actual source audience");
    }
    const asks=actual.filter(i=>i.text===ask);assert.equal(asks.length,allowed?1:0);assert.ok(!task.sessions.review);assert.ok(!task.sessions["goal-review"]);
    if(!allowed){assert.equal(task.followUp,undefined);assert.equal(task.delivery,undefined);assert.equal(ledger.assistanceReceipts(task.id).length,0);assert.equal(task.phase,"closed");return;}
    const receipt=ledger.receipt(asks[0]!.id)!;assert.equal(asks[0]!.conversationId,room);assert.deepEqual(asks[0]!.mentions,fallback?undefined:["owner"]);assert.equal(receipt.outcome,"sent");assert.equal(receipt.assistance?.conversationId,room);assert.equal(task.followUp?.plan.receiptId,receipt.id);assert.equal(task.phase,"running");assert.equal(task.interruption,undefined);
  }finally{await app.close();store.close();ledger.close();}
});

// Named assistance, ordinary reports and final reports are distinct operations.
// Each provider records actual destinations and outcomes, not Router handoff envelopes.
for(const scenario of ["help","help-explicit-disposition","help-after-work-preparation","help-explicit-origin","help-explicit-private-address","help-report","help-final","help-platform-final","report-help","help-report-same","help-report-rejected","help-report-repeat","help-report-pending","help-report-failed","help-pending","help-fallback","help-cross-channel","help-explicit-private","help-explicit-channel","help-provider-failed","help-unresolved"] as const)test("native Lead assistance and ordinary reports: "+scenario,{timeout:90000},async t=>{
  const ask="Could you send the timestamp on the signed status?",report=scenario==="help-report-same"?ask:"Verification is waiting on the signed timestamp.",final="The signed timestamp is 37; the signed status is green.";
  const platform=scenario==="help-platform-final", finalAfter=platform||scenario==="help-final", paired=finalAfter||scenario.startsWith("help-report")||scenario==="report-help", reverse=scenario==="report-help";
  const pending=scenario==="help-pending"||scenario==="help-report-pending", rejectedReport=scenario==="help-report-failed", failed=scenario==="help-provider-failed", unresolved=scenario==="help-unresolved";
  const explicitOrigin=scenario==="help-explicit-origin",explicitPrivateAddress=scenario==="help-explicit-private-address", group=scenario==="help-fallback";
  const cross=scenario==="help-cross-channel"||scenario==="help-explicit-private"||scenario==="help-explicit-channel"||failed;
  const explicit=scenario==="help-explicit-disposition"||scenario==="help-after-work-preparation"||explicitOrigin||explicitPrivateAddress;
  const source={channel:"fixture",conversationId:"owner-room",messageId:"owner-request"},checkAt="2090-01-01T00:00:00Z";
  const room=explicitOrigin?source.conversationId:explicitPrivateAddress?"alice-private":cross?"verified-private":"helper-room", destChannel=explicitOrigin||explicitPrivateAddress?"fixture":"helper";
  const actual:SendIntent[]=[],outcomes=new Map<string,{state:string;receiptId?:string;messageId?:string;reason?:string}>();let confirmed=false, statusCalls=0, preparationVerified=false, evidenceVerified=false;
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1));
    const send=(id:string,packet:object)=>({type:"tool_use",name:"mcp__channel_gateway__send",id,input:{packet:JSON.stringify(packet)}});
    const helpPacket={text:ask,route:explicitOrigin?source.conversationId:explicitPrivateAddress?room:explicit?"helper-room":"assist",final:false,disposition:{action:"assist",assistance:{text:ask,nextStep:"Verify timestamp",checkAt,...(explicitOrigin?{}:group?{channelId:"helper"}:{recipientName:"Alice",...(cross&&scenario!=="help-explicit-channel"||unresolved?{privateOnly:true}:{}),...(scenario==="help-explicit-private"||scenario==="help-explicit-channel"?{channelId:"helper"}:{})})}}};
    const reportPacket={text:report,route:source.conversationId,final:false,disposition:{action:"reply"}};
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      const id=/"tool_use_id":"(toolu_help_ask|toolu_help_report|toolu_help_repeat|toolu_help_final)"/.exec(last)?.[1];
      if(id){const collect=(x:any):string[]=>typeof x==="string"?[x]:Array.isArray(x)?x.flatMap(collect):x&&typeof x==="object"?Object.values(x).flatMap(collect):[];
        const raw=collect(request.messages.at(-1)).find(x=>x.startsWith('{"state":'));assert.ok(raw);outcomes.set(id,JSON.parse(raw));}
      if(scenario==="help-after-work-preparation"&&!all.includes("toolu_help_prepare"))return {type:"tool_use",id:"toolu_help_prepare",name:"Bash",input:{command:"node -e \"console.log('prepared signed fixture')\"",description:"Prepare the signed fixture before asking"}};
      if(scenario==="help-after-work-preparation"){assert.match(all,/prepared signed fixture/);preparationVerified=true;}
      if(reverse&&!all.includes("toolu_help_report"))return send("toolu_help_report",reportPacket);
      if(!all.includes("toolu_help_ask"))return send("toolu_help_ask",helpPacket);
      const askResult=outcomes.get("toolu_help_ask");assert.ok(askResult);
      assert.equal(askResult.state,unresolved||failed?"failed":pending?"pending":"sent");
      if(unresolved||failed)return {type:"tool_use",name:"StructuredOutput",id:"toolu_end_help",input:{decision:{kind:"close",reason:unresolved?"No valid recipient route was found.":"Provider refused the request; this attempt could not send it."}}};
      if(finalAfter){
        if(!all.includes("toolu_help_evidence"))return {type:"tool_use",id:"toolu_help_evidence",name:"Bash",input:{command:"node -e \"console.log('Verified fixture timestamp 37; external platform record 12388')\"",description:"Check the independently available signed record"}};
        assert.match(all,/Verified fixture timestamp 37/);evidenceVerified=true;
        if(!all.includes("toolu_help_final"))return send("toolu_help_final",{text:final,route:source.conversationId,final:!platform,disposition:{action:"reply"}});
        assert.equal(outcomes.get("toolu_help_final")?.state,"sent");
        return {type:"tool_use",name:"StructuredOutput",id:"toolu_help_complete",input:{decision:{kind:platform?"close":"complete",reason:platform?"External platform record 12388 verified; local copy recorded.":final}}};
      }
      if(paired&&!all.includes("toolu_help_report"))return send("toolu_help_report",reportPacket);
      if(scenario==="help-report-repeat"&&!all.includes("toolu_help_repeat"))return send("toolu_help_repeat",reportPacket);
      if(paired)assert.equal(outcomes.get("toolu_help_report")?.state,rejectedReport?"failed":"sent");
      if(pending)return {type:"tool_use",name:"StructuredOutput",id:"toolu_help_pending",input:{decision:{kind:"blocked",reason:"An independently scheduled publication is not yet available."},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",condition:"Scheduled fixture publication",assignee:"Fixture publisher",nextStep:"Check the next published timestamp",checkAt}}}};
      assert.equal(askResult.messageId,"helper-confirmed");return {type:"tool_use",name:"StructuredOutput",id:"toolu_help_wait",input:{decision:{kind:"blocked",reason:"Waiting for signed timestamp"},update:{action:"follow_up",plan:{kind:"person",assignee:group||explicitOrigin?room:"alice",receiptId:askResult.receiptId,nextStep:"Verify timestamp",checkAt}}}};
    }
    const pub=preparedRouterSend(request,"toolu_help_assign");if(pub)return pub;
    if(last.includes("toolu_help_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_help_ignore",input:{action:"ignore"}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_help_task",input:{action:"lead",title:"Verify signed timestamp",instruction:"Request the actual signed timestamp and report as appropriate"}};
  });
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const adapter=(id:string)=>({id,...(platform&&id==="fixture"&&{localOnly:true as const}),configuredConversationType:(room:string)=>room.endsWith("private")?"chat" as const:undefined,
    async resolveDirectAssistanceRecipient(name:string){if(id==="helper"&&cross&&name==="Alice")return {channel:id,conversationId:"verified-private",recipientId:"alice"};},
    async send(i:SendIntent){assert.ok(!(platform&&id==="fixture"),"local copies do not invoke the external provider");actual.push(i);const isAsk=i.text===ask&&i.conversationId===room&&i.channel===destChannel&&(scenario!=="help-report-same"||id==="helper");
      if(isAsk){assert.equal(ledger.tasks()[0]?.work,undefined);assert.equal(ledger.receipt(i.id)?.outcome,"unknown");if(failed)return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"failed" as const,reason:"provider-refused"};if(pending)return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"pending" as const,providerId:"pending-helper"};}
      if(rejectedReport&&i.text===report)return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"failed" as const,reason:"provider-refused"};
      return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent" as const,messageId:isAsk?"helper-confirmed":i.text===final?"final-confirmed":"ordinary-confirmed"};},
    async status(r:import("../src/channels/types.ts").DeliveryReceipt){statusCalls++;return confirmed?{...r,state:"sent" as const,messageId:"helper-confirmed"}:r;}});
  const channels=new ChannelGateway({store,adapters:[adapter("fixture"),adapter("helper")]});const app=new CCApplication({...f,channels,ledger});
  try{
    assert.equal(app.setAssistanceFallbackChannel("helper","helper-room"),true);
    if(!group)store.receive({channel:"helper",conversationId:"helper-room",messageId:"helper-anchor",senderId:"alice",senderName:"Alice",kind:"message",revision:"1",occurredAt:Date.now(),text:"Alice handles the fixture"},Date.now(),true);
    if(explicitPrivateAddress)store.receive({channel:"fixture",conversationId:"alice-private",messageId:"private-anchor",senderId:"alice",senderName:"Alice",privateConversation:true,kind:"message",revision:"1",occurredAt:Date.now(),text:"Private address"},Date.now(),true);
    await app.startRouter();channels.receive({...source,senderId:explicitPrivateAddress?"alice":"owner",senderName:explicitPrivateAddress?"Alice":"Owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Verify signed status"});await app.poll();await app.waitForWork();const task=ledger.tasks()[0]!;
    const asks=actual.filter(i=>i.text===ask&&i.conversationId===room&&i.channel===destChannel),reports=actual.filter(i=>i.text===report&&i.channel===source.channel&&i.conversationId===source.conversationId);
    assert.ok(outcomes.has("toolu_help_ask"),JSON.stringify({task,actual,failed:app.snapshot().events.filter(e=>e.state==="failed")}));assert.ok(!task.sessions.review);assert.ok(!task.sessions["goal-review"]);assert.equal(ledger.tasks().length,1);assert.ok(!app.snapshot().events.some(e=>e.kind==="router.delivery.received"));
    assert.equal(asks.length,unresolved?0:1);
    if(unresolved){assert.equal(outcomes.get("toolu_help_ask")?.receiptId,undefined);assert.equal(ledger.assistanceReceipts(task.id).length,0);assert.equal(task.followUp,undefined);assert.equal(task.phase,"closed");return;}
    assert.deepEqual(asks[0]!.mentions,group||explicitOrigin?undefined:["alice"]);
    const receipt=ledger.receipt(asks[0]!.id)!;assert.equal(receipt.purpose,"assistance");assert.equal(receipt.assistance?.conversationId,room);assert.equal(receipt.assistance?.channel,destChannel);
    if(failed){assert.equal(receipt.outcome,"failed");assert.equal(task.followUp,undefined);assert.equal(task.phase,"closed");assert.equal(actual.filter(i=>i.id.startsWith("task-blockage:")).length,1);assert.ok(actual.filter(i=>i.id.startsWith("task-blockage:")).every(i=>!i.text.includes(ask)));return;}
    if(scenario==="help-after-work-preparation")assert.ok(preparationVerified);
    if(finalAfter){assert.ok(evidenceVerified);assert.equal(receipt.outcome,"sent");assert.equal(task.followUp,undefined);assert.equal(task.interruption,undefined);
      if(platform){assert.equal(task.phase,"closed");assert.equal(task.delivery,undefined);assert.match(task.closure!.reason,/12388/);assert.equal(store.conversationMessages(source.channel,source.conversationId,0,50).items.filter(e=>e.message.own&&e.message.text===final).length,1);}
      else{assert.equal(task.phase,"delivered");assert.equal(actual.filter(i=>i.text===final&&i.conversationId===source.conversationId).length,1);assert.equal(ledger.receipt(task.delivery!.receiptId)?.messageId,"final-confirmed");assert.equal(task.work?.result,final);}
      return;}
    if(paired){assert.equal(reports.length,scenario==="help-report-repeat"?2:1);assert.equal(ledger.receipt(reports[0]!.id)?.outcome,rejectedReport?"failed":"sent");assert.ok(!ledger.receipt(reports[0]!.id)?.final);if(reverse)assert.ok(actual.indexOf(reports[0]!)<actual.indexOf(asks[0]!));if(scenario==="help-report-repeat")assert.notEqual(outcomes.get("toolu_help_repeat")?.receiptId,outcomes.get("toolu_help_report")?.receiptId);}
    assert.equal(task.phase,"running");assert.equal(task.delivery,undefined);
    if(pending){assert.equal(receipt.outcome,"unknown");assert.notEqual(task.followUp?.plan.kind,"person");assert.ok(statusCalls>=1);confirmed=true;await app.reconcileAssistance();assert.equal(ledger.receipt(receipt.id)?.outcome,"sent");assert.equal(actual.filter(i=>i.id===asks[0]!.id).length,1);}
    else{assert.equal(receipt.outcome,"sent");assert.equal(task.followUp?.plan.receiptId,receipt.id);assert.equal(task.interruption,undefined);if(group){assert.equal(receipt.recipientId,undefined);assert.equal(receipt.assistance?.conversationWide,true);assert.equal(ledger.taskForAssistanceReply({channel:"helper",conversationId:room,messageId:"helper-confirmed"},"responder")?.id,task.id);assert.equal(ledger.taskForAssistanceReply({channel:"helper",conversationId:"other-room",messageId:"helper-confirmed"},"responder"),undefined);}}
  }finally{await app.close();store.close();ledger.close();}
});
import {startChannelLookup} from "../src/channels/lookup.ts";
import {fileURLToPath} from "node:url";
import {FeishuChannel} from "../src/channels/feishu.ts";
import {feishuRooms} from "../src/channels/feishu-subscriptions.ts";

for(const scoped of [false,true])test("native Lead invokes Contact through the live channel operator: scoped="+scoped,{timeout:90000},async t=>{
  const ask="Could you send the signed timestamp?",checkAt="2090-01-01T00:00:00Z",target=scoped?{channel:"contact-alice",conversationId:"oc_alice",recipientId:"ou_alice"}:{channel:"helper",conversationId:"helper-room",recipientId:"alice"};
  const operator=fileURLToPath(new URL("../src/operators/channels.ts",import.meta.url)).replaceAll("\\","/");let contactObserved=false,receiptObserved=false;
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1)),sys=JSON.stringify(request.system);
    if(sys.includes("You are the temporary Contact session")){
      assert.match(sys,/Use the Bot channel operator/);assert.doesNotMatch(sys,/CC_DINGTALK_BINARY|conversation-info --open-dingtalk-id/);
      if(!all.includes("toolu_contact_lookup"))return {type:"tool_use",name:"Bash",id:"toolu_contact_lookup",input:{command:'node '+JSON.stringify(operator)+' lookup '+(scoped?"feishu":"helper")+' Alice',description:"Query the live channel lookup"}};
      const block=request.messages.at(-1)?.content?.find((b:any)=>b.type==="tool_result"&&b.tool_use_id==="toolu_contact_lookup");assert.ok(block&&!block.is_error,JSON.stringify(block));
      const text=typeof block.content==="string"?block.content:block.content?.find((b:any)=>b.type==="text")?.text;const {status,channel,conversationId,recipientId}=JSON.parse(text.split(/\r?\n/)[0].trim());assert.equal(status,"resolved");assert.deepEqual({channel,conversationId,recipientId},target);contactObserved=true;return {type:"tool_use",name:"StructuredOutput",id:"toolu_contact_address",input:{status,channel,conversationId,recipientId}};
    }
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      if(!all.includes("toolu_contact_send"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_contact_send",input:{packet:JSON.stringify({text:ask,route:"assist",final:false,disposition:{action:"assist",assistance:{recipientName:"Alice",text:ask,nextStep:"Verify timestamp",checkAt,...(scoped?{channelId:"feishu"}:{})}}})}};
      const collect=(x:any):string[]=>typeof x==="string"?[x]:Array.isArray(x)?x.flatMap(collect):x&&typeof x==="object"?Object.values(x).flatMap(collect):[];const raw=collect(request.messages.at(-1)).find(x=>x.startsWith('{"state":'));assert.ok(raw);const result=JSON.parse(raw);assert.equal(result.state,"sent");assert.equal(result.messageId,"help-confirmed");receiptObserved=true;
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_contact_wait",input:{decision:{kind:"blocked",reason:"Await the signed timestamp"},update:{action:"follow_up",plan:{kind:"person",assignee:target.recipientId,receiptId:result.receiptId,nextStep:"Verify timestamp",checkAt}}}};
    }
    const pub=preparedRouterSend(request,"toolu_contact_assign");if(pub)return pub;
    if(last.includes("toolu_contact_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_contact_idle",input:{action:"ignore"}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_contact_task",input:{action:"lead",title:"Find Alice and check the timestamp",instruction:"Resolve Alice's actual channel and send the request"}};
  });
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const sent:string[]=[];
  let feishu:FeishuChannel|undefined;
  if(scoped){const rooms=feishuRooms(f.dataDir,"fixture");rooms.save({channelId:target.channel,conversationId:target.conversationId,conversationType:"chat",targetKind:"id",target:target.recipientId,name:"Alice",peerId:target.recipientId,writesAuthorized:true});
    feishu=new FeishuChannel({appId:"fixture",appSecret:"unused",rooms,fetch:async(url,init)=>{const path=new URL(String(url));if(path.pathname.includes("/auth/"))return Response.json({code:0,tenant_access_token:"fixture",expire:3600});if(path.pathname.endsWith("/employees/search"))return Response.json({code:0,data:{employees:[{base_info:{employee_id:target.recipientId,name:{name:{default_value:"Alice"}}}}],page_response:{has_more:false}}});if(path.searchParams.has("receive_id_type")){const body=JSON.parse(String(init?.body));assert.equal(body.receive_id,target.conversationId);assert.ok(body.content.includes(ask));sent.push(ask);return Response.json({code:0,data:{message_id:"help-confirmed",chat_id:target.conversationId}});}throw Error("Unexpected synthetic Feishu call");}});
  }
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"ack"};}},...(feishu?[feishu]:[{id:"helper",async resolveDirectAssistanceRecipient(name:string){return name==="Alice"?target:undefined;},async send(i:SendIntent){assert.equal(i.conversationId,target.conversationId);assert.deepEqual(i.mentions,[target.recipientId]);sent.push(i.text);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent" as const,messageId:"help-confirmed"};}}])]});
  const lookup=await startChannelLookup(f.dataDir,channels);const app=new CCApplication({...f,channels,ledger,modelForRole:()=>({model:f.model,env:f.env})});
  try{await app.startRouter();channels.receive({channel:"fixture",conversationId:"owner-room",messageId:"request",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Ask Alice to confirm the timestamp"});await app.poll();await app.waitForWork();const task=ledger.tasks()[0]!;assert.ok(contactObserved&&receiptObserved,JSON.stringify({task,events:app.snapshot().events.filter(e=>e.state==="failed"),contactRequests:f.requests.filter(r=>JSON.stringify(r.system).includes("You are the temporary Contact session")).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,1500))}));assert.deepEqual(sent,[ask]);const receipt=ledger.assistanceReceipts(task.id)[0]!;assert.equal(receipt.recipientId,target.recipientId);assert.equal(receipt.assistance?.channel,target.channel);assert.equal(receipt.assistance?.conversationId,target.conversationId);assert.equal(receipt.messageId,"help-confirmed");assert.equal(task.followUp?.plan.receiptId,receipt.id);assert.equal(task.interruption,undefined);}
  finally{await app.close();await lookup.close();store.close();ledger.close();}
});
