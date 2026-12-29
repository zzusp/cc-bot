import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp,mkdir,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join,sep} from "node:path";
import {pathToFileURL} from "node:url";
import {createServer} from "node:http";
import {once} from "node:events";
import {setTimeout as delay} from "node:timers/promises";
import {DatabaseSync} from "node:sqlite";
import {TaskLedger} from "../src/ledger/index.ts";
import {ChannelStore} from "../src/channels/store.ts";
import {ConsoleHistory} from "../src/console/history.ts";
import {openConsoleChanges} from "../src/console/changes.ts";
import {openLegacyConsole} from "../src/console/web.ts";
import {createWebAPI} from "../src/console/web-api.ts";

const message={channel:"fixture",conversationId:"room",messageId:"in-1",senderId:"operator",kind:"message" as const,revision:"original",occurredAt:Date.now(),text:"private fixture text"};
const source={channel:message.channel,conversationId:message.conversationId,messageId:message.messageId};

test("authenticated console change stream emits scoped committed changes, not unchanged rows or cursor updates", {timeout:30000}, async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-console-changes-"));
  const ledger=new TaskLedger(join(dir,"tasks.sqlite")),store=new ChannelStore(join(dir,"channels.sqlite")),history=new ConsoleHistory(join(dir,"console.sqlite"));
  const writer=new DatabaseSync(join(dir,"tasks.sqlite"));
  const channelWriter=new DatabaseSync(join(dir,"channels.sqlite"));
  let connected=false;
  const web=createWebAPI({
    ledger,channels:{store},history,dataDir:dir,workspace:dir,knowledge:{skillsDir:dir},
    adapters:[{id:"fixture"}],options:{channelStatus:()=>({connected,degraded:false})}
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const monitor=openConsoleChanges(dir,web.changeState);
  const assets=join(dir,"assets-root");
  await mkdir(join(assets,"assets"),{recursive:true});
  await writeFile(join(assets,"index.html"),"<html>fixture</html>");
  const handler=(await openLegacyConsole(pathToFileURL(assets+sep),{api:web.api,appearance:web.appearance,token:"fixture-only",changes:monitor}))!;
  const server=createServer((req,res)=>{void handler(req,res,new URL(req.url!,"http://"+req.headers.host),"http://"+req.headers.host);});
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port;
  t.after(async()=>{
    handler.close();monitor.close();server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    channelWriter.close();writer.close();history.close();store.close();ledger.close();
    await rm(dir,{recursive:true,force:true});
  });
  const login=async()=>{
    const response=await fetch(url+"/api/login",{method:"POST",headers:{"content-type":"application/json",origin:url},body:JSON.stringify({token:"fixture-only"})});
    assert.equal(response.status,200);
    return {cookie:response.headers.get("set-cookie")!.split(";")[0]!,csrfToken:(await response.json()).csrfToken as string};
  };
  assert.equal((await fetch(url+"/api/changes")).status,401);
  const auth=await login();
  const connect=async(cookie:string)=>{
    const response=await fetch(url+"/api/changes",{headers:{cookie}});
    assert.equal(response.status,200);
    assert.match(response.headers.get("content-type")!,/^text\/event-stream/);
    assert.equal(response.headers.get("x-accel-buffering"),"no");
    const reader=response.body!.getReader(),decoder=new TextDecoder();
    const frames:{event:string;data:any}[]=[];
    let ended=false;
    void (async()=>{
      let buffer="";
      try {
        while(true){
          const {done,value}=await reader.read();
          if(done)break;
          buffer+=decoder.decode(value,{stream:true});
          let i:number;
          while((i=buffer.indexOf("\n\n"))>=0){
            const frame=buffer.slice(0,i);buffer=buffer.slice(i+2);
            const event=/^event: (.*)$/m.exec(frame)?.[1];
            const data=/^data: (.*)$/m.exec(frame)?.[1];
            if(event&&data)frames.push({event,data:JSON.parse(data)});
          }
        }
      }finally{ended=true;}
    })();
    const wait=async(check:()=>boolean)=>{
      for(let i=0;i<100&&!check();i++)await delay(100);
      assert.ok(check(),JSON.stringify(frames));
    };
    await wait(()=>frames[0]?.event==="ready");
    return{frames,wait,ended:()=>ended};
  };
  const stream=await connect(auth.cookie);
  const changes=()=>stream.frames.filter(x=>x.event==="change");
  // An ingestion heartbeat/cursor transaction and no-op writes are not changes.
  store.recovered("fixture","room",1,[]);
  await stream.wait(()=>stream.frames.some(f=>f.event==="heartbeat"));
  assert.deepEqual(changes(),[]);
  ledger.createTask({id:"first",title:"private task title",source});
  await stream.wait(()=>changes().length===1);
  assert.deepEqual(changes()[0]!.data,{scopes:["tasks"]});
  writer.prepare("UPDATE tasks SET body=body WHERE id=?").run("first");
  writer.exec("BEGIN; UPDATE tasks SET body=json_set(body,'$.title','rolled back'); ROLLBACK");
  channelWriter.prepare("UPDATE channel_cursor SET recovered_through=2").run();
  await delay(1200);
  assert.equal(changes().length,1);
  // A real mutation from a separate Control SQLite connection is detected.
  writer.prepare("UPDATE tasks SET body=json_set(body,'$.title','private revised title') WHERE id=?").run("first");
  await stream.wait(()=>changes().length===2);
  assert.deepEqual(changes()[1]!.data,{scopes:["tasks"]});
  store.receive(message);
  await stream.wait(()=>changes().length===3);
  assert.deepEqual(changes()[2]!.data,{scopes:["channels"]});
  history.append([{id:"sdk-result",kind:"session.result",role:"router",at:new Date().toISOString(),label:"private execution content"}]);
  await stream.wait(()=>changes().length===4);
  assert.deepEqual(changes()[3]!.data,{scopes:["execution"]});
  ledger.saveSchedule({id:"schedule-1",instruction:"private schedule",checkAt:new Date().toISOString(),enabled:true,taskId:null});
  await stream.wait(()=>changes().length===5);
  assert.deepEqual(changes()[4]!.data,{scopes:["schedules"]});
  connected=true;
  await stream.wait(()=>changes().length===6);
  assert.deepEqual(changes()[5]!.data,{scopes:["connections"]});
  assert.doesNotMatch(JSON.stringify(stream.frames),/private|fixture-only|csrfToken/);
  const logout=await fetch(url+"/api/logout",{method:"POST",headers:{cookie:auth.cookie,"content-type":"application/json","x-csrf-token":auth.csrfToken,origin:url},body:"{}"});
  assert.equal(logout.status,200);
  await stream.wait(stream.ended);
  assert.equal((await fetch(url+"/api/changes",{headers:{cookie:auth.cookie}})).status,401);
  const second=await login(),secondStream=await connect(second.cookie);
  handler.close();
  await secondStream.wait(secondStream.ended);
});

test("overview summary matches full running count without projecting tasks or channels; conversation detail matches list DTO",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-console-summary-"));
  const ledger=new TaskLedger(join(dir,"tasks.sqlite")),store=new ChannelStore(join(dir,"channels.sqlite"));
  t.after(async()=>{store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  for(const id of ["running","recovering","interrupted","closed","queued"]) ledger.createTask({id,title:id,source});
  for(const id of ["running","recovering","interrupted","closed"])ledger.record(id,{kind:"start"});
  for(const id of ["recovering","interrupted"])ledger.record(id,{kind:"interrupted",reason:"disconnected"});
  ledger.record("closed",{kind:"close",reason:"cancelled"});
  store.receive(message);
  store.receive({...message,channel:"single",conversationId:"older-address",messageId:"historical-single"});
  const {api}=createWebAPI({
    ledger,channels:{store},app:{isRecoveringInterruption:(id:string)=>id==="recovering"},dataDir:dir,workspace:dir,
    knowledge:{skillsDir:dir},adapters:[{id:"fixture"},{id:"single",singleConversation:{id:"single",name:"Single channel"}},{id:"dingtalk"}],options:{env:{CC_DINGTALK_SUBSCRIPTIONS:JSON.stringify([{conversationId:"configured-room",kind:"group"}])}}
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const get=async(path:string,query="")=>(await api({path,query:new URLSearchParams(query),method:"GET",base:"http://localhost",sessionId:"fixture",body:async()=>({})}))?.value;
  const full=await get("/overview") as {running:{total:number}};
  assert.equal(full.running.total,2);
  const originalTasks=ledger.tasks, originalRooms=store.conversationSummaries;
  const rows=await get("/conversations") as {items:{id:string}[]};
  assert.equal(rows.items.length,3);
  ledger.tasks=()=>assert.fail("summary must not read/project full task list");
  store.conversationSummaries=()=>assert.fail("summary/detail must not build full room list");
  try {
    assert.deepEqual(await get("/overview","summary=1"),{running:{total:full.running.total}});
    for(const room of rows.items) assert.deepEqual(await get("/conversations/"+encodeURIComponent(room.id)),room);
    await assert.rejects(get("/conversations/"+encodeURIComponent(JSON.stringify(["fixture","missing"]))),/CONVERSATION_NOT_FOUND/);
  } finally { ledger.tasks=originalTasks;store.conversationSummaries=originalRooms; }
});

test("an expired Web login ends its change stream even without subsequent requests", {timeout:10000},async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-console-expiry-"));
  await mkdir(join(dir,"assets"));await writeFile(join(dir,"index.html"),"fixture");
  let subscriptions=0;
  const handler=(await openLegacyConsole(pathToFileURL(dir+sep),{
    api:()=>undefined,appearance:async()=>({}),token:"fixture-only",sessionTtlSeconds:1,
    changes:{subscribe(){subscriptions++;return()=>{subscriptions--;};}}
  }))!;
  const server=createServer((req,res)=>{void handler(req,res,new URL(req.url!,"http://"+req.headers.host),"http://"+req.headers.host);});
  server.listen(0,"127.0.0.1");await once(server,"listening");
  const url="http://127.0.0.1:"+(server.address() as {port:number}).port;
  t.after(async()=>{handler.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));await rm(dir,{recursive:true,force:true});});
  const auth=await fetch(url+"/api/login",{method:"POST",headers:{origin:url,"content-type":"application/json"},body:JSON.stringify({token:"fixture-only"})});
  const cookie=auth.headers.get("set-cookie")!.split(";")[0]!;
  const stream=await fetch(url+"/api/changes",{headers:{cookie}});
  assert.equal(stream.status,200);
  assert.equal(subscriptions,1);
  assert.match(await stream.text(),/event: ready/);
  assert.equal(subscriptions,0);
  assert.equal((await fetch(url+"/api/changes",{headers:{cookie}})).status,401);
});
