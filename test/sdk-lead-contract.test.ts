import assert from "node:assert/strict";
import test from "node:test";
import { fixture, preparedRouterSend } from "./sdk-fixture.ts";

for (const reachable of [true,false]) test("one Lead turn asks two people and learns the actual second outcome: reachable="+reachable, {timeout:45000}, async t=>{
  const source={channel:"fixture",conversationId:"request-room",messageId:"original"};
  const names=["Alice","Rui"] as const;
  const texts=["Alice, can you approve checking this fixture?","Rui, can you confirm the missing timestamp?"];
  const checkAt=new Date(Date.now()+3_600_000).toISOString();
  const sent:{id:string;text:string;conversationId:string}[]=[];
  const outcomes:{receiptId?:string;state:string;recipient?:string;messageId?:string;reason?:string}[]=[];
  const f=await fixture(t,request=>{
    const sys=JSON.stringify(request.system), last=JSON.stringify(request.messages.at(-1)), all=JSON.stringify(request.messages);
    if((sys.includes("Review goal integrity, not wording") || request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus)))
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_ending_review",input:{accepted:true,goalStatus:"partial",finalApproved:true,reason:"The second recipient was not reached; there is no outstanding wait."}};
    const prepared=preparedRouterSend(request,"toolu_two_assign");
    if(prepared)return prepared;
    if(sys.includes("You are the independent Thread reviewer")) throw Error("Ordinary assistance must not invoke Review");
    function decision(id:string,input:object){return {type:"tool_use",id,name:"StructuredOutput",input};}
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){

      if(last.includes("Structured output provided successfully") && !last.includes("<cross-session-message")) return {type:"text",text:"Recorded my decision."};
      // Read exactly what was returned for each native send; never infer from successful handoff alone.
      if(last.includes("toolu_two_handoff_0")||last.includes("toolu_two_handoff_1")){
        const n=last.includes("toolu_two_handoff_1")?1:0;
        const collect=(x:unknown):string[]=>typeof x==="string"?[x]:Array.isArray(x)?x.flatMap(collect):
          x && typeof x==="object"?Object.values(x).flatMap(collect):[];
        const raw=collect(request.messages.at(-1)).find(x=>x.startsWith('{"state":'));
        if(!raw) return decision("toolu_two_missing_outcome",{decision:{kind:"close",reason:"The send returned no observable channel result."}});
        outcomes[n]=JSON.parse(raw);
        if(n===1){
          const observed=outcomes[n]!;
          if(observed.state!=="sent") return decision("toolu_no_wait",{decision:{kind:"close",reason:"The second recipient was not reached; no delivery to wait for."}});
          return decision("toolu_wait_second",{decision:{kind:"blocked",reason:"I need the timestamp."},update:{action:"follow_up",plan:{
            kind:"person",assignee:"rui",receiptId:observed.receiptId,nextStep:"Confirm the timestamp",checkAt}}});
        }
      }
      const n=all.includes("toolu_two_handoff_0")?1:0;
      return {type:"tool_use",id:"toolu_two_handoff_"+n,name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:texts[n],route:n===0?"alice-dm":"assist",final:false,disposition:{action:"assist",assistance:{
          text:texts[n],...(n===0?{recipientRef:"alice"}:{recipientName:n && !reachable?"Unknown fixture person":names[n]}),privateOnly:true,channelId:"helper",nextStep:"Confirm the timestamp",checkAt,
        }}})}};

    }
    if(last.includes("<cross-session-message")||last.includes("toolu_two_assign")||last.includes("Structured output provided successfully"))
      return decision("toolu_two_idle",{action:"ignore"});
    return decision("toolu_two_task",{action:"lead",title:"Check the fixture",instruction:"Check the fixture timestamp."});
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(":memory:"), ledger=new TaskLedger(":memory:");
  const channels=new ChannelGateway({store,adapters:[
    {id:"fixture",async send(i){return {...i,state:"sent",messageId:"source-reply"};}},
    {id:"helper",async resolveDirectAssistanceRecipient(name) {
      if(name!=="Alice"&&name!=="Rui") return;
      return {channel:"helper",conversationId:name.toLowerCase()+"-dm",recipientId:name.toLowerCase()};
    },async send(intent) {
      sent.push({id:intent.id,text:intent.text,conversationId:intent.conversationId});
      return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"provider-"+sent.length};
    }}
  ]});
  const app=new CCApplication({...f,channels,ledger});
  try {
    // The explicit Lead route is the only address needed for the first
    // assistance.  The recipient id is intentionally carried directly to
    // exercise the native handoff shape used by older sessions.
    channels.receive({channel:"helper",conversationId:"alice-dm",messageId:"helper-anchor",senderId:"alice",senderName:"Alice",occurredAt:Date.now(),text:"Earlier contact message.",kind:"message",revision:"1"});
    channels.receive({...source,senderId:"owner",occurredAt:Date.now(),text:"Check the fixture timestamp.",kind:"message",revision:"1"});
    await app.poll();
    await app.waitForWork();
    assert.deepEqual(sent.map(x=>[x.conversationId,x.text]),reachable?[["alice-dm",texts[0]],["rui-dm",texts[1]]]:[["alice-dm",texts[0]]]);
    assert.deepEqual(outcomes.map(x=>x.state),reachable?["sent","sent"]:["sent","failed"]);
    assert.ok(outcomes[0]!.receiptId);
    assert.equal(ledger.receipt(outcomes[0]!.receiptId)?.messageId,"provider-1");
    if(reachable){
      assert.ok(outcomes[1]!.receiptId);
      assert.notEqual(outcomes[0]!.receiptId,outcomes[1]!.receiptId);
      assert.equal(ledger.receipt(outcomes[1]!.receiptId)?.messageId,"provider-2");
      assert.deepEqual(ledger.tasks()[0]?.followUp?.plan,{kind:"person",assignee:"rui",receiptId:outcomes[1]!.receiptId,nextStep:"Confirm the timestamp",checkAt});
    } else {
      assert.equal(outcomes[1]?.reason,"route-unavailable");
      assert.equal(outcomes[1]!.receiptId,undefined,"a request rejected before provider send has no channel receipt");
      assert.equal(ledger.tasks()[0]?.followUp,undefined);
    }
  } finally { await app.close();store.close();ledger.close(); }
});

