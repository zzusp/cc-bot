import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { type DeliveryReceipt, ChannelGateway, ChannelStore, FeishuChannel } from "../src/channels/index.ts";
import { feishuRooms } from "../src/channels/feishu-subscriptions.ts";
import { createWebAPI } from "../src/console/web-api.ts";

const input = {channelId:"team", targetKind:"id", target:"oc_group", conversationType:"chat-room", name:"Team"};
async function fixture(t: TestContext, deployedRooms: string[] = [], mock?: (url: URL, init?:RequestInit) => Response | undefined) {
  const dir = await mkdtemp(join(tmpdir(), "cc-feishu-config-"));
  const store = new ChannelStore(":memory:");
  t.after(async () => { store.close(); await rm(dir, {recursive:true, force:true}); });
  const writes: string[] = [];
  const provider = {lookup:undefined as (() => Promise<void>) | undefined, pages: [] as unknown[], receiptChat: undefined as string | undefined, quoted: [] as unknown[]};
  const adapter = new FeishuChannel({appId:"fixture", appSecret:"unused", deployedRooms, rooms:feishuRooms(dir, "fixture"),
    fetch: async (url,init) => {
      const path = new URL(String(url)).pathname;
      if (path.includes("/auth/")) return Response.json({code:0, tenant_access_token:"test", expire:3600});
      const response = mock?.(new URL(String(url)),init);
      if (response) return response;
      if (path.endsWith("/employees/search")) return Response.json({code:0,data:{employees:[],page_response:{has_more:false}}});
      if (path.endsWith("/chats/search")) {
        const params = new URL(String(url)).searchParams;
        assert.ok(params.get("query"));
        if (params.has("page_token")) {
          assert.equal(params.get("page_token"),"next");
          return Response.json({code:0,data:{items:[{name:"Other",chat_id:"oc_a"},{name:"Other",chat_id:"oc_b"}]}});
        }
        return Response.json({code:0,data:{items:[
          {name:"Team",chat_id:"oc_group"}, {name:"Other",chat_id:"oc_a"}, {name:"Alice",chat_id:"oc_dm",chat_mode:"p2p"}
        ],has_more:true,page_token:"next"}});
      }
      if (path.includes("/chats/")) {
        await provider.lookup?.();
        return Response.json({code:0, data:{name:"Verified name",chat_mode:path.endsWith("oc_dm")?"p2p":"group"}});
      }
      if (path.endsWith("/messages") && new URL(String(url)).searchParams.has("container_id"))
        return Response.json({code:0, data:provider.pages.shift()});
      if (path.endsWith("/messages/quote")) return Response.json({code:0,data:{items:provider.quoted}});
      writes.push(path);
      return Response.json({code:0, data:{message_id:"out",chat_id:provider.receiptChat}});
    }});
  const adapters = [adapter], channels = new ChannelGateway({store, adapters});
  let fallback: string | undefined;
  const app = {
    setAssistanceFallbackChannel: (_:string, id:string) => { fallback = id; return true; },
    assistanceFallbackSettings: () => ({channels:["feishu"],channelId:fallback ? "feishu" : null,conversationId:fallback})
  };
  const {api} = createWebAPI({app,dataDir:dir, workspace:dir, adapters, channels, knowledge:{skillsDir:dir}, options:{env:{CC_FEISHU_RECOVERY_ROOMS:deployedRooms.join(",")}}} as unknown as Parameters<typeof createWebAPI>[0]);
  const request = async (method:string, path:string, body:Record<string, unknown> = {}) => (await api({
    method, path, body:async()=>body, query:new URLSearchParams(), base:"http://localhost", sessionId:"test"
  }))?.value;
  return {request, adapter, channels, writes, dir, provider};
}

test("Feishu console binds a verified chat, persists consent and rejects stale or changed targets", async t => {
  const {request,adapter,channels,writes,dir} = await fixture(t);
  const path = "/channels/feishu/team";
  await assert.rejects(request("POST","/channels/feishu",{...input,writesAuthorized:true}), /FEISHU_INVALID/);
  await request("POST","/channels/feishu",input);
  const intent = {id:"item",channel:"feishu",conversationId:"oc_group",text:"hello"};
  assert.equal(channels.allowsOutboundConversation("feishu","oc_group"),false);
  assert.equal(channels.allowsOutboundConversation("feishu","oc_other"),false);
  assert.equal((await adapter.send(intent)).state,"failed");
  assert.equal((await adapter.send({...intent,replyTo:"old"})).state,"failed");
  assert.deepEqual(writes,[]);
  const current = await request("GET",path) as {version:string};
  const edit = {...input,expectedVersion:current.version,writesAuthorized:true};
  await assert.rejects(request("PATCH",path,{...edit,target:"oc_new"}), /FEISHU_INVALID/);
  await request("PATCH",path,edit);
  await assert.rejects(request("PATCH",path,edit), /FEISHU_VERSION_CONFLICT/);
  assert.equal(feishuRooms(dir,"fixture").rows()[0].writesAuthorized,true);
  assert.throws(()=>feishuRooms(dir,"another"), /changed application/);
  assert.equal((await adapter.send(intent)).state,"sent");
  const updated = await request("GET",path) as {version:string};
  await request("PATCH",path,{...edit,expectedVersion:updated.version,writesAuthorized:false});
  assert.equal((await adapter.send({...intent,id:"new"})).state,"failed");
  assert.equal(writes.length,1);
  const rooms = await request("GET","/conversations") as {items:{name:string,type:string}[]};
  assert.deepEqual(rooms.items.map(r=>[r.name,r.type]),[["Team","chat-room"]]);
});

test("Feishu name lookup rejects ambiguity, wrong types and duplicate chat bindings", async t => {
  const {request,channels,dir} = await fixture(t);
  const add = (fields:Record<string,unknown>)=>request("POST","/channels/feishu",{...input,targetKind:"name",...fields});
  await assert.rejects(add({target:"Other"}), /FEISHU_NAME_AMBIGUOUS/);
  await assert.rejects(add({targetKind:"id",target:"oc_dm"}), /FEISHU_TYPE_MISMATCH/);
  await add({target:"Team"});
  await assert.rejects(add({target:"Team",channelId:"another"}),/FEISHU_TARGET_EXISTS/);
  await writeFile(join(dir,"console-conversation-names.json"),JSON.stringify({[JSON.stringify(["feishu","oc_dm"])]:"Alice"}));
  await assert.rejects(add({channelId:"direct",conversationType:"chat",target:"Alice"}),/FEISHU_PERSON_AMBIGUOUS/);
  await add({channelId:"direct",conversationType:"chat",targetKind:"id",target:"oc_dm"});
  assert.equal(channels.conversationType("feishu","oc_dm"),"chat");
  assert.equal(channels.conversationType("feishu","oc_group"),"chat-room");
});

