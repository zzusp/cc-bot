import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { startService } from "../src/service.ts";
import { fixture } from "./sdk-fixture.ts";

for (const ask of [false, true]) test("independent reviewer reads the record and only asks Router when needed: " + ask, {timeout:60_000}, async t => {
  const evidence = "Fixture dispatch record says Blue Channel.";
  const supplement = "Fixture work uses the blue queue.";
  const draft = "New tickets go to Blue Channel" + (ask ? " and the blue queue." : ".");
  const inbox = "Which channel handles new tickets?";
  let path = "", router = "", question = "", sawRead = false, sawAnswer = false;
  const delivered: string[] = [];
  const f = await fixture(t, (request, n) => {
    const sys=JSON.stringify(request.system), last=JSON.stringify(request.messages.at(-1));
    if(last.includes("Structured output provided successfully") && !last.includes("<cross-session-message")) return {type:"text",text:"Done."};
    if(last.includes("toolu_review_answer")) return {type:"text",text:"I answered the reviewer."};
    if(sys.includes("independent outward reply reviewer")) {
      const tools=request.tools.map((v:{name:string})=>v.name);
      assert.ok(tools.includes("Read"));
      assert.ok(!tools.some((v:string)=>["Edit","Write","Bash"].includes(v)));
      if (last.includes("router-supplement:") && last.includes(supplement)) {
        sawAnswer=true;
      } else if (last.includes("[structured-output-enforce]") && ask && !sawAnswer) {
        return {type:"tool_use",id:"toolu_review_pending",name:"StructuredOutput",input:{accepted:false,reason:"Waiting for the clarification sent to Router"}};
      } else if (last.includes("toolu_review_question")) {
        return {type:"text",text:"Asked Router for the missing queue confirmation."};
      } else if (last.includes("toolu_review_record")) {
        assert.match(last,/Fixture dispatch record says Blue Channel/);
        sawRead=true;
        if (ask) {
          return {type:"tool_use",id:"toolu_review_question",name:"SendMessage",input:{to:router,
            message:"review-question:"+question+"\nWhich queue handles the new tickets?",summary:"Ask about the missing queue"}};
        }
      } else {
        assert.match(last,/router-reply-draft:/);
        assert.ok(last.includes(draft) && last.includes(inbox));
        const lookup=/SendMessage to (cc-[a-z0-9-]+)\. First line review-question:([a-f0-9-]+)/.exec(sys);
        assert.ok(lookup);
        [,router,question]=lookup as [string,string,string];
        assert.ok(!last.includes(evidence));
        return {type:"tool_use",id:"toolu_review_record",name:"Read",input:{file_path:path}};
      }
      return {type:"tool_use",id:"toolu_router_review_verdict",name:"SendMessage",input:{to:router,
        message:"router-reply-verdict:"+question+"\n"+JSON.stringify({accepted:true,reason:"Verified from the matching record and any needed clarification"}),summary:"Return verdict"}};
    }
    if (last.includes("<cross-session-message") && last.includes("review-question:"+question) && question) {
      assert.match(last,/Which queue handles the new tickets/);
      return {type:"tool_use",id:"toolu_review_answer",name:"SendMessage",input:{to:"cc-reply-review-"+question,
        message:"router-supplement:"+question+"\n"+supplement,summary:"Answer the reviewer's question"}};
    }
    return {type:"tool_use",id:"toolu_router_evidence_"+n,name:"StructuredOutput",input:{action:"reply",outline:{conclusion:draft},text:draft}};
  }, {customReplyReview:true});
  const service = await startService({...f,adapters:[{id:"fixture",async send(i){
    delivered.push(i.text);return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"approved"};
  }}]});
  try {
    path=join(service.knowledge.contactsEntriesDir,"fixture.md");
    await writeFile(path,"# Fixture contact\n\n"+evidence+"\n");
    await service.knowledge.refreshIndexes();
    service.channels.receive({channel:"fixture",conversationId:"room",messageId:"request",senderId:"requester",kind:"message",revision:"1",occurredAt:Date.now(),text:inbox});
    for(let i=0;i<240 && !delivered.length;i++) await new Promise(r=>setTimeout(r,150));
    assert.equal(sawRead,true,"the review obtained the original evidence, rather than relying on an author summary");
    assert.equal(sawAnswer,ask,"a direct native question is optional and its answer reaches the same reviewer");
    assert.deepEqual(delivered,[draft]);
  } finally { await service.close(); }
});
