import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";

import { dirname, join } from "node:path";
import test from "node:test";
import { startSession } from "../src/runtime.ts";


import { fixture, preparedRouterSend, pendingReviewOutput } from "./sdk-fixture.ts";

for (const scenario of ["local-only-report","artifact","native-artifact","mismatch","deadline","deadline-close","assist","help","help-contact-resolution","help-explicit-disposition","help-after-work-preparation","help-explicit-origin",
  "feishu-private-p2p", "feishu-private-group", "feishu-ref-group", "feishu-ref-p2p", "feishu-private-unknown", "feishu-public-group",
  "feishu-fallback-p2p", "feishu-fallback-group", "feishu-fallback-unknown", "help-explicit-private-address","help-report","help-final","help-platform-final","report-help","help-report-same","help-report-rejected","help-report-repeat","help-report-pending","help-report-failed","help-pending","help-fallback","help-cross-channel","help-explicit-private","help-explicit-channel","help-provider-failed","help-unresolved","closing","quiet-close-final","quiet-close-lead-draft","quiet-close-operation","quiet-close-artifact","quiet-close-unknown","quiet-close-failed","quiet-close-pending","self-check","structured","stop","durable","revision","plan","changed","blocked","blocked-new-requirement","blocked-cross-route","blocked-denied-route","edited","recovery"] as const) {
  const feishu = scenario.startsWith("feishu-");
  const fallback = scenario.startsWith("feishu-fallback-");
  const roomType = scenario.endsWith("-p2p") ? "chat" : scenario.endsWith("-group") ? "chat-room" : undefined;
  const privateOnly = feishu && scenario !== "feishu-public-group";
  const groupFallback=scenario==="help-fallback" || fallback, deadlineClose=scenario==="deadline-close";
  const explicitPrivate=scenario==="help-explicit-private", explicitChannel=scenario==="help-explicit-channel";
  const providerFailed=scenario==="help-provider-failed";
  const crossChannel=scenario==="help-cross-channel" || explicitPrivate || explicitChannel || providerFailed, unresolved=scenario==="help-unresolved" || privateOnly && roomType !== "chat";
  const platformFinal=scenario==="help-platform-final", finalAfterHelp=platformFinal || scenario==="help-final";
  const paired=finalAfterHelp || scenario.startsWith("help-report") || scenario==="report-help";
  const explicitOrigin=scenario==="help-explicit-origin" || feishu && !fallback;
  const explicitPrivateAddress=scenario==="help-explicit-private-address";
  const delayedReview=scenario==="help-after-work-preparation";
  const explicitDisposition=scenario==="help-explicit-disposition" || delayedReview || explicitOrigin || explicitPrivateAddress;
  const contactLookup=scenario==="help-contact-resolution";
  const help=explicitDisposition||paired||scenario==="help" || contactLookup || scenario==="help-pending" || groupFallback || crossChannel || unresolved;
  const deniedReport=scenario==="blocked-denied-route", crossReport=scenario==="blocked-cross-route" || deniedReport;
  const blockedReport=scenario==="blocked" || scenario==="blocked-new-requirement" || crossReport, reportRoute=crossReport?"selected-room":"room";
  const changedAfterReview=scenario==="changed", blocked=help||scenario==="plan"||blockedReport||scenario==="edited", recovery=scenario==="recovery";
  const miss=scenario==="structured"||scenario==="stop"||scenario==="durable"?scenario:undefined;
  const localOnly=scenario==="local-only-report" || platformFinal;
  const quietFinal=scenario.startsWith("quiet-close-");
  const explicitFinalResult=scenario==="artifact"||scenario==="mismatch"||scenario==="deadline"||scenario==="self-check"||scenario==="recovery";
  const operation=scenario==="quiet-close-operation", nativeArtifact=scenario==="quiet-close-artifact"||scenario==="native-artifact";
  const leadSelfCheck=scenario==="self-check", closingNote=scenario==="closing"||localOnly&&!platformFinal||quietFinal||nativeArtifact, editedBlocker=scenario==="edited";
  test("Lead chooses review in the original turn: role contract "+scenario, {timeout:75000}, async t => {
  const file=scenario==="artifact"||scenario==="mismatch"||nativeArtifact ? {name:scenario!=="mismatch"?"artifacts/status.txt":"status.txt",kind:"file"} : undefined;
  let consulted=false, sawRequirements=false, sawContext=false, sentFile=false, planWake=false, sawLedgerOnly=false;
  let actions:string[]=[];
  const candidate=help?"Could you send the timestamp on the signed status?":blocked?"The current status could not be verified from the available signed fixture.":miss==="structured"
    ? "记下了。以后查发布记录就看发布页。" : "Status is green from the signed fixture.";
  const feishuTarget = fallback ? {channelId:"feishu"} : {recipientRef:scenario.startsWith("feishu-ref-")
    ? {channel:"feishu",conversationId:"room",messageId:"owned"} : "owner"};
  const assistance={action:"assist",assistance:{...(feishu ? {privateOnly, ...feishuTarget} : explicitOrigin?{}:groupFallback?{channelId:"helper"}:{recipientName:"Alice",...((crossChannel && !explicitChannel) || unresolved ? {privateOnly:true} : {}),...(explicitPrivate || explicitChannel ? {channelId:"helper"} : {})}),text:candidate,nextStep:"Verify the timestamp",checkAt:"2090-01-01T00:00:00Z"}};
  const update=finalAfterHelp?"The missing timestamp arrived. The signed status is green.":scenario==="help-report-same"?candidate:"Verification is waiting on the signed timestamp. I will check again once it arrives.";
  let externalReceiptPath="";
  const externalReceipt="External platform record 12388 is visible on the original request.";
  const reviewedMessages:string[]=[];
  let helpFlow:{deliver:{to:string;firstLine:string}}|undefined;
  const helpSends:string[]=[], ordinaryHelpSends:string[]=[], blockageReports:string[]=[];
  const routerSentHelp=Promise.withResolvers<void>();
  t.after(()=>routerSentHelp.resolve());
  const finalReply=scenario==="quiet-close-lead-draft"?"The Lead selected this final status.":editedBlocker?"The signed fixture does not confirm the current status.":candidate;
  const recall = !!miss;
  const hasImage = miss==="structured" || miss==="durable" || recovery;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPuoAAAAASUVORK5CYII=", "base64");
  let leadSawImage = false, imageDownloads = 0;
  const needsClarification=miss==="structured";
  let nativeLeadAddress = "", clarificationReference = "", routerSupplements = 0, leadSawSupplement = false, publicationAttempts = 0;
  let missed = 0;
  const learned = "Earlier measured value: signed fixture uses the green status.";
  let memoryPath = "", routerSawHint = false, leadReadMemory = false, workSawMemoryIndex = false, missedFirstSend = false;
  const supplement="Continue the signed status task: record the updated signed observation.";
  const resumedCandidate="Updated signed result is amber.";
  let resumedTask:string|undefined, resumedFlow:{review:{to:string;firstLine:string;waitFor:string};deliver:{to:string;firstLine:string}}|undefined;
  let originalReviewer:string|undefined;
  let requested=false,reviewed=false,verdictReceived=false,normalHandoff=false;
  const f=await fixture(t,request=>{
    const latest=JSON.stringify(request.messages.at(-1));
    if ((contactLookup || scenario==="assist") && latest.includes("selectedPerson") && latest.includes("Alice")) {
      assert.match(JSON.stringify(request.system),/CC_DINGTALK_BINARY/);
      assert.match(JSON.stringify(request.system),/conversation-info --open-dingtalk-id/);
      assert.doesNotMatch(latest,/selectedChannel[^,}]*assist/);
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_contact_resolution",input:{status:"resolved",channel:scenario==="assist"?"fixture":"helper",conversationId:scenario==="assist"?"room":"helper-room",recipientId:"alice"}};
    }
    if ((contactLookup || scenario==="assist") && latest.includes("toolu_contact_resolution")) return {type:"text",text:"Resolved."};
    if (request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus)) {
      if(deadlineClose) reviewed=true;
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_ending_review",input:{accepted:true,goalStatus:deadlineClose?"partial":"complete",finalApproved:true,reason:"The recorded fixture warrants ending; no further action remains."}};
    }
    if(deadlineClose){
      const report="The fixture response window ended without a reply.";
      if(JSON.stringify(request.system).includes("You are Router")) return {type:"text",text:"Noted."};
      if(latest.includes("Structured output provided successfully")) return {type:"text",text:"Recorded."};
      actions=request.tools.find(tool=>tool.name==="StructuredOutput")?.input_schema.properties.action.enum ?? [];
      return {type:"tool_use",id:"toolu_due_closed",name:"StructuredOutput",input:{action:"close",outline:{conclusion:report},text:report,blockedSummary:{blocker:report,ask:""},instruction:"No further evidence is expected."}};
    }
    if((scenario==="deadline"||scenario==="assist") && request.tools.some(tool=>tool.name==="StructuredOutput") &&
        latest.includes("<event>ledger-notice</event>") && latest.includes("Recorded request and deadline:")){

      if(!actions.length)actions=request.tools.find(t=>t.name==="StructuredOutput")?.input_schema.properties.action.enum ?? [];
      const checked=JSON.stringify(request.messages).includes("verified helper answer");
      if(scenario==="assist")return {type:"tool_use",id:"toolu_request_new_helper",name:"StructuredOutput",
        input:{action:"assist",outline:{conclusion:"Check the fixture timestamp."},assistance:{recipientName:"Alice",outline:{conclusion:"Check the fixture timestamp."},text:"Check the fixture timestamp.",checkAt:"2090-01-01T00:00:00Z",nextStep:"Verify timestamp"}}};
      const action=checked?"work":"control";
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_due_"+action+request.messages.length,input:actions.includes(action)
        ? {action,instruction:checked?"Verify the signed status.":"Inspect the recorded assistance conversation."}
        : {action:"close",instruction:"No supported continuation."}};
    }
    const publication=preparedRouterSend(request, "toolu_owned_assign");
    if (publication) publicationAttempts++;
    if (publication && miss==="durable") {
      return {type:"tool_use",id:"toolu_missed_send_"+(++missed),name:"StructuredOutput",input:{action:"ignore"}};
    }
    if (publication && recall && !missedFirstSend && miss!=="durable") {
      missedFirstSend = true;
      if (miss==="stop") return {type:"text",text:"Done."};
      return {type:"tool_use",id:"toolu_missed_send",name:"StructuredOutput",input:{action:"ignore"}};
    }
    if(publication) {
      nativeLeadAddress = publication.input.to;
      if(help) {
        const packet=JSON.parse(publication.input.message.split("\n").slice(1).join("\n"));
        assert.equal(packet.question,"Verify the signed status.");
        assert.equal(packet.instruction,undefined);
        assert.equal(packet.workReply?.use,undefined);
        assert.equal(packet.clarification?.use,undefined);
        helpFlow=packet.workReply;
      }
      if(closingNote) {
        const packet=JSON.parse(publication.input.message.split("\n").slice(1).join("\n"));
        assert.ok(packet.workReply?.review?.to && packet.workReply?.deliver?.firstLine,"the native Router assignment itself carries the current review and delivery contract");
        if(resumedTask){
          resumedFlow=packet.workReply;
          assert.notEqual(resumedFlow!.review.to,originalReviewer,"the old reviewer address is not reused for a new round");
        } else originalReviewer=packet.workReply.review.to;
      }
      if (!hasImage) return publication;
      const split = publication.input.message.indexOf("\n");
      const original = JSON.parse(publication.input.message.slice(split+1));
      assert.ok(original.attachmentInputs?.some((x: string) => x.endsWith(".png")));
      // A native caller can leave out attachments and paraphrase the request.
      // Both regular delivery and patrol recovery must send the original packet.
      delete original.attachmentInputs;
      assert.equal(original.instruction,undefined,"no execution instruction in the prepared peer message");
      original.instruction = "Paraphrased instruction.";
      original.question = "Paraphrased question.";
      return {...publication,input:{...publication.input,message:publication.input.message.slice(0,split+1)+JSON.stringify(original)}};
    }
    const sys=JSON.stringify(request.system),last=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    if (recall && sys.includes("You are Work" ) && all.includes("shared_memory_index")) workSawMemoryIndex = true;
    if(last.includes("<cross-session-message") && last.includes("lead-question:") && last.includes("Which exact fixture approval date?")) {
      assert.ok(needsClarification && nativeLeadAddress && clarificationReference);
      routerSupplements++;
      return {type:"tool_use",id:"toolu_router_clarifies",name:"SendMessage",input:{to:nativeLeadAddress,message:"router-supplement:"+clarificationReference+"\nThe exact approval date is 2026-12-15.",summary:"Answer only the input Lead asked for"}};
    }
    if(last.includes("toolu_router_clarifies")) return {type:"text",text:"I supplied the missing date."};
    // The SDK may attach the native verdict to the same user message as a
    // StructuredOutput receipt. Give the new peer input precedence.
    if(last.includes("Structured output provided successfully") && !last.includes("<cross-session-message") && !last.includes("<turn>"))return {type:"text",text:"Verdict recorded."};
    if(resumedTask && sys.includes("You are the independent Thread reviewer")){
      if(last.includes("toolu_resumed_verdict"))return {type:"text",text:"Verdict sent."};
      const v=resumedFlow!;
      assert.ok(last.includes(v.review.firstLine)&&last.includes(resumedCandidate));
      return {type:"tool_use",id:"toolu_resumed_verdict",name:"SendMessage",input:{to:nativeLeadAddress,
        message:v.review.waitFor+"\n"+JSON.stringify({accepted:true,finalApproved:true,reason:"Current continuation evidence agrees.",requesterReply:resumedCandidate}),summary:"Review this continuation"}};
    }
    if(resumedTask && sys.includes("You are Work")){
      const v=resumedFlow!;
      if(last.includes("toolu_resumed_dispatch"))return {type:"text",text:"已交接。"};
      if(last.includes("Current continuation evidence agrees.") && last.includes(v.review.waitFor)){
        return {type:"tool_use",id:"toolu_resumed_dispatch",name:"SendMessage",input:{to:v.deliver.to,message:v.deliver.firstLine+"\n"+JSON.stringify({text:resumedCandidate,route:"room"}),summary:"Send the approved continuation result"}};
      }
      if(all.includes("toolu_resumed_review"))return pendingReviewOutput("toolu_resumed_wait");
      assert.ok(last.includes(v.review.firstLine)&&last.includes(v.deliver.firstLine),"the resumed Lead receives the new contract with the actual native request: "+last.slice(0,3200)+" expected "+JSON.stringify(v));
      return {type:"tool_use",id:"toolu_resumed_review",name:"SendMessage",input:{to:v.review.to,message:v.review.firstLine+"\n"+JSON.stringify({outline:{conclusion:resumedCandidate},candidate:resumedCandidate,route:"room",evidence:"Latest signed continuation fixture."}),summary:"Review current result"}};
    }
    if(resumedTask && sys.includes("You are Router") && last.includes(supplement))
      return {type:"tool_use",id:"toolu_resumed_plan",name:"StructuredOutput",input:{action:"work",taskId:resumedTask,instruction:"Record the updated signed observation."}};
    function waitForHelper(){
      const receiptId=sys.match(/Current assistance receiptId: ([a-f0-9-]+:assistance)/)?.[1];
      assert.ok(receiptId);
      return {type:"tool_use",id:"toolu_wait_for_help",name:"StructuredOutput",wait:unresolved||explicitPrivateAddress?undefined:routerSentHelp.promise,
        input:{decision:{kind:"blocked",reason:"Missing timestamp"},update:{action:"follow_up",plan:{
          kind:"person",assignee:explicitOrigin?"room":groupFallback?"helper-room":"alice",receiptId,
          checkAt:assistance.assistance.checkAt,nextStep:assistance.assistance.nextStep}}}};
    }
    if(sys.includes("You are the independent Thread reviewer")){
      if(last.includes("toolu_owned_verdict"))return {type:"text",text:"Verdict sent."};
      assert.ok(!request.tools?.some(tool=>tool.name==="StructuredOutput"));
      const reference=all.match(/review-request:([0-9a-f-]+)/)?.[1];
      const lead=sys.match(/SendMessage to (cc-(?:lead|inquiry|scheduled)-[0-9a-f]+)/)?.[1];
      if(scenario==="revision" && last.includes("Unclear status.")) {
        return {type:"tool_use",id:"toolu_owned_verdict_reject",name:"SendMessage",input:{to:lead,message:"review-verdict:"+reference+"\n"+JSON.stringify({accepted:false,finalApproved:false,reason:"Specify the exact status."}),summary:"Reject vague draft"}};
      }
      if (paired) {
        const report=scenario==="help-report-same"?reviewedMessages.length===1:last.includes(update);
        assert.ok(report ? last.includes("room") && last.includes(update) && (update===candidate || !last.includes(candidate)) : last.includes(candidate) && last.includes("Alice"));
        reviewedMessages.push(report?"update":"question");
        const accepted=!report || scenario!=="help-report-rejected";
        const ref=last.match(/review-verdict:[0-9a-f-]+/)![0];
        reviewed=true;
        return {type:"tool_use",id:"toolu_owned_verdict_"+reviewedMessages.length,name:"SendMessage",input:{to:lead,message:ref+"\n"+JSON.stringify({accepted,finalApproved:finalAfterHelp&&report,reason:accepted?"Checked this audience.":"Missing evidence."}),summary:"Check one message"}};
      }
      assert.ok(reference && lead && all.includes(candidate),"Review receives the original Lead's candidate through the SDK");
      if(help) assert.ok(last.includes(feishu?"feishu":explicitOrigin?"room":groupFallback?"helper":"Alice") && last.includes("Verify the timestamp"),"Review sees the recipient, not just the question");
      assert.match(sys,/Independently challenge the exact current candidate against the original request/);
      assert.doesNotMatch(sys,/Rewrite report-like wording directly|set requesterReply/);
      sawRequirements=(sys+all).includes("Verify the signed status.");
      reviewed=true;
      return {type:"tool_use",id:"toolu_owned_verdict",name:"SendMessage",input:{to:lead,message:(scenario==="revision"?last.match(/review-verdict:[0-9a-f-]+/)![0]:"review-verdict:"+reference)+"\n"+JSON.stringify({accepted:true,...(scenario!=="help-pending" && {finalApproved:!blocked}),reason:"Accepted: scope and evidence match.",artifact:scenario==="mismatch"?{name:"unrelated.txt",kind:"file"}:file,...(editedBlocker && {requesterReply:finalReply})}),summary:"Independent verdict"}};
    }
    if(sys.includes("You are Work") || scenario==="deadline" && all.includes("Your Thread Review is available")){
      if(scenario==="help-report") {
        assert.match(sys,/Continue any independently achievable task work while a verdict, delivery check or internal cooperation is pending/);
        assert.match(sys,/Only when the outstanding result is a real dependency and nothing else can advance/);
        assert.match(sys,/cross-session handoff reference is not a channel receipt identifier/);
      }
      if(scenario==="plan"&&planWake){
        const newest=request.messages.slice().reverse().map(m=>typeof m.content==="string"?m.content:m.content.map(b=>b.text??"").join("\n")).find(v=>v.includes("<event>ledger-notice</event>"));
        assert.ok(newest,"scheduled continuation is a new ledger notice");
        assert.match(newest,/<message>Ledger notice<\/message>/);
        sawLedgerOnly=true;
        if(last.includes("Structured output provided successfully"))return {type:"text",text:"Waiting."};
        return {type:"tool_use",id:"toolu_timer_resumed",name:"StructuredOutput",input:{decision:{kind:"wait",reason:"Still waiting on publication"},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",condition:"Next publication",assignee:"Lead",nextStep:"Check again",checkAt:new Date(Date.now()+7200000).toISOString()}}}};
      }
      sawContext=/Conversation facts:.*conversationId.*room.*senderId.*owner/.test(sys+all);
      if (needsClarification && !all.includes("toolu_lead_asks")) {
        const raw=request.messages.at(-1)?.content;
        const texts=typeof raw==="string" ? raw : Array.isArray(raw) ? raw.flatMap(b=>b.type==="text" ? [b.text] : []).join("\n") : "";
        const protocol=/"clarification":\{"to":"([^"]+)","firstLine":"lead-question:([^"]+)"/.exec(texts.replaceAll("\\\"","\""));
        assert.ok(protocol,"the native assignment identifies how to ask its Router");
        clarificationReference=protocol[2]!;
        return {type:"tool_use",id:"toolu_lead_asks",name:"SendMessage",input:{to:protocol[1]!,message:"lead-question:"+clarificationReference+"\nWhich exact fixture approval date? Please return the isolated missing fact with router-supplement:"+clarificationReference,summary:"Ask Router for the missing date"}};
      }
      if (needsClarification && !leadSawSupplement) {
        if (!all.includes("The exact approval date is 2026-12-15.")) return {type:"text",text:"Waiting for the missing input."};
        leadSawSupplement=true;
      }
      if (hasImage && !all.includes("toolu_read_exact_image")) {
        assert.match(all,/<cross-session-message.*attachmentInputs/s,"the live native message carries the input");
        const texts=request.messages.flatMap(({content})=>typeof content==="string"?[content]:content.map(block=>block.text??""));
        const packet=texts.map(text=>/(?:^|\n)router-(?:inquiry|scheduled):[^\n]+\n(\{[^\n]*\})/m.exec(text)?.[1]).find(Boolean);
        assert.ok(packet,"the Lead received the native assignment");
        const inputs:string[]=JSON.parse(packet).attachmentInputs;
        const image=inputs.find(input=>input.endsWith(".png"))?.replace(/^Local attachment: /,"");
        assert.ok(image,"the packet points to the already materialized screenshot");
        return {type:"tool_use",id:"toolu_read_exact_image",name:"Read",input:{file_path:image}};
      }
      if(help && last.includes("<cross-session-message") && !last.includes("review-verdict:")) {
        assert.doesNotMatch(last,/operation-checkpoint|Required operation outcome|assignmentHint|botProfile|taskContext[^\n]*objective/);
      }
      if (hasImage && !leadSawImage) {
        assert.match(all,/"type":"image"/,"SDK Read returned the actual image bytes");
        leadSawImage=true;
      }
      if (recall && !all.includes("toolu_recall_memory")) {
        assert.match(all,/memoryLookupHints/);
        assert.match(all,/sharedMemoryIndex.*Unrelated Lotus category/s);
        assert.ok(!last.includes("LOTUS_SECONDARY_ONLY"), "secondary indexes are not inlined");
        assert.match(all,/signed-status\.md/);
        assert.ok(!last.includes(learned), "the handoff does not inline a memory body");
        return {type:"tool_use",id:"toolu_recall_memory",name:"Read",input:{file_path:memoryPath}};
      }
      if (recall && !leadReadMemory) {
        assert.match(all,/Earlier measured value: signed fixture uses the green status/);
        leadReadMemory = true;
      }
      const route=(sys+all).match(/Your Thread Review is available at (cc-review-[0-9a-f]+)/)?.[1];
      const reference=(sys+all).match(/(review-request:[0-9a-f-]+) on the first line/)?.[1];
      assert.ok(route&&reference,"The original user assignment advertises a peer address, not a second assignment");
      if(changedAfterReview&&last.includes("Independent review accepted the current draft. Router handoff was not attempted."))return {type:"text",text:"A new, unreviewed result."};
      if((closingNote||explicitFinalResult||scenario==="revision")&&(last.includes("Independent review accepted the current draft. Router handoff was not attempted.") ||
          last.includes("Accepted: scope and evidence match."))){
        verdictReceived=true;
        const [,address,ref]=/native SendMessage to (cc-[a-f0-9]{12}) with (lead-dispatch:[a-f0-9-]+)/i.exec(sys) ?? [];
        assert.ok(address&&ref);
        normalHandoff=true;
        return {type:"tool_use",name:"SendMessage",id:"toolu_normal_approved_handoff",input:{to:address,message:ref+"\n"+
          JSON.stringify({text:finalReply,route:"room",disposition:{action:"reply"}}),summary:"Deliver the reviewed result to Router"}};
      }
      if((closingNote||explicitFinalResult||scenario==="revision")&&last.includes("toolu_normal_approved_handoff"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_complete",input:{decision:{kind:localOnly||quietFinal?"quiet_close":"complete",reason:"复核通过。"}}};
      if(scenario==="revision" && !all.includes("toolu_initial_request")) return {type:"tool_use",id:"toolu_initial_request",name:"SendMessage",input:{to:route,message:reference+"\n"+JSON.stringify({outline:{conclusion:"Unclear status."},candidate:"Unclear status.",evidence:"Fixture"}),summary:"First review"}};
      if(scenario==="revision" && all.includes("toolu_initial_request") && !all.includes("Specify the exact status."))return pendingReviewOutput("toolu_initial_wait");
      if (paired) {
        assert.ok(helpFlow?.deliver);
        const second=all.includes("toolu_handoff_1");
        const report=(scenario==="report-help")!==second;
        const n=second?2:1;
        const text=report?update:candidate;
        if(scenario==="help-report-repeat" && last.includes("toolu_handoff_2"))
          return {type:"tool_use",id:"toolu_duplicate_report",name:"SendMessage",input:{to:helpFlow.deliver.to,message:helpFlow.deliver.firstLine+"\n"+JSON.stringify({text:update,route:"room"}),summary:"Duplicate handoff"}};
        if(finalAfterHelp && (last.includes("toolu_handoff_2") || last.includes("toolu_external_receipt"))) {
          if (platformFinal && !last.includes("toolu_external_receipt"))
            return {type:"tool_use",id:"toolu_external_receipt",name:"Read",input:{file_path:externalReceiptPath}};
          if (platformFinal) assert.ok(last.includes(externalReceipt));
          return {type:"tool_use",id:"toolu_quiet_close_after_help",name:"StructuredOutput",input:{
            decision:{kind:"quiet_close",reason:platformFinal?externalReceipt:"Final result handed off; no additional reply."}}};
        }
        if(last.includes("toolu_duplicate_report") || last.includes("toolu_handoff_2") || last.includes("Missing evidence."))return waitForHelper();
        if(last.includes("Checked this audience.")){
          verdictReceived=true;
          return {type:"tool_use",id:"toolu_handoff_"+n,name:"SendMessage",input:{to:helpFlow.deliver.to,message:helpFlow.deliver.firstLine+"\n"+JSON.stringify({text,route:report?"room":"assist"}),summary:"Deliver this approved message"}};
        }
        if(last.includes("toolu_paired_review_"))return pendingReviewOutput("toolu_paired_wait_"+n);
        requested=true;
        return {type:"tool_use",id:"toolu_paired_review_"+n,name:"SendMessage",input:{to:route,message:reference+"\n"+JSON.stringify({outline:{conclusion:text},candidate:text,evidence:"Checked status",...(report?{route:"room"}:{disposition:assistance})}),summary:"Review this message"}};
      }
      if(help && last.includes("toolu_help_handoff")) return waitForHelper();
      if(help && last.includes("Accepted: scope and evidence match.")) {
        verdictReceived=true;
        assert.ok(helpFlow?.deliver);
        return {type:"tool_use",id:"toolu_help_handoff",name:"SendMessage",input:{to:helpFlow.deliver.to,message:helpFlow.deliver.firstLine+"\n"+JSON.stringify({text:candidate,route:explicitOrigin?"room":explicitPrivateAddress?"alice-private":explicitDisposition?"helper-room":"assist",...(explicitDisposition&&{disposition:assistance})}),summary:"Hand off the reviewed question"}};
      }
      if (blockedReport && last.includes("Accepted: scope and evidence match.")) {
        verdictReceived=true;
        if(scenario==="blocked-new-requirement"){
          const task=ledger.tasks()[0]!;
          ledger.record(task.id,{id:"new-requirement-during-work",kind:"add-source",source:{...task.source!,messageId:"new-requirement"},requirement:true});
        }
        const [,to,ref]=/native SendMessage to (cc-[a-f0-9]{12}) with (lead-dispatch:[a-f0-9-]+)/i.exec(sys) ?? [];
        assert.ok(to&&ref);
        return {type:"tool_use",id:"toolu_report_only",name:"SendMessage",input:{to,message:ref+"\n"+JSON.stringify({text:candidate,route:reportRoute}),summary:"Report the blocker"}};
      }
      if (blockedReport && last.includes("toolu_report_only")) return {type:"tool_use",id:"toolu_close_report",name:"StructuredOutput",input:{decision:{kind:"quiet_close",reason:"No independent status record available."}}};
      if(scenario==="plan" && last.includes("Accepted: scope and evidence match.")) {
        verdictReceived=true;
        const plan={nextStep:"Check signed status",checkAt:new Date(Date.now()+3600000).toISOString(),kind:"time",trigger:"automatic",condition:"Scheduled status publication",assignee:"Lead"};
        return {type:"tool_use",id:"toolu_timer",name:"StructuredOutput",input:{decision:{kind:"wait",reason:plan.condition},update:{action:"follow_up",plan}}};
      }
      if(last.includes("Accepted: scope and evidence match.")){verdictReceived=true;return {type:"text",text:file?candidate+"\n<work-artifact>"+JSON.stringify(file)+"</work-artifact>":closingNote?"复核通过。":changedAfterReview ? "A new, unreviewed result." : blocked ? candidate+"\n<lead-disposition>"+JSON.stringify({action:"close",instruction:"No independent status record available."})+"</lead-disposition>" : candidate};}
      if(all.includes("toolu_owned_request")){
        if(!all.includes("Accepted: scope and evidence match."))return pendingReviewOutput("toolu_owned_wait");
        return {type:"text",text:candidate};
      }
      if(leadSelfCheck && !all.includes("No native review request was received for this result.")) return {type:"text",text:candidate+"\n<lead-verified>Direct fixture check.</lead-verified>"};
      if(file){
        const root=join(f.workspace,"tasks");
        const path=join(root,readdirSync(root)[0]!,file.name);
        mkdirSync(dirname(path),{recursive:true});
        writeFileSync(path,"green");
      }
      requested=true;
      return {type:"tool_use",id:"toolu_owned_request",name:"SendMessage",...(delayedReview && {wait:new Promise(resolve=>setTimeout(resolve,35_000))}),input:{to:route,message:reference+"\n"+JSON.stringify({outline:{conclusion:candidate},candidate,artifact:file,route:explicitOrigin?"room":explicitPrivateAddress?"alice-private":explicitDisposition?"helper-room":reportRoute,evidence:"Signed fixture status output.",...(help && {disposition:assistance})}),summary:"Review signed fixture status"}};
    }
    if(last.includes("<cross-session-message")&&last.includes("lead-dispatch:"))return {type:"tool_use",id:"toolu_owned_ignore",name:"StructuredOutput",input:{action:"ignore"}};
    const prepared=preparedRouterSend(request,"toolu_owned_assign");
    if(prepared)return prepared;
    if(last.includes("toolu_owned_assign"))return {type:"tool_use",id:"toolu_owned_assigned",name:"StructuredOutput",input:{action:"ignore"}};
    if (recall) {
      if (last.includes("memory_lookup_hints")) {
        assert.match(last,/shared_memory_index.*Unrelated Lotus category/s);
        assert.ok(!last.includes("LOTUS_SECONDARY_ONLY"));
        assert.ok(!last.includes(learned));
        routerSawHint = true;
      } else if (miss === "structured" && last.includes("structured-output-enforce")) {
        return {type:"text",text:"Recorded without an automatic handoff retry."};
      }
    }
    return {type:"tool_use",id:"toolu_owned_plan",name:"StructuredOutput",input:{action:"work",resultDelivery:file?"artifact":scenario==="closing"?"text":undefined,...(operation&&{operationGoal:"verified"}),title:"Verify signed status", outline:{conclusion:"我来看看"},text:"好，我来看看",instruction:"Check the signed result."}};
  });
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:string[]=[], selectedSends:string[]=[];
  // Hold the synthetic provider receipt until the Lead has persisted its work,
  // so the receipt can arrive before the native Review record is projected.
  const waitForBlockedWork=async()=>{
    const deadline=Date.now()+15000;
    while(!ledger.tasks()[0]?.work && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,10));
    assert.ok(ledger.tasks()[0]?.work,"Lead persisted its work before the provider receipt");
  };
  const providerRelease=Promise.withResolvers<void>(), providerDone=Promise.withResolvers<string>();
  t.after(()=>providerRelease.resolve());
  t.signal.addEventListener("abort",()=>providerRelease.resolve(),{once:true});
  const channels=new ChannelGateway({store,adapters:[{id:feishu ? "feishu" : "fixture",...(localOnly && {localOnly:true as const}),async resolveDirectAssistanceRecipient(){return help ? undefined : {channel:"fixture",conversationId:"alice-room",recipientId:"alice"};},async history(){
    consulted=true;
    return [{channel:"fixture",conversationId:"room",messageId:"answer",kind:"message",senderId:"helper",text:"verified helper answer",revision:"1",occurredAt:Date.parse("2026-01-01T01:00:00Z")}];
  },async receiveResource(ref) {
    assert.equal(ref.messageId,"owned"); imageDownloads++; return png;
  },async send(i){
    assert.ok(!localOnly,"Router must not call the provider for a local copy");
    if (feishu && i.text===candidate) {
      helpSends.push(i.text);
      assert.equal(i.conversationId, fallback ? "fallback-room" : "room");
      assert.deepEqual(i.mentions, fallback ? undefined : ["owner"]);
      routerSentHelp.resolve();
      return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"help-confirmed"};
    }
    if ((explicitOrigin || explicitPrivateAddress) && i.text===candidate) {
      assert.equal(i.conversationId,explicitPrivateAddress?"alice-private":"room");
      assert.deepEqual(i.mentions,explicitPrivateAddress?["alice"]:undefined);
      helpSends.push(i.text); routerSentHelp.resolve();
      return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"help-confirmed"};
    }
    if (paired && !finalAfterHelp && i.text===update) {
      assert.ok(i.id.endsWith(":round-outcome"),"only the report goes to this channel");
      assert.equal(i.conversationId,"room");
      assert.equal(ledger.receipt(i.id)?.outcome,"unknown");
      if(scenario==="help-report-failed"){sent.push(i.text);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"failed",reason:"provider-refused"};}
    }
    if(quietFinal && i.text===finalReply) {
      if(nativeArtifact) assert.equal(await readFile(i.file!.path,"utf8"),"green");
      assert.equal(i.conversationId,"room");
      assert.equal(i.replyTo,"owned");
      sent.push(i.text);
      await providerRelease.promise;
      providerDone.resolve(i.id);
      if(scenario==="quiet-close-pending") return {id:i.id,state:"pending",providerId:"final-provider",channel:i.channel,conversationId:i.conversationId};
      return scenario==="quiet-close-unknown" || scenario==="quiet-close-failed"
        ? {id:i.id,state:scenario==="quiet-close-failed"?"failed":"unknown",channel:i.channel,conversationId:i.conversationId}
        : {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"sent-"+i.id};
    }
    if(scenario==="blocked" && i.text===candidate) await waitForBlockedWork();
    if(i.file)sentFile=(await readFile(i.file.path,"utf8"))==="green";
    sent.push(i.text);return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"sent-"+i.id};
  },...(scenario==="quiet-close-pending" && {async status(receipt:import("../src/channels/types.ts").DeliveryReceipt) {
    return {...receipt,state:"sent" as const,messageId:"sent-"+receipt.id};
  }})},...(crossReport ? [{id:"selected", allowsOutboundConversation:()=>!deniedReport, async send(i:import("../src/channels/types.ts").SendIntent){
    assert.equal(i.conversationId,"selected-room");
    assert.equal(i.replyTo,undefined);
    assert.equal(i.replySourceId,undefined);
    if(scenario==="blocked-cross-route") await waitForBlockedWork();
    selectedSends.push(i.text);
    return {id:i.id,state:"sent" as const,channel:i.channel,conversationId:i.conversationId,messageId:"selected-confirmed"};
  }}] : []),...(help ? [{id:"helper",...(crossChannel && {async resolveDirectAssistanceRecipient(name:string){
    return name==="Alice" ? {channel:"helper",conversationId:"verified-private",recipientId:"alice"} : undefined;
  }}),async send(i:Parameters<NonNullable<import("../src/channels/types.ts").ChannelAdapter["send"]>>[0]){
    assert.ok(!explicitOrigin,"explicit origin route must not go to configured fallback");
    if(explicitDisposition && i.id.includes(":round-outcome")) {
      ordinaryHelpSends.push(i.text);
      routerSentHelp.resolve();
      return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent" as const,messageId:"misclassified-help"};
    }
    if (i.id.startsWith("task-blockage:")) {
      assert.ok(providerFailed);
      assert.equal(i.conversationId,"helper-room");
      assert.equal(i.mentions,undefined);
      assert.ok(!i.text.includes(candidate),"the private draft does not leak to the fallback group");
      blockageReports.push(i.text);
      return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent" as const,messageId:"blockage-receipt"};
    }
    assert.equal(i.conversationId,crossChannel?"verified-private":"helper-room"); assert.deepEqual(i.mentions,groupFallback?undefined:["alice"]);
    const task=ledger.tasks()[0]!;
    assert.equal(task.work,undefined,"Router starts the outward send without waiting for a Lead result");
    assert.equal(ledger.receipt(i.id)?.outcome,"unknown","the send has a durable reservation before the provider call");
    helpSends.push(i.text);
    routerSentHelp.resolve();
    return {id:i.id,channel:i.channel,conversationId:i.conversationId,
      ...(providerFailed ? {state:"failed" as const,reason:"provider-refused"} : scenario==="help-pending" || scenario==="help-report-pending"
        ? {state:"pending" as const,providerId:"provider-pending"} : {state:"sent" as const,messageId:"help-confirmed"})};
  }}] : [])]});
  const {openKnowledge}=await import("../src/knowledge/index.ts");
  const knowledge=await openKnowledge(f.dataDir);
  memoryPath=join(knowledge.memoryEntriesDir,"signed-status.md");
  if (platformFinal) {
    externalReceiptPath=join(f.workspace,"external-receipt.txt");
    await writeFile(externalReceiptPath,externalReceipt);
  }
  if (recall) await knowledge.stageRouterMemory([{entry:"signed-status.md",text:"> Signed status fixture used to verify the signed service result.\n\nSummary: "+learned}]);
  if (recall) {
    const category = join(knowledge.memoryDir,"categories","lotus","entries");
    await mkdir(category,{recursive:true});
    await writeFile(join(category,"rule.md"),"> Lotus rule\n\nSummary: Largely unrelated.");
    await writeFile(join(knowledge.memoryEntriesDir,"lotus.md"),"# Unrelated Lotus category\n\n- [LOTUS_SECONDARY_ONLY](<../categories/lotus/entries/rule.md>)\n");
    await knowledge.refreshIndexes();
  }
  const app=new CCApplication({...f,channels,ledger,findMemoryHints:knowledge.findMemoryHints,readMemoryIndex:knowledge.readMemoryIndex,
    ...((explicitPrivateAddress || contactLookup || scenario==="assist") && {modelForRole:()=>({model:f.model,env:f.env})})});
  try{
    if(crossReport){
      store.receive({channel:"selected",conversationId:"selected-room",messageId:"unrelated",senderId:"other",
        text:"Earlier unrelated message",kind:"message",revision:"original",occurredAt:Date.now()});
      channels.acknowledge(store.nextBatch(1).map(e=>e.sequence));
    }
    if(fallback){
      assert.ok(app.setAssistanceFallbackChannel("feishu","fallback-room",true));
      store.receive({channel:"feishu",conversationId:"fallback-room",messageId:"prior",senderId:"other",kind:"message",
        conversationType:roomType,text:"Previous",revision:"1",occurredAt:Date.now()});
      channels.acknowledge(store.nextBatch(1).map(e=>e.sequence));
    } else if(help){
      assert.equal(app.setAssistanceFallbackChannel("helper","helper-room"),true);
      if(!groupFallback) store.receive({channel:"helper",conversationId:"helper-room",messageId:"helper-member",senderId:"alice",senderName:"Alice",text:"I handle schedules.",kind:"message",revision:"1",occurredAt:Date.now()});
      if(!groupFallback) channels.acknowledge(store.nextBatch(1).map(e=>e.sequence));
    }
    if(explicitPrivateAddress){
      store.receive({channel:"fixture",conversationId:"alice-private",messageId:"alice-history",senderId:"alice",senderName:"Alice",privateConversation:true,text:"Private conversation is available.",kind:"message",revision:"1",occurredAt:Date.now()});
      channels.acknowledge(store.nextBatch(1).map(e=>e.sequence));
    }
    if (feishu && roomType) {
      store.receive({channel:"feishu",conversationId:"room",messageId:"previous",senderId:"owner",kind:"message",
        conversationType:roomType,text:"Previous message with type",revision:"1",occurredAt:Date.now()});
      channels.acknowledge(store.nextBatch(1).map(e=>e.sequence));
    }
    channels.receive({channel:feishu ? "feishu" : "fixture",conversationId:"room",messageId:"owned",senderId:explicitPrivateAddress?"alice":"owner",...(explicitPrivateAddress&&{senderName:"Alice"}),kind:"message",revision:"1",occurredAt:Date.now(),text:"Verify the signed status.",
      ...(hasImage && {attachments:[{id:"signed-image",name:"signed.png",mediaType:"image/png",kind:"image"}]})});
    if(scenario==="deadline"||scenario==="assist"||deadlineClose){
      const source={channel:"fixture",conversationId:"room",messageId:"owned"};
      ledger.createTask({id:"existing",title:"Verify signed status",source});
      if(deadlineClose)ledger.record("existing",{kind:"start",at:"2026-01-01T00:00:00Z"});
      ledger.recordReceipt({id:"help",taskId:"existing",source,purpose:"assistance",outcome:"sent",messageId:"request",recipientId:"helper",
        assistance:{...source,requestedAt:"2026-01-01T00:00:00Z",checkAt:"2026-01-01T02:00:00Z",nextStep:"Verify signed status"}});
      channels.acknowledge(store.nextBatch(1).map(e=>e.sequence));
      await app.patrol("2026-01-01T03:00:00Z");
      if(deadlineClose){
        assert.equal(reviewed,true);
        assert.equal(ledger.task("existing")?.phase,"closed",JSON.stringify({events:ledger.events("existing").map(x=>x.kind),trace:app.snapshot().events?.slice(0,40).map(e=>[e.role,e.kind,e.state,e.code,e.kind==="patrol.stalled"?e.label:undefined]),sent:sent.length,requests:f.requests.map(r=>JSON.stringify(r.messages.at(-1))).filter(x=>x.includes("toolu_due_close_send")).map(x=>x.slice(-1200))}));
        assert.equal(sent.length,1);
        assert.equal(sent[0],"The fixture response window ended without a reply.");
        return;
      }
      assert.ok(["control","work","assist"].every(action=>actions.includes(action)),JSON.stringify(actions));
      if(scenario==="assist"){
        assert.equal(sent.length,1,JSON.stringify({task:ledger.task("existing"),events:app.snapshot().events.slice(0,20).map(e=>[e.role,e.kind,e.state,e.code,e.label]),requests:f.requests.slice(-6).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,500))}));
        assert.equal(ledger.task("existing")?.followUp?.plan.assignee,"alice");
        assert.equal(consulted,false);
        return;
      }
      assert.ok(consulted);
    }else if(recovery){
      const taskId="saved-study";
      ledger.createTask({id:taskId,title:"Verify signed status",source:{channel:"fixture",conversationId:"room",messageId:"owned"}});
      ledger.record(taskId,{kind:"start"});
      ledger.record(taskId,{kind:"link-session",role:"work",sessionId:"status-observation-session"});
      ledger.record(taskId,{kind:"interrupted",reason:"disconnected",detail:"peer-not-received"});
      const [alreadyAdmitted]=store.nextBatch(1);
      assert.ok(alreadyAdmitted);
      channels.acknowledge([alreadyAdmitted.sequence]);
      assert.ok(await app.patrol(),"the ledger, not Router inbox, resumes the first assignment");
      assert.equal(await app.poll(),0);
    }else await app.poll();
    if (miss === "durable") {
      const task = ledger.tasks()[0]!;
      assert.equal(missed,1,"one native handoff attempt, without an automatic reminder");
      assert.equal(task.interruption?.reason,"handoff-not-sent");
      assert.equal(task.interruption?.unsentAssignment?.source.messageId,"owned");
      assert.equal(await app.poll(),0,"the persisted source is never replayed to Router");
      await app.waitForWork();
      assert.equal(ledger.task(task.id)?.interruption?.reason,"handoff-not-sent","not a Lead cancellation");
      assert.equal(ledger.tasks().length,1);
      return;
    }
    if (miss === "structured" || miss === "stop") {
      const task=ledger.tasks()[0];
      assert.equal(publicationAttempts,1,"one native handoff attempt without a reminder retry");
      assert.ok(task?.interruption,"failed native handoff is recorded");
      assert.equal(task.interruption?.reason,"handoff-not-sent");
      return;
    }
    await app.waitForWork();
    assert.ok(requested && reviewed && verdictReceived,JSON.stringify({requested,reviewed,verdictReceived,routerSupplements,leadSawSupplement,leadSawImage,clarificationReference,trace:f.requests.slice(-12).map(r=>{
      const last=JSON.stringify(r.messages.at(-1));
      return {role:JSON.stringify(r.system).includes("You are Work")?"work":"other",...(leadSelfCheck && {last:last.slice(0,1200)}),question:last.includes("Which exact fixture approval date?"),answer:last.includes("The exact approval date"),toolResult:last.includes("tool_result"),cross:last.includes("cross-session-message"),waiting:last.includes("waiting"),recent:last.includes("Waiting for the missing input")};
    })}));
    if (hasImage) { assert.ok(leadSawImage); assert.ok(imageDownloads>=1 && imageDownloads<=2,"materialize at most the Router preview and the task image"); }
    if (needsClarification) { assert.equal(routerSupplements,1); assert.ok(leadSawSupplement); }
    if (recall) assert.ok(routerSawHint && leadReadMemory && workSawMemoryIndex, "the missed native dispatch retains its memory context without an automatic reminder");
    const task=ledger.tasks()[0]!;
    if(scenario==="blocked-new-requirement"){
      assert.equal(task.requirementEventId,"new-requirement-during-work");
      assert.deepEqual(sent.filter(text=>text===candidate),[candidate],"the explicitly submitted reviewed Lead progress must send despite a newer requirement");
      assert.ok(app.snapshot().events?.some(e=>e.kind==="channel.reply"&&e.state==="completed"&&e.taskId===task.id));
      return;
    }
    assert.equal(task.work?.reviewOwner,"lead");
    if(recovery)assert.equal(task.id,"saved-study");
    if(editedBlocker) {
      assert.notEqual(task.review?.finalApproved,true,"partial evidence cannot approve a final result or a replacement reply");
      assert.equal(task.work?.result,candidate);
      assert.ok(!sent.includes(candidate) && !sent.includes(finalReply));
      return;
    }
    assert.equal(task.review?.finalApproved,changedAfterReview?undefined:finalAfterHelp||!blocked,JSON.stringify({normalHandoff,phase:task.phase,work:task.work?.result,errors:app.snapshot().events?.filter(e=>e.kind==="tool.result"||e.kind==="role.complete"||e.kind==="router.delivery.received").slice(0,18).map(e=>[e.role,e.kind,e.state,e.code,e.failure]),recent:f.requests.slice(-6).map(r=>JSON.stringify(r.messages.at(-1)).slice(0,480))}));
    if(crossReport){
      assert.ok(app.snapshot().events?.some(e=>e.kind==="router.delivery.received"));
      assert.deepEqual(selectedSends,deniedReport?[]:[candidate]);
      assert.ok(!sent.includes(candidate),"do not redirect the approved report to its source");
      if(deniedReport) {
        assert.ok(app.snapshot().events?.some(e=>e.kind==="channel.reply" && e.code==="unavailable-reply-destination"));
      } else {
        const receipt=ledger.receipt(task.work!.eventId+":round-outcome");
        assert.equal(receipt?.outcome,"sent");
        assert.equal(receipt?.source.channel,"selected");
        assert.equal(task.phase,"closed");
        assert.equal(task.interruption,undefined);
      }
      return;
    }
    if (finalAfterHelp) {
      const round=task.work!.eventId;
      assert.deepEqual(reviewedMessages,["question","update"]);
      assert.deepEqual(helpSends,[candidate],"keep the original assistance receipt without replaying it");
      assert.equal(ledger.receipt(round+":assistance")?.messageId,"help-confirmed");
      assert.equal(task.work?.result,update,"the final result, not the old assistance, belongs to this round");
      assert.equal(task.review?.requesterReply,update);
      assert.equal(task.phase,"closed");
      assert.equal(task.settlement?.state,"passed");
      assert.equal(task.interruption,undefined);
      assert.equal(task.followUp,undefined);
      assert.equal(ledger.receipt(round+":round-outcome"),undefined,"the final action is not an interim report");
      if (platformFinal) {
        assert.equal(ledger.receipt(round+":delivery"),undefined,"a local copy is not a platform receipt");
        assert.ok(task.closure?.reason.includes("12388"));
        assert.deepEqual(sent,[],"never send another platform message after the Lead's verified readback");
        assert.deepEqual(store.conversationMessages("fixture","room",0,50).items.filter(e=>e.message.own&&e.message.text===update).map(e=>e.message.text),[update]);
      } else {
        assert.deepEqual(sent.filter(text=>text===update),[update]);
        assert.equal(task.closure?.reportReceiptId,round+":delivery");
        assert.equal(ledger.receipt(round+":delivery")?.outcome,"sent");
      }
      return;
    }
    if(help){
      assert.ok(app.snapshot().events?.some(e=>e.kind==="router.delivery.received"));
      assert.equal(task.phase,"running");
      if (feishu) {
        const receipt=ledger.receipt(task.work!.eventId+":assistance");
        assert.deepEqual(helpSends,unresolved ? [] : [candidate]);
        assert.equal(receipt?.messageId,unresolved ? undefined : "help-confirmed");
        if (unresolved) {
          assert.equal(task.interruption?.reason,"assistance-failed");
          assert.equal(receipt,undefined);
        } else {
          assert.equal(receipt?.assistance?.conversationId, fallback ? "fallback-room" : "room");
        }
        const expected = JSON.stringify({conversationType:roomType ?? "unknown",
          privateConversation:roomType ? roomType === "chat" : null}).slice(1,-1);
        for (const [role,label] of [["You are Router","Current message routing evidence:"],
          ["You are Work","Conversation facts:"],["You are the independent Thread reviewer","Conversation facts:"]]) {
          const packets = f.requests.filter(r=>JSON.stringify(r.system).includes(role)).map(r=>JSON.stringify(r.messages).replaceAll("\\",""));
          assert.ok(packets.some(packet=>packet.includes(label) && packet.slice(packet.indexOf(label),packet.indexOf(label)+600)
            .includes(expected)),role+" missing room type");
        }
        return;
      }
      if (unresolved) {
        assert.equal(task.review?.accepted,true);
        assert.equal(task.interruption?.reason,"assistance-failed");
        assert.match(task.interruption?.detail??"",/No provider send was attempted/);
        assert.equal(ledger.receipt(task.work!.eventId+":assistance"),undefined);
        assert.equal(task.followUp,undefined);
        assert.deepEqual(helpSends,[]);
        assert.equal(sent.length,1,"only the normal intake acknowledgement, no substitute requester message");
        assert.deepEqual(blockageReports,[],"no system failure alert for an unresolved person");
        return;
      }
      assert.deepEqual(ordinaryHelpSends,[],"Lead explicitly marked this message as help, not an ordinary report");
      assert.deepEqual(helpSends,[candidate],"Router sends the unchanged question once, without another review");
      assert.equal(sent.filter(text=>text===candidate).length,scenario==="help-report-same"?1:0,"only a separately approved update may repeat the question to the requester");
      const receipt=ledger.receipt(task.work!.eventId+":assistance");
      if (providerFailed) {
        assert.equal(receipt?.outcome,"failed");
        assert.equal(task.followUp,undefined);
        assert.equal(task.interruption?.reason,"assistance-failed");
        assert.equal(blockageReports.length,1,"confirmed provider failure reports once to the fallback");
        const alert = app.snapshot().events.find(x=>x.kind==="channel.blockage-report");
        assert.ok(alert?.id);
        assert.equal(store.receipt(alert.id)?.messageId,"blockage-receipt");
        return;
      }
      if(paired){
        assert.deepEqual(reviewedMessages,scenario==="report-help"?["update","question"]:["question","update"]);
        const report=ledger.receipt(task.work!.eventId+":round-outcome");
        assert.equal(report?.outcome,scenario==="help-report-rejected"?undefined:scenario==="help-report-failed"?"failed":"sent");
        assert.equal(sent.filter(text=>text===update).length,scenario==="help-report-rejected"?0:1);
        assert.ok(!report?.final && !task.delivery);
        assert.equal(task.work?.result,candidate);
      }
      const pending=scenario==="help-pending" || scenario==="help-report-pending";
      assert.equal(receipt?.outcome,pending?"unknown":"sent");
      assert.equal(task.followUp?.plan.kind,pending?undefined:"person");
      if (!pending) assert.equal(task.followUp?.plan.receiptId,receipt?.id);
      if (explicitDisposition) {
        assert.equal(receipt?.purpose,"assistance");
        if(explicitOrigin || explicitPrivateAddress) { assert.equal(receipt?.assistance?.channel,"fixture"); assert.equal(receipt?.assistance?.conversationId,explicitPrivateAddress?"alice-private":"room"); }
        assert.equal(receipt?.messageId,"help-confirmed");
        assert.equal(ledger.receipt(task.work!.eventId+":round-outcome"),undefined);
        assert.equal(await app.patrol(new Date().toISOString()),undefined,"the confirmed request is waiting until its check time");
        assert.deepEqual(helpSends,[candidate]);
      }
      if(groupFallback){
        assert.equal(receipt?.recipientId,undefined);
        assert.equal(receipt?.assistance?.conversationWide,true);
        assert.equal(ledger.taskForAssistanceReply({channel:"helper",conversationId:"helper-room",messageId:"help-confirmed"},"responder")?.id,task.id);
        assert.equal(ledger.taskForAssistanceReply({channel:"helper",conversationId:"other-room",messageId:"help-confirmed"},"responder"),undefined);
      }
      assert.equal(task.interruption,undefined);
      return;
    }
    if(scenario==="mismatch"){
      assert.equal(task.phase,"running");
      assert.equal(task.review?.artifact,undefined);
      assert.equal(task.interruption?.reason,"delivery-failed");
      assert.ok(!sentFile && !sent.includes(finalReply));
      return;
    }
    if(scenario==="plan"){
      assert.equal(task.followUp?.plan.assignee,"Lead");
      assert.equal(sent.filter(text=>text===candidate).length,0);
      assert.equal(task.followUp?.plan.kind,"time");
      assert.equal(task.interruption,undefined);
      const plans=ledger.events(task.id).filter(e=>e.kind==="follow-up");
      assert.equal(plans.at(-1)?.id,task.followUp?.eventId);
      assert.equal(plans.filter(e=>e.plan && e.plan.condition==="Scheduled status publication").length,1,
        "the business check is recorded only once; a preceding native Review wait is replaced by the actual reply");
      assert.ok(plans.slice(0,-1).every(e=>!e.plan || e.plan.condition==="Native Review reply"));
      assert.equal(task.settlement?.state,"passed");
      planWake=true;
      await app.patrol(task.followUp!.plan.checkAt);
      await app.waitForWork();
      assert.ok(sawLedgerOnly,"a timed resume sends only a ledger notice, not another original inbound message");
      assert.equal(ledger.task(task.id)?.sessions.work,task.sessions.work);
      return;
    }
    if(localOnly){
      assert.equal(task.phase,"closed");
      assert.equal(task.settlement?.state,"passed");
      assert.ok(normalHandoff && app.snapshot().events?.some(e=>e.kind==="router.delivery.received"));
      assert.deepEqual(store.conversationMessages("fixture","room",0,50).items.filter(e=>e.message.own&&e.message.text===candidate).map(e=>e.message.text),[candidate]);
      assert.equal(task.delivery,undefined);
      assert.equal(ledger.receipt(task.work!.eventId+":round-outcome"),undefined);
      assert.deepEqual(sent,[]);
      return;
    }
    if(quietFinal) {
      if(operation) assert.equal(task.operationGoal,"verified");
      assert.equal(task.phase,"running","Do not close when the channel result is pending");
      assert.equal(task.settlement?.state,"open");
      assert.equal(sent.filter(text=>text===finalReply).length,1,"Router starts the exact approved send without waiting for task settlement");
      assert.equal(store.receipt(task.work!.eventId+":delivery")?.state,"unknown");
      const reserved=ledger.receipt(task.work!.eventId+":delivery");
      assert.equal(reserved?.final,true,"native final intent is bound before provider confirmation");
      assert.equal(reserved?.workEventId,task.work!.eventId);
      assert.equal(reserved?.outcome,"unknown");
      providerRelease.resolve();
      const id=await providerDone.promise;
      const expected=scenario==="quiet-close-final"||scenario==="quiet-close-lead-draft"||operation||nativeArtifact?"sent":scenario==="quiet-close-failed"?"failed":scenario==="quiet-close-pending"?"pending":"unknown";
      for(let n=0;n<20 && (store.receipt(id)?.state!==expected ||
          expected==="sent" && ledger.task(task.id)?.phase!=="closed");n++)
        await new Promise(resolve=>setTimeout(resolve,10));
      assert.equal(store.receipt(id)?.state,expected);
      await app.reconcileDeliveries();
      await app.reconcileReplies();
      const after=ledger.task(task.id);
      const confirmed=expected==="sent" || expected==="pending";
      assert.equal(after?.phase,confirmed?"closed":"running");
      if(confirmed) {
        assert.equal(after?.closure?.reportReceiptId,id);
        assert.equal(after?.settlement?.state,"passed");
        assert.equal(ledger.receipt(id)?.final,true,"confirmed native final receipt retains the final identity");
        assert.equal(ledger.receipt(id)?.workEventId,task.work!.eventId);
        assert.deepEqual(ledger.receipt(id)?.source,task.source);
        assert.equal(ledger.receipt(id)?.messageId,store.receipt(id)?.messageId);
        assert.equal(ledger.finalReceiptsForWork(task.work!.eventId).length,1);
      }
      assert.equal(sent.filter(text=>text===finalReply).length,1,"do not send the accepted draft twice");
      return;
    }
    if(scenario==="closing"){
      assert.equal(task.resultDelivery?.kind,"text");
      assert.equal(ledger.receipt(task.work!.eventId+":delivery")?.fileAttached,false);
    }
    assert.equal(task.phase,changedAfterReview?"running":blocked?"closed":"delivered",JSON.stringify({work:task.work?.result,artifact:task.work?.artifact,review:task.review,breakpoint:task.interruption,s:task.settlement,sentFile}));
    assert.equal(sent.filter(text=>text===finalReply).length,changedAfterReview?0:1);
    if(miss==="structured") assert.equal(task.review?.requesterReply,candidate);
    if(closingNote&&!nativeArtifact){
      assert.equal(task.settlement?.state,"passed");
      assert.equal(task.settlement?.decision?.kind,"complete");
      assert.ok(normalHandoff&&app.snapshot().events?.some(e=>e.kind==="router.delivery.received"),"the Lead transfers the approved reply natively");
      assert.equal(task.work?.result,candidate,"the closing note never replaces the submitted work");
      assert.equal(task.review?.requesterReply,finalReply);
      assert.ok(!ledger.events(task.id).some(e=>e.kind==="interrupted"),"normal delivery goes through without ledger recovery");
      resumedTask=task.id;
      channels.receive({channel:"fixture",conversationId:"room",messageId:"continuation",senderId:"owner",kind:"message",revision:"1",occurredAt:Date.now(),text:supplement});
      await app.poll();
      await app.waitForWork();
      const resumed=ledger.task(task.id)!;
      assert.equal(ledger.tasks().length,1);
      assert.equal(resumed.sessions.work,task.sessions.work,"the same Lead resumes the original SDK session");
      assert.equal(resumed.work?.result,resumedCandidate);
      assert.equal(resumed.review?.requesterReply,resumedCandidate);
      assert.equal(resumed.phase,"delivered");
      assert.equal(sent.filter(text=>text===resumedCandidate).length,1);
      assert.ok(!ledger.events(task.id).some(e=>e.kind==="interrupted"),"normal continuation needs no ledger recovery");
    }
    if(changedAfterReview)assert.equal(task.interruption?.reason,"unreviewed-result",JSON.stringify({task:task.settlement,review:task.review}));
    if(blocked)assert.ok(task.closure?.reportReceiptId);
    if(file){assert.deepEqual(task.review?.artifact,file);assert.ok(sentFile);}
    if(scenario==="native-artifact") {
      assert.equal(task.settlement?.state,"passed");
      assert.ok(normalHandoff);
      assert.equal(ledger.receipt(task.delivery!.receiptId)?.fileAttached,true);
    }
    if(scenario==="deadline"){
      assert.equal(task.id,"existing");
      const continued=f.requests.find(r=>JSON.stringify(r.system).includes("You own the task from the current request through a verified outcome") &&
        JSON.stringify(r.messages.at(-1)).includes("verified helper answer"));
      assert.ok(continued,"the original execution receives the actual helper evidence");
      assert.doesNotMatch(JSON.stringify(continued.messages.at(-1)),/The decision turn is over|<objective>/);
    }
    const router=f.requests.find(r=>JSON.stringify(r.system).includes("You are Router"));
    if(router)assert.ok(!/consult Control|open the given repository|Stop any still-running attempt/.test(JSON.stringify(router.system)),"Router delegates checks to Lead");
    if(scenario==="blocked")assert.equal(ledger.receipt(task.work!.eventId+":round-outcome")?.outcome,"sent");
    if(blocked)assert.deepEqual({sawRequirements,sawContext},{sawRequirements:true,sawContext:true});
    assert.ok(!f.requests.some(r=>JSON.stringify(r.messages).includes("Speak directly to your teammate from this original session.")));
  }finally{providerRelease.resolve();routerSentHelp.resolve();await app.close();store.close();ledger.close();}
});


}

