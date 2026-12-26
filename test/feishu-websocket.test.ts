import assert from "node:assert/strict";
import test from "node:test";
import { ChannelGateway } from "../src/channels/gateway.ts";
import { ChannelStore } from "../src/channels/store.ts";
import { configuredFeishu } from "../src/channels/config.ts";
import { FeishuChannel } from "../src/channels/feishu.ts";
import { WSClient } from "@larksuiteoapi/node-sdk";
import { feishuDispatcher, listenFeishu } from "../src/channels/feishu-websocket.ts";

const env = { CC_FEISHU_APP_ID: "cli_0123456789abCDEF", CC_FEISHU_APP_SECRET: "secret" };
const ws = { ...env, CC_FEISHU_MODE: "websocket" };

test("Feishu defaults to verified webhooks and requires explicit WebSocket selection", async () => {
  assert.equal(configuredFeishu(env), undefined);
  assert.equal(configuredFeishu({ ...env, CC_FEISHU_VERIFICATION_TOKEN: "token" })?.websocket, false);
  assert.throws(() => configuredFeishu({ ...ws, CC_FEISHU_WEBHOOK_PORT: "8081" }), /WEBHOOK_PORT/);
  assert.throws(() => configuredFeishu({ ...ws, CC_FEISHU_APP_SECRET: "" }), /secret/);
  assert.throws(() => configuredFeishu({ ...env, CC_FEISHU_MODE: "invalid" }), /MODE/);
  const config = configuredFeishu(ws)!;
  assert.equal(config.websocket, true);
  assert.equal((await config.adapter.webhook("{}", new Headers(), assert.fail)).status, 401);
});

test("WebSocket rejects invalid app IDs before SDK startup without echoing the value", () => {
  for (const id of ["app", "misplaced-secret", "cli_0123456789abcdef0", "cli_0123456789abcdeg"]) {
    assert.throws(() => configuredFeishu({ ...ws, CC_FEISHU_APP_ID: id }),
      { message: "Invalid CC_FEISHU_APP_ID" });
  }
  assert.equal(configuredFeishu({ ...env, CC_FEISHU_APP_ID: "app", CC_FEISHU_VERIFICATION_TOKEN: "token" })?.websocket, false);
});

test("SDK dispatch preserves message, recall and reaction identity and propagates receive failures", async () => {
  const adapter = new FeishuChannel({ appId: env.CC_FEISHU_APP_ID, appSecret: env.CC_FEISHU_APP_SECRET,
    fetch: async url => Response.json(String(url).includes("/auth/")
      ? { code: 0, tenant_access_token: "fake" }
      : { code: 0, data: { items: [{ message_id: "m", chat_id: "room" }] } }) });
  const received = [];
  const dispatcher = feishuDispatcher(adapter, message => { received.push(message); });
  const invoke = (event_type, event) => dispatcher.invoke({
    schema: "2.0", header: { event_type, event_id: "revision" }, event
  }, { needCheck: false });
  const message = { message_id: "m", chat_id: "room", content: '{"text":"hello"}', parent_id: "p" };
  await invoke("im.message.receive_v1", { message, sender: { sender_id: { open_id: "user" } } });
  await invoke("im.message.recalled_v1", message);
  for (const action of ["created", "deleted"])
    await invoke("im.message.reaction." + action + "_v1", {
      message_id: "m", user_id: { open_id: "user" }, reaction_type: { emoji_type: "OK" }
    });
  assert.deepEqual(received.map(m => m.kind), ["message", "recall", "reaction", "reaction"]);
  assert.ok(received.every(m => m.messageId === "m" && m.conversationId === "room" && m.origin === "live"));
  assert.equal(received[0].text, "hello");
  assert.equal(received[0].replyTo, "p");
  assert.equal(received[0].senderId, "user");
  assert.equal(received[2].revision, "revision");
  assert.deepEqual(received.slice(2).map(m => m.reaction.operation), ["add", "remove"]);
  await assert.rejects(invoke("im.message.reaction.created_v1", {}), /400/);
  const failed = feishuDispatcher(adapter, () => { throw new Error("storage failure"); });
  await assert.rejects(failed.invoke({ schema: "2.0", header: { event_type: "im.message.receive_v1" },
    event: { message } }, { needCheck: false }), /storage failure/);
});

test("WebSocket status follows SDK reconnects and service shutdown closes the client", t => {
  const controller = new AbortController();
  let state = "connecting";
  const start = t.mock.method(WSClient.prototype, "start", async () => {});
  const close = t.mock.method(WSClient.prototype, "close", () => {});
  t.mock.method(WSClient.prototype, "getConnectionStatus", () => ({ state }));
  const status = listenFeishu({ appId: env.CC_FEISHU_APP_ID, appSecret: env.CC_FEISHU_APP_SECRET },
    configuredFeishu(ws)!.adapter, assert.fail, controller.signal);
  assert.equal(start.mock.callCount(), 1);
  assert.equal(status().connected, false);
  state = "connected";
  assert.deepEqual(status(), { connected: true, degraded: false });
  state = "reconnecting";
  assert.deepEqual(status(), { connected: false, degraded: true });
  controller.abort();
  assert.equal(close.mock.callCount(), 1);
});

