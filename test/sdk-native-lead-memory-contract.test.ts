import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {readFile,writeFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";
import {openKnowledge} from "../src/knowledge/index.ts";

for(const complete of [true,false])test("native Lead verifies and corrects durable memory even before task completion: "+complete,{timeout:60000},async t=>{
  const first="Compare the verified source fixture.",second="Check another comparison using the current durable method.";
  const old="Use display labels for comparison.",current="Use the immutable key for comparison.";
  const report=complete?"Verified: names can repeat, so match by key.":"Verified the method; waiting for the fixture publisher's next export.";
  const applied="For the second comparison, use the immutable key.";
  const checkAt="2090-01-01T00:00:00.000Z";let evidencePath="",memoryPath="",edits=0,reads=0,reviewFindings=0;
  const finding="The durable comparison method is verified, but the next export is not yet available; the task goal remains incomplete."
  const sent:{id:string;text:string;room:string}[]=[];
  const f=await fixture(t,r=>{
    const last=JSON.stringify(r.messages.at(-1)),all=JSON.stringify(r.messages),sys=JSON.stringify(r.system);
    const schema=r.tools?.find((tool:any)=>tool.name==="StructuredOutput")?.input_schema;
    const d=(id:string,input:object)=>({type:"tool_use",name:"StructuredOutput",id,input});
    const snd=(id:string,text:string,final:boolean)=>({type:"tool_use",name:"mcp__channel_gateway__send",id,input:{packet:JSON.stringify({text,route:"room",final,disposition:{action:"reply"}})}});
    if(schema?.properties?.goalStatus||schema?.properties?.authorizationHandoffApproved)throw Error("No automatic Review is needed to maintain verified memory");
    if(sys.includes("independent team member")){
      if(all.includes("toolu_memory_finding"))return {type:"text",text:"Finding returned."};
      assert.match(all,/next export/);reviewFindings++;const to=sys.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);
      return {type:"tool_use",name:"SendMessage",id:"toolu_memory_finding",input:{to,message:finding,summary:"Independent goal evidence remains partial"}};
    }
    const pub=preparedRouterSend(r,"toolu_memory_publish");if(pub)return pub;
    if(r.tools?.some((tool:any)=>tool.name==="mcp__channel_gateway__send")){
      if(last.includes("Structured output provided successfully")&&!last.includes("<cross-session-message"))return {type:"text",text:"Recorded."};
      if(all.includes(second)&&!all.includes("toolu_memory_evidence")){
        if(!all.includes("toolu_memory_apply")){reads++;return {type:"tool_use",name:"Read",id:"toolu_memory_apply",input:{file_path:memoryPath}};}
        assert.ok(all.includes(current));assert.ok(!all.includes(old));
        if(!all.includes("toolu_memory_second_send"))return snd("toolu_memory_second_send",applied,true);
        assert.match(last,/memory-receipt/);return d("toolu_memory_second_done",{decision:{kind:"complete",reason:applied}});
      }
      if(!all.includes("toolu_memory_evidence"))return {type:"tool_use",name:"Read",id:"toolu_memory_evidence",input:{file_path:evidencePath}};
      assert.match(all,/two records share the same display label/);
      if(!all.includes("toolu_memory_existing"))return {type:"tool_use",name:"Read",id:"toolu_memory_existing",input:{file_path:memoryPath}};
      if(!all.includes("toolu_memory_edit")){assert.ok(all.includes(old));edits++;return {type:"tool_use",name:"Edit",id:"toolu_memory_edit",input:{file_path:memoryPath,old_string:old,new_string:current}};}
      if(!complete&&!all.includes("toolu_memory_review")){
        const prefix=sys.match(/cc-member-[a-f0-9-]+-/)![0];return {type:"tool_use",name:"SendMessage",id:"toolu_memory_review",input:{to:prefix+"goal-review",message:"Review goal completion: the comparison method is verified, but the next export is not available.",summary:"Check current goal evidence"}};
      }
      if(!complete&&!all.includes(finding))return {type:"text",text:"Continue when the independent finding returns."};
      if(!all.includes("toolu_memory_first_send"))return snd("toolu_memory_first_send",report,complete);
      assert.match(last,/memory-receipt/);
      return d("toolu_memory_first_done",complete?{decision:{kind:"complete",reason:report}}:{decision:{kind:"wait",reason:report},update:{action:"follow_up",plan:{kind:"time",trigger:"automatic",condition:"Next fixture publisher export",assignee:"Fixture publisher",nextStep:"Read the next export",checkAt}}});
    }
    if(last.includes("<message>"+second+"</message>"))return d("toolu_memory_second_route",{action:"lead",title:"Second comparison",instruction:second});
    if(last.includes("<message>"+first+"</message>"))return d("toolu_memory_first_route",{action:"lead",title:"Verified comparison",instruction:first});
    return d("toolu_memory_ignore",{action:"ignore"});
  });
  const knowledge=await openKnowledge(f.dataDir);
  memoryPath=join(knowledge.memoryEntriesDir,"comparison-method.md");evidencePath=join(f.workspace,"verified-evidence.txt");
  await writeFile(memoryPath,"# Comparison method\n\n> Compare the source records.\n\nSummary: "+old+"\n");await knowledge.refreshIndexes();
  await writeFile(evidencePath,"Verified native fixture: two records share the same display label, but have different immutable keys.");
  const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({id:i.id,text:i.text,room:i.conversationId});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"memory-receipt-"+sent.length};}}]});
  const app=new CCApplication({...f,channels,ledger,resources:async role=>{const {guidance,hooks,additionalDirectories}=knowledge.session(role);return {sdk:{additionalDirectories:[...additionalDirectories,f.workspace]},indexes:[guidance],hooks};}});
  const receive=(id:string,text:string)=>channels.receive({channel:"fixture",conversationId:"room",messageId:id,senderId:"owner",text,occurredAt:Date.now(),kind:"message",revision:"1"});
  try{
    receive("first",first);await app.poll();await app.waitForWork();
    const original=ledger.tasks()[0]!;assert.equal(edits,1);assert.equal(reviewFindings,complete?0:1);assert.equal(original.phase,complete?"delivered":"running",JSON.stringify({original,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));
    if(!complete)assert.equal(original.followUp?.plan.checkAt,checkAt);
    assert.match(await readFile(memoryPath,"utf8"),/Use the immutable key/);assert.doesNotMatch(await readFile(memoryPath,"utf8"),/Use display labels/);
    assert.match(await knowledge.readMemoryIndex(),/comparison-method/);
    receive("second",second);await app.poll();await app.waitForWork();
    const next=ledger.tasks().find(x=>x.id!==original.id)!;assert.equal(ledger.tasks().length,2);assert.equal(reads,1);assert.equal(next.phase,"delivered");
    assert.notEqual(next.sessions.lead,original.sessions.lead);assert.deepEqual(sent.map(s=>s.text),[report,applied]);assert.equal(ledger.task(original.id)?.phase,complete?"delivered":"running");
  }finally{await app.close();store.close();ledger.close();}
});

