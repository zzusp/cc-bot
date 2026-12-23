import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { join } from "node:path";
import test from "node:test";



import { fixture, preparedRouterSend } from "./sdk-fixture.ts";

for (const [kind,reviewAccepted] of [["named-progress",true],["quoted-local-outside-shortlist",true],["quoted-foreign-outside-shortlist",true],["progress",true],["progress",false],["task-message",true],["verification",true],["native-verification",true],["native-verification",false],["wrong-task-reply",true],["changed-reply",true],["changed-address",true],["authorized-address",true]] as const)
test("native outward review returns directly to the original Lead turn: " + kind + " " + reviewAccepted, {timeout:45000}, async t => {
  let question=kind==="named-progress"?"请按「Fixture sign-in」任务记录，说下当时的结果。":kind==="native-verification"?"核实的结果呢":"Did the fixture sign in?", draft="The previous attempt signed in; the current account was not checked.", approved=draft;
  const reviewerHistoryLens:number[]=[], reviewerReferences:string[]=[];
  const offRoom=kind==="quoted-foreign-outside-shortlist", shortList=kind==="quoted-local-outside-shortlist"||offRoom;
  const verification=kind==="verification"||kind==="native-verification"||shortList;
  const inlineVerification=(kind==="native-verification"||kind==="named-progress") && reviewAccepted;
  let inlineCalls=0, publicationTurns=0, leadYielded=false, inquiryNumber=1;
  let leadIdle=Promise.withResolvers<void>();
  let reviewSent=Promise.withResolvers<void>();
  const deliverable=reviewAccepted && !offRoom && kind!=="wrong-task-reply" && kind!=="changed-address";
  const handoffText=kind==="changed-reply"?"Different from the approved reply.":approved;
  const lessonText="> Fixture CLI setup and verification.\n\nSummary: The fixture has a verified read-only status command.";
  const lesson={evidenceQuote:"fixture-current-status",entry:"fixture-cli.md",text:lessonText};
  let sawDraft=false,sawVerdict=false,sawFreshEvidence=false,sawOriginalRouter=false,sawIndependentProof=false;
  const f=await fixture(t,request=>{
    const publication=preparedRouterSend(request, "toolu_orig_router_inquiry");
    if(publication){
      publicationTurns++;
      assert.match(JSON.stringify(request.system), /direct replies, acknowledgments and status updates as final ready-to-send chat/);
      const ref=publication.input.message.split("\n")[0];
      if(kind==="task-message") {
        const native=JSON.parse(publication.input.message.slice(ref.length+1));
        assert.equal(native.replyWorkflow.draft,"reply-draft:"+ref.slice("router-inquiry:".length));
        assert.ok(native.recordedStatus.length);
      }
      return {...publication,input:{...publication.input,message:ref+"\n"+JSON.stringify({question:"A rewritten question that must not reach the Lead.",instruction:"A rewritten assignment."})}};
    }
    const sys=JSON.stringify(request.system),last=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    const checkId="toolu_fixture_current_status_"+inquiryNumber, sendId="toolu_outward_router_delivery_"+inquiryNumber, draftId="toolu_native_outward_draft_"+inquiryNumber;
    if(last.includes("Structured output provided successfully"))return {type:"text",text:"Recorded."};
    if(sys.includes("independent outward reply reviewer")){
      if(last.includes("toolu_native_outward_verdict")){reviewSent.resolve();return {type:"text",text:"Verdict sent."};}
      assert.ok(!request.tools?.some(tool=>tool.name==="StructuredOutput"),"native review must not finish via a separate output tool");
      const current=request.messages.filter(item=>JSON.stringify(item).includes("<cross-session-message")&&JSON.stringify(item).includes("reply-draft:")).at(-1) as
        {content?:string|{text?:string}[]}|undefined;
      const body=typeof current?.content==="string"?current.content:current?.content?.map(item=>item.text??"").join("\n")??"";
      const ref=body.match(/reply-draft:([0-9a-f-]+)/)?.[1];
      const envelope=/^reply-draft:[^\n]+\r?\n(\{[^\n]*\})/m.exec(body)?.[1];
      assert.equal(JSON.parse(envelope!).outline.conclusion,draft);
      const inquiry=envelope && JSON.parse(envelope).inquiryReview;
      const lead=inquiry?.lead ?? sys.match(/SendMessage to (cc-(?:progress-lead|inquiry)-[0-9a-f]+)/)?.[1];
      assert.ok(inquiry, "the passive native reviewer must receive request context in SendMessage");
      if (kind==="task-message") {
        assert.equal(inquiry.question,question);
        assert.ok(inquiry.citations.some((item:string)=>item.includes("progress")));
        assert.ok(inquiry.facts.some((item:string)=>item.includes("fixture-original-channel-receipt")));
      }
      if (verification) assert.ok(inquiry.toolReceipts.some((receipt:{id:string;outcome:string})=>receipt.id===checkId&&receipt.outcome==="tool-returned"));
      if(inquiry && !reviewerReferences.includes(ref!)){
        reviewerReferences.push(ref!); reviewerHistoryLens.push(request.messages.filter(item=>JSON.stringify(item).includes("<cross-session-message")&&JSON.stringify(item).includes("reply-draft:")).length);
        assert.equal(inquiry.question,question);
        assert.equal(inquiry.verdict,"reply-verdict:"+ref);
      }
      assert.ok(ref&&lead&&all.includes(draft),"the reviewer receives the draft as a native peer message");
      sawDraft=true;
      assert.ok(!all.includes("roundMemory"), "private memory is not delivered to Review");
      assert.ok(all.includes("Scoped evidence for the reply."),"the Lead provides private evidence to independent Review");
      if(kind==="native-verification"){
        assert.ok(request.tools?.some(tool=>tool.name==="Bash"),"independent spot checks are still available");
        assert.match(sys,/if the source and result already support the wording, return the verdict without rerunning the check/i);
      }
      if(kind==="native-verification" && !reviewAccepted){
        if(!all.includes("toolu_fixture_review_proof"))return {type:"tool_use",id:"toolu_fixture_review_proof",name:"Bash",
          input:{command:process.platform==="win32"?"echo independently-verified":"printf '%s' independently-verified",description:"Read the verification source independently"}};
        sawIndependentProof=last.includes("independently-verified");
      }
      return {type:"tool_use",id:"toolu_native_outward_verdict_"+ref!.replaceAll("-",""),name:"SendMessage",
        ...(inlineVerification && {wait:leadIdle.promise.then(()=>new Promise(resolve=>setTimeout(resolve,120)))}),
        input:{to:lead,message:"reply-verdict:"+ref+"\n"+JSON.stringify({accepted:reviewAccepted,reason:"Distinguish the historical attempt from the current account."}),summary:"Independent outward review"}};
    }
    if((sys.includes("task Lead handling a task message")||sys.includes("task Lead answering one progress inquiry")||sys.includes("task Lead checking current evidence"))&&sys.includes("reply-draft:")){
      assert.match(sys,/After outlining, write the exact message the requester should receive/);
      if(last.includes("<cross-session-message")&&last.includes("router-inquiry:")) sawOriginalRouter=true;
      if(verification&&!all.includes(checkId)){
        assert.ok(request.tools?.some(tool=>tool.name==="Bash"));
        assert.ok(!request.tools?.some(tool=>["Write","Edit"].includes(tool.name)));
        return {type:"tool_use",id:checkId,name:"Bash",
          ...(inlineVerification && {wait:new Promise<void>(resolve=>setTimeout(resolve,120))}),
          input:{command:process.platform==="win32"?"echo fixture-current-status":"printf '%s' fixture-current-status",description:"Read fixture's current status"}};
      }
      if (verification&&last.includes("fixture-current-status")) sawFreshEvidence=true;
      if(last.includes("Distinguish the historical attempt")||all.includes(sendId)){
        sawVerdict=true;
        assert.ok(all.includes(question),"the original requester input is still in the open turn");
        if(reviewAccepted&&!all.includes(sendId)){
          const to=sys.match(/call native SendMessage to (cc-[0-9a-f]{12})/)?.[1];
          const verdictRef=last.match(/reply-verdict:([0-9a-f-]+)/)?.[1];
          const ref=verdictRef ? "lead-dispatch:"+verdictRef : sys.match(/with (lead-dispatch:[0-9a-f-]+) on the first line/)?.[1];
          assert.ok(to&&ref);
          return {type:"tool_use",id:sendId,name:"SendMessage",
            input:{to,message:ref+"\n"+JSON.stringify({...(kind==="wrong-task-reply" && {taskId:"wrong-task"}),text:kind==="changed-reply"?handoffText:approved,route:kind==="changed-address"||kind==="authorized-address"?"other-room":"room",privateEvidence:"Not part of the outward packet."}),summary:"Reviewed reply"}};
        }
        if(kind==="task-message")return {type:"tool_use",id:"toolu_native_task_reply",name:"StructuredOutput",
          input:{kind:"status",action:"observe"}};
        return {type:"text",text:reviewAccepted?approved:"No approved reply."};
      }
      if(all.includes(draftId)){
        if (inlineVerification) {
          assert.match(sys,/SDK keeps this inquiry open and wakes you/);
          assert.equal(sawVerdict,false);
          leadYielded=true;
          leadIdle.resolve();
          // On reuse, make the reviewer finish sending while the Lead is still
          // completing the previous model response. The native receipt must be
          // recorded for this inquiry, even before the Lead reads the verdict.
          return {type:"text",text:"Draft submitted for independent review.",
            ...(kind==="native-verification" && inquiryNumber===2 && {wait:reviewSent.promise.then(()=>new Promise(resolve=>setTimeout(resolve,120)))})};
        }
        return {type:"text",text:draft};
      }
      const to=sys.match(/SendMessage to (cc-reply-review-[0-9a-f]+)/)?.[1],ref=sys.match(/Put (reply-draft:[0-9a-f-]+)/)?.[1];
      assert.ok(to&&ref&&all.includes(question));
      return {type:"tool_use",id:draftId,name:"SendMessage",
        input:{to:kind==="task-message"?"cc-reply-review-deadbeef":to,message:(kind==="task-message"?"reply-draft:deadbeef":ref)+"\n"+JSON.stringify({outline:{conclusion:draft},text:draft,route:"room",evidence:"Scoped evidence for the reply.",...(kind==="native-verification" && {roundMemory:lesson})}),summary:"Draft for independent review"}};
    }
    if(last.includes("<cross-session-message")&&last.includes("lead-dispatch:")) return {type:"tool_use",id:"toolu_native_no_reply",name:"StructuredOutput",input:{action:"ignore"}};
    if (inlineVerification && last.includes("router-decision:")) {
      const to=last.match(/cc-inquiry-[a-f0-9]{32}/)?.[0],reference=last.match(/router-decision:[a-f0-9-]+/)?.[0];
      assert.ok(to&&reference,"the actual routing turn advertises a one-turn native path");
      inlineCalls++;
      return {type:"tool_use",id:"toolu_inline_router_inquiry_"+inlineCalls,name:"SendMessage",input:{to,message:reference+"\n"+JSON.stringify({
        action:kind==="named-progress"?"task_progress":"task_verify",taskId:"native-progress-original"}),summary:"Ask the original Lead"}};
    }
    if (inlineVerification && last.includes("toolu_inline_router_inquiry"))
      return {type:"tool_use",id:"toolu_inline_router_done",name:"StructuredOutput",input:{action:"ignore"}};
    const prepared=preparedRouterSend(request,"toolu_orig_router_inquiry");
    if(prepared)return prepared;
    if(last.includes("toolu_orig_router_inquiry"))return {type:"tool_use",id:"toolu_native_inquiry_consumed",name:"StructuredOutput",input:{action:"ignore"}};
    if(shortList) assert.ok(!last.includes("native-progress-original"),"the closed task is absent from Router candidate context");
    return {type:"tool_use",id:"toolu_native_progress",name:"StructuredOutput",input:{action:verification?"task_verify":kind==="task-message"?"task_message":"task_progress",taskId:"native-progress-original"}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore,DingTalkChannel}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:{text:string;replyTo?:string;conversationId?:string}[]=[];
  const dingTalk=kind==="native-verification" || shortList ? new DingTalkChannel({selfSenderId:"cc",transport:{
    async run(args){
      assert.ok(args.includes("+messages-reply"));
      assert.equal(args[args.indexOf(shortList?"--open-dingtalk-id":"--group")+1],shortList?"owner":"room","the SDK result must return to the original DingTalk destination");
      assert.ok(args.includes("--idempotency-key"));
      sent.push({text:args[args.indexOf("--content")+1]!,replyTo:args[args.indexOf("--message-id")+1]});
      return {outcome:"success",data:{openMessageId:sent.length===1?"ding-receipt":"ding-receipt-"+sent.length,openConversationId:"room"}};
    }, async *events(){}
  }}):undefined;
  const channels=new ChannelGateway({store,adapters:[dingTalk??{id:"fixture",async send(i){
    sent.push(i);return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"sent-"+i.id};
  }}]});
  const {openKnowledge}=await import("../src/knowledge/index.ts");
  const knowledge=await openKnowledge(f.dataDir);
  const savedMemory=Promise.withResolvers<void>();
  const workPreparing=Promise.withResolvers<void>();
  let reviewPreparing=false, leadOverlappedReview=false;
  const measureOverlap=kind==="native-verification" && reviewAccepted;
  const app=new CCApplication({...f,channels,ledger,resources:async role=>{
    if (measureOverlap && role==="review") {
      reviewPreparing=true;
      let timer:ReturnType<typeof setTimeout>|undefined;
      try { await Promise.race([workPreparing.promise,new Promise<void>(resolve=>{timer=setTimeout(resolve,1000);})]); }
      finally {clearTimeout(timer);reviewPreparing=false;}
    }
    if (measureOverlap && role==="work" && reviewPreparing) {
      leadOverlappedReview=true;
      workPreparing.resolve();
    }
    return {sdk:undefined};
  },stageRouterMemory:async changes=>{
    await knowledge.stageRouterMemory(changes);
    savedMemory.resolve();
  }});
  try {
    const source={channel:dingTalk?.id??"fixture",conversationId:"room",messageId:"original-request"};
    ledger.createTask({id:"native-progress-original",title:"Fixture sign-in",source:offRoom?{...source,conversationId:"unrelated-room"}:source});
    if(kind==="task-message") ledger.recordReceipt({id:"fixture-original-channel-receipt",taskId:"native-progress-original",
      source,purpose:"reply",outcome:"sent",messageId:"previous-outbound"});
    if(verification)ledger.record("native-progress-original",{kind:"close",reason:"Original attempt ended."});
    if(shortList) {
      for(let i=0;i<9;i++) ledger.createTask({id:"other-local-"+i,title:"Did the fixture sign in? "+i,
        source:{...source,messageId:"other-request-"+i}});
      const prior=dingTalk!.message({type:"user_im_message_receive_o2o_all",conversation_id:"room",message_id:"failed-follow-up",
        sender_open_dingtalk_id:"owner",create_time:Date.now()-1000,content:question})!;
      assert.equal(channels.receive(prior),true);
      store.recordFailure(store.nextBatch(1).map(row=>row.sequence),"failed");
      assert.equal(store.message(source.channel,"room","failed-follow-up")?.disposition,"failed");
      assert.deepEqual(ledger.tasksForMessage({...source,messageId:"failed-follow-up"}),[]);
    }
    const inbound=dingTalk?.message({type:shortList?"user_im_message_receive_o2o_all":"user_im_message_receive_group_all",conversation_id:"room",message_id:"progress",sender_open_dingtalk_id:"owner",create_time:Date.now(),content:question,quoted_message:{message_id:shortList?"failed-follow-up":"original-request"}})
      ?? {...source,messageId:"progress",...(kind!=="named-progress"&&{replyTo:"original-request"}),senderId:"owner",kind:"message" as const,revision:"1",occurredAt:Date.now(),text:question};
    if(kind==="authorized-address") {
      channels.receive({...source,conversationId:"other-room",messageId:"outbound-anchor",kind:"message",revision:"1",senderId:"owner",text:"Authorized destination",occurredAt:Date.now()});
      channels.acknowledge(store.nextBatch(1).map(row=>row.sequence));
    }
    assert.equal(channels.receive(inbound),true);
    await app.poll();
    // The inbox is continuously polled in UAT while the original Lead waits for review.
    for(let i=0;i<5;i++){ assert.equal(await app.poll(),0,"a claimed source must not be handed to Router again"); await new Promise(resolve=>setTimeout(resolve,25)); }
    await app.waitForControl();await app.waitForWork();
    assert.equal(store.message(source.channel,source.conversationId,"progress")?.disposition,deliverable?undefined:"failed",JSON.stringify({
      inlineCalls,publicationTurns,sawDraft,sawVerdict,sawOriginalRouter,
      events:app.snapshot().events?.slice(0,29).map(x=>[x.role,x.kind,x.state,x.code]),
      requests:f.requests.slice(-12).map(r=>{
        const s=JSON.stringify(r.system),last=JSON.stringify(r.messages.at(-1));
        return {role:s.includes("task Lead checking")?"lead":s.includes("outward reply reviewer")?"review":"router",
          native:last.includes("cross-session-message"),decision:last.includes("router-decision:"),toolResult:last.includes("tool_result")?last.slice(0,750):false};
      })
    }));
    if(offRoom) {assert.ok(!sawDraft);assert.deepEqual(sent,[]);assert.equal(ledger.tasks().length,10);return;}
    assert.ok(sawDraft&&sawVerdict);
    if (measureOverlap) assert.ok(leadOverlappedReview,"Lead prepares while independent Review is still starting");
    assert.equal(await app.poll(),0,"the answered or retained source is not re-routed");
    assert.equal(sent.length,deliverable?1:0);
    if(deliverable)assert.deepEqual({text:sent[0]?.text,replyTo:sent[0]?.replyTo},{text:kind==="changed-reply"?handoffText:approved,replyTo:kind==="authorized-address"?undefined:"progress"});
    if(kind==="authorized-address") assert.equal(sent[0]?.conversationId,"other-room");
    if(dingTalk && deliverable) assert.deepEqual(store.outbound(dingTalk.id,"room",{messageId:"ding-receipt"})
      .map(r=>({state:r.state,text:r.sentText})),[{state:"sent",text:approved}],"DingTalk acknowledges the same approved reply once");
    assert.equal(ledger.task("native-progress-original")?.phase,verification?"closed":"queued");
    if(shortList) {assert.equal(ledger.tasks().length,10);assert.ok(app.snapshot().events?.some(e=>e.kind==="lead.input.received"&&e.taskId==="native-progress-original"));}
    if(verification)assert.ok(sawFreshEvidence,"a native read was actually completed before drafting");
    if(kind==="native-verification") {
      if(reviewAccepted) assert.ok(leadYielded && !sawIndependentProof,"the Lead yields without polling and the reviewer can accept sufficient evidence directly");
      else assert.ok(sawIndependentProof,"reviewer can still read the source for a material disagreement");
      let timer:ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([savedMemory.promise,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error("Lead memory was not saved")),3000);})]);
      } finally {clearTimeout(timer);}
      assert.equal((await readFile(join(knowledge.memoryEntriesDir,"fixture-cli.md"),"utf8")).trim(),lessonText);
      assert.match(await knowledge.readMemoryIndex(),/fixture-cli\.md/);
      assert.ok(!sent.some(item=>item.text.includes("round-memory")));
    }
    if(kind==="task-message") {
      const lead=f.requests.find(r=>JSON.stringify(r.system).includes("You are the task Lead handling a task message")&&
        r.messages.some(message=>{
          const body=JSON.stringify(message);
          return body.includes("<cross-session-message")&&body.includes("router-inquiry:");
        }));
      assert.ok(lead,"capture the actual task-message Lead receiving the native inquiry, not Router's send");
      const prompt=JSON.stringify([lead.system,lead.messages]);
      assert.ok(prompt.includes("Classify it as supplement") && !prompt.includes("answering one progress inquiry"),"Lead receives the task-message objective");
    }
    assert.ok(sawOriginalRouter,"the original Router turn sends the actual new question to the Lead via SDK");
    if (inlineVerification) {
      assert.deepEqual([inlineCalls,publicationTurns],[1,0],"no second Router publication turn");
      const events=app.snapshot().events;
      const leadAccepted=events.find(x=>x.kind==="lead.input.accepted");
      const leadObserved=events.find(x=>x.kind==="lead.input.received");
      const leadResponse=events.filter(x=>x.kind==="model.response"&&x.role==="work").at(-1);
      assert.ok(leadAccepted&&leadObserved&&leadResponse);
      assert.ok(Date.parse(leadObserved.at)-Date.parse(leadAccepted.at)>=(verification?70:0),"Lead input timing excludes delayed first model response");
      assert.ok(Date.parse(leadResponse.at)>=Date.parse(leadObserved.at));
      const submitted=events.find(x=>x.kind==="review.input.accepted");
      const observed=events.find(x=>x.kind==="review.input.received");
      const response=events.filter(x=>x.kind==="model.response"&&x.role==="review").at(-1);
      assert.ok(submitted&&observed&&response,JSON.stringify(events.filter(x=>x.role==="review").map(x=>[x.kind,x.at])));
      assert.ok(Date.parse(observed.at)-Date.parse(submitted.at)>=70,"native input timestamp excludes the deliberately delayed first model response");
      assert.ok(Date.parse(response.at)>=Date.parse(observed.at));
      if(kind==="native-verification") {
      for (const [number,sender] of [[2,"owner"],[3,"another-requester"]] as const){
        inquiryNumber=number;
        question="Verification follow-up "+number+"?";
        draft="Draft checked on request "+number+".";
        approved=draft;
        leadIdle=Promise.withResolvers<void>();reviewSent=Promise.withResolvers<void>();sawVerdict=false;sawFreshEvidence=false;
        const next=dingTalk!.message({type:"user_im_message_receive_group_all",conversation_id:"room",message_id:"progress-"+number,
          sender_open_dingtalk_id:sender,create_time:Date.now(),content:question,quoted_message:{message_id:"original-request"}});
        assert.equal(channels.receive(next!),true);
        await app.poll(); await app.waitForControl(); await app.waitForWork();
        assert.deepEqual(sent.at(-1),{text:approved,replyTo:"progress-"+number},JSON.stringify({
          source:store.message("dingtalk","room","progress-"+number)?.disposition,
          inlineCalls,publicationTurns,reviewerHistoryLens,
          events:app.snapshot().events?.slice(0,26).map(e=>[e.role,e.kind,e.state,e.code,e.kind==="inbox.failed"?e.label:undefined]),
          last:f.requests.slice(-15).map(r=>[JSON.stringify(r.system).match(/You are [^ ]+(?: [^ ]+){0,3}/)?.[0],JSON.stringify(r.messages.at(-1)).slice(0,280)])
        }));
        assert.equal(sent.length,number);
      }
      assert.equal(reviewerReferences.length,3,"every inquiry uses a fresh native reply reference");
      assert.deepEqual(reviewerHistoryLens,[1,2,1],"same task and requester reuse Review; different requester starts clean");
      }
    }
    assert.ok(!f.requests.some(r=>JSON.stringify(r.messages).includes("Speak directly to your teammate from this original session.")));
  } finally {await app.close();store.close();ledger.close();}
});

