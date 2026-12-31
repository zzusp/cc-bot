import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {fixture} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

test("two explicit console task selections in one intake reach their own original native Leads without Router planning",{timeout:60000},async t=>{
  const cases=[{id:"first-selected",seed:"Seed first selected fixture",input:"Continue selected alpha calculation.",file:"alpha.txt",expected:"Alpha total: 17.",messageId:"alpha-input"},{id:"second-selected",seed:"Seed second selected fixture",input:"Continue selected beta calculation.",file:"beta.txt",expected:"Beta total: 31.",messageId:"beta-input"}];
  let routerCalls=0;const sent:{id:string;text:string;replyTo?:string;channel:string;room:string}[]=[];
  const f=await fixture(t,r=>{
    const last=JSON.stringify(r.messages.at(-1)),all=JSON.stringify(r.messages);
    const selected=cases.find(x=>all.includes(x.seed)&&all.includes(x.input));
    if(r.tools?.some((t:any)=>t.name==="mcp__channel_gateway__send")){
      assert.ok(selected,"actual Lead receives the input for its own original session");
      const readId="toolu_selected_read_"+selected.id,sendId="toolu_selected_send_"+selected.id;
      if(!all.includes(readId))return {type:"tool_use",id:readId,name:"Read",input:{file_path:join(f.workspace,selected.file)}};
      assert.match(all,new RegExp(selected.expected.replace(".","\\.")));
      if(!all.includes(sendId))return {type:"tool_use",id:sendId,name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:selected.expected,route:"primary",replyTo:selected.messageId,final:true,disposition:{action:"reply"}})}};
      assert.match(last,/batch-selected-confirmed/);return {type:"tool_use",id:"toolu_selected_done_"+selected.id,name:"StructuredOutput",input:{decision:{kind:"complete",reason:selected.expected}}};
    }
    if(cases.some(x=>last.includes(x.seed)))return {type:"text",text:"Ready."};
    routerCalls++;
    // Router model availability and its judgment must be irrelevant for both explicitly selected tasks.
    throw Error("Router may not re-decide explicitly selected console tasks");
  });
  const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");
  const adapter=(id:string)=>({id,async send(i:any){sent.push({id:i.id,text:i.text,replyTo:i.replyTo,channel:id,room:i.conversationId});return {id:i.id,channel:id,conversationId:i.conversationId,state:"sent" as const,messageId:"batch-selected-confirmed-"+sent.length};}});
  const channels=new ChannelGateway({store,adapters:[adapter("fixture"),adapter("web")]});const app=new CCApplication({...f,channels,ledger});const original=new Map<string,string>();
  try{
    for(const x of cases){
      await writeFile(join(f.workspace,x.file),x.expected);
      let sessionId:string|undefined;for await(const e of startSession({...f,role:"lead",input:x.seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sessionId=e.session_id;
      assert.ok(sessionId);original.set(x.id,sessionId);
      const source={channel:"fixture",conversationId:x.id,messageId:"request-"+x.id};const at=Date.now()-30000;
      store.receive({...source,senderId:"owner",text:x.seed,kind:"message",revision:"1",occurredAt:at},at,true);
      ledger.createTask({id:x.id,title:x.seed,source,at:new Date(at).toISOString()});ledger.record(x.id,{kind:"link-session",role:"lead",sessionId});
    }
    for(const x of cases)channels.receive({channel:"web",conversationId:"primary",messageId:x.messageId,senderId:"console-operator",text:x.input,operatorTaskInput:{taskId:x.id,sessionId:original.get(x.id)!},occurredAt:Date.now(),kind:"message",revision:"1"});
    await app.poll();await app.waitForWork();assert.equal(routerCalls,0);assert.equal(ledger.tasks().length,2);assert.equal(sent.length,2);
    for(const x of cases){const task=ledger.task(x.id)!;assert.equal(task.sessions.lead,original.get(x.id));assert.equal(task.phase,"delivered",JSON.stringify({task,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(task.interruption,undefined);const actual=sent.find(s=>s.text===x.expected)!;assert.deepEqual([actual.channel,actual.room,actual.replyTo],["web","primary",x.messageId]);assert.equal(ledger.receipt(task.delivery!.receiptId)?.id,actual.id);}
    assert.equal(store.pendingCount(),0);
  }finally{await app.close();store.close();ledger.close();}
});

test("same selected task receives both console instructions in order, with one native execution and final delivery",{timeout:60000},async t=>{
  const taskId="batched-selected-same",seed="Seed the same explicitly selected task",first="Use the alpha calculation.",second="Correction: use only the beta calculation.",expected="Beta total: 31.";
  let routerCalls=0,reads=0;const sent:{text:string;replyTo?:string}[]=[];
  const f=await fixture(t,r=>{
    const last=JSON.stringify(r.messages.at(-1)),all=JSON.stringify(r.messages);
    if(r.tools?.some((t:any)=>t.name==="mcp__channel_gateway__send")){
      assert.match(all,/Use the alpha calculation/);assert.match(all,/Correction: use only the beta calculation/);
      if(!all.includes("toolu_latest_selected_data")){reads++;return {type:"tool_use",id:"toolu_latest_selected_data",name:"Read",input:{file_path:join(f.workspace,"beta.txt")}};}
      assert.match(all,/Beta total: 31/);
      if(!all.includes("toolu_latest_selected_send"))return {type:"tool_use",id:"toolu_latest_selected_send",name:"mcp__channel_gateway__send",input:{packet:JSON.stringify({text:expected,route:"primary",replyTo:"beta-update",final:true,disposition:{action:"reply"}})}};
      assert.match(last,/latest-confirmed/);return {type:"tool_use",id:"toolu_latest_selected_done",name:"StructuredOutput",input:{decision:{kind:"complete",reason:expected}}};
    }
    if(last.includes(seed))return {type:"text",text:"Ready."};routerCalls++;throw Error("Router may not re-decide explicit task batch");
  });
  await writeFile(join(f.workspace,"beta.txt"),expected);
  let sessionId:string|undefined;for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sessionId=e.session_id;assert.ok(sessionId);
  const store=new ChannelStore(":memory:"),ledger=new TaskLedger(":memory:");
  const channels=new ChannelGateway({store,adapters:[{id:"web",async send(i){sent.push({text:i.text,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"latest-confirmed"};}}]});const app=new CCApplication({...f,channels,ledger});
  try{
    const source={channel:"web",conversationId:"primary",messageId:"original"};const at=Date.now()-30000;
    store.receive({...source,senderId:"console-operator",text:seed,kind:"message",revision:"1",occurredAt:at},at,true);
    ledger.createTask({id:taskId,title:"Selected same task",source,at:new Date(at).toISOString()});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId});
    for(const [messageId,text] of [["alpha-input",first],["beta-update",second]])channels.receive({channel:"web",conversationId:"primary",messageId,senderId:"console-operator",text,operatorTaskInput:{taskId,sessionId},occurredAt:Date.now(),kind:"message",revision:"1"});
    await app.poll();await app.waitForWork();const task=ledger.task(taskId)!;
    assert.equal(routerCalls,0);assert.equal(reads,1);assert.equal(task.sessions.lead,sessionId);assert.equal(ledger.tasks().length,1);
    assert.equal(task.phase,"delivered",JSON.stringify({task,sent,events:app.snapshot().events.filter(e=>e.state==="failed")}));
    assert.equal(ledger.events(taskId).filter(e=>e.kind==="start").length,1);
    assert.deepEqual(sent,[{text:expected,replyTo:"beta-update"}]);assert.deepEqual(task.requirementSources?.map(s=>s.messageId),["alpha-input","beta-update"]);assert.equal(store.pendingCount(),0);
  }finally{await app.close();store.close();ledger.close();}
});