// End-to-end native review/dispatch: the code is synthetic, the channel is isolated.
for (const scenario of ["confirmed","unavailable-route","unmatched-provider","expired"] as const) test("native account confirmation uses the reviewed dispatch: "+scenario, {timeout:60000}, async t=>{
  const url="https://example.test/confirm?fixture=1", code="SYNTHETIC-CHECK";
  const expiresAt=new Date(Date.now()+(scenario==="expired"?-60000:300000)).toISOString();
  const operation={stage:"started",nextOwner:"requester",nextStep:"Verify the existing attempt.",receiptId:"toolu_private_fixture",
    authorization:{verificationUrl:url,userCode:code,expiresAt,presentation:"originating-client"}};
  const candidate="Please confirm the existing fixture operation at the official provider.";
  const source={channel:"fixture",conversationId:"group",messageId:"original"};
  let reviews=0, seenReceipt:string|undefined, observedState:string|undefined;
  const sent:{id:string;text:string;conversationId:string}[]=[];
  const f=await fixture(t,request=>{
    const sys=JSON.stringify(request.system),last=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    if((sys.includes("Review goal integrity, not wording") || request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus)))
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_ending_review",input:{accepted:true,goalStatus:"partial",finalApproved:true,reason:"No confirmation was sent and no person wait remains."}};
    const prepared=preparedRouterSend(request,"toolu_auth_assign");
    if(prepared)return prepared;
    if(request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.authorizationHandoffApproved)){
      reviews++;
      assert.ok(!last.includes(code)&&!last.includes(url),"private provider fields are not in Review context");
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_auth_verdict",input:{accepted:true,authorizationHandoffApproved:true,finalApproved:false,reason:"Confirmed private operation evidence."}};
    }
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){

      if(last.includes("Structured output provided successfully")&&!last.includes("<cross-session-message"))return {type:"text",text:"Decision recorded."};
      if(last.includes("toolu_auth_dispatch")){
        const collect=(x:unknown):string[]=>typeof x==="string"?[x]:Array.isArray(x)?x.flatMap(collect):x&&typeof x==="object"?Object.values(x).flatMap(collect):[];
        const evidence=collect(request.messages.at(-1)).find(x=>x.startsWith('{"state":'));
        if(scenario!=="confirmed") {
          assert.match(last,scenario==="unmatched-provider"?/authorization checkpoint does not match observed provider output/i:/official confirmation recipient could not be resolved to a private channel/i);
          observedState="not-sent";
          return {type:"tool_use",name:"StructuredOutput",id:"toolu_auth_unsent",input:{decision:{kind:"close",reason:scenario==="unmatched-provider"?"The operation fields did not match observed evidence.":"No verified private recipient was available."}}};
        }
        assert.ok(evidence);
        const receipt=JSON.parse(evidence);
        observedState=receipt.state;
        assert.equal(receipt.state,"sent");
        assert.equal(receipt.messageId,"fixture-provider-receipt");
        seenReceipt=receipt.receiptId;
        return {type:"tool_use",name:"StructuredOutput",id:"toolu_auth_wait",input:{decision:{kind:"blocked",reason:"Waiting for the requester to confirm the existing attempt."},update:{action:"follow_up",plan:{kind:"person",assignee:"owner",receiptId:receipt.receiptId,nextStep:"Verify the existing attempt.",checkAt:expiresAt}}}};
      }
      if(last.includes(operation.receiptId)&&scenario==="expired"){
        assert.match(last,new RegExp(expiresAt.replaceAll(".","\\.")));observedState="not-sent";
        return {type:"tool_use",name:"StructuredOutput",id:"toolu_auth_expired",input:{decision:{kind:"close",reason:"The observed synthetic challenge has already expired."}}};
      }
      if(last.includes(operation.receiptId))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_auth_dispatch",input:{packet:JSON.stringify({text:candidate,route:"assist",final:false,operation,disposition:{action:"assist",assistance:{text:candidate,nextStep:operation.nextStep,checkAt:expiresAt}}})}};
      return {type:"tool_use",name:"Bash",id:operation.receiptId,input:{command:"printf '%s\\n' 'Open "+url+" and confirm "+(scenario==="unmatched-provider"?"OTHER-FIXTURE":code)+"; expires at "+expiresAt+"'",description:"Run isolated fixture"}};
    }
    if(last.includes("lead-dispatch:"))assert.ok(!last.includes(code)&&!last.includes(url),"provider fields never enter the Router packet");
    if(last.includes("<cross-session-message")||last.includes("toolu_auth_assign")||last.includes("Structured output provided successfully"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_auth_idle",input:{action:"ignore"}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_auth_task",input:{action:"lead",title:"Start the fixture operation",operationGoal:"verified",instruction:"Start the authorized fixture operation using my own account and verify it."}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",privateRecipient(actor){
    if(scenario!=="unavailable-route"&&actor==="owner")return {channel:"fixture",conversationId:"owner-dm",recipientId:"owner"};
  },async send(intent){
    sent.push({id:intent.id,text:intent.text,conversationId:intent.conversationId});
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"fixture-provider-receipt"};
  }}]});
  const app=new CCApplication({...f,channels,ledger});
  try {
    if(scenario!=="unavailable-route") assert.ok(app.setAssistanceFallbackChannel("fixture","owner-dm",true));
    channels.receive({...source,senderId:"owner",occurredAt:Date.now(),text:"Start the authorized fixture operation using my own account and verify it.",kind:"message",revision:"1"});
    await app.poll();await app.waitForWork();
    const actual=sent.filter(v=>v.text.includes(code)||v.text.includes(url));
    assert.equal(reviews,scenario==="confirmed"?1:0,"only matched authorization with a verified private route invokes specialist Review");
    if(scenario!=="confirmed"){
      assert.equal(observedState,"not-sent");
      assert.equal(actual.length,0);
      assert.equal(ledger.tasks()[0]?.followUp,undefined);
      if(scenario==="expired")assert.equal(ledger.tasks()[0]?.phase,"closed");
      return;
    }
    assert.equal(actual.length,1);
    assert.equal(actual[0]?.conversationId,"owner-dm");
    assert.ok(actual[0]?.text.includes(candidate)&&actual[0]?.text.includes(code)&&actual[0]?.text.includes(url));
    assert.ok(seenReceipt);
    const task=ledger.tasks()[0]!;
    assert.equal(ledger.receipt(seenReceipt)?.messageId,"fixture-provider-receipt");
    assert.equal(task.work?.operation?.authorization?.verificationUrl,url);
    assert.equal(task.followUp?.plan.receiptId,seenReceipt);
    assert.equal(task.review?.finalApproved,false);
  } finally {await app.close();store.close();ledger.close();}
});
