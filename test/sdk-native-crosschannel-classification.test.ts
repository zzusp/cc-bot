import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

test("the original native Lead classifies cross-channel status, note and question, then revises and resumes only the intended task",{timeout:90000},async t=>{
 const taskId="task-message-transfer",source={channel:"web",conversationId:"primary",messageId:"original"},seed="Seed the original deployment Lead.";
 const status="Is work still queued?",note="Here is the reference note, no action needed.",clarification="Does this still use revision A?",change="Switch to revision B.",resume="The blocker is resolved. Continue revision B.";
 const inputs={status,note,clarification,change,resume};const classify=["status","note","clarification","resume"] as const;let path="",executions=0,currentName:keyof typeof inputs="status";
 const classifications:string[]=[],sent:{text:string;channel:string;replyTo?:string}[]=[];
 const f=await fixture(t,(r,i)=>{
  const last=JSON.stringify(r.messages.at(-1)),all=JSON.stringify(r.messages);
  if(last.includes(seed)&&!Object.values(inputs).some(v=>all.includes(v)))return {type:"text",text:"Original deployment context retained."};
  const pub=preparedRouterSend(r,"toolu_transfer_assign_"+i);if(pub)return pub;
  if(last.includes("toolu_transfer_assign_"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_transfer_idle_"+i,input:{action:"ignore"}};
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   assert.ok(all.includes(seed));const schema=r.tools?.find((x:any)=>x.name==="StructuredOutput")?.input_schema;
   const name=currentName;assert.ok(all.includes(inputs[name]));
   if(schema?.properties?.kind&&schema?.properties?.action){
    assert.ok(classify.includes(name as any),name);const readId="toolu_transfer_classify_read_"+name;
    if(!all.includes(readId)){classifications.push(name);return {type:"tool_use",name:"Read",id:readId,input:{file_path:path}};}
    if(name==="resume")return {type:"tool_use",name:"StructuredOutput",id:"toolu_transfer_resume",input:{kind:"request",action:"work",instruction:"Continue revision B."}};
    if(name==="note")return {type:"tool_use",name:"StructuredOutput",id:"toolu_transfer_note",input:{kind:"supplement",action:"observe"}};
    const reply=name==="status"?"It is queued.":"Yes, revision A.",sendId="toolu_transfer_status_"+name;
    if(!all.includes(sendId))return {type:"tool_use",name:"mcp__channel_gateway__send",id:sendId,input:{packet:JSON.stringify({text:reply,route:"other-private",replyTo:name,final:false,disposition:{action:"reply"}})}};
    assert.match(last,/transfer-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_transfer_classification_"+name,input:{kind:name==="status"?"status":"clarification",action:"observe"}};
   }
   assert.ok(name==="change"||name==="resume",name);
   const rd="toolu_transfer_work_read_"+name,fin="toolu_transfer_work_final_"+name;
   const result=name==="change"?"Revision B verified.":"Updated revision B verified.";
   if(!all.includes(rd)){executions++;return {type:"tool_use",name:"Read",id:rd,input:{file_path:path}};}
   if(!all.includes(fin))return {type:"tool_use",name:"mcp__channel_gateway__send",id:fin,input:{packet:JSON.stringify({text:result,route:"other-private",replyTo:name,final:true,disposition:{action:"reply"}})}};
   assert.match(last,/transfer-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_transfer_complete_"+name,input:{decision:{kind:"complete",reason:result}}};
  }
  const name=Object.entries(inputs).find(([,v])=>last.includes("<message>"+v+"</message>"))?.[0];
  if(name){currentName=name as keyof typeof inputs;return {type:"tool_use",name:"StructuredOutput",id:"toolu_transfer_route_"+name,input:name==="change"?{action:"lead",taskId,updatedTitle:"Deploy revision B",instruction:"Use revision B.",resultDelivery:"text"}:{action:name==="status"?"task_progress":"task_message",taskId}};}
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_transfer_other",input:{action:"ignore"}};
 });
 path=join(f.workspace,"revision.txt");await writeFile(path,"Verified synthetic revision context: A; revised B.");
 let sid:string|undefined;for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
 const channels=new ChannelGateway({store,adapters:["web","second"].map(id=>({id,async send(i:any){sent.push({channel:id,text:i.text,replyTo:i.replyTo});return {id:i.id,channel:id,conversationId:i.conversationId,state:"sent" as const,messageId:"transfer-confirmed-"+sent.length};}}))});const app=new CCApplication({...f,channels,ledger});
 try{
  const at=Date.now();store.receive({...source,senderId:"console-operator",text:"Deploy revision A.",kind:"message",revision:"1",occurredAt:at},at,true);ledger.createTask({id:taskId,title:"Deploy revision A",source});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:sid});
  const add=async(name:keyof typeof inputs,want:number)=>{channels.receive({channel:"second",conversationId:"other-private",messageId:name,senderId:"owner",text:inputs[name],kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForControl();await app.waitForWork();for(let i=0;i<20&&(sent.length<want||store.pendingCount()>0);i++){await new Promise(resolve=>setTimeout(resolve,100));await app.poll();await app.waitForWork();}};
  await add("status",1);await add("note",1);await add("clarification",2);assert.deepEqual(sent.map(x=>[x.channel,x.replyTo,x.text]),[["second","status","It is queued."],["second","clarification","Yes, revision A."]],JSON.stringify({classifications,currentName,events:app.snapshot().events.filter(e=>e.state==="failed")}));assert.equal(ledger.task(taskId)?.requirementSources,undefined);
  await add("change",3);assert.deepEqual(classifications,["status","note","clarification"]);assert.equal(executions,1);assert.equal(ledger.task(taskId)?.title,"Deploy revision B");assert.deepEqual(ledger.task(taskId)?.requirementSources?.map(x=>x.messageId),["change"]);
  await add("resume",4);assert.deepEqual(classifications,["status","note","clarification","resume"]);assert.equal(executions,2);assert.equal(ledger.tasks().length,1);assert.equal(ledger.task(taskId)?.sessions.lead,sid);assert.equal(ledger.task(taskId)?.phase,"delivered");assert.deepEqual(sent.slice(2).map(x=>[x.channel,x.replyTo,x.text]),[["second","change","Revision B verified."],["second","resume","Updated revision B verified."]]);
 }finally{await app.close();store.close();ledger.close();}
});
