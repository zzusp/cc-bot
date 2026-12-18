import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";

test("a Web direct reply and its revision carry only selected tool evidence to review", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-router-review-evidence-"));
  const store = new ChannelStore(":memory:");
  const ledger = new TaskLedger(":memory:");
  const sent: string[] = [];
  const reviews: string[][] = [];
  const facts = ["Primary profile lists DingTalk", "Secondary profile lists Fixer"];
  const secret = "password: fixture-private";
  const channels = new ChannelGateway({store, adapters:[{id:"web", async send(intent) {
    sent.push(intent.text);
    return {id:intent.id,state:"sent",channel:intent.channel,conversationId:intent.conversationId,messageId:"approved"};
  }}]});
  const app = new CCApplication({workspace:dir,dataDir:dir,ledger,channels,run:async (options,turn,observe)=>{
    let output: Record<string, unknown>;
    if (options.role === "review") {
      reviews.push(turn.currentFacts ?? []);
      output = reviews.length === 1 ? {accepted:false,reason:"Answer without claiming a merge"} : {accepted:true,reason:"Verified"};
    } else if (turn.event === "reply-revision") {
      assert.ok(facts.every(fact => turn.currentFacts?.some(line => line.includes(fact))));
      output = {action:"reply",text:"Two accounts were listed; this does not confirm a merge."};
    } else {
      observe?.({type:"assistant",message:{content:[{type:"tool_use",name:"Read",id:"read-accounts",input:{}}]}} as unknown as SDKMessage);
      observe?.({type:"user",message:{content:[{type:"tool_result",tool_use_id:"read-accounts",content:["1 " + facts[0], "2 " + facts[1], secret].join("\n")}]}} as unknown as SDKMessage);
      output = {action:"reply",text:"Two accounts were merged.",reviewEvidence:[...facts,secret,"Invented verified outcome"]};
    }
    return {sessionId:options.role+"-fixture",text:"",output,durationMs:1,usage:{inputTokens:1,outputTokens:1}};
  }});
  t.after(async()=>{await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  channels.receive({channel:"web",conversationId:"primary",messageId:"request",senderId:"console-operator",revision:"1",
    kind:"message",occurredAt:Date.now(),text:"Why do these two profiles have the same name?"});
  assert.equal(await app.poll(),1);
  assert.equal(reviews.length,2);
  for (const review of reviews) {
    assert.deepEqual(review.filter(line=>line.startsWith("Observed Router tool excerpt")), facts.map(fact =>
      "Observed Router tool excerpt (Read): " + JSON.stringify(fact)));
    assert.doesNotMatch(review.join("\n"), /fixture-private|Invented verified outcome/);
  }
  assert.deepEqual(sent,["Two accounts were listed; this does not confirm a merge."]);
});
