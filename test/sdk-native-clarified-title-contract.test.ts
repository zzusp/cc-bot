import assert from "node:assert/strict";
import test from "node:test";
import {join} from "node:path";
import {writeFile} from "node:fs/promises";
import {fixture,preparedRouterSend} from "./sdk-fixture.ts";
import {startSession} from "../src/runtime.ts";
import {CCApplication} from "../src/application.ts";
import {ChannelGateway,ChannelStore} from "../src/channels/index.ts";
import {TaskLedger} from "../src/ledger/index.ts";

for(const viaControl of [false,true])test("material goal clarification changes the original card title while ordinary evidence does not: control="+viaControl,{timeout:90000},async t=>{
 const taskId="existing-task",source={channel:"fixture",conversationId:"room",messageId:"original"},seed="Seed the original task owner who remembers the broad work.";
 const oldTitle="Investigate broad work",newTitle="Investigate editor error logs",clarification="Actually, investigate only the editor error logs.",note="Here is one more reference note.",final="The scoped logs were checked.",ack="Got it. Keep the existing task.";
 const finding="Control confirmed the original task source and the clarified log scope.";let path="",controlReads=0,leadWork=0,classifications=0,routerNote=0;
 const sent:{text:string;replyTo?:string}[]=[];
 const f=await fixture(t,r=>{
  const all=JSON.stringify(r.messages),last=JSON.stringify(r.messages.at(-1)),sys=JSON.stringify(r.system);
  if(last.includes(seed)&&!all.includes(clarification))return {type:"text",text:"Original owner remembers the broad work."};
  const pub=preparedRouterSend(r,"toolu_title_assign");if(pub)return pub;
  if(last.includes("toolu_title_assign"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_title_ignore",input:{action:"ignore"}};
  if(sys.includes("independent team member")){
   assert.ok(all.includes(taskId));assert.ok(!r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send"));
   if(all.includes("toolu_title_control_result"))return {type:"text",text:"Facts returned"};
   if(!all.includes("toolu_title_control_read")){controlReads++;return {type:"tool_use",name:"Read",id:"toolu_title_control_read",input:{file_path:path}};}
   assert.ok(all.includes("existing-task; relevant editor error logs"));const to=sys.match(/assigned only to (cc-[a-z0-9-]+)/)?.[1];assert.ok(to);
   return {type:"tool_use",name:"SendMessage",id:"toolu_title_control_result",input:{to,message:finding,summary:"Scoped recorded facts"}};
  }
  if(r.tools?.some((x:any)=>x.name==="mcp__channel_gateway__send")){
   const schema=r.tools?.find((x:any)=>x.name==="StructuredOutput")?.input_schema;
   assert.ok(all.includes(seed),"actual original SDK session");
   if(schema?.properties?.kind&&schema?.properties?.action){
    assert.ok(all.includes(clarification));if(!all.includes("toolu_title_classify_read"))return {type:"tool_use",name:"Read",id:"toolu_title_classify_read",input:{file_path:path}};classifications++;assert.ok(all.includes("existing-task; relevant editor error logs"));return {type:"tool_use",name:"StructuredOutput",id:"toolu_title_classify",input:{kind:"clarification",action:"work",instruction:"Check only relevant logs.",updatedTitle:"  "+newTitle+"  "}};
   }
   assert.ok(all.includes(clarification));
   if(viaControl&&!all.includes("toolu_title_control_question")){const prefix=sys.match(/cc-member-[a-f0-9-]+-/)?.[0];assert.ok(prefix);return {type:"tool_use",name:"SendMessage",id:"toolu_title_control_question",input:{to:prefix+"control-facts",message:"Check the current task destination and clarified scope: "+taskId,summary:"Find existing task facts"}};}
   if(viaControl&&!all.includes(finding))return {type:"text",text:"Continue when the scoped facts return."};
   if(!all.includes("toolu_title_read")){leadWork++;return {type:"tool_use",name:"Read",id:"toolu_title_read",input:{file_path:path}};}
   assert.ok(all.includes("existing-task; relevant editor error logs"));
   if(!all.includes("toolu_title_final"))return {type:"tool_use",name:"mcp__channel_gateway__send",id:"toolu_title_final",input:{packet:JSON.stringify({text:final,route:"room",replyTo:"clarified",final:true,disposition:{action:"reply"}})}};
   assert.match(last,/title-confirmed/);return {type:"tool_use",name:"StructuredOutput",id:"toolu_title_complete",input:{decision:{kind:"complete",reason:final}}};
  }
  if(last.includes("<message>"+clarification+"</message>"))return {type:"tool_use",name:"StructuredOutput",id:"toolu_title_route",input:viaControl?{action:"task_message",taskId}:{action:"lead",taskId,updatedTitle:"  "+newTitle+"  ",instruction:"Check only relevant logs.",resultDelivery:"text"}};
  if(last.includes("<message>"+note+"</message>")){routerNote++;return {type:"tool_use",name:"StructuredOutput",id:"toolu_title_note",input:{action:"reply",taskId,text:ack,updatedTitle:"A wrong updated title for an ordinary reply"}};}
  return {type:"tool_use",name:"StructuredOutput",id:"toolu_title_idle",input:{action:"ignore"}};
 });
 path=join(f.workspace,"original-log-scope.txt");await writeFile(path,"existing-task; relevant editor error logs");
 let sid:string|undefined;for await(const e of startSession({...f,role:"lead",input:seed,maxTurns:2}))if(e.type==="result"&&e.subtype==="success")sid=e.session_id;assert.ok(sid);
 const ledger=new TaskLedger(join(f.dataDir,"tasks.sqlite")),store=new ChannelStore(join(f.dataDir,"channels.sqlite"));
 const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(i){sent.push({text:i.text,replyTo:i.replyTo});return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"title-confirmed-"+sent.length};}}]});const app=new CCApplication({...f,channels,ledger});
 try{
  const at=Date.now();store.receive({...source,senderId:"owner",text:oldTitle,kind:"message",revision:"1",occurredAt:at},at,true);ledger.createTask({id:taskId,title:oldTitle,source});ledger.record(taskId,{kind:"link-session",role:"lead",sessionId:sid});
  channels.receive({...source,messageId:"clarified",replyTo:"original",senderId:"owner",text:clarification,kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForControl();await app.waitForWork();
  for(let i=0;i<20&&ledger.task(taskId)?.phase!=="delivered";i++){await new Promise(resolve=>setTimeout(resolve,100));await app.poll();await app.waitForControl();await app.waitForWork();}
  let task=ledger.task(taskId)!;assert.equal(task.title,newTitle,JSON.stringify({task,events:app.snapshot().events.slice(0,25).map(e=>({kind:e.kind,state:e.state,code:e.code,label:e.label})),lastRequests:f.requests.slice(-5).map(r=>({sys:JSON.stringify(r.system).slice(0,240),last:JSON.stringify(r.messages.at(-1)).slice(0,800),schema:Object.keys(r.tools?.find((x:any)=>x.name==="StructuredOutput")?.input_schema?.properties??{})}))}));assert.equal(task.sessions.lead,sid);assert.equal(task.phase,"delivered");assert.equal(ledger.tasks().length,1);assert.equal(leadWork,1);assert.equal(classifications,viaControl?1:0);assert.equal(controlReads,viaControl?1:0);assert.equal(app.snapshot().tasks.find(x=>x.id===taskId)?.title,newTitle);assert.equal(ledger.events(taskId).filter(e=>e.kind==="add-source"&&e.updatedTitle===newTitle).length,1);
  channels.receive({...source,messageId:"evidence",replyTo:"clarified",senderId:"owner",text:note,kind:"message",revision:"1",occurredAt:Date.now()});await app.poll();await app.waitForControl();await app.waitForWork();
  task=ledger.task(taskId)!;assert.equal(task.title,newTitle);assert.equal(task.sessions.lead,sid);assert.equal(ledger.tasks().length,1);assert.equal(task.phase,"delivered");assert.equal(routerNote,1);assert.deepEqual(sent,[{text:final,replyTo:"clarified"},{text:ack,replyTo:"evidence"}]);assert.equal(await app.poll(),0);
 }finally{await app.close();store.close();ledger.close();}
});