test("Feishu discovery preserves history, only routes new events after binding, and lists one card per chat", async t => {
  const {request,channels,adapter} = await fixture(t);
  const event = (chat_id:string,message_id:string,chat_type:string) => adapter.handleEvent({event_type:"im.message.receive_v1"}, {
    message:{chat_id,message_id,chat_type,content:JSON.stringify({text:message_id})},
    sender:{sender_id:{open_id:"ou_person"}}
  }, m => { channels.receive(m); });
  const cards = async () => (await request("GET","/channels") as {items:{channelId:string,destinationId:string}[]}).items;
  const rooms = async () => (await request("GET","/conversations") as {items:{id:string,channelId:string,type:string,pendingSubscription?:boolean}[]}).items;
  await event("oc_group","first","group");
  await event("oc_dm","second","p2p");
  await event("oc_group","first","group");
  assert.equal(channels.store.pendingCount(),0);
  assert.deepEqual(await cards(),[]);
  const pending = await rooms();
  assert.equal(pending.length,2);
  assert.ok(pending.every(r => r.pendingSubscription));
  const group = pending.find(r => r.type === "chat-room")!;
  assert.ok(group);
  assert.equal(channels.store.ownMessage({channel:"feishu",conversationId:"oc_group",messageId:"first"}),false);
  await request("POST","/channels/feishu",{...input,channelId:undefined,name:"测试群"});
  assert.deepEqual((await cards()).map(c=>[c.channelId,c.destinationId]),[["feishu-oc_group",group.id]]);
  assert.equal((await rooms()).filter(r=>r.pendingSubscription).length,1);
  await event("oc_group","first","group");
  await event("oc_dm","third","p2p");
  assert.equal(channels.store.pendingCount(),0);
  await event("oc_group","fourth","group");
  assert.equal(channels.store.pendingCount(),1);
  await request("POST","/channels/feishu",{targetKind:"id",target:"oc_dm",conversationType:"chat"});
  assert.deepEqual((await cards()).map(c=>[c.channelId,c.destinationId]),(await rooms()).map(r=>[r.channelId,r.id]));
  assert.equal((await cards()).length,2);
  assert.ok((await rooms()).every(r=>!r.pendingSubscription));
  const messages = await request("GET","/conversations/"+encodeURIComponent(group.id)+"/messages");
  assert.match(JSON.stringify(messages),/first/);
  assert.match(JSON.stringify(messages),/fourth/);
  assert.doesNotMatch(JSON.stringify(messages),/second|third/);
  const search = await request("POST","/channels/feishu/groups",{query:"Team"});
  assert.deepEqual(search,{items:[{name:"Team",id:"oc_group",bound:true},{name:"Other",id:"oc_a",bound:false},{name:"Other",id:"oc_b",bound:false}]});
});

test("deployed Feishu rooms stay independent and cannot be registered twice", async t => {
  const {request,channels,adapter} = await fixture(t,["oc_group","oc_group"]);
  const cards = await request("GET","/channels") as {items:{channelId:string,editable:boolean}[]};
  assert.deepEqual(cards.items.map(c=>[c.channelId,c.editable]),[["feishu-oc_group",false]]);
  assert.equal(adapter.allowsOutboundConversation("oc_group"),true);
  await assert.rejects(request("POST","/channels/feishu",input),/FEISHU_TARGET_EXISTS/);
  await assert.rejects(request("POST","/channels/feishu",{...input,target:"ou_person"}),/FEISHU_CHAT_ID_INVALID/);
  await adapter.handleEvent({event_type:"im.message.receive_v1"}, {
    message:{chat_id:"oc_group",message_id:"deployed",chat_type:"group",content:'{"text":"hello"}'}
  }, m=>{channels.receive(m);});
  assert.equal(channels.store.pendingCount(),1);
});

test("Feishu enrollment is idempotent and preserves the original cutoff and authorization", async t => {
  const {request,adapter,dir} = await fixture(t);
  await request("POST","/channels/feishu",input);
  const path = "/channels/feishu/team";
  const before = await request("GET",path) as {version:string,subscribedAt:number};
  assert.ok(Number.isSafeInteger(before.subscribedAt));
  const retry = await request("POST","/channels/feishu",input) as {changed:boolean};
  assert.equal(retry.changed,false);
  await request("PATCH",path,{...input,expectedVersion:before.version,writesAuthorized:true});
  await assert.rejects(request("POST","/channels/feishu",{...input,name:"Other"}),/FEISHU_TARGET_EXISTS/);
  assert.equal(adapter.allowsOutboundConversation("oc_group"),true);
  const duplicate = await request("POST","/channels/feishu",input) as {changed:boolean,detail:{writesAuthorized:boolean}};
  assert.equal(duplicate.changed,false);
  assert.equal(duplicate.detail.writesAuthorized,true);
  assert.equal(feishuRooms(dir,"fixture").rows()[0]?.subscribedAt,before.subscribedAt);
});

test("Feishu delayed events are archived and recovery never dispatches pre-enrollment history", async t => {
  const {request,adapter,channels,provider} = await fixture(t);
  channels.store.pauseIntake("feishu");
  await new Promise(resolve=>setTimeout(resolve,5));
  await request("POST","/channels/feishu",input);
  const at = adapter.rooms!.rows()[0]!.subscribedAt!;
  const message = (message_id:string, create_time:number) => ({chat_id:"oc_group",message_id,
    create_time:String(create_time),chat_type:"group",content:'{"text":"fixture"}'});
  await adapter.handleEvent({event_type:"im.message.receive_v1"},{message:message("late",at-1)},m=>{channels.receive(m);});
  assert.ok(channels.store.message("feishu","oc_group","late",true));
  assert.equal(channels.store.pendingCount(),0);
  provider.pages.push({items:[message("older",at-1),message("new",at)]});
  await channels.resumeIntake("feishu",["oc_group"],at+100);
  assert.deepEqual(channels.nextBatch(10).map(row=>row.message.messageId),["new"]);
});

test("Feishu malformed pages and cursor cycles never acknowledge partial history", async t => {
  const {channels,provider} = await fixture(t,["oc_group"]);
  const start = Date.now()-1000;
  const page = (page_token:string) => ({items:[],has_more:true,page_token});
  const valid = {chat_id:"oc_group",message_id:"ok",create_time:String(start+1)};
  for (const pages of [[{items:{}}],[{items:[valid,{}]}],[{items:[valid],has_more:"true"}],
    [{items:[valid],has_more:true,page_token:"a"},page("b"),page("a"),{items:[]}]]) {
    provider.pages = pages;
    await assert.rejects(channels.catchUp("feishu","oc_group",start,start+500));
    assert.equal(channels.store.recoveredThrough("feishu","oc_group"),undefined);
    assert.equal(channels.store.pendingCount(),0);
  }
});