test("Router commits intake once even when cold Lead startup fails", {timeout:65000}, async t=>{
  const question="Learn the fixture platform and remember its usage.";
  const blocked=Promise.withResolvers<never>();
  const reached=Promise.withResolvers<void>();
  let routerCalls=0;
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system), all=JSON.stringify(request.messages);
    if(system.includes("independent outward reply reviewer"))return {type:"tool_use",id:"toolu_claim_ack",name:"StructuredOutput",input:{accepted:true,text:"I will check the fixture.",reason:"Valid acceptance."}};
    assert.equal(preparedRouterSend(request,"toolu_claim_assign"),undefined,"never call SendMessage for a Lead that failed to start");
    routerCalls++;
    return {type:"tool_use",id:"toolu_claim_plan",name:"StructuredOutput",input:{action:"work",title:"Learn the fixture platform",instruction:question}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"fixture-ack"};}}]});
  const app=new CCApplication({...f,channels,ledger,resources:async role=>{if(role==="work"){reached.resolve();await blocked.promise;}return {sdk:undefined};}});
  try {
    channels.receive({channel:"fixture",conversationId:"room",messageId:"claim",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:question});
    const first=app.poll();await reached.promise;
    assert.equal(await app.poll(),0,"the next poll must not reassign the original source while Lead is still starting");
    assert.equal(await app.poll(),0);assert.equal(routerCalls,1);
    assert.equal(ledger.tasks().length,1);
    assert.equal(store.currentControlSource(store.message("fixture","room","claim")!.sequence),false,"persisted assignment finishes Router intake before Lead receipt");
    blocked.reject(new Error("Fixture Lead startup failed."));
    await first;await app.waitForWork();await new Promise(res=>setTimeout(res,10));
    assert.equal(store.message("fixture","room","claim")?.disposition,undefined,"Lead startup failure is a task breakpoint, not a failed inbox message");
    assert.ok(ledger.tasks()[0]?.interruption,"the failed assignment remains recoverable on the same task");
  } finally {blocked.reject(new Error("End fixture"));await app.close();store.close();ledger.close();}
});

