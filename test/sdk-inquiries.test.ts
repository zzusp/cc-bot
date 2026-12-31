import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

import { join } from "node:path";
import test from "node:test";



import { fixture, preparedRouterSend } from "./sdk-fixture.ts";

for (const [kind,reviewAvailable] of [["named-progress",true],["quoted-local-outside-shortlist",true],["quoted-foreign-outside-shortlist",true],["progress",true],["progress",false],["task-message",true],["verification",true],["native-verification",true],["native-verification",false],["native-verification-pending-memory",true],["native-verification-unobserved",true],["wrong-task-reply",true],["changed-reply",true],["changed-address",true],["authorized-address",true]] as const)
test("native inquiry replies directly from the original Lead turn: " + kind + (reviewAvailable ? " (review available but unused)" : " (review unavailable)"), {timeout:45000}, async t => {
  const nativeVerification=kind.startsWith("native-verification"), pendingMemory=kind==="native-verification-pending-memory", unobservedMemory=kind==="native-verification-unobserved";
  let question=kind==="named-progress"?"请按「Fixture sign-in」任务记录，说下当时的结果。":nativeVerification?"核实的结果呢":"Did the fixture sign in?", draft="The previous attempt signed in; the current account was not checked.", approved=draft;
  const offRoom=kind==="quoted-foreign-outside-shortlist", shortList=kind==="quoted-local-outside-shortlist"||offRoom;
  const verification=kind==="verification"||nativeVerification||shortList;
  const inlineVerification=nativeVerification||kind==="named-progress";
  let inlineCalls=0, publicationTurns=0, inquiryNumber=1;
  const deliverable=!offRoom && kind!=="wrong-task-reply" && kind!=="changed-address";
  const handoffText=kind==="changed-reply"?"Lead revised the reply before dispatch.":approved;
  const lessonText="> Fixture CLI setup and verification.\n\nSummary: The fixture has a verified read-only status command.";
  const lesson={evidenceQuote:"fixture-current-status",entry:"fixture-cli.md",text:lessonText};
  let sawDispatch=false,sawFreshEvidence=false,sawOriginalRouter=false;
  const f=await fixture(t,request=>{
    const publication=preparedRouterSend(request, "toolu_orig_router_inquiry");
    if(publication){
      publicationTurns++;
      assert.match(JSON.stringify(request.system), /direct replies, acknowledgments and status updates as final ready-to-send chat/);
      const ref=publication.input.message.split("\n")[0];
      if(kind==="task-message") {
        const native=JSON.parse(publication.input.message.slice(ref.length+1));
        assert.ok(native.replyWorkflow,"Router passes the original reply context to Lead");
        assert.ok(native.recordedStatus.length);
      }
      return {...publication,input:{...publication.input,message:ref+"\n"+JSON.stringify({question:"A rewritten question that must not reach the Lead.",instruction:"A rewritten assignment."})}};
    }
    const sys=JSON.stringify(request.system),last=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    const checkId="toolu_fixture_current_status_"+inquiryNumber, sendId="toolu_outward_router_delivery_"+inquiryNumber;
    if(last.includes("Structured output provided successfully"))return {type:"text",text:"Recorded."};
    if(sys.includes("independent outward reply reviewer")) assert.fail("Ordinary inquiry must not start content Review");
    if(request.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      // This is the actual SDK request sent by the application's Lead inquiry,
      // not a helper role or a generated options object.
      for(const name of ["Read","Bash","Edit","Write","Skill","Agent","Workflow","SendMessage","ListAgents","TaskCreate","TaskList","TaskGet","TaskUpdate","TaskStop"])
        assert.ok(request.tools?.some(tool=>tool.name===name),name+" in Lead "+kind);
      assert.match(sys,/Choose how many independent members you need, including none/);
      assert.match(sys,/Think is your fixed independent thinking member/);

      if(last.includes("<cross-session-message")&&last.includes("router-inquiry:")) sawOriginalRouter=true;
      if(verification&&!all.includes(checkId)){
        assert.ok(request.tools?.some(tool=>tool.name==="Bash"));
        return {type:"tool_use",id:checkId,name:"Bash",...(inlineVerification&&{wait:new Promise<void>(resolve=>setTimeout(resolve,120))}),input:{command:process.platform==="win32"?"echo fixture-current-status":"printf '%s' fixture-current-status",description:"Read fixture's current status"}};
      }
      if(verification&&last.includes("fixture-current-status")) sawFreshEvidence=true;
      if(all.includes(sendId)){
        if(kind==="task-message")return {type:"tool_use",id:"toolu_native_task_reply",name:"StructuredOutput",input:{kind:"status",action:"observe"}};
        return {type:"text",text:nativeVerification?approved+"\n<round-memory>"+JSON.stringify({...lesson,receiptId:unobservedMemory?"missing-native-evidence":checkId})+"</round-memory>":approved};
      }
      assert.ok(all.includes(question),"Lead receives the original question with the direct ChannelGateway tool");
      sawDispatch=true;
      return {type:"tool_use",id:sendId,name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({...(kind==="wrong-task-reply"&&{taskId:"wrong-task"}),text:kind==="changed-reply"?handoffText:approved,route:kind==="changed-address"||kind==="authorized-address"?"other-room":"room",replyTo:kind==="authorized-address"?undefined:inquiryNumber===1?"progress":"progress-"+inquiryNumber,disposition:{action:"reply"},final:false})}};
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
    // A candidate list is only a clue. With no evidence tying this foreign task
    // to the requester, Router chooses not to dispatch or disclose it.
    if(offRoom)return {type:"tool_use",id:"toolu_foreign_inquiry_ignored",name:"StructuredOutput",input:{action:"ignore"}};
    return {type:"tool_use",id:"toolu_native_progress",name:"StructuredOutput",input:{action:verification?"task_verify":kind==="task-message"?"task_message":"task_progress",taskId:"native-progress-original"}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore,DingTalkChannel}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:{text:string;replyTo?:string;conversationId?:string}[]=[];
  const dingTalk=nativeVerification || shortList ? new DingTalkChannel({selfSenderId:"cc",transport:{
    async run(args){
      assert.ok(args.includes("+messages-reply"));
      const targetFlag = shortList ? "--chat-id" : "--group";
      assert.equal(args[args.indexOf(targetFlag)+1],"room","the SDK result must return to the original DingTalk destination");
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
  const savedMemory=Promise.withResolvers<void>(), releaseMemory=Promise.withResolvers<void>();
  let stageCalls=0;
  let reviewStarts=0;
  const app=new CCApplication({...f,channels,ledger,resources:async role=>{
    if(role==="review") {
      reviewStarts++;
      if (!reviewAvailable) throw new Error("Content reviewer unavailable in this scenario");
    }
    return {sdk:undefined};  },stageRouterMemory:async changes=>{
    stageCalls++;
    if(pendingMemory)await releaseMemory.promise;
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
    // The inbox is continuously polled in UAT while the original Lead handles the question.
    for(let i=0;i<5;i++){ assert.equal(await app.poll(),0,"a claimed source must not be handed to Router again"); await new Promise(resolve=>setTimeout(resolve,25)); }
    await app.waitForControl();await app.waitForWork();
    assert.equal(store.message(source.channel,source.conversationId,"progress")?.disposition,deliverable||offRoom?undefined:"failed",JSON.stringify({
      inlineCalls,publicationTurns,sawDispatch,sawOriginalRouter,
      events:app.snapshot().events?.slice(0,29).map(x=>[x.role,x.kind,x.state,x.code]),
      requests:f.requests.slice(-12).map(r=>{
        const s=JSON.stringify(r.system),last=JSON.stringify(r.messages.at(-1));
        return {role:s.includes("task Lead checking")?"lead":s.includes("outward reply reviewer")?"review":"router",
          native:last.includes("cross-session-message"),decision:last.includes("router-decision:"),toolResult:last.includes("tool_result")?last.slice(0,750):false};
      })
    }));
    if(offRoom) {assert.ok(!sawDispatch);assert.deepEqual(sent,[]);assert.equal(ledger.tasks().length,10);return;}
    assert.ok(sawDispatch,"Lead sent its own native reply");
    assert.equal(reviewStarts,0,"ordinary inquiry must not start content Review even when unavailable");
    assert.equal(await app.poll(),0,"the answered or retained source is not re-routed");
    assert.equal(sent.length,deliverable?1:0);
    if(deliverable)assert.deepEqual({text:sent[0]?.text,replyTo:sent[0]?.replyTo},{text:kind==="changed-reply"?handoffText:approved,replyTo:kind==="authorized-address"?undefined:"progress"});
    if(kind==="authorized-address") assert.equal(sent[0]?.conversationId,"other-room");
    if(dingTalk && deliverable) assert.deepEqual(store.outbound(dingTalk.id,"room",{messageId:"ding-receipt"})
      .map(r=>({state:r.state,text:r.sentText})),[{state:"sent",text:approved}],"DingTalk acknowledges the direct reply once");
    assert.equal(ledger.task("native-progress-original")?.phase,verification?"closed":"queued");
    if(shortList) {assert.equal(ledger.tasks().length,10);assert.ok(app.snapshot().events?.some(e=>e.kind==="lead.input.received"&&e.taskId==="native-progress-original"));}
    if(verification)assert.ok(sawFreshEvidence,"a native read was actually completed before drafting");
    if(nativeVerification && unobservedMemory) {
      assert.equal(stageCalls,0,"an unobserved lesson is not a durable fact");
      await assert.rejects(readFile(join(knowledge.memoryEntriesDir,"fixture-cli.md"),"utf8"),{code:"ENOENT"});
    } else if(nativeVerification) {
      if(pendingMemory){
        assert.equal(stageCalls,1,"the real verification requested the memory write");
        assert.equal(sent.length,1,"an outstanding memory write did not hold the actual channel receipt");
        await assert.rejects(readFile(join(knowledge.memoryEntriesDir,"fixture-cli.md"),"utf8"),{code:"ENOENT"});
        releaseMemory.resolve();
      }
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
      const leadResponse=events.filter(x=>x.kind==="model.response"&&x.role==="lead").at(-1);
      assert.ok(leadAccepted&&leadObserved&&leadResponse);
      assert.ok(Date.parse(leadObserved.at)-Date.parse(leadAccepted.at)>=(verification?70:0),"Lead input timing excludes delayed first model response");
      assert.ok(Date.parse(leadResponse.at)>=Date.parse(leadObserved.at));
      assert.ok(!events.some(x=>x.role==="review"),"ordinary inquiry starts no Review");
      if(nativeVerification) {
      for (const [number,sender] of [[2,"owner"],[3,"another-requester"]] as const){
        inquiryNumber=number;
        question="Verification follow-up "+number+"?";
        draft="Draft checked on request "+number+".";
        approved=draft;
        sawFreshEvidence=false;
        const next=dingTalk!.message({type:"user_im_message_receive_group_all",conversation_id:"room",message_id:"progress-"+number,
          sender_open_dingtalk_id:sender,create_time:Date.now(),content:question,quoted_message:{message_id:"original-request"}});
        assert.equal(channels.receive(next!),true);
        await app.poll(); await app.waitForControl(); await app.waitForWork();
        assert.deepEqual(sent.at(-1),{text:approved,replyTo:"progress-"+number},JSON.stringify({
          source:store.message("dingtalk","room","progress-"+number)?.disposition,
          inlineCalls,publicationTurns,
          events:app.snapshot().events?.slice(0,26).map(e=>[e.role,e.kind,e.state,e.code,e.kind==="inbox.failed"?e.label:undefined]),
          last:f.requests.slice(-15).map(r=>[JSON.stringify(r.system).match(/You are [^ ]+(?: [^ ]+){0,3}/)?.[0],JSON.stringify(r.messages.at(-1)).slice(0,280)])
        }));
        assert.equal(sent.length,number);
      }
      assert.equal(sent.length,3,"each inquiry produces its own reply");

      }
    }
    assert.ok(!f.requests.some(r=>JSON.stringify(r.messages).includes("Speak directly to your teammate from this original session.")));
  } finally {releaseMemory.resolve();await app.close();store.close();ledger.close();}
});

test("Router commits intake once even when cold Lead startup fails", {timeout:65000}, async t=>{
  const question="Learn the fixture platform and remember its usage.";
  const blocked=Promise.withResolvers<never>();
  const reached=Promise.withResolvers<void>();
  void blocked.promise.catch(()=>{});t.signal.addEventListener("abort",()=>{reached.resolve();blocked.reject(new Error("Fixture aborted"));},{once:true});
  let routerCalls=0;
  const f=await fixture(t,request=>{
    const system=JSON.stringify(request.system), all=JSON.stringify(request.messages);
    assert.ok(!system.includes("independent outward reply reviewer"));
    assert.equal(preparedRouterSend(request,"toolu_claim_assign"),undefined,"never call SendMessage for a Lead that failed to start");
    routerCalls++;
    return {type:"tool_use",id:"toolu_claim_plan",name:"StructuredOutput",input:{action:"lead",title:"Learn the fixture platform",instruction:question}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"fixture-ack"};}}]});
  const app=new CCApplication({...f,channels,ledger,resources:async role=>{if(role==="lead"){reached.resolve();await blocked.promise;}return {sdk:undefined};}});
  try {
    channels.receive({channel:"fixture",conversationId:"room",messageId:"claim",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:question});
    const first=app.poll();await Promise.race([reached.promise,first.then(()=>assert.fail("Lead startup was not attempted"))]);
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