test("Feishu receipt for a different room stays unknown and never replays", async t => {
  const {channels,provider,writes} = await fixture(t,["oc_group"]);
  provider.receiptChat = "oc_other";
  const intent = {id:"one",channel:"feishu",conversationId:"oc_group",text:"sample"};
  for (let i=0;i<2;i++) {
    const r = await channels.send(intent);
    assert.equal(r.state,"unknown");
    assert.equal(r.messageId,undefined);
  }
  assert.equal(writes.length,1);
});

test("Feishu old quotes resolve by exact message and chat without creating inbox work", async t => {
  const {channels,provider} = await fixture(t,["oc_group"]);
  const ref = {channel:"feishu",conversationId:"oc_group",messageId:"quote"};
  const row = {message_id:"quote",chat_id:"oc_group",body:{content:'{"text":"original"}'},sender:{sender_type:"user",id:"sender"}};
  provider.quoted = [{...row,chat_id:"oc_other"},{...row,message_id:"different"}];
  assert.equal(await channels.readMessage(ref),undefined);
  provider.quoted = [row];
  assert.equal((await channels.readMessage(ref))?.text,"original");
  assert.deepEqual(channels.store.conversationSummaries(),[]);
});

test("Feishu receive-only fallback is unavailable and a later revocation is visible",async t=>{
  const {request} = await fixture(t);
  const path="/settings/channels/assistance-fallback";
  const choice={channelId:"feishu",destinationId:JSON.stringify(["feishu","oc_group"])};
  await request("POST","/channels/feishu",input);
  await assert.rejects(request("PUT",path,choice),/FEISHU_FALLBACK_RECEIVE_ONLY/);
  for(const writesAuthorized of [true,false]){
    const {version}=await request("GET","/channels/feishu/team") as {version:string};
    await request("PATCH","/channels/feishu/team",{...input,expectedVersion:version,writesAuthorized});
    if(writesAuthorized) await request("PUT",path,choice);
    assert.equal((await request("GET",path) as {writesAuthorized:boolean}).writesAuthorized,writesAuthorized);
  }
  await request("PUT",path,{channelId:null});
  assert.equal((await request("GET",path) as {channelId:null}).channelId,null);
});

test("Feishu ID binding defaults to provider name and never loses order after editing",async t=>{
  const {request} = await fixture(t);
  await request("POST","/channels/feishu",{...input,name:""});
  await request("POST","/channels/feishu",{...input,target:"oc_second",channelId:"two"});
  const cards = async () => (await request("GET","/channels") as {items:{name:string}[]}).items.map(r=>r.name);
  assert.deepEqual(await cards(),["Verified name","Team"]);
  const path="/channels/feishu/team";
  const {version}=await request("GET",path) as {version:string};
  await request("PATCH",path,{...input,expectedVersion:version,name:"Updated"});
  assert.deepEqual(await cards(),["Updated","Team"]);
});

for (const first of ["feishu","other"]) test("Feishu binding respects another provider's concurrent ID claim, started first: "+first,async t=>{
  const {adapter,dir,channels,provider}=await fixture(t);
  const inLookup=Promise.withResolvers<void>(), finish=Promise.withResolvers<void>();
  const rows:{channelId:string}[]=[];
  const wait=async()=>{inLookup.resolve();await finish.promise;};
  if(first==="feishu") provider.lookup=wait;
  const config={rows:()=>rows,async add(){
    if(first==="other") await wait();
    const row={channelId:input.channelId};
    rows.push(row);
    return {row,changed:true,liveApplied:true};
  }};
  const {api}=createWebAPI({dataDir:dir,workspace:dir,channels,adapters:[adapter,{id:"dingtalk"}],
    knowledge:{skillsDir:dir},options:{dingtalkSubscriptions:config}} as unknown as Parameters<typeof createWebAPI>[0]);
  const create=async(name:string)=>api({method:"POST",path:"/channels/"+name,query:new URLSearchParams(),
    base:"http://localhost",sessionId:"test",body:async()=>({...input,target:name==="feishu"?"oc_group":"cidA"})});
  const other=first==="other"?create("dingtalk"):undefined;
  if(other) await inLookup.promise;
  const feishu=create("feishu");
  if(!other) {await inLookup.promise;await create("dingtalk");finish.resolve();}
  try { await assert.rejects(feishu,/FEISHU_EXISTS/); }
  finally {finish.resolve();await other;}
  assert.equal(adapter.rooms!.rows().length,0);
  assert.equal(rows.length,1);
});

test("Feishu deployment channel IDs cannot be taken by another chat",async t=>{
  const {request} = await fixture(t,["oc_deployed"]);
  await assert.rejects(request("POST","/channels/feishu",{...input,channelId:"feishu-oc_deployed"}),/FEISHU_EXISTS/);
});

test("Feishu history cancellation applies to the token request too",async()=>{
  const signal=AbortSignal.abort();
  let messagesRead=0;
  const adapter=new FeishuChannel({appId:"fixture",appSecret:"unused",fetch:async(url,init)=>{
    if(String(url).includes("/auth/")){
      init?.signal?.throwIfAborted();
      return Response.json({code:0,tenant_access_token:"fake"});
    }
    messagesRead++;
    return Response.json({code:0,data:{items:[]}});
  }});
  await assert.rejects(adapter.history("oc_demo",0,1000,signal),{name:"AbortError"});
  assert.equal(messagesRead,0);
});

const success = (data:unknown) => Response.json({code:0,data});
const person = (employee_id:string, name="陈一") => ({base_info:{employee_id,name:{name:{default_value:name}}}});
const direct = {conversationType:"chat",targetKind:"id",target:"ou_one",contactName:"陈一",channelId:"contact"};
const open = async (request: Awaited<ReturnType<typeof fixture>>["request"], enabled:boolean) => {
  const path = "/channels/feishu/contact";
  const {version} = await request("GET",path) as {version:string};
  await request("PATCH",path,{...direct,writesAuthorized:enabled,expectedVersion:version});
};