test("Router's direct reply to a quoted task stays with Router in a batch", {timeout:30000}, async t => {
  const answer="I meant the previous verification note.";
  let routed=0, handedToLead=false;
  const f=await fixture(t,request=>{
    const last=JSON.stringify(request.messages.at(-1));
    if(last.includes("Structured output provided successfully"))return {type:"text",text:"Recorded."};
    if(last.includes("<event>channel-batch</event>")){
      routed++;
      return {type:"tool_use",id:"toolu_quoted_router_choice",name:"StructuredOutput",
        input:{action:"batch",decisions:[{position:1,decision:{action:"reply",outline:{conclusion:answer},text:answer}},
          {position:2,decision:{action:"ignore"}}]}};
    }
    if(last.includes("assignment-publication")||last.includes("router-inquiry:"))handedToLead=true;
    return {type:"text",text:"No reply requested."};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")), ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:{text:string;replyTo?:string;conversationId?:string}[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){
    sent.push(i);return{id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"provider-reply"};
  }}]});
  const app=new CCApplication({...f,channels,ledger});
  try{
    const original={channel:"fixture",conversationId:"room",messageId:"origin"};
    const message={...original,kind:"message" as const,senderId:"owner",revision:"1",occurredAt:Date.now(),text:"Verify the fixture."};
    store.receive(message);
    store.acknowledge(store.nextBatch(1).map(x=>x.sequence));
    ledger.createTask({id:"prior-task",title:"Previous verification",source:original});
    ledger.record("prior-task",{kind:"link-session",role:"work",sessionId:"318e94be-27a2-4963-ae4c-515eb79ab235"});
    const incoming={...message,messageId:"follow-up",replyTo:"origin",text:"Which one?"};
    channels.receive(incoming);
    channels.receive({...message,messageId:"chatter",text:"Noted."});
    await app.poll();
    await app.waitForWork();
    assert.equal(routed,1);
    assert.equal(handedToLead,false);
    assert.deepEqual(sent.map(({text,replyTo})=>({text,replyTo})),[{text:answer,replyTo:"follow-up"}]);
    assert.equal(store.pendingCount(),0);
    assert.equal(ledger.tasks().length,1);
  }finally{await app.close();store.close();ledger.close();}
});
