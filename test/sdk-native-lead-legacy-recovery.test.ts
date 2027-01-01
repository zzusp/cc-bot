import assert from "node:assert/strict";
import {join} from "node:path";
import {appendFile,writeFile} from "node:fs/promises";
import test from "node:test";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {nativeTranscriptPath} from "../src/console/web-sessions.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const mode of ["saved-result","negative-finding","empty-result","empty-without-draft","reviewed-result","partial-result","lead-verified"] as const)test("legacy saved result continues through the exact original Lead: "+mode,{timeout:90000},async t=>{
  const partial=mode==="partial-result",candidate=partial?"Internal partial report; signed acceptance evidence was not found.":"Example skill installed; the version command returned 0.7.6.",corrected="Verified version is 0.7.7; corrected the historical finding.",finding="Recorded evidence lacks the actual version.";
  const result=mode==="negative-finding"?corrected:candidate,empty=mode==="empty-result"||mode==="empty-without-draft";
  let continued=false,reviewed=false,readEvidence=false,received=false;
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1)),sys=JSON.stringify(request.system);
    if(last.includes("Seed the original Lead."))return {type:"text",text:candidate+(mode==="lead-verified"?"\nReadback returned the expected value.":"")};
    if(last.includes("Seed historical Review."))return {type:"text",text:"Historical peer initialized."};
    if(sys.includes("independent team member")){
      assert.match(all,/0\.7\.6/);assert.ok(!request.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send"));
      if(all.includes("toolu_old_review_finding"))return {type:"text",text:"Finding returned"};
      reviewed=true;const to=sys.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);return {type:"tool_use",name:"SendMessage",id:"toolu_old_review_finding",input:{to,message:finding,summary:"Independent evidence gap"}};
    }
    if(request.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
      continued=true;assert.match(all,partial?/signed acceptance evidence was not found/:/0\.7\.6/);assert.match(all,/Ledger notice/);if(mode==="lead-verified")assert.match(all,/Readback returned the expected value/);
      if(partial)return {type:"tool_use",name:"StructuredOutput",id:"toolu_saved_partial_wait",input:{decision:{kind:"wait",reason:candidate},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",assignee:"Fixture publisher",condition:"Signed acceptance evidence becomes available",nextStep:"Check the signed acceptance evidence",checkAt:"2090-01-01T00:00:00.000Z"}}}};
      if(mode==="negative-finding"){
        if(!all.includes("toolu_old_review_request")){const prefix=sys.match(/cc-member-[a-f0-9-]+-/)![0];return {type:"tool_use",name:"SendMessage",id:"toolu_old_review_request",input:{to:prefix+"goal-review",message:"Review the saved candidate: "+candidate,summary:"Check the historical result"}};}
        if(!all.includes(finding))return {type:"text",text:"Continue checking the saved evidence."};
        if(!all.includes("toolu_old_read"))return {type:"tool_use",name:"Read",id:"toolu_old_read",input:{file_path:join(f.workspace,"retained-version.txt")}};
        assert.match(all,/Verified version is 0\.7\.7/);readEvidence=true;
      }
      if(!all.includes("toolu_old_deliver"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_old_deliver",input:{packet:JSON.stringify({text:result,route:"legacy-room",final:true,disposition:{action:"reply"}})}};
      assert.match(last,/legacy-confirmed/);received=true;return {type:"tool_use",name:"StructuredOutput",id:"toolu_old_complete",input:{decision:{kind:"complete",reason:result}}};
    }
    if(sys.includes("You are Goal Review")||sys.includes("You are the independent Thread reviewer"))assert.fail("No program-created review before the original Lead can decide");
    const pub=preparedRouterSend(request,"toolu_legacy_assign");if(pub)return pub;
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_old_ignore",input:{action:"ignore"}};
  });
  await writeFile(join(f.workspace,"retained-version.txt"),corrected);
  let sid:string|undefined;for await(const e of startSession({...f,role:"lead",input:"Seed the original Lead.",maxTurns:3}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const sent:string[]=[];
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push(i.text);assert.equal(i.conversationId,"legacy-room");assert.equal(i.replyTo,"original");return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"legacy-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
  const source={channel:"fixture",conversationId:"legacy-room",messageId:"original"},old=new Date(Date.now()-120000).toISOString(),later=new Date(Date.now()+120000).toISOString(),workId=empty?"3261c4ef-2b4f-4a31-956f-32ebc6fec391":"old-saved-result";
  try{
    store.receive({...source,senderId:"owner",kind:"message",revision:"1",occurredAt:Date.parse(old),text:partial?"Continue the internal comparison; do not send it.":"Install the fixture and report its version."},Date.parse(old),true);
    const task=ledger.createTask({id:"legacy-saved-task",title:"Verify the saved fixture result",source,at:old});ledger.record(task.id,{kind:"start",at:old});ledger.record(task.id,{kind:"link-session",role:"lead",sessionId:sid,at:old});
    ledger.record(task.id,{id:"original-requirement",kind:"add-source",source,requirement:true,...(!partial&&{resultDelivery:{kind:"text",source,revision:"1"}}),at:old});
    if(mode==="empty-result"){let reviewSession:string|undefined;for await(const e of startSession({...f,role:"review",input:"Seed historical Review.",maxTurns:3}))if(e.type==="result"&&e.subtype==="success")reviewSession=e.session_id;assert.ok(reviewSession);ledger.record(task.id,{kind:"link-session",role:"review",sessionId:reviewSession,at:old});const packet="review-request:"+workId+"\n"+JSON.stringify({candidate,evidence:"Recorded version output"}),to="cc-review-"+workId.replaceAll("-","");const leadFile=await nativeTranscriptPath(f.dataDir,sid),reviewFile=await nativeTranscriptPath(f.dataDir,reviewSession);assert.ok(leadFile&&reviewFile);await appendFile(leadFile,JSON.stringify({sessionId:sid,type:"assistant",timestamp:old,message:{content:[{type:"tool_use",name:"SendMessage",input:{to,message:packet}}]}})+"\n");await appendFile(reviewFile,JSON.stringify({sessionId:reviewSession,type:"user",timestamp:old,origin:{kind:"peer",members:[{name:"cc-lead-fixture",body:packet},{name:"cc-lead-fixture",body:packet.replace(candidate,"Wrong unmatched draft")}]},message:{role:"user",content:"Saved original draft and unmatched draft in one native delivery"}})+"\n");}
    ledger.record(task.id,{kind:"work-complete",id:workId,sessionId:sid,result:empty?"":candidate,reviewOwner:"lead",...(mode==="lead-verified"&&{leadVerification:"Readback returned the expected value."}),at:old});
    if(mode==="reviewed-result"||partial)ledger.record(task.id,{kind:"review",sessionId:"historical-review",workEventId:workId,accepted:true,finalApproved:!partial,reason:partial?"Verified partial evidence; no publication.":"Previously verified result",at:old});
    assert.equal(app.auditUntrackedTasks(later),1);assert.ok(await app.patrol(later));await app.waitForWork();
    const done=ledger.task(task.id)!;if(partial){assert.ok(continued);assert.equal(done.sessions.lead,sid);assert.equal(ledger.tasks().length,1);assert.equal(done.phase,"running");assert.equal(done.followUp?.plan.nextStep,"Check the signed acceptance evidence");assert.equal(done.interruption,undefined);assert.deepEqual(sent,[]);assert.equal(ledger.events(task.id).filter(e=>e.kind==="work-complete"&&e.id===workId).length,1);assert.equal(await app.patrol(new Date(Date.now()+600000).toISOString()),undefined);return;}assert.ok(continued&&received,JSON.stringify({done,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(done.sessions.lead,sid);assert.equal(ledger.tasks().length,1);assert.equal(done.phase,"delivered");assert.equal(done.work?.result,result);assert.equal(done.settlement?.decision?.kind,"complete");assert.deepEqual(sent,[result]);assert.equal(ledger.events(task.id).filter(e=>e.kind==="restore-review-candidate").length,mode==="empty-result"?1:0);assert.equal(ledger.events(task.id).filter(e=>e.kind==="work-complete"&&e.id===workId).length,1,"retain the original historical work event");assert.equal(done.interruption,undefined);if(mode==="negative-finding")assert.ok(reviewed&&readEvidence);assert.equal(await app.patrol(new Date(Date.now()+600000).toISOString()),undefined);
  }finally{await app.close();store.close();ledger.close();}
});

for(const mode of ["deadline","deadline-close","assist","plan"] as const)test("original Lead continues a due task: "+mode,{timeout:90000},async t=>{
  const owner={channel:"fixture",conversationId:"owner-room",messageId:"request"};const old="2020-01-01T00:00:00.000Z",deadline="2020-01-01T00:05:00.000Z",report="The fixture response window ended without a reply.",result="Verified helper timestamp: 37.",ask="Alice, please confirm the missing timestamp.";
  let historyRead=0,reminder=false,continued=false,actualPlan=false;const sent:{room:string;text:string;id:string;replyTo?:string}[]=[];
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1)),schema=request.tools?.find((tool:any)=>tool.name==="StructuredOutput")?.input_schema,action=schema?.properties?.action?.enum;
    if(last.includes("Seed the due Lead."))return {type:"text",text:"Original task saved; requested helper information."};
    if(action?.includes("control")&&action?.includes("work")&&last.includes("Recorded request and deadline:")){
      reminder=true;
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_lookup",input:{action:"control",instruction:"Read the recorded external conversation"}};
    }
    if(action?.includes("work")&&last.includes("Recorded request and deadline:")){
      assert.ok(!action.includes("control"),"one actual lookup provides the answer");
      if(mode==="deadline")assert.match(last,/verified helper answer 37/);
      else assert.match(last,/Checked the recorded assistance conversation/);
      assert.doesNotMatch(last,/wrong sender 999/);
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_continue",input:{action:"work",instruction:"Continue from the recorded external evidence"}};
    }
    if(request.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
      if(mode==="plan"){
        if(!all.includes("Ledger notice")){actualPlan=true;return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_plan",input:{decision:{kind:"wait",reason:"A scheduled publication has not occurred"},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",condition:"Next signed publication",assignee:"Fixture publisher",nextStep:"Read the signed publication",checkAt:new Date(Date.now()+3600000).toISOString()}}}};}
        reminder=true;continued=true;return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_plan_end",input:{decision:{kind:"close",reason:"The scheduled publication was checked; no more work remains."}}};
      }
      continued=true;reminder=all.includes("Recorded request and deadline:");
      assert.match(all,/Checked the recorded assistance conversation/);
      if(mode==="deadline")assert.match(all,/verified helper answer 37/);
      const packet=mode==="assist"?{text:ask,route:"assist",final:false,disposition:{action:"assist",assistance:{recipientName:"Alice",text:ask,nextStep:"Verify timestamp",checkAt:"2090-01-01T00:00:00Z"}}}:{text:mode==="deadline"?result:report,route:owner.conversationId,final:mode==="deadline",disposition:{action:"reply"}};
      if(!all.includes("toolu_due_send"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_due_send",input:{packet:JSON.stringify(packet)}};
      assert.match(last,/due-confirmed/);if(mode==="assist"){
        const collect=(x:any):string[]=>typeof x==="string"?[x]:Array.isArray(x)?x.flatMap(collect):x&&typeof x==="object"?Object.values(x).flatMap(collect):[];const raw=collect(request.messages.at(-1)).find(x=>x.startsWith('{"state":'));assert.ok(raw);const receipt=JSON.parse(raw);return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_wait_next",input:{decision:{kind:"blocked",reason:"Waiting for Alice"},update:{action:"follow_up",plan:{kind:"person",assignee:"alice",receiptId:receipt.receiptId,nextStep:"Verify timestamp",checkAt:"2090-01-01T00:00:00Z"}}}};
      }
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_finish",input:{decision:{kind:mode==="deadline"?"complete":"close",reason:mode==="deadline"?result:report}}};
    }
    const pub=preparedRouterSend(request,"toolu_due_assign");if(pub)return pub;
    if(mode==="plan"&&!last.includes("toolu_due_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_start",input:{action:"lead",title:"Wait for signed publication",instruction:"Check the scheduled provision"}};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_ignore",input:{action:"ignore"}};
  });
  let sid:string|undefined;if(mode!=="plan"){for await(const e of startSession({...f,role:"lead",input:"Seed the due Lead.",maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);}
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async resolveDirectAssistanceRecipient(name){if(name==="Alice")return {channel:"fixture",conversationId:"alice-room",recipientId:"alice"};},async history(room,from,to){historyRead++;assert.equal(room,"helper-room");assert.equal(from,Date.parse(old));assert.equal(to,Date.parse(deadline)+1);const msg=(id:string,senderId:string,text:string)=>({channel:"fixture",conversationId:room,messageId:id,senderId,text,kind:"message" as const,revision:"1",occurredAt:Date.parse(old)+1000});return [msg("wrong","other","wrong sender 999"),...(mode==="deadline"?[msg("answer","helper","verified helper answer 37")]:[])];},async send(i){sent.push({room:i.conversationId,text:i.text,id:i.id,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"due-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
  try{
    await app.startRouter();
    if(mode==="plan"){
      channels.receive({...owner,senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:"Wait for the signed publication"});await app.poll();await app.waitForWork();const task=ledger.tasks()[0]!;assert.ok(actualPlan);assert.equal(task.followUp?.plan.kind,"time");assert.equal(task.followUp?.plan.assignee,"Fixture publisher");sid=task.sessions.lead;assert.ok(sid);assert.deepEqual(sent,[]);await app.patrol(task.followUp!.plan.checkAt);await app.waitForWork();assert.ok(reminder&&continued);assert.equal(ledger.task(task.id)?.sessions.lead,sid);assert.equal(ledger.task(task.id)?.phase,"closed");assert.equal(ledger.task(task.id)?.followUp,undefined);return;
    }
    const task=ledger.createTask({id:"original-due",title:"Verify signed timestamp",source:owner,at:old});ledger.record(task.id,{kind:"start",at:old});ledger.record(task.id,{kind:"link-session",role:"lead",sessionId:sid!,at:old});store.receive({...owner,senderId:"owner",kind:"message",revision:"1",occurredAt:Date.parse(old),text:"Verify signed timestamp"},Date.parse(old),true);
    ledger.recordReceipt({id:"previous-help",taskId:task.id,source:owner,outcome:"sent",purpose:"assistance",messageId:"help-sent",recipientId:"helper",at:old,assistance:{channel:"fixture",conversationId:"helper-room",nextStep:"Verify timestamp",checkAt:deadline,requestedAt:old,recipientName:"Helper",requestText:"Verify timestamp"}});
    assert.equal(ledger.task(task.id)?.followUp?.plan.kind,"person");await app.patrol(deadline);await app.waitForWork();const next=ledger.task(task.id)!;
    assert.ok(reminder&&continued,JSON.stringify({next,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(historyRead,1);assert.equal(next.sessions.lead,sid);assert.equal(ledger.tasks().length,1);
    if(mode==="assist"){assert.deepEqual(sent.map(x=>[x.room,x.text]),[["alice-room",ask]]);assert.equal(next.followUp?.plan.receiptId,sent[0]!.id);assert.equal(next.phase,"running");}
    else{assert.deepEqual(sent.map(x=>[x.room,x.text,x.replyTo]),[[owner.conversationId,mode==="deadline"?result:report,"request"]]);assert.equal(next.phase,mode==="deadline"?"delivered":"closed");assert.equal(next.followUp,undefined);assert.equal(next.interruption,undefined);}
  }finally{await app.close();store.close();ledger.close();}
});
import {openKnowledge} from "../src/knowledge/index.ts";
import {mkdir} from "node:fs/promises";

for(const mode of ["structured","stop","durable","recovery"] as const)test("missed native handoff preserves the exact assignment and resumes original task: "+mode,{timeout:90000},async t=>{
  const source={channel:"fixture",conversationId:"image-room",messageId:"original"},question="Verify the signed status from the attached fixture.",final="Status is green from the signed fixture.",learned="Earlier measured value: signed fixture uses green status.";
  const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPuoAAAAASUVORK5CYII=","base64");
  let publicationAttempts=0,missed=false,imageReads=0,leadImage=false,leadMemory=false,routerMemory=false,actualReceived=false;let memoryPath="";
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1)),sys=JSON.stringify(request.system);
    const pub=preparedRouterSend(request,"toolu_missed_assign_"+(publicationAttempts+1));
    if(pub){publicationAttempts++;
      const packet=JSON.parse(pub.input.message.slice(pub.input.message.indexOf("\n")+1));assert.ok(packet.question?.includes(question)||packet.instruction?.includes(question));
      if(mode!=="recovery"&&publicationAttempts===1){missed=true;return mode==="stop"?{type:"text",text:"I stopped before publishing."}:{type:"tool_use",name:"StructuredOutput",id:"toolu_no_publish",input:{action:"ignore"}};}
      assert.ok(packet.attachmentInputs?.some((x:string)=>x.endsWith(".png")),"prepared assignment retains attachment");
      delete packet.attachmentInputs;packet.question="An incorrect paraphrase";return {...pub,input:{...pub.input,message:pub.input.message.split("\n",1)[0]+"\n"+JSON.stringify(packet)}};
    }
    if(request.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
      if(!all.includes("toolu_recovered_image")){
        const texts=request.messages.flatMap(({content}:any)=>typeof content==="string"?[content]:content.map((block:any)=>block.text??""));const packetText=texts.map((x:string)=>/(?:^|\n)router-(?:inquiry|scheduled):[^\n]+\n(\{[^\n]*\})/m.exec(x)?.[1]).find(Boolean);assert.ok(packetText,"native source packet received");const packet=JSON.parse(packetText);assert.match(packet.question??packet.instruction,/Verify the signed status/);assert.doesNotMatch(packet.question??"",/incorrect paraphrase/);const path=packet.attachmentInputs?.find((x:string)=>x.endsWith(".png"))?.replace(/^Local attachment: /,"");assert.ok(path);return {type:"tool_use",name:"Read",id:"toolu_recovered_image",input:{file_path:path}};
      }
      assert.match(all,/"type":"image"/);leadImage=true;
      if(!all.includes("toolu_recovered_memory")){assert.ok(all.includes("signed-status.md"));assert.ok(!last.includes(learned));return {type:"tool_use",id:"toolu_recovered_memory",name:"Read",input:{file_path:memoryPath}};}
      assert.match(all,/Earlier measured value: signed fixture uses green status/);leadMemory=true;
      if(!all.includes("toolu_recovered_send"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_recovered_send",input:{packet:JSON.stringify({text:final,route:source.conversationId,final:true,disposition:{action:"reply"}})}};
      assert.match(last,/recovered-confirmed/);actualReceived=true;return {type:"tool_use",name:"StructuredOutput",id:"toolu_recovered_finish",input:{decision:{kind:"complete",reason:final}}};
    }
    if(last.includes("toolu_missed_assign_")||last.includes("toolu_no_publish")||last.includes("structured-output-enforce"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_recover_idle",input:{action:"ignore"}};
    if(sys.includes("You are Router")&&last.includes(question)){routerMemory=all.includes("signed-status.md");assert.ok(!last.includes(learned));return {type:"tool_use",name:"StructuredOutput",id:"toolu_recover_route",input:{action:"lead",title:"Verify signed status",instruction:question}};}
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_recover_control",input:{action:"ignore"}};
  });
  const knowledge=await openKnowledge(f.dataDir);memoryPath=join(knowledge.memoryEntriesDir,"signed-status.md");await knowledge.stageRouterMemory([{entry:"signed-status.md",text:"> Signed status fixture used to verify signed service result.\n\nSummary: "+learned}]);
  const category=join(knowledge.memoryDir,"categories","lotus","entries");await mkdir(category,{recursive:true});await writeFile(join(category,"rule.md"),"> unrelated fixture\n\nSummary: unrelated");await writeFile(join(knowledge.memoryEntriesDir,"lotus.md"),"# Unrelated category\n- [LOTUS_SECONDARY_ONLY](<../categories/lotus/entries/rule.md>)\n");await knowledge.refreshIndexes();
  const lp=join(f.dataDir,"tasks.sqlite"),sp=join(f.dataDir,"channels.sqlite");let ledger=new TaskLedger(lp),store=new ChannelStore(sp);const sends:string[]=[];
  const adapter={id:"fixture",async receiveResource(ref:any){assert.equal(ref.messageId,"original");imageReads++;return png;},async send(i:any){sends.push(i.text);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent" as const,messageId:"recovered-confirmed"};}};
  const start=()=>{const channels=new ChannelGateway({store,adapters:[adapter]});return {channels,app:new CCApplication({...f,channels,ledger,findMemoryHints:knowledge.findMemoryHints,readMemoryIndex:knowledge.readMemoryIndex})};};let {channels,app}=start();
  const inbound={...source,senderId:"owner",kind:"message" as const,revision:"1",occurredAt:Date.now(),text:question,attachments:[{id:"signed-image",name:"signed.png",mediaType:"image/png",kind:"image" as const}]};
  try{
    await app.startRouter();
    if(mode==="recovery"){
      store.receive(inbound,Date.now(),true);const task=ledger.createTask({id:"legacy-missed",title:"Verify signed status",source});ledger.record(task.id,{kind:"start"});ledger.record(task.id,{kind:"interrupted",reason:"disconnected",detail:"peer-not-received"});
    }else{
      channels.receive(inbound);await app.poll();await app.waitForWork();const task=ledger.tasks()[0]!;
      assert.ok(missed);assert.equal(publicationAttempts,1);assert.equal(task.interruption?.reason,"handoff-not-sent",JSON.stringify({task,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(task.interruption?.unsentAssignment?.source.messageId,source.messageId);assert.equal(sends.filter(s=>s===final).length,0);assert.equal(store.pendingCount(),0,"once admitted, original message must not be routed twice");assert.ok(routerMemory);assert.equal(ledger.tasks().length,1);
      if(mode==="durable"){await app.close();store.close();ledger.close();ledger=new TaskLedger(lp);store=new ChannelStore(sp);({channels,app}=start());await app.startRouter();assert.equal(store.pendingCount(),0);assert.equal(ledger.tasks()[0]!.id,task.id);}
    }
    const id=ledger.tasks()[0]!.id;assert.ok(await app.patrol());await app.waitForWork();const done=ledger.task(id)!;
    assert.ok(actualReceived&&leadImage&&leadMemory,JSON.stringify({done,publicationAttempts,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(ledger.tasks().length,1);assert.equal(done.phase,"delivered");assert.equal(done.interruption,undefined);assert.equal(sends.filter(s=>s===final).length,1);assert.ok(imageReads>=1&&imageReads<=2);assert.equal(store.pendingCount(),0);assert.equal(done.settlement?.decision?.kind,"complete");
  }finally{await app.close();store.close();ledger.close();}
});

test("Lead receives changed requirements while a native Goal Review is in progress",{timeout:90000},async t=>{
  const prior="Check the original expected version 0.7.6",supplement="The expected version changed to 0.7.7; use the updated requirement.",finding="The old draft has insufficient evidence.",final="Verified updated requirement: version 0.7.7.";
  const ready=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();t.signal.addEventListener("abort",()=>{release.resolve();ready.resolve();},{once:true});let taskId="",reviewed=false,updated=false,observed=false;
  const f=await fixture(t,(request,i)=>{
    const all=JSON.stringify(request.messages),last=JSON.stringify(request.messages.at(-1)),sys=JSON.stringify(request.system);
    if(sys.includes("independent team member")){
      if(all.includes("toolu_changed_finding"))return {type:"text",text:"Finding returned"};assert.match(all,/0\.7\.6/);reviewed=true;ready.resolve();const to=sys.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);
      return {type:"tool_use",name:"SendMessage",id:"toolu_changed_finding",input:{to,message:finding,summary:"Return independent evidence gap"},wait:release.promise};
    }
    if(request.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
      if(!all.includes("toolu_changed_review")){const prefix=sys.match(/cc-member-[a-f0-9-]+-/)![0];return {type:"tool_use",name:"SendMessage",id:"toolu_changed_review",input:{to:prefix+"goal-review",message:"Check the old 0.7.6 draft against its evidence",summary:"Check goal evidence"}};}
      if(!all.includes(finding)||!all.includes(supplement))return {type:"text",text:"Continue evidence work in this turn."};
      updated=true;
      if(!all.includes("toolu_changed_read"))return {type:"tool_use",id:"toolu_changed_read",name:"Read",input:{file_path:join(f.workspace,"updated-version.txt")}};
      assert.match(all,/Verified updated requirement: version 0\.7\.7/);
      if(!all.includes("toolu_changed_final"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_changed_final",input:{packet:JSON.stringify({text:final,route:"changed-room",final:true,disposition:{action:"reply"},replyTo:"update"})}};
      assert.match(last,/changed-confirmed/);observed=true;return {type:"tool_use",name:"StructuredOutput",id:"toolu_changed_complete",input:{decision:{kind:"complete",reason:final}}};
    }
    const pub=preparedRouterSend(request,"toolu_changed_assign_"+i);if(pub)return pub;
    if(last.includes("toolu_changed_assign_")||last.includes("toolu_changed_inline_"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_changed_idle_"+i,input:{action:"ignore"}};
    if(last.includes(supplement)){
      const raw=request.messages.slice().reverse().map((m:any)=>typeof m.content==="string"?m.content:Array.isArray(m.content)?m.content.map((b:any)=>b.text??"").join("\n"):"").find((x:string)=>x.includes("Available native routes:"))??"";
      const route=JSON.parse(raw.match(/Available native routes: (\[[^\n<]+\])/u)![1]!).find((r:any)=>r.taskId===taskId);assert.ok(route);return {type:"tool_use",id:"toolu_changed_inline_"+i,name:"SendMessage",input:{to:route.to,message:route.firstLine+"\n"+JSON.stringify({action:"work",taskId,instruction:supplement}),summary:"Continue the existing Lead under the changed goal"}};
    }
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_changed_begin",input:{action:"lead",title:"Verify expected version",instruction:prior}};
  });
  await writeFile(join(f.workspace,"updated-version.txt"),final);
  const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));const sent:{text:string;replyTo?:string}[]=[];const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({text:i.text,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"changed-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
  const receive=(messageId:string,text:string)=>channels.receive({channel:"fixture",conversationId:"changed-room",messageId,senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text});
  try{await app.startRouter();receive("original",prior);await app.poll();const done=app.waitForWork();await Promise.race([ready.promise,done.then(()=>assert.fail("Goal Review not reached"))]);const task=ledger.tasks()[0]!;taskId=task.id;assert.ok(task.sessions.lead);assert.equal(task.phase,"running");assert.deepEqual(sent,[]);receive("update",supplement);await app.poll();release.resolve();await done;await app.waitForWork();const latest=ledger.task(taskId)!;assert.ok(reviewed&&updated&&observed,JSON.stringify({latest,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(latest.sessions.lead,task.sessions.lead);assert.equal(ledger.tasks().length,1);assert.equal(latest.phase,"delivered");assert.equal(latest.settlement?.decision?.kind,"complete");assert.equal(latest.work?.result,final);assert.equal(ledger.events(taskId).filter(e=>e.kind==="start").length,1);assert.deepEqual(sent,[{text:final,replyTo:"update"}]);assert.equal(latest.interruption,undefined);}
  finally{release.resolve();await app.close();store.close();ledger.close();}
});