test("Feishu direct search checks all pages and authorizes only the selected person; first contact keeps one route", async t => {
  let ambiguous = true;
  const sent:unknown[] = [];
  const {adapter,channels,request,dir} = await fixture(t,[],(url,init)=>{
    if (url.pathname.endsWith("/employees/search")) {
      const body = JSON.parse(String(init?.body));
      assert.equal(url.searchParams.get("employee_id_type"),"open_id");
      assert.deepEqual(body.required_fields,["base_info.employee_id","base_info.name.name"]);
      if (body.page_request.page_token === "next") return success({employees:ambiguous?[person("ou_two")]:[],page_response:{has_more:false}});
      return success({employees:[person("ou_one"),person("ou_other","陈一二")],page_response:{has_more:true,page_token:"next"}});
    }
    if (url.searchParams.has("receive_id_type")) {
      sent.push([url.searchParams.get("receive_id_type"),JSON.parse(String(init?.body)).receive_id]);
      return success({message_id:"om_first",chat_id:"oc_real"});
    }
    if (url.searchParams.has("container_id")) {
      assert.equal(url.searchParams.get("container_id"),"oc_real");
      return success({items:[]});
    }
  });
  const base="/channels/feishu";
  const lookup = () => channels.resolveDirectAssistanceRecipient("feishu","陈一");
  assert.deepEqual(await request("POST",base+"/people",{query:"陈一"}),{items:[
    {id:"ou_one",name:"陈一",bound:false},{id:"ou_two",name:"陈一",bound:false}]});
  await assert.rejects(request("POST",base,{...direct,targetKind:"name",target:"陈一"}),/FEISHU_PERSON_AMBIGUOUS/);
  await assert.rejects(request("POST",base,{...direct,target:"ou_other"}),/FEISHU_PERSON_AMBIGUOUS/);
  await request("POST",base,direct);
  assert.equal(await lookup(),undefined);
  assert.deepEqual(adapter.roomIds,[]);
  await open(request,true);
  assert.equal(await lookup(),undefined);
  ambiguous = false;
  assert.equal(await channels.resolveDirectAssistanceRecipient("feishu","陈一","ou_two"),undefined);
  const destination = await lookup();
  assert.deepEqual(destination,{channel:"contact",conversationId:"ou_one",recipientId:"ou_one"});
  assert.deepEqual(sent,[]);
  const intent = {channel:"feishu",conversationId:"ou_one",id:"first",text:"你好"};
  assert.equal((await channels.send(intent)).state,"sent");
  assert.equal((await channels.send(intent)).state,"sent");
  assert.deepEqual(sent,[["open_id","ou_one"]]);
  assert.equal(feishuRooms(dir,"fixture").rows()[0]?.chatId,"oc_real");
  assert.deepEqual(adapter.roomIds,["oc_real"]);
  const original=JSON.stringify(["feishu","ou_one"]);
  assert.equal((await card(request,"contact") as {destinationId?:string}).destinationId,original);
  const initialRoom=(await request("GET","/conversations") as {items:unknown[]}).items[0];
  assert.deepEqual(await request("GET","/conversations/"+encodeURIComponent(original)),initialRoom);
  await request("GET","/conversations/"+encodeURIComponent(original)+"/messages");
  const listed=await request("POST","/channels/feishu/deliveries/query",{conversationId:"ou_one"}) as {items:{id:string}[]};
  assert.equal(listed.items[0]?.id,"first");
  await adapter.history("ou_one",0,Date.now());
  await adapter.handleEvent({event_type:"im.message.receive_v1"},{
    sender:{sender_type:"user",sender_id:{open_id:"ou_one"}},
    message:{chat_type:"p2p",chat_id:"oc_real",message_id:"om_reply",parent_id:"om_first",content:'{"text":"在的"}'}
  },message=>{channels.receive(message);});
  assert.equal(channels.nextBatch(1)[0]?.message.conversationId,"oc_real");
  const updatedRooms=(await request("GET","/conversations") as {items:unknown[]}).items;
  assert.equal(updatedRooms.length,1);
  assert.deepEqual(await request("GET","/conversations/"+encodeURIComponent(original)),updatedRooms[0]);
  await open(request,false);
  assert.equal(await lookup(),undefined);
  assert.equal((await channels.send({...intent,id:"another"})).state,"failed");
  assert.equal(sent.length,1);
});

test("Feishu contact lookup cannot override an existing receive-only DM or bind a partial directory result",async t=>{
  let broken = false;
  const {request,adapter,channels} = await fixture(t,[],url=>url.pathname.endsWith("/employees/search") ?
    success({employees:[person("ou_one")],page_response:{has_more:broken}}) : undefined);
  adapter.observePeer("oc_dm","ou_one");
  await request("POST","/channels/feishu",{...input,conversationType:"chat",target:"oc_dm"});
  await assert.rejects(request("POST","/channels/feishu",direct),/FEISHU_TARGET_EXISTS/);
  assert.equal(await channels.resolveDirectAssistanceRecipient("feishu","陈一"),undefined);
  broken = true;
  await assert.rejects(request("POST","/channels/feishu/people",{query:"陈一"}),/FEISHU_DIRECTORY_FAILED/);
});

test("Feishu merged messages stay quoted; history fills a missing card and enriches duplicates once",async t=>{
  const at = Date.now(), root = {chat_id:"oc_group",message_id:"om_root",create_time:String(at),msg_type:"merge_forward"};
  const child = (message_id:string, upper_message_id:string, text:string) => ({message_id,upper_message_id,
    msg_type:"text",body:{content:JSON.stringify({text})},sender:{id:"ou_child"},mentions:[{id:"ou_at"}]});
  const nested = {...child("nest","om_root",""),msg_type:"merge_forward"};
  const rows = [root,{...child("a","nest","ask @_user_1"),mentions:[{key:"@_user_1",id:"ou_a",name:"Same"}]},
    nested,{...child("b","om_root","ask @_user_1"),mentions:[{key:"@_user_1",id:"ou_b",name:"Same"}]},child("b","om_root","duplicate"),
    child("leak","unrelated","unrelated"),{...child("gone","om_root","hidden"),deleted:true}];
  let ready = false;
  const {adapter,channels,provider,request} = await fixture(t,["oc_group"],url=>url.pathname.endsWith("/messages/om_root")
    ? ready ? success({items:rows}) : Response.json({code:999}) : undefined);
  await adapter.handleEvent({event_type:"im.message.receive_v1"},{message:{...root,chat_type:"group"},sender:{sender_id:{open_id:"ou_parent"}}},
    message=>{channels.receive(message);});
  assert.equal(channels.nextBatch(1)[0]?.message.forwardedChatCount,0);
  ready = true;
  provider.pages.push({items:rows},{items:rows},{items:rows});
  const target = {channel:"feishu",conversationId:"oc_group"};
  assert.equal(await channels.recoverForwarded(target,at-1,at+1),0);
  const batch = channels.nextBatch(10);
  assert.equal(batch.length,1);
  const message = batch[0]!.message;
  assert.equal(message.senderId,"ou_parent");
  assert.equal(message.mentions,undefined);
  assert.equal(message.forwardedChatCount,4);
  assert.equal(message.mentionRefs,undefined);
  const children = message.text.split("\n").slice(1).map(line=>JSON.parse(line));
  assert.deepEqual(children.slice(1,3).map(c=>[c.text,c.mentionRefs?.["@_user_1"]?.id]),
    [["ask @_user_1","ou_a"],["ask @_user_1","ou_b"]]);
  const {items:[room]} = await request("GET","/conversations") as {items:{id:string}[]};
  const page = await request("GET","/conversations/"+encodeURIComponent(room!.id)+"/messages") as {items:{text:string}[]};
  assert.equal(page.items[0]?.text.match(/ask @Same/g)?.length,2);
  assert.doesNotMatch(page.items[0]!.text,/mentionRefs|ou_a|ou_b|@_user_/);
  assert.doesNotMatch(message.text,/duplicate|unrelated|hidden/);
  assert.equal((await adapter.readMessage(message))?.text,message.text);
  channels.acknowledge([batch[0]!.sequence]);
  assert.equal(await channels.recoverForwarded(target,at-1,at+1),0);
  assert.deepEqual(channels.nextBatch(10),[]);
  const second = new ChannelStore(":memory:");
  t.after(()=>second.close());
  const fresh = new ChannelGateway({store:second,adapters:[adapter]});
  assert.equal(await fresh.recoverForwarded(target,at-1,at+1),1);
  assert.equal(fresh.nextBatch(10)[0]?.message.text,message.text);
});