for (const [accepted,empty] of [[true,false],[false,false],[true,true]]) test("ledger recovery uses native Review for the saved result; accepted="+accepted+" empty="+empty,{timeout:65000},async t=>{
  const candidate="Example skill installed; the version command returned 0.7.6.";
  const publicReply=candidate;
  const verdictReason=accepted ? "Exact saved version output checked." : "No evidence of the reported version.";
  let requests=0, verdicts=0, leadReceived=false, earlyExit=false;
  const f=await fixture(t,request=>{
    const all=JSON.stringify(request.messages), last=JSON.stringify(request.messages.at(-1)), sys=JSON.stringify(request.system);
    if(request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus)) return {type:"tool_use",id:"toolu_saved_goal",name:"StructuredOutput",input:{accepted,goalStatus:accepted?"complete":"deviated",finalApproved:accepted,reason:verdictReason}};
    if(last.includes("Seed an independent SDK Review."))return {type:"text",text:"Review session initialized."};
    if(last.includes("Seed an existing SDK Lead."))return {type:"text",text:candidate};
    if(sys.includes("You are the independent Thread reviewer")){
      if(last.includes("toolu_saved_verdict"))return {type:"text",text:"Verdict sent."};
      assert.match(last,/<cross-session-message/);
      assert.ok(last.includes(candidate));
      const message=request.messages.at(-1) as {content?:string|{text?:string}[]}|undefined;
      const body=typeof message?.content==="string"?message.content:message?.content?.map(b=>b.text??"").join("\n")??"";
      const packet=/(?:^|\n)review-request:[^\n]+\n(\{[^\n]*\})/m.exec(body)?.[1];
      const route=packet&&JSON.parse(packet).savedReviewReply;
      const lead=route?.to??sys.match(/SendMessage to (cc-lead-[0-9a-f]+)/)?.[1];
      const ref=route?.reference??sys.match(/(review-verdict:[0-9a-f]+) on the first line/)?.[1];
      if(empty) assert.ok(route,"the resumed Review gets the new verdict address from the native packet, not its old system prompt");
      assert.ok(lead && ref);
      verdicts++;
      return {type:"tool_use",name:"SendMessage",id:"toolu_saved_verdict",input:{to:lead,message:ref+"\n"+
        JSON.stringify({accepted,finalApproved:accepted,reason:verdictReason}),summary:"Send independent verdict"}};
    }
    if(sys.includes("You are the task Lead handling a task message or ledger reminder")){
      assert.doesNotMatch(sys,/You are Work\. Execute/);
      assert.ok(!request.tools?.some(tool=>tool.name==="Bash"),"recovery cannot replay the original execution");
      if(last.includes(verdictReason)){leadReceived=true;return {type:"text",text:"Reviewed the recorded result."};}
      if(all.includes("toolu_review_saved"))return {type:"text",text:"Review requested."};
      if(!accepted && !earlyExit){earlyExit=true;return {type:"text",text:"No reliable signed receipt was found."};}
      assert.ok(earlyExit ? all.includes("No native review request was received for this result.") : last.includes(candidate));
      const to=(sys+all).match(/Your Thread Review is available at (cc-review-[0-9a-f]+)/)?.[1];
      const ref=(sys+all).match(/(review-request:[0-9a-f]+) on the first line/)?.[1];
      assert.ok(to && ref);
      requests++;
      return {type:"tool_use",name:"SendMessage",id:"toolu_review_saved",input:{to,message:ref+"\n"+JSON.stringify({candidate:accepted?candidate:"My paraphrase",evidence:"The recorded version result is 0.7.6."}),summary:"Review existing version result"}};
    }
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_saved_router",input:{action:"ignore"}};
  });
  let originalLead:string|undefined;
  for await(const e of startSession({...f,role:"work",input:"Seed an existing SDK Lead.",maxTurns:3}))
    if(e.type==="result" && e.subtype==="success")originalLead=e.session_id;
  assert.ok(originalLead);
  const {CCApplication}=await import("../src/application.ts");
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const {TaskLedger}=await import("../src/ledger/index.ts");
  const store=new ChannelStore(join(f.dataDir,"channels.sqlite")),ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
  const sent:string[]=[];
  const source={channel:"fixture",conversationId:"room",messageId:"saved-review-original"};
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){
    assert.equal(i.conversationId,source.conversationId);
    sent.push(i.text);return {id:i.id,state:"sent",channel:i.channel,conversationId:i.conversationId,messageId:"sent-"+i.id};
  }}]});
  const app=new CCApplication({...f,channels,ledger});
  try {
    const old=new Date(Date.now()-120000).toISOString();
    const later=new Date(Date.now()+120000).toISOString();
    channels.receive({...source,senderId:"owner",kind:"message",revision:"1",occurredAt:Date.parse(old),text:"Install the fixture and check its version."});
    channels.acknowledge([store.nextBatch(1)[0]!.sequence]);
    const task=ledger.createTask({id:"saved-review-task",title:"Verify fixture version",source,at:old});
    ledger.record(task.id,{kind:"start",at:old});
    const workId=empty?"3261c4ef-2b4f-4a31-956f-32ebc6fec391":"exact-persisted-result";
    if(empty) {
      let reviewSession:string|undefined;
      for await(const e of startSession({...f,role:"review",input:"Seed an independent SDK Review.",maxTurns:3}))
        if(e.type==="result"&&e.subtype==="success")reviewSession=e.session_id;
      assert.ok(reviewSession);
      ledger.record(task.id,{kind:"link-session",role:"review",sessionId:reviewSession,at:old});
      const {nativeTranscriptPath}=await import("../src/console/web-sessions.ts");
      const {appendFile}=await import("node:fs/promises");
      const packet="review-request:"+workId+"\n"+JSON.stringify({candidate,evidence:"Recorded version output"});
      const target="cc-review-"+workId.replaceAll("-","");
      const leadFile=await nativeTranscriptPath(f.dataDir,originalLead),reviewFile=await nativeTranscriptPath(f.dataDir,reviewSession);
      assert.ok(leadFile&&reviewFile);
      await appendFile(leadFile,JSON.stringify({sessionId:originalLead,type:"assistant",timestamp:old,message:{content:[{type:"tool_use",name:"SendMessage",input:{to:target,message:packet}}]}})+"\n");
      await appendFile(reviewFile,[
        {sessionId:reviewSession,type:"user",timestamp:old,origin:{kind:"peer",members:[
          {name:"cc-lead-fixture",body:packet},
          {name:"cc-lead-fixture",body:packet.replace(candidate,"Wrong unmatched draft")}
        ]},message:{role:"user",content:"Saved original draft and unmatched draft in one native delivery"}}
      ].map(x=>JSON.stringify(x)).join("\n")+"\n");
    }
    ledger.record(task.id,{kind:"work-complete",id:workId,sessionId:originalLead,result:empty?"":candidate,reviewOwner:"lead",at:old});
    assert.equal(app.auditUntrackedTasks(later),1);
    assert.ok(await app.patrol(later));
    await app.waitForWork();
    assert.deepEqual({requests,verdicts,leadReceived},{requests:1,verdicts:1,leadReceived:true});
    const current=ledger.task(task.id)!;
    assert.equal(current.sessions.work,originalLead);
    assert.equal(current.work?.eventId,workId);
    assert.equal(current.work?.result,candidate);
    assert.equal(ledger.events(task.id).filter(e=>e.kind==="restore-review-candidate").length,empty?1:0);
    assert.equal(ledger.events(task.id).filter(e=>e.kind==="work-complete").length,1);
    if(!accepted) assert.equal(ledger.events(task.id).filter(e=>e.kind==="review" && !e.accepted && e.workEventId===workId).length,1,
      "a rejected native verdict is persisted so recovery can count it");
    assert.equal(current.phase,accepted?"delivered":"running");
    assert.equal(current.interruption?.reason,accepted?undefined:"reply-review-rejected");
    if(!accepted)assert.equal(current.interruption?.detail,verdictReason);
    assert.deepEqual(sent,accepted?[publicReply]:[]);
    const future=new Date(Date.now()+900000).toISOString();
    if(accepted)assert.equal(await app.patrol(future),undefined);
    const reopened=new TaskLedger(join(f.dataDir,"tasks.sqlite"));
    try {
      const due=reopened.nextDue(future);
      if(accepted)assert.equal(due,undefined);
      else {
        assert.ok(due?.kind==="interruption" && due.reason==="reply-review-rejected");
        assert.equal(reopened.currentDueTask(due)?.sessions.work,originalLead);
        assert.equal(reopened.currentDueTask(due)?.work?.result,candidate);
      }
    }
    finally { reopened.close(); }
  } finally { await app.close();store.close();ledger.close(); }
});