// Exercise the pinned SDK's frame assembly, dispatcher and ACK generation without opening a socket.
function frameSender(t, adapter, receive) {
  const client = new WSClient({ appId: env.CC_FEISHU_APP_ID, appSecret: env.CC_FEISHU_APP_SECRET });
  t.after(() => client.close({ force: true }));
  client.eventDispatcher = feishuDispatcher(adapter, receive);
  const replies = [];
  client.sendMessage = frame => replies.push(JSON.parse(new TextDecoder().decode(frame.payload)).code);
  return async (event_type, event) => {
    const header = { event_type, app_id: env.CC_FEISHU_APP_ID, event_id: "revision" };
    await client.handleEventData({
      headers: Object.entries({ message_id: "frame", type: "event", sum: "1", seq: "0" })
        .map(([key, value]) => ({ key, value })),
      payload: Buffer.from(JSON.stringify({ schema: "2.0", header, event }))
    });
    assert.equal(replies.length, 1);
    return replies.shift();
  };
}

test("SDK frames fail on missing message keys but acknowledge durable duplicates", async t => {
  const store = new ChannelStore(":memory:");
  t.after(() => store.close());
  const inserts = [];
  const {adapter} = configuredFeishu({...ws, CC_FEISHU_RECOVERY_ROOMS:"room"});
  const gateway = new ChannelGateway({store,adapters:[adapter]});
  const send = frameSender(t, adapter, m => { inserts.push(gateway.receive(m)); });
  const receive = "im.message.receive_v1", recall = "im.message.recalled_v1";
  const message = { chat_id: "room", message_id: "m", content: '{"text":"hello"}' };
  const codes = [
    await send(receive, { message: { message_id: "m" } }),
    await send(recall, { chat_id: "room" }),
    await send(receive, { message }), await send(receive, { message }),
    await send(recall, message), await send(recall, message)
  ];
  assert.deepEqual(inserts, [true, false, true, false]);
  assert.equal(store.isRecalled("feishu", "room", "m"), true);
  assert.deepEqual(codes, [500, 500, 200, 200, 200, 200]);
  assert.equal(await send(receive, {message:{...message,chat_id:"oc_pending"}}),200);
  assert.equal(inserts.at(-1),false);
  assert.equal(store.conversationMessages("feishu","oc_pending",0,10).items.length,1);
});

test("reaction frames require the operator app ID in the body, independent of the recipient", async t => {
  const adapter = new FeishuChannel({ appId: env.CC_FEISHU_APP_ID, appSecret: env.CC_FEISHU_APP_SECRET,
    fetch: async url => Response.json(String(url).includes("/auth/")
      ? { code: 0, tenant_access_token: "fake" }
      : { code: 0, data: { items: [{ message_id: "m", chat_id: "room" }] } }) });
  const actors = [];
  const send = frameSender(t, adapter, m => { actors.push([m.senderId, !!m.own]); });
  const reaction = { message_id: "m", operator_type: "app", reaction_type: { emoji_type: "OK" } };
  const other = "cli_aaaaaaaaaaaaaaaa";
  for (const action of ["created", "deleted"]) {
    const type = "im.message.reaction." + action + "_v1";
    const missing = await send(type, reaction);
    assert.deepEqual(actors, []);
    assert.equal(missing, 500);
    assert.equal(await send(type, { ...reaction, app_id: other }), 200);
    assert.equal(await send(type, { ...reaction, app_id: env.CC_FEISHU_APP_ID }), 200);
    assert.deepEqual(actors.splice(0), [[other, false], [env.CC_FEISHU_APP_ID, true]]);
  }
});

test("Feishu ready and reconnect recover only current subscriptions and isolate failed histories", async t => {
  const controller = new AbortController();
  const store = new ChannelStore(":memory:");
  t.after(()=>{controller.abort();store.close();});
  const rooms = ["oc_bad","oc_ok"];
  const queried:string[] = [];
  let broken = true;
  const adapter = new FeishuChannel({appId:"fixture",appSecret:"unused",deployedRooms:rooms,
    fetch:async url=>{
      const target=new URL(String(url));
      if(target.pathname.includes("/auth/")) return Response.json({code:0,tenant_access_token:"test",expire:3600});
      const id=target.searchParams.get("container_id")!;
      queried.push(id);
      if(id==="oc_bad" && broken) return Response.json({code:403},{status:403});
      return Response.json({code:0,data:{items:[{chat_id:id,message_id:"same",create_time:String(created),content:'{"text":"history"}'}]}});
    }});
  const channels=new ChannelGateway({store,adapters:[adapter]});
  let client;
  t.mock.method(WSClient.prototype,"start",async function(){client=this;});
  t.mock.method(WSClient.prototype,"close",()=>{});
  listenFeishu({appId:env.CC_FEISHU_APP_ID,appSecret:env.CC_FEISHU_APP_SECRET},adapter,
    m=>{channels.receive(m);},controller.signal,channels);
  const created=Date.now();
  await adapter.handleEvent({event_type:"im.message.receive_v1"},{
    message:{chat_id:"oc_ok",message_id:"same",create_time:String(created),content:'{"text":"live"}'}
  },m=>{channels.receive(m);});
  await new Promise(resolve=>setTimeout(resolve,5));
  await client.onReady();
  assert.deepEqual(queried,["oc_bad","oc_ok"]);
  assert.equal(store.recoveredThrough("feishu","oc_bad"),undefined);
  assert.ok(store.recoveredThrough("feishu","oc_ok"));
  assert.equal(store.pendingCount(),1);
  assert.ok(adapter.recoveryFailures.has("oc_bad"));
  broken=false;
  rooms.push("oc_added");
  await new Promise(resolve=>setTimeout(resolve,5));
  await client.onReconnected();
  assert.deepEqual(queried.slice(2),["oc_bad","oc_ok","oc_added"]);
  assert.equal(adapter.recoveryFailures.size,0);
  assert.equal(store.pendingCount(),3);
  controller.abort();
  await client.onReconnected();
  assert.equal(queried.length,5);
});