test("Feishu recall distinguishes explicit rejection from uncertainty and never exposes provider text",async t=>{
  const intent = {id:"original",channel:"feishu",conversationId:"oc_group",text:"hi"};
  const path="/channels/feishu/deliveries/query";
  for (const code of [230009,230026,230027,0,500,408,429,-1]) {
    let deletes=0;
    const {request,channels,writes}=await fixture(t,["oc_group"],(url,init)=>{
      if (init?.method==="DELETE") {
        deletes++;
        if (code===-1) throw new Error("network timeout");
        return Response.json({code,msg:"private diagnostic"},{status:code===0?200:code<1000?code:400});
      }
      if (url.pathname.endsWith("/messages/out")) return success({items:[{chat_id:"oc_group",message_id:"out",deleted:false}]});
      if (url.pathname.endsWith("/out/read_users")) return success({items:[]});
    });
    await channels.send(intent);
    const receipt=await channels.recall(intent.id);
    assert.equal(receipt?.messageId,"out");
    assert.equal(receipt?.state,code===0?"recalled":code>1000?"sent":"recall-unknown");
    assert.deepEqual(channels.store.receipt(intent.id),receipt);
    assert.ok(!JSON.stringify(receipt).includes("private diagnostic"));
    if (code>1000) {
      assert.equal(receipt?.recallFailure?.code,code);
      assert.match(receipt!.recallFailure!.reason,code===230009?/时限/:/权限/);
      const result=await request("POST",path,{conversationId:intent.conversationId}) as {items:DeliveryReceipt[]};
      assert.deepEqual(result.items[0]?.recallFailure,receipt?.recallFailure);
      const query=await request("POST",path,intent) as DeliveryReceipt;
      assert.deepEqual(query.recallFailure,receipt?.recallFailure);
      channels.receive({...intent,kind:"recall",revision:"recalled",senderId:"",messageId:"out",occurredAt:Date.now()});
      assert.equal(channels.store.receipt(intent.id)?.state,"recalled");
      assert.equal(channels.store.receipt(intent.id)?.recallFailure,undefined);
    } else {
      assert.equal(receipt?.recallFailure,undefined);
      await channels.recall(intent.id);
    }
    assert.equal(deletes,1);
    assert.equal(writes.length,1);
  }
});

test("Feishu async status verifies the exact chat and reports read evidence separately without resending",async t=>{
  let chat = "oc_group", deleted = false, unavailable = false, reads=0;
  const {request,channels,writes} = await fixture(t,["oc_group","oc_other"],url=>{
    if (url.pathname.endsWith("/messages/out")) return success({items:[{chat_id:chat,message_id:"out",deleted,sender:{sender_type:"app",id:"fixture"}}]});
    if (url.pathname.endsWith("/out/read_users")) {
      reads++;
      if (unavailable) return Response.json({code:230033});
      return url.searchParams.has("page_token") ? success({items:[{user_id:"ou_a"},{user_id:"ou_b"}],has_more:false}) :
        success({items:[{user_id:"ou_a"}],has_more:true,page_token:"next"});
    }
  });
  const intent = {id:"receipt",channel:"feishu",conversationId:"oc_group",text:"hi"};
  await channels.send(intent);
  const path="/channels/feishu/deliveries/query";
  const query=()=>request("POST",path,intent);
  assert.deepEqual(await query(),{state:"sent",verified:true,readers:2});
  await assert.rejects(request("POST",path,{...intent,conversationId:"oc_other"}),/FEISHU_NOT_FOUND/);
  unavailable=true;
  assert.deepEqual(await query(),{state:"sent",verified:true,readers:undefined});
  chat="oc_other";
  assert.deepEqual(await query(),{state:"sent",verified:false,readers:undefined});
  channels.store.reserve({...intent,id:"pending",state:"pending",providerId:"out"});
  assert.equal((await channels.refresh("pending"))?.state,"pending");
  chat="oc_group";
  assert.equal((await channels.refresh("pending"))?.state,"sent");
  deleted=true;
  assert.equal((await query() as {state:string}).state,"recalled");
  assert.equal(reads,3);
  assert.equal(writes.length,1);
});

test("Router can start a reviewed private request by name without a prior conversation",async t=>{
  const {CCApplication} = await import("../src/application.ts");
  const {TaskLedger} = await import("../src/ledger/index.ts");
  const {withReplyReview} = await import("./fixtures/reply-review.ts");
  const sent:string[]=[];
  const {request,channels,dir} = await fixture(t,["oc_group"],(url,init)=>{
    if (url.pathname.endsWith("/employees/search")) return success({employees:[person("ou_one")],page_response:{has_more:false}});
    if (url.searchParams.has("receive_id_type")) {
      sent.push(JSON.parse(String(init?.body)).receive_id);
      return success({message_id:"om_private",chat_id:"oc_actual"});
    }
  });
  await request("POST","/channels/feishu",direct);
  await open(request,true);
  const ledger = new TaskLedger(":memory:");
  const app = new CCApplication({dataDir:dir,workspace:dir,channels,ledger,
    run:withReplyReview(async()=>({sessionId:"test",durationMs:1,text:"",output:{action:"assist",title:"Verify",
      assistance:{channelId:"feishu",privateOnly:true,recipientName:"陈一",text:"请确认时间。",nextStep:"核对时间",checkAt:"2090-01-01T00:00:00Z"}}}))});
  t.after(async()=>{await app.close();ledger.close();});
  channels.receive({channel:"feishu",conversationId:"oc_group",messageId:"om_start",senderId:"ou_other",
    conversationType:"chat-room",kind:"message",revision:"original",text:"请私聊陈一确认时间",occurredAt:Date.now()});
  await app.poll();
  await app.waitForControl();
  assert.deepEqual(sent,["ou_one"]);
  const plan=ledger.tasks()[0]?.followUp?.plan;
  assert.ok(plan?.kind==="person");
  assert.equal(ledger.receipt(plan.receiptId)?.messageId,"om_private");
  assert.equal(ledger.receipt(plan.receiptId)?.assistance?.conversationId,"oc_actual");
  assert.equal(ledger.receipt(plan.receiptId)?.assistance?.channel,"contact");
});

