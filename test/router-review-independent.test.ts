import assert from "node:assert/strict";
import test from "node:test";
import { startService } from "../src/service.ts";
import { fixture } from "./sdk-fixture.ts";

for (const batch of [false, true]) test("Router outlines and directly sends its own reply; batch=" + batch, {timeout:60000}, async t => {
  const questions = ["What is the status of Blue Channel?", "What is the status of Red Channel?"];
  const replies = ["Blue Channel is ready.", "Red Channel is ready."];
  const seen:string[]=[];
  const f=await fixture(t,(req,n)=>{
    const current=JSON.stringify(req.messages.at(-1));
    assert.doesNotMatch(current,/<reply_reviewer_prefix>|router-reply-verdict:/);
    assert.doesNotMatch(JSON.stringify(req.system),/You are the independent authorization operation reviewer/);
    const decisions=questions.flatMap((q,i)=>current.includes(q)?[{position:i+1,decision:{action:"reply",outline:{recipient:"requester",conclusion:replies[i]},text:replies[i]}}]:[]);
    if (!decisions.length) return {type:"text",text:"Recorded."};
    const input=decisions.length>1 ? {action:"batch",decisions} : decisions[0]!.decision;
    return {type:"tool_use",id:"toolu_direct_"+n,name:"StructuredOutput",input};
  });
  const service=await startService({...f,adapters:[{id:"fixture",async send(intent){
    seen.push(intent.text); return {...intent,state:"sent",messageId:"reply-"+seen.length};
  }}]});
  try {
    for(let i=0;i<(batch?2:1);i++) service.channels.receive({channel:"fixture",conversationId:"room",messageId:"q"+i,senderId:"requester",kind:"message",text:questions[i]!,occurredAt:Date.now(),revision:"1"});
    for(let n=0;n<200 && seen.length<(batch?2:1);n++) await new Promise(r=>setTimeout(r,100));
    assert.deepEqual(seen,replies.slice(0,batch?2:1));
    assert.equal(service.app.snapshot().events?.filter(e=>(e.role === "review" || e.role === "goal-review")).length??0,0);
  } finally {await service.close();}
});