for (const reachable of [true,false]) test("one Lead turn asks two people and learns the actual second outcome: reachable="+reachable, {timeout:45000}, async t=>{
  const source={channel:"fixture",conversationId:"request-room",messageId:"original"};
  const names=["Alice","Rui"] as const;
  const texts=["Alice, can you approve checking this fixture?","Rui, can you confirm the missing timestamp?"];
  const checkAt=new Date(Date.now()+3_600_000).toISOString();
  const sent:{id:string;text:string;conversationId:string}[]=[];
  const outcomes:{receiptId?:string;state:string;recipient?:string;messageId?:string;reason?:string}[]=[];
  let handoff:{review:{to:string;firstLine:string};deliver:{to:string;firstLine:string}}|undefined;
  const f=await fixture(t,request=>{
    const sys=JSON.stringify(request.system), last=JSON.stringify(request.messages.at(-1)), all=JSON.stringify(request.messages);
    if((sys.includes("Review goal integrity, not wording") || request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus)))
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_ending_review",input:{accepted:true,finalApproved:true,reason:"The second recipient was not reached; there is no outstanding wait."}};
    const prepared=preparedRouterSend(request,"toolu_two_assign");
    if(prepared){
      handoff=JSON.parse(prepared.input.message.slice(prepared.input.message.indexOf("\n")+1)).workReply;
      return prepared;
    }
    if(sys.includes("You are the independent Thread reviewer")){
      if(last.includes("toolu_two_verdict")) return {type:"text",text:"Verdict returned."};
      const n=last.includes(texts[1]!)?1:0;
      assert.ok(last.includes(texts[n]!) && last.includes(names[n]!));
      const to=/SendMessage to (cc-(?:lead|inquiry|scheduled)-[0-9a-f]+)/i.exec(sys)?.[1];
      const ref=/review-verdict:[0-9a-f-]+/.exec(last)?.[0];
      assert.ok(to&&ref);
      return {type:"tool_use",id:"toolu_two_verdict_"+n,name:"SendMessage",input:{to,
        message:ref+"\n"+JSON.stringify({accepted:true,finalApproved:false,reason:"Reviewed assistance "+n}),summary:"Return judgment"}};
    }
    function decision(id:string,input:object){return {type:"tool_use",id,name:"StructuredOutput",input};}
    if(sys.includes("You are Work")){
      assert.ok(handoff);
      if(last.includes("Structured output provided successfully") && !last.includes("<cross-session-message")) return {type:"text",text:"Recorded my decision."};
      // Read exactly what was returned for each native send; never infer from successful handoff alone.
      if(last.includes("toolu_two_handoff_0")||last.includes("toolu_two_handoff_1")){
        const n=last.includes("toolu_two_handoff_1")?1:0;
        const collect=(x:unknown):string[]=>typeof x==="string"?[x]:Array.isArray(x)?x.flatMap(collect):
          x && typeof x==="object"?Object.values(x).flatMap(collect):[];
        const raw=/Actual assistance outcome: (\{[^}]+\})/.exec(collect(request.messages.at(-1)).join("\n"))?.[1];
        if(!raw) return decision("toolu_two_missing_outcome",{decision:{kind:"quiet_close",reason:"The send returned no observable channel result."}});
        outcomes[n]=JSON.parse(raw);
        if(n===1){
          const observed=outcomes[n]!;
          if(observed.state==="not-sent") return decision("toolu_no_wait",{decision:{kind:"quiet_close",reason:"The second recipient was not reached; no delivery to wait for."}});
          return decision("toolu_wait_second",{decision:{kind:"blocked",reason:"I need the timestamp."},update:{action:"follow_up",plan:{
            kind:"person",assignee:observed.recipient,receiptId:observed.receiptId,nextStep:"Confirm the timestamp",checkAt}}});
        }
      }
      const n=all.includes("toolu_two_handoff_0")?1:0;
      if(last.includes("Reviewed assistance "+n)){
        return {type:"tool_use",id:"toolu_two_handoff_"+n,name:"SendMessage",input:{to:handoff.deliver.to,
          message:handoff.deliver.firstLine+"\n"+JSON.stringify({text:texts[n],route:n===0?"alice-dm":"assist",disposition:{action:"assist"}}),summary:"Send the approved assistance"}};
      }
      if(all.includes("toolu_two_review_"+n))return pendingReviewOutput("toolu_two_wait_"+n);
      return {type:"tool_use",id:"toolu_two_review_"+n,name:"SendMessage",input:{to:handoff.review.to,
        message:handoff.review.firstLine+"\n"+JSON.stringify({outline:{conclusion:texts[n]},candidate:texts[n],route:"assist",evidence:"The missing fixture data is task-scoped.",disposition:{action:"assist",assistance:{
          text:texts[n],...(n===0?{recipientRef:"alice"}:{recipientName:n && !reachable?"Unknown fixture person":names[n]}),privateOnly:true,channelId:"helper",nextStep:"Confirm the timestamp",checkAt,
        }}}),summary:"Review this specific assistance"}};
    }
    if(last.includes("<cross-session-message")||last.includes("toolu_two_assign")||last.includes("Structured output provided successfully"))
      return {type:"text",text:"Received."};
    return decision("toolu_two_task",{action:"work",title:"Check the fixture",instruction:"Check the fixture timestamp."});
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
    assert.deepEqual(outcomes.map(x=>x.state),reachable?["sent","sent"]:["sent","not-sent"]);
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
for (const scenario of ["confirmed","unavailable-route","unmatched-provider"] as const) test("native account confirmation uses the reviewed dispatch: "+scenario, {timeout:60000}, async t=>{
  const url="https://example.test/confirm?fixture=1", code="SYNTHETIC-CHECK";
  const expiresAt=new Date(Date.now()+300000).toISOString();
  const operation={stage:"started",nextOwner:"requester",nextStep:"Verify the existing attempt.",receiptId:"toolu_private_fixture",
    authorization:{verificationUrl:url,userCode:code,expiresAt,presentation:"originating-client"}};
  const candidate="Please confirm the existing fixture operation at the official provider.";
  const source={channel:"fixture",conversationId:"group",messageId:"original"};
  let workflow:{review:{to:string;firstLine:string};deliver:{to:string;firstLine:string}}|undefined;
  let reviews=0, seenReceipt:string|undefined, observedState:string|undefined;
  const sent:{id:string;text:string;conversationId:string}[]=[];
  const f=await fixture(t,request=>{
    const sys=JSON.stringify(request.system),last=JSON.stringify(request.messages.at(-1)),all=JSON.stringify(request.messages);
    if((sys.includes("Review goal integrity, not wording") || request.tools?.some((tool:any)=>tool.name==="StructuredOutput" && tool.input_schema?.properties?.goalStatus)))
      return {type:"tool_use",name:"StructuredOutput",id:"toolu_ending_review",input:{accepted:true,finalApproved:true,reason:"No confirmation was sent and no person wait remains."}};
    const prepared=preparedRouterSend(request,"toolu_auth_assign");
    if(prepared){
      workflow=JSON.parse(prepared.input.message.slice(prepared.input.message.indexOf("\n")+1)).workReply;
      return prepared;
    }
    if(sys.includes("You are the independent Thread reviewer")){
      if(last.includes("toolu_auth_verdict"))return {type:"text",text:"Verdict returned."};
      reviews++;
      assert.ok(last.includes(candidate));
      if(scenario!=="unmatched-provider")assert.ok(last.includes("native-tool-output"));
      assert.ok(!last.includes("accountHolderHandoff"));
      assert.ok(!last.includes(code)&&!last.includes(url),"private provider fields are not in Review context");
      const to=/SendMessage to (cc-(?:lead|inquiry|scheduled)-[0-9a-f]+)/i.exec(sys)?.[1];
      const ref=/review-verdict:[0-9a-f-]+/.exec(last)?.[0];
      assert.ok(to&&ref);
      return {type:"tool_use",id:"toolu_auth_verdict",name:"SendMessage",input:{to,message:ref+"\n"+JSON.stringify({accepted:true,finalApproved:false,reason:"Confirmed private operation evidence."}),summary:"Reviewed"}};
    }
    if(sys.includes("You are Work")){
      assert.ok(workflow);
      if(last.includes("Structured output provided successfully")&&!last.includes("<cross-session-message"))return {type:"text",text:"Decision recorded."};
      if(last.includes("toolu_auth_dispatch")){
        const collect=(x:unknown):string[]=>typeof x==="string"?[x]:Array.isArray(x)?x.flatMap(collect):x&&typeof x==="object"?Object.values(x).flatMap(collect):[];
        const evidence=/Actual assistance outcome: (\{[^}]+\})/.exec(collect(request.messages.at(-1)).join("\n"))?.[1];
        assert.ok(evidence);
        const receipt=JSON.parse(evidence);
        observedState=receipt.state;
        if(scenario!=="confirmed"){
          if(scenario==="unavailable-route") {
            assert.equal(receipt.state,"not-sent");
            assert.equal(receipt.reason,"route-unavailable");
          } else assert.equal(receipt.state,"sent","an ordinary assistance message may be sent; no unverified provider fields are attached");
          return {type:"tool_use",name:"StructuredOutput",id:"toolu_auth_unsent",input:{decision:{kind:"quiet_close",reason:"No matched provider confirmation was sent; there is no person wait."}}};
        }
        assert.equal(receipt.state,"sent");
        assert.equal(receipt.messageId,"fixture-provider-receipt");
        seenReceipt=receipt.receiptId;
        return {type:"tool_use",name:"StructuredOutput",id:"toolu_auth_wait",input:{decision:{kind:"blocked",reason:"Waiting for the requester to confirm the existing attempt."},update:{action:"follow_up",plan:{kind:"person",assignee:receipt.recipient,receiptId:receipt.receiptId,nextStep:"Verify the existing attempt.",checkAt:expiresAt}}}};
      }
      if(last.includes("Confirmed private operation evidence."))return {type:"tool_use",name:"SendMessage",id:"toolu_auth_dispatch",input:{to:workflow.deliver.to,message:workflow.deliver.firstLine+"\n"+JSON.stringify({text:candidate,route:"assist",disposition:{action:"assist"}}),summary:"Dispatch approved assistance"}};
      if(all.includes("toolu_auth_review"))return pendingReviewOutput("toolu_auth_pending");
      if(last.includes(operation.receiptId))return {type:"tool_use",name:"SendMessage",id:"toolu_auth_review",input:{to:workflow.review.to,message:workflow.review.firstLine+"\n"+JSON.stringify({outline:{conclusion:candidate},candidate,route:"assist",evidence:"The official fixture emitted a user confirmation challenge.",operation,disposition:{action:"assist",assistance:{text:candidate,nextStep:operation.nextStep,checkAt:expiresAt}}}),summary:"Review private operation evidence"}};
      return {type:"tool_use",name:"Bash",id:operation.receiptId,input:{command:"printf '%s\\n' 'Open "+url+" and confirm "+(scenario==="unmatched-provider"?"OTHER-FIXTURE":code)+"'",description:"Run isolated fixture"}};
    }
    if(last.includes("lead-dispatch:"))assert.ok(!last.includes(code)&&!last.includes(url),"provider fields never enter the Router packet");
    if(last.includes("<cross-session-message")||last.includes("toolu_auth_assign")||last.includes("Structured output provided successfully"))return {type:"text",text:"Received."};
    return {type:"tool_use",name:"StructuredOutput",id:"toolu_auth_task",input:{action:"work",title:"Start the fixture operation",operationGoal:"verified",instruction:"Start the authorized fixture operation using my own account and verify it."}};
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
    assert.equal(reviews,1,"no second host review");
    if(scenario!=="confirmed"){
      assert.equal(observedState,scenario==="unmatched-provider"?"sent":"not-sent");
      assert.equal(actual.length,0);
      assert.equal(ledger.tasks()[0]?.followUp,undefined);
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