test("Feishu incomplete send receipt is checked asynchronously without a second send or an unverified binding",async t=>{
  let sender = "another-app", chat = "oc_group", sends = 0;
  const {request,channels,adapter,dir} = await fixture(t,[],url=>{
    if (url.pathname.endsWith("/employees/search")) return success({employees:[person("ou_one")],page_response:{has_more:false}});
    if (url.searchParams.has("receive_id_type")) {
      sends++;
      return success({message_id:"om_pending"});
    }
    if (url.pathname.endsWith("/messages/om_pending")) return success({items:[{
      message_id:"om_pending",chat_id:chat,sender:{id:sender,sender_type:"app"}
    }]});
  });
  await request("POST","/channels/feishu",direct);
  await open(request,true);
  const intent={id:"attempt",channel:"feishu",conversationId:"ou_one",text:"核对"};
  assert.equal((await channels.send(intent)).state,"pending");
  assert.equal((await channels.refresh(intent.id))?.state,"pending");
  sender="fixture";
  assert.equal((await channels.refresh(intent.id))?.state,"pending");
  assert.deepEqual(adapter.roomIds,[]);
  chat="oc_dm";
  assert.equal((await channels.refresh(intent.id))?.messageId,"om_pending");
  assert.equal((await channels.send(intent)).state,"sent");
  assert.equal(sends,1);
  const restarted=new FeishuChannel({appId:"fixture",appSecret:"unused",rooms:feishuRooms(dir,"fixture"),fetch:async()=>{throw Error("unexpected");}});
  assert.deepEqual(restarted.roomIds,["oc_dm"]);
  const inbound=(id:string)=>restarted.handleEvent({event_type:"im.message.receive_v1"},{
    sender:{sender_type:"user",sender_id:{open_id:id}},message:{chat_type:"p2p",chat_id:chat,message_id:"reply"}
  },message=>{channels.receive(message);});
  assert.equal((await inbound("ou_other")).status,400);
  assert.equal((await inbound("ou_one")).status,200);
  assert.equal(channels.nextBatch(1)[0]?.message.conversationId,"oc_dm");
});

