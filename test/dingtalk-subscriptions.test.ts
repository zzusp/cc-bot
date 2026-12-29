import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { DingTalkChannel, type DingTalkTransport } from "../src/channels/dingtalk.ts";
import { openDingTalkSubscriptions } from "../src/channels/dingtalk-subscriptions.ts";
import { createWebAPI } from "../src/console/web-api.ts";

test("web appends a verified self DM as receive-only without replacing existing subscriptions", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-web-dingtalk-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls: string[][] = [], listeners: string[][] = [], inbound: { target: string; human: boolean; own: boolean }[] = [];
  const transport: DingTalkTransport = {
    async run(args) {
      calls.push([...args]);
      if (args[1] === "+search-user") {
        const users = args[3] === "Same name" ? [{openDingTalkId: "a", name: "Same name"}, {openDingTalkId: "b", name: "Same name"}]
          : [{openDingTalkId: "configured-self", name: "Current account"}, {openDingTalkId: "near-match", name: "Current account 2"}];
        return {ok: true, outcome: "success", data: {users, count: users.length}};
      }
      if (args[1] === "+conversation-info") {
        assert.deepEqual(args.slice(2, 4), ["--open-dingtalk-id", "configured-self"]);
        return {success: true, result: {conversationInfo: {openConversationId: "verified-self-chat", singleChat: true}}};
      }
      if (args[1] === "+messages-send" && args.includes("--open-dingtalk-id") && args.includes("configured-self"))
        return {ok: true, data: {openConversationId: "verified-self-chat", openMessageId: "fixture-direct-receipt"}};
      if (args[1] === "+messages-send" && args.includes("group-0"))
        return {ok: true, data: {openConversationId: "group-0", openMessageId: "fixture-receipt"}};
      throw new Error("Unexpected provider request");
    },
    async *events(args, ready, signal) {
      listeners.push([...args]);
      ready();
      yield {type: "user_im_message_receive_o2o", conversation_id: "verified-self-chat", sender_open_dingtalk_id: "configured-self", message_id: "human", text: "fixture"};
      yield {type: "user_im_message_receive_o2o", conversation_id: "verified-self-chat", sender_open_dingtalk_id: "configured-self", message_id: "outbound", aiSend: "DWS", text: "fixture echo"};
      yield {type: "user_im_message_receive_o2o", conversation_id: "verified-self-chat", sender_open_dingtalk_id: "wrong-peer", message_id: "other", text: "fixture foreign"};
      yield {type: "user_im_message_receive_o2o", conversation_id: "wrong-conversation", sender_open_dingtalk_id: "configured-self", message_id: "other", text: "fixture foreign"};
      if (!signal?.aborted) await new Promise<void>(done => signal?.addEventListener("abort", () => done(), { once: true }));
    }
  };
  const adapter = new DingTalkChannel({selfSenderId: "configured-self", transport});
  const existing = Array.from({length:9}, (_,i)=>({kind:"group" as const,conversationId:"group-"+i}));
  const config = await openDingTalkSubscriptions(dir, "configured-self", adapter, existing);
  const end=new AbortController();t.after(()=>end.abort());
  let stream: Promise<void> | undefined;
  config.start(({subscription}) => {
    stream = adapter.listen(subscription, message => { inbound.push({target: message.conversationId, human: !!message.fromChannelAccount, own: !!message.own}); }, {signal: end.signal, exactTarget: true});
  });
  const {api} = createWebAPI({
    dataDir: dir, workspace: dir, adapters: [adapter], knowledge: {skillsDir: dir},
    channels: {store:{intake:()=>({paused:false}),conversationSummaries:()=>[]}},
    options: {dingtalkSubscriptions: config, env: {CC_DINGTALK_SUBSCRIPTIONS: JSON.stringify(existing)}}
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const call = (method: string,path: string, payload: Record<string, unknown>={}) => api({
    method,path,query:new URLSearchParams(),base:"http://127.0.0.1",sessionId:"test",body:async()=>payload
  });
  const req = {channelId:"verified",conversationType:"chat", targetKind:"name",target:"Current account",name:"Self chat",writesAuthorized:false};
  const settings = await call("GET","/settings/channels");
  assert.equal((settings?.value as {dingtalkReceiveOnlyCreate:boolean}).dingtalkReceiveOnlyCreate,true);
  await assert.rejects(call("POST","/channels/dingtalk",{...req,writesAuthorized:true}),/DINGTALK_CHANNEL_RECEIVE_ONLY/);
  await assert.rejects(call("POST","/channels/dingtalk",{...req,target:"Same name"}),/DINGTALK_TARGET_AMBIGUOUS/);
  assert.equal(config.rows().length,0);
  const result = await call("POST","/channels/dingtalk",req);
  assert.equal(result?.status,201);
  assert.equal((result?.value as {channel:{channelId:string}}).channel.channelId,req.channelId);
  assert.equal((await call("POST","/channels/dingtalk",req))?.status,200);
  await assert.rejects(call("POST","/channels/dingtalk",{...req,channelId:"duplicate"}),/DINGTALK_TARGET_ALREADY_SUBSCRIBED/);
  const rooms = (await call("GET","/conversations"))?.value as {items:{id:string;name:string}[]};
  assert.deepEqual(rooms.items.map(row=>JSON.parse(row.id)[1]),[...existing.map(r=>r.conversationId),"verified-self-chat"]);
  assert.equal(rooms.items.at(-1)?.name,"Self chat");
  const detail = (await call("GET","/channels/dingtalk/verified"))?.value as Record<string, unknown>;
  assert.equal(detail.target,req.target);
  assert.equal(detail.writesAuthorized,false);
  assert.equal(listeners.length,1);
  assert.ok(listeners[0]?.includes("configured-self"));
  for(let i=0;i<10 && inbound.length<2;i++) await new Promise(resolve=>setImmediate(resolve));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(inbound,[{target:"verified-self-chat",human:true,own:false},{target:"verified-self-chat",human:false,own:false}]);
  const send = await adapter.send!({id: "no-send",channel:"dingtalk",conversationId:"verified-self-chat",text:"do not send"});
  assert.equal(send.state,"failed");
  assert.ok(!calls.some(args=>args.includes("+messages-send")));
  assert.equal((await adapter.send!({id: "existing-room-send",channel:"dingtalk",conversationId:"group-0",text:"fixture only"})).state,"sent");
  const path = "/channels/dingtalk/verified";
  const payload = {expectedVersion: detail.version, name: detail.name, target: detail.target,
    targetKind: detail.targetKind, conversationType: detail.conversationType, writesAuthorized: true};
  assert.equal(detail.writesEditable,true);
  await assert.rejects(call("PATCH",path,{...payload,target:"another-user"}),/CHANNEL_CONFIGURATION_UNAVAILABLE/);
  const enabled = (await call("PATCH",path,payload))?.value as {detail: Record<string,unknown>,liveApplied:boolean,restartRequired:boolean};
  assert.equal(enabled.liveApplied,true);
  assert.equal(enabled.restartRequired,false);
  assert.equal(enabled.detail.writesAuthorized,true);
  assert.notEqual(enabled.detail.version,detail.version);
  assert.equal((await adapter.send!({id:"authorized-send",channel:"dingtalk",conversationId:"verified-self-chat",text:"fixture"})).state,"sent");
  assert.equal(listeners.length,1);
  await assert.rejects(call("PATCH",path,{...payload,writesAuthorized:false}),/DINGTALK_CHANNEL_VERSION_CONFLICT/);
  const reloadedAdapter = new DingTalkChannel({selfSenderId:"configured-self", transport});
  const reopened = await openDingTalkSubscriptions(dir,"configured-self",reloadedAdapter,existing);
  assert.equal(reopened.rows().length,1);
  assert.equal(reopened.writesAuthorized("verified-self-chat"),true);
  assert.equal((await reloadedAdapter.send({id:"after-restart",channel:"dingtalk",conversationId:"verified-self-chat",text:"fixture"})).state,"sent");
  const otherAdapter = new DingTalkChannel({selfSenderId:"different-account", transport});
  const other = await openDingTalkSubscriptions(dir,"different-account",otherAdapter,existing);
  assert.equal(other.rows().length,0);
  assert.equal(other.writesAuthorized("verified-self-chat"),false);
  const disabled = (await call("PATCH",path,{...payload,expectedVersion:enabled.detail.version,writesAuthorized:false}))?.value as {detail: Record<string,unknown>};
  assert.equal(disabled.detail.writesAuthorized,false);
  const beforeRevoked = calls.length;
  assert.equal((await adapter.send!({id:"revoked-send",channel:"dingtalk",conversationId:"verified-self-chat",text:"fixture"})).state,"failed");
  assert.equal(calls.length,beforeRevoked);

  const group = "/channels/dingtalk/"+encodeURIComponent(JSON.stringify(["dingtalk","group-0"]));
  const groupDetail = (await call("GET",group))?.value as Record<string,unknown>;
  assert.equal(groupDetail.writesAuthorized,true);
  await call("PATCH",group,{...groupDetail,expectedVersion:groupDetail.version,writesAuthorized:false});
  assert.equal((await adapter.send!({id:"revoked-deployed",channel:"dingtalk",conversationId:"group-0",text:"fixture"})).state,"failed");
  const finalAdapter = new DingTalkChannel({selfSenderId:"configured-self",transport});
  const final = await openDingTalkSubscriptions(dir,"configured-self",finalAdapter,existing);
  assert.equal(final.writesAuthorized("group-0"),false);
  assert.equal(final.writesAuthorized("group-1"),true);
  assert.equal(final.writesAuthorized("verified-self-chat"),false);
  assert.equal(JSON.parse(await readFile(join(dir,"dingtalk-web-subscriptions.json"),"utf8")).length,1);
  end.abort();await stream;
});
