import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { startService } from "../src/service.ts";
import { fixture, routerReviewPacket, submitRouterReview } from "./sdk-fixture.ts";

for (const ask of [false, true]) test("the original Router consults Review, revises and sends once; clarification=" + ask, {timeout:60_000}, async t => {
  const evidence = "Fixture dispatch record says Blue Channel.";
  const supplement = "Fixture work uses the blue queue.";
  const first = "New tickets go to Red Channel.";
  const exact = "New tickets go to Blue Channel" + (ask ? " and the blue queue." : ".");
  const inbox = "Which channel handles new tickets?";
  const providerTurns:string[] = [], drafts:string[] = [], delivered:string[] = [];
  let path="", author="", reference="", reviewAddress="", sawRead=false, sawAnswer=false;
  const f=await fixture(t,(request,n)=>{
    const sys=JSON.stringify(request.system), last=JSON.stringify(request.messages.at(-1));
    if(last.includes("Structured output provided successfully")) return {type:"text",text:"Final decision."};
    if(sys.includes("independent outward reply reviewer")) {
      const packet=routerReviewPacket(request);
      if (packet) {
        drafts.push(packet.draft);
        assert.deepEqual(packet.context,{original:inbox,quote:"The dispatch sheet is the authoritative record."});
        author=/SendMessage to (cc-[a-z0-9-]+)/.exec(sys)?.[1]??"";
        assert.ok(author);
        reference=packet.verdict.reference.slice("router-reply-verdict:".length);
        reviewAddress="cc-reply-review-"+reference;
        if(packet.draft===first) return {type:"tool_use",id:"toolu_review_record",name:"Read",input:{file_path:path}};
        assert.equal(packet.draft,exact);
        return verdict(true,"The revised message matches the record and verified facts.");
      }
      if(last.includes('toolu_review_record')) {
        assert.match(last,/Fixture dispatch record says Blue Channel/);
        sawRead=true;
        if(ask) return {type:"tool_use",id:"toolu_review_question",name:"SendMessage",input:{to:author,
          message:"review-question:"+reference+"\nWhich queue handles the new tickets?",summary:"Ask about the missing queue"}};
        return verdict(false,"The checked record says Blue Channel, not Red Channel.");
      }
      if(last.includes("router-supplement:") && last.includes(supplement)) {
        sawAnswer=true;
        return verdict(false,"Use Blue Channel and the verified blue queue.");
      }
      if(last.includes("toolu_review_question")) return {type:"text",text:"Asked the Router for the missing fact."};
      return {type:"text",text:"Finished."};
    }
    assert.doesNotMatch(last,/reply-review-publication|reply-revision/,"no host-authored send or revision turn");
    const context={original:inbox,quote:"The dispatch sheet is the authoritative record."};
    if (last.includes("<reply_reviewer_prefix>")) {
      providerTurns.push("original");
      return submitRouterReview(request,first,"first",context);
    }
    if (last.includes("<cross-session-message") && last.includes("review-question:")) {
      providerTurns.push("clarify");
      return {type:"tool_use",id:"toolu_answer_peer",name:"SendMessage",input:{to:reviewAddress,
        message:"router-supplement:"+reference+"\n"+supplement,summary:"Give the reviewer the observed fact"}};
    }
    if(last.includes("<cross-session-message") && last.includes("router-reply-verdict:")) {
      if(last.includes("not Red Channel") || last.includes("verified blue queue")) {
        assert.equal(delivered.length,0);
        providerTurns.push("revise");
        return submitRouterReview(request,exact,"revised",context);
      }
      assert.match(last,/The revised message matches/);
      providerTurns.push("final");
      return {type:"tool_use",id:"toolu_final_"+n,name:"StructuredOutput",input:{action:"reply",text:exact,outline:{conclusion:exact}}};
    }
    return {type:"tool_use",id:"toolu_unexpected_"+n,name:"StructuredOutput",input:{action:"ignore"}};

    function verdict(accepted:boolean, reason:string) {
      return {type:"tool_use",id:"toolu_router_review_verdict",name:"SendMessage",input:{to:author,
        message:"router-reply-verdict:"+reference+"\n"+JSON.stringify({accepted,reason}),summary:"Return the independent verdict"}};
    }
  },{customReplyReview:true});
  const service=await startService({...f,adapters:[{id:"fixture",async send(i) {
    delivered.push(i.text);
    return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"sent"};
  }}]});
  try {
    path=join(service.knowledge.contactsEntriesDir,"fixture.md");
    await writeFile(path,"# Fixture contact\n\n"+evidence+"\n");
    await service.knowledge.refreshIndexes();
    service.channels.receive({channel:"fixture",conversationId:"room",messageId:"request",senderId:"requester",kind:"message",revision:"1",occurredAt:Date.now(),text:inbox});
    for(let i=0;i<220 && !delivered.length;i++) await new Promise(r=>setTimeout(r,100));
    const observed=JSON.stringify({sawRead,sawAnswer,drafts,providerTurns,delivered});
    assert.equal(sawRead,true,observed);
    assert.equal(sawAnswer,ask);
    assert.deepEqual(drafts,[first,exact],observed);
    assert.deepEqual(providerTurns,ask ? ["original","clarify","revise","final"] : ["original","revise","final"]);
    assert.deepEqual(delivered,[exact],observed);
  } finally { await service.close(); }
});