test("Feishu uncertain send without a message ID stays unknown; checking status never replays it",async t=>{
  let attempts=0;
  const {channels,request}=await fixture(t,["oc_chat"],url=>{
    if (url.searchParams.has("receive_id_type")) { attempts++; throw Error("timeout"); }
    throw Error("unexpected lookup");
  });
  const intent={channel:"feishu",conversationId:"oc_chat",id:"unknown",text:"where?"};
  assert.equal((await channels.send(intent)).state,"unknown");
  const result=await request("POST","/channels/feishu/deliveries/query",intent) as {state:string};
  assert.equal(result.state,"unknown");
  assert.equal((await channels.send(intent)).state,"unknown");
  assert.equal(attempts,1);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
const card = async (request:Fixture["request"], id="team") => {
  const list = await request("GET","/channels") as {items:{channelId:string,savedVersion:string,ingress:{state:string}}[]};
  return list.items.find(item=>item.channelId===id)!;
};
const event = ({adapter,channels}:Fixture, chat_id:string, message_id:string, chat_type="group", sender_type="user") =>
  adapter.handleEvent({event_type:"im.message.receive_v1"},{
    message:{chat_id,message_id,chat_type,content:'{"text":"hello"}'},
    sender:{sender_type,sender_id:{open_id:sender_type==="app"?"fixture":"ou_one"}}
  },message=>{channels.receive(message);});

test("Feishu card pause, failed recovery, retry and cursor are isolated across identical message IDs",async t=>{
  t.mock.timers.enable({apis:["Date"],now:Date.now()});
  const calls:string[]=[];
  const f=await fixture(t,[],url=>{
    const id=url.searchParams.get("container_id");
    if (!id) return;
    calls.push(id);
    return Response.json(calls.length===1?{code:500}:{code:0,data:{items:[],has_more:false}});
  });
  const {request,channels}=f;
  await request("POST","/channels/feishu",input);
  await request("POST","/channels/feishu",{...input,channelId:"second",target:"oc_other"});
  const path="/channels/team/ingress";
  const pause={expectedVersion:(await card(request)).savedVersion,paused:true,confirm:true};
  await request("POST",path,pause);
  await assert.rejects(request("POST",path,pause),/VERSION_CONFLICT/);
  await event(f,"oc_group","same");
  await event(f,"oc_other","same");
  const batch=channels.nextBatch(5);
  assert.deepEqual(batch.map(e=>e.message.channel),["second"]);
  channels.acknowledge(batch.map(e=>e.sequence));
  assert.ok(channels.store.message("team","oc_group","same"));
  assert.equal(channels.store.message("team","oc_other","same"),undefined);
  await assert.rejects(channels.resumeIntake("team",["oc_other"]),/mismatch/);
  t.mock.timers.tick(1000);
  const resume=async()=>request("POST",path,{...pause,paused:false,expectedVersion:(await card(request)).savedVersion});
  await resume();
  assert.equal((await card(request)).ingress.state,"error");
  assert.equal((await card(request,"second")).ingress.state,"receiving");
  await resume();
  assert.equal((await card(request)).ingress.state,"receiving");
  assert.deepEqual(calls,["oc_group","oc_group"]);
  assert.equal(channels.store.recoveredThrough("second","oc_other"),undefined);
  await event(f,"oc_group","same");
  assert.deepEqual(channels.nextBatch(5).map(e=>e.message.channel),["team"]);
});

test("Feishu ignores only local receipt echoes, including history, and sends each explicit mention once",async t=>{
  const sent:string[]=[];
  const f=await fixture(t,["oc_a","oc_b"],(url,init)=>{
    if (url.pathname.endsWith("/messages") && init?.method==="POST") {
      sent.push(JSON.parse(JSON.parse(String(init.body)).content).text);
      return Response.json({code:0,data:{message_id:"om_self",chat_id:"oc_a"}});
    }
  });
  const {channels,provider}=f;
  const intent={id:"send",channel:"feishu-oc_a",conversationId:"oc_a",text:"hi",mentions:["ou_one","ou_one"]};
  assert.equal((await channels.send({...intent,conversationId:"oc_b"})).state,"failed");
  assert.equal((await channels.send(intent)).state,"sent");
  assert.deepEqual(sent,['<at user_id="ou_one">ou_one</at> hi']);
  for(const [chat,id] of [["oc_a","om_self"],["oc_b","om_self"],["oc_a","other"]])
    await event(f,chat!,id!,"group","app");
  provider.pages.push({items:["om_self","other-history"].map(message_id=>({
    message_id,chat_id:"oc_a",create_time:"1200",sender:{sender_type:"app",id:"fixture"}
  }))});
  await channels.catchUp("feishu-oc_a","oc_a",0,Date.now());
  assert.equal(channels.store.message("feishu-oc_a","oc_a","om_self")?.message.own,true);
  assert.equal(channels.store.pendingCount(),3);
  assert.ok(channels.store.message("feishu-oc_a","oc_a","other-history"));
});

test("Feishu blocks unresolved duplicate DM before POST and persists the verified private file peer",async t=>{
  const f=await fixture(t,[],url=>url.pathname.endsWith("/employees/search")
    ?Response.json({code:0,data:{employees:[person("ou_one")],page_response:{has_more:false}}}):undefined);
  const {channels,request,writes,dir}=f;
  await request("POST","/channels/feishu",{...input,target:"oc_dm",conversationType:"chat"});
  await request("POST","/channels/feishu",direct);
  await open(request,true);
  assert.equal((await channels.send({id:"alias",channel:"contact",conversationId:"ou_one",text:"hi"})).state,"failed");
  assert.deepEqual(writes,[]);
  const other=await fixture(t);
  await other.request("POST","/channels/feishu",{...input,target:"oc_dm",conversationType:"chat"});
  await event(other,"oc_dm","p2p","p2p");
  const incoming=other.channels.nextBatch(1)[0]!.message;
  assert.equal(incoming.privateConversation,true);
  assert.deepEqual(other.channels.fileTarget(incoming),{privateRecipientId:"ou_one"});
  assert.equal(feishuRooms(other.dir,"fixture").rows()[0]?.peerId,"ou_one");
  assert.equal(feishuRooms(dir,"fixture").rows()[0]?.peerId,undefined);
});

test("Feishu removal preserves history and receipts, clears consent, and cannot repurpose a channel ID",async t=>{
  const f=await fixture(t,["oc_fixed"]);
  const {channels,request,dir,writes}=f;
  const base="/channels/feishu", path="/channels/team", fallback="/settings/channels/assistance-fallback";
  await request("POST",base,input);
  const stale={confirm:true,expectedVersion:(await card(request)).savedVersion};
  await request("PATCH",base+"/team",{...input,...stale,writesAuthorized:true});
  const intent={channel:"team",conversationId:"oc_group",id:"before",text:"hi"};
  assert.equal((await channels.send(intent)).state,"sent");
  await event(f,"oc_group","queued");
  await assert.rejects(request("DELETE",path,stale),/VERSION_CONFLICT/);
  const body={...stale,expectedVersion:(await card(request)).savedVersion};
  await assert.rejects(request("DELETE",path,{...body,confirm:false}),/CONFIRMATION_REQUIRED/);
  await assert.rejects(request("DELETE","/channels/feishu-oc_fixed",body),/NOT_FOUND/);
  await request("PUT",fallback,{channelId:"feishu",destinationId:JSON.stringify(["feishu","oc_group"])});
  await assert.rejects(request("DELETE",path,body),/FALLBACK_IN_USE/);
  await request("PUT",fallback,{channelId:null});
  await request("DELETE",path,body);
  assert.equal(await card(request),undefined);
  assert.deepEqual(feishuRooms(dir,"fixture").rows(),[]);
  assert.equal((await channels.send({...intent,id:"after"})).state,"failed");
  assert.equal(writes.length,1);
  await event(f,"oc_group","archived");
  assert.equal(channels.store.receipt("before")?.messageId,"out");
  assert.ok(channels.store.message("team","oc_group","queued"));
  assert.ok(channels.store.message("feishu","oc_group","archived"));
  await assert.rejects(request("POST",base,{...input,target:"oc_other"}),/FEISHU_EXISTS/);
  await request("POST",base,{...input,channelId:undefined});
  assert.equal(channels.allowsOutboundConversation("team","oc_group"),false);
  await assert.rejects(request("DELETE",path,body),/VERSION_CONFLICT/);
  await event(f,"oc_group","queued");
  await event(f,"oc_group","fresh");
  assert.deepEqual(channels.nextBatch(10).map(e=>e.message.messageId),["fresh"]);
});

test("Feishu first inbound after deletion resolves the address without restoring a subscription or grant", async t=>{
  const f=await fixture(t,[],url=>url.pathname.endsWith("/employees/search")
    ?success({employees:[person("ou_one")],page_response:{has_more:false}}):undefined);
  const {request,channels,adapter}=f;
  await request("POST","/channels/feishu",direct);
  await open(request,true);
  await request("DELETE","/channels/contact",{confirm:true,expectedVersion:(await card(request,"contact")).savedVersion});
  await event(f,"oc_dm","first","p2p");
  assert.equal(adapter.subscribed("oc_dm"),false);
  assert.equal(channels.store.pendingCount(),0);
  assert.ok(channels.store.message("contact","oc_dm","first"));
  const items=(await request("GET","/conversations") as {items:{pendingSubscription:boolean}[]}).items;
  assert.deepEqual(items.map(item=>item.pendingSubscription),[true]);
  await request("POST","/channels/feishu",{target:"oc_dm",conversationType:"chat",targetKind:"id"});
  assert.ok(await card(request,"contact"));
  assert.equal(adapter.allowsOutboundConversation("oc_dm"),false);
  assert.equal(channels.store.pendingCount(),0);
});

test("Feishu recovery ignores metadata-only updates without losing queued originals or later real edits",async t=>{
  const {adapter,channels,provider}=await fixture(t,["oc_a"]);
  const store=channels.store,channel="feishu-oc_a",at=Date.now()-10000;
  const row={chat_id:"oc_a",create_time:String(at),msg_type:"text",mentions:[{id:"ou_bot"}],
    sender:{id:"ou_person",sender_type:"user"},body:{content:'{"text":"@_user_1 hello"}'}};
  const push=async (message_id:string)=>adapter.handleEvent({event_type:"im.message.receive_v1"},{
    message:{...row,message_id,chat_type:"group",mentions:[{id:{open_id:"ou_bot"}}]},
    sender:{sender_type:"user",sender_id:{open_id:"ou_person"}}
  },msg=>{channels.receive(msg);});
  await push("done");
  const done=channels.nextBatch(1)[0]!;
  channels.acknowledge([done.sequence]);
  store.pauseIntake(channel);
  await push("queued");
  const queued=store.message(channel,"oc_a","queued")!;
  const updated=(message_id:string,dt:number)=>({...row,message_id,updated:true,update_time:String(at+dt)});
  provider.pages.push({items:[updated("done",111),updated("queued",113)]});
  store.recovered(channel,"oc_a",at-1,[]);
  await channels.resumeIntake(channel,["oc_a"],at+1000);
  assert.deepEqual(channels.nextBatch(10).map(e=>e.sequence),[queued.sequence]);
  assert.equal(store.message(channel,"oc_a","done")?.sequence,done.sequence);
  channels.acknowledge([queued.sequence]);
  for(const [dt,content,expected] of [[2000,"changed",1],[3000,"changed",0],[4000,"@_user_1 hello",1]] as const){
    provider.pages.push({items:[{...updated("done",dt),body:{content:JSON.stringify({text:content})}}]});
    const [edit]=await adapter.history("oc_a",at-1,at+dt+1);
    assert.equal(Number(channels.receive(edit!)),expected);
  }
  assert.equal(store.message(channel,"oc_a","done")?.message.revision,String(at+4000));
  const mention={...updated("done",5000),mentions:[{id:"ou_other"}]};
  const file={...mention,update_time:String(at+6000),body:{content:'{"text":"@_user_1 hello","file_key":"file"}'}};
  provider.pages.push({items:[mention,file,{...file,update_time:String(at+7000),parent_id:"quoted"}]});
  const edits=await adapter.history("oc_a",at-1,at+8000);
  assert.deepEqual(edits.map(m=>channels.receive(m)),[true,true,true]);
});

test("Feishu resolves mention keys per message without losing repeated names or the original text", async t => {
  const {adapter,channels,request,provider}=await fixture(t,["oc_group"]);
  const raw="@_user_1 请找 @_user_10，抄送 @_user_2 和 @_user_1。保留 @_user_11";
  const mentions=[
    {key:"@_user_10",id:"ou_other",name:"同事"},
    {key:"@_user_2",id:"ou_bot",name:"助手"},
    {key:"@_user_1",id:"ou_bot",name:"助手"}
  ];
  const at=Date.now(), row={message_id:"om_live",chat_id:"oc_group",chat_type:"group",create_time:String(at)};
  await adapter.handleEvent({event_type:"im.message.receive_v1"},{
    message:{...row,content:JSON.stringify({text:raw}),mentions:mentions.map(m=>({...m,id:{open_id:m.id}}))},
    sender:{sender_id:{open_id:"ou_sender"}}
  },m=>{channels.receive(m);});
  const [live]=channels.nextBatch(1);
  assert.equal(live!.message.text,raw);
  assert.deepEqual(live!.message.mentions,["ou_other","ou_bot"]);
  const {items:[room]}=await request("GET","/conversations") as {items:{id:string}[]};
  const messages=async()=> (await request("GET","/conversations/"+encodeURIComponent(room!.id)+"/messages") as {items:{text:string}[]}).items;
  const rendered="@助手 请找 @同事，抄送 @助手 和 @助手。保留 @_user_11";
  const inbox=await request("GET","/router/inbox-summary") as {items:{title:string}[]};
  assert.equal(inbox.items[0]?.title,rendered);
  assert.equal((await messages())[0]?.text,rendered);
  assert.deepEqual(live!.message.mentionRefs,Object.fromEntries(mentions.map(({key,...person})=>[key,person])));
  channels.acknowledge([live!.sequence]);
  const history={...row,updated:true,update_time:String(at+1),sender:{id:"ou_sender"},body:{content:JSON.stringify({text:raw})}};
  provider.pages.push({items:[{...history,mentions:mentions.toReversed()},
    {...history,message_id:"om_other",mentions:[{key:"@_user_1",id:"ou_new",name:"新同事"}]}]});
  const rows=await adapter.history("oc_group",at-1,at+10);
  assert.deepEqual(rows.map(m=>channels.receive(m)),[false,true]);
  assert.equal(channels.nextBatch(10).length,1);
  assert.ok((await messages()).some(m=>m.text==="@新同事 请找 @_user_10，抄送 @_user_2 和 @新同事。保留 @_user_11"));
});

test("Feishu does not infer ambiguous mentions or replay a message when history supplies missing keys", async t => {
  const {adapter,channels,provider}=await fixture(t,["oc_group"]);
  const at=Date.now(),row={chat_id:"oc_group",message_id:"om_old",create_time:String(at),
    sender:{id:"ou_sender"},body:{content:'{"text":"@_user_1 @_user_2"}'}};
  const tags=[{key:"@_user_1",id:"ou_a",name:"甲"},{key:"@_user_2",id:"ou_b",name:"乙"}];
  provider.pages.push({items:[
    {...row,mentions:tags.toReversed().map(({id})=>({id}))},
    {...row,mentions:tags,updated:true,update_time:String(at+1)},
    {...row,mentions:tags.map((m,i)=>({...m,key:tags[1-i]!.key})),updated:true,update_time:String(at+2)},
    {...row,message_id:"om_conflict",mentions:[...tags,{key:"@_user_1",id:"ou_b",name:"乙"}]}
  ]});
  const [old,full,edit,conflict]=await adapter.history("oc_group",at-1,at+10);
  assert.equal(channels.receive(old!),true);
  const [entry]=channels.nextBatch(1);
  channels.acknowledge([entry!.sequence]);
  assert.equal(channels.receive(full!),false);
  assert.deepEqual(channels.nextBatch(1),[]);
  const enriched=channels.store.message("feishu-oc_group","oc_group","om_old")!;
  assert.equal(enriched.sequence,entry!.sequence);
  assert.deepEqual(enriched.message.mentionRefs,full!.mentionRefs);
  assert.equal(channels.receive(edit!),true);
  assert.deepEqual(conflict!.mentionRefs,{"@_user_2":{id:"ou_b",name:"乙"}});
});

for (const conflict of [true, false]) test(conflict
  ? "Feishu history invalidates a conflicting key without reviving it on replay"
  : "Feishu history fills a partial mapping without reassigning the message", async t => {
  const {adapter, channels, provider, request} = await fixture(t, ["oc_group"]);
  const at = Date.now(), raw = "@_user_1 and @_user_2";
  const a = {key:"@_user_1", id:"ou_a", name:"甲"}, b = {key:"@_user_2", id:"ou_b", name:"乙"};
  const row = {chat_id:"oc_group", message_id:"om_refs", create_time:String(at), sender:{id:"ou_sender"},
    body:{content:JSON.stringify({text:raw})}};
  provider.pages.push({items:[
    {...row, mentions:[a, conflict ? b : {id:b.id}]},
    {...row, updated:true, update_time:String(at + 1), mentions:conflict ? [a, b, {...b,key:a.key}] : [b, a]}
  ]});
  const [first, update] = await adapter.history("oc_group", at - 1, at + 5);
  assert.equal(channels.receive(first!), true);
  const [entry] = channels.nextBatch(1);
  channels.acknowledge([entry!.sequence]);
  assert.equal(channels.receive(update!), false);
  assert.equal(channels.receive(first!), false);
  const stored = channels.store.message("feishu-oc_group", "oc_group", row.message_id)!;
  assert.equal(stored.sequence, entry!.sequence);
  assert.equal(stored.handedOffAt, entry!.handedOffAt);
  assert.equal(stored.message.revision, "original");
  assert.equal(stored.message.text, raw);
  assert.deepEqual(channels.nextBatch(10), []);
  assert.equal(stored.message.mentionRefs?.[a.key]?.id, conflict ? undefined : a.id);
  assert.equal(stored.message.mentionRefs?.[b.key]?.id, b.id);
  assert.deepEqual(stored.message.mentionConflicts ?? [], conflict ? [a.key] : []);
  const {items:[room]} = await request("GET","/conversations") as {items:{id:string}[]};
  const page = await request("GET","/conversations/"+encodeURIComponent(room!.id)+"/messages") as {items:{text:string}[]};
  assert.equal(page.items[0]?.text, conflict ? "@_user_1 and @乙" : "@甲 and @乙");
});
