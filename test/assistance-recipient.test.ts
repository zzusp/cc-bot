import { withReplyReview } from "./fixtures/reply-review.ts";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CCApplication, type ApplicationOptions } from "../src/application.ts";
import { ChannelGateway, ChannelStore, DingTalkChannel } from "../src/channels/index.ts";
import type { ChannelAdapter, DingTalkTransport, InboundMessage, SendIntent } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";

const room = {channel:"fixture",conversationId:"request-room"};
const historical = {...room,messageId:"historical-contact"};
const date = (delta: number) => new Date(Date.now() + delta).toISOString();
const incoming = (messageId: string, text: string, extra: Partial<InboundMessage> = {}): InboundMessage => ({
  ...room, messageId, text, kind:"message", revision:"1", senderId:"requester", occurredAt:Date.now(), ...extra
});
const result = (output?: unknown, text = "") => ({sessionId:"session",output,text,durationMs:1});
const outreach = (target: {recipientName: string} | {recipientRef: typeof historical}) => ({
  action: "assist", title: "Verify contact information",
  assistance: {...target, text:"What name and role do you use for work?", nextStep:"Verify and record the reply",checkAt:date(60_000)}
});
async function fixture(t: import("node:test").TestContext, run: ApplicationOptions["run"], extra?: Partial<ChannelAdapter>, appOptions: Partial<ApplicationOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(),"cc-assistance-recipient-"));
  const ledger = new TaskLedger(join(dir,"tasks.sqlite")), store = new ChannelStore(join(dir,"channels.sqlite"));
  const sends: SendIntent[] = [];
  const adapter: ChannelAdapter = {id:"fixture",async send(intent) {
    sends.push(intent);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"out-"+sends.length};
  },...extra};
  const channels = new ChannelGateway({store,adapters:[adapter]});
  const app = new CCApplication({dataDir:dir,workspace:dir,channels,ledger,run: withReplyReview(run), ...appOptions});
  t.after(async()=>{await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  return {app,channels,store,ledger,sends};
}

test("a history-only same-room recipient can be verified and asked without replaying history", async t=>{
  let reads = 0;
  let controlReached = false;
  const earlier = incoming(historical.messageId,"An earlier human reply", {
    senderId:"known-contact",senderName:"Specific Contact",occurredAt:Date.now()-1000,origin:"history"
  });
  const f = await fixture(t,async ({role},turn)=>{
    if(role==="control"){
      assert.ok(turn.evidence?.some(line=>line.includes('"recipientRef":'+JSON.stringify(historical))));
      controlReached = true;
      return result(undefined,"Specific Contact wrote the linked message.");
    }
    if(turn.objective.startsWith("Use the completed Control")) return result(outreach({recipientRef:historical}));
    return result({action:"control",channelHistory:{from:date(-30_000),to:date(60_000)},instruction:"Find the named contact in the requested room"});
  },{
    async history(conversationId){ assert.equal(conversationId,room.conversationId);return [earlier]; },
    async readMessage(ref){assert.deepEqual(ref,historical);reads++;return earlier;}
  });
  f.channels.receive(incoming("asking","Ask the Specific Contact then record their answer"));
  await f.app.poll();
  await f.app.waitForControl();
  assert.ok(controlReached);
  assert.equal(reads,1);
  assert.equal(f.store.message(historical.channel,historical.conversationId,historical.messageId,true),undefined);
  assert.equal(f.store.pendingCount(),0);
  assert.equal(f.sends.length,1);
  assert.deepEqual(f.sends[0]?.mentions,["known-contact"]);
  assert.equal(f.ledger.tasks()[0]?.followUp?.plan.kind,"person");
});

test("private assistance resolves a referenced peer by stable sender ID", async t=>{
  const earlier = incoming(historical.messageId,"A message from the contact", {
    senderId:"known-contact",senderName:"Specific Contact"
  });
  const f = await fixture(t,async (_options,turn)=>{
    if(turn.message === "Ask Specific Contact privately") return result({action:"assist",assistance:{
      recipientRef:historical,privateOnly:true,text:"Please confirm the release.",
      nextStep:"Use the contact reply",checkAt:date(60_000)
    }});
    return result({action:"ignore"});
  },{
    async resolveDirectAssistanceRecipient(name,_signal,observedPeerId){
      assert.equal(name,"Specific Contact");
      assert.equal(observedPeerId,"known-contact");
      return {channel:"fixture",conversationId:"known-direct-room",recipientId:"known-contact"};
    }
  });
  f.channels.receive(earlier);
  await f.app.poll();
  f.channels.receive(incoming("asking","Ask Specific Contact privately"));
  await f.app.poll();
  assert.equal(f.sends.length,1);
  assert.equal(f.sends[0]?.conversationId,"known-direct-room");

});

test("DingTalk self-targeted assistance uses the configured fallback instead of a self-DM", async t=>{
  const f = await fixture(t, async (_options, turn) => {
    if (turn.message === "Ask me privately") return result({action:"assist",assistance:{
      recipientName:"孙鹏", privateOnly:true, text:"Please confirm the login.",
      nextStep:"Continue after confirmation", checkAt:date(60_000)
    }});
    return result({action:"ignore"});
  }, {
    id:"dingtalk",
    async resolveDirectAssistanceRecipient() {
      return {channel:"dingtalk",conversationId:"self-room",recipientId:"self"};
    }
  }, {env:{CC_DINGTALK_SELF_ID:"self",CC_ASSISTANCE_FALLBACK_CHANNEL:'["dingtalk","fallback-room",false]'}});
  f.channels.receive(incoming("asking","Ask me privately",{channel:"dingtalk"}));
  await f.app.poll();
  assert.equal(f.sends.length,1);
  assert.equal(f.sends[0]?.conversationId,"fallback-room");
  assert.equal(f.sends[0]?.mentions,undefined);
});

test("private assistance resolves a historical reference outside the current task by its named peer", async t=>{
  const oldRef = {channel:"fixture",conversationId:"old-room",messageId:"old-contact"};
  const oldMessage = incoming(oldRef.messageId,"A message from the contact", {
    conversationId:oldRef.conversationId, senderId:"known-contact", senderName:"Specific Contact"
  });
  const f = await fixture(t,async (_options,turn)=>{
    if(turn.message === "Ask Specific Contact privately") return result({action:"assist",assistance:{
      recipientRef:oldRef, recipientName:"Specific Contact", privateOnly:true, text:"Please confirm the release.",
      nextStep:"Use the contact reply", checkAt:date(60_000)
    }});
    return result({action:"ignore"});
  },{
    async readMessage(ref){ assert.deepEqual(ref,oldRef); return oldMessage; },
    async resolveDirectAssistanceRecipient(name,_signal,observedPeerId){
      assert.equal(name,"Specific Contact");
      assert.equal(observedPeerId,"known-contact");
      return {channel:"fixture",conversationId:"known-direct-room",recipientId:"known-contact"};
    }
  });
  f.channels.receive(incoming("asking","Ask Specific Contact privately"));
  await f.app.poll();
  assert.equal(f.sends.length,1);
  assert.equal(f.sends[0]?.conversationId,"known-direct-room");
});

test("named request uses existing direct route only after linked evidence found no exact person", async t=>{
  let searches=0;
  let followedTask:string | undefined;
  const f = await fixture(t,async (_options,turn)=>{
    if (turn.message === "My verified work details") {
      followedTask=JSON.parse(turn.evidence?.[0] ?? "{}").id;
      return result({action:"ignore"});
    }
    return result(outreach({recipientName:"Named Contact"}));
  },{
    async resolveDirectAssistanceRecipient(name){ assert.equal(name,"Named Contact");searches++;
      return {channel:"fixture",conversationId:"known-direct-room",recipientId:"named-actor"}; }
  });
  f.channels.receive(incoming("explicit","Ask Named Contact and record the response"));
  await f.app.poll();
  assert.equal(searches,1);
  assert.equal(f.sends[0]?.conversationId,"known-direct-room");
  assert.equal(f.sends[0]?.replyTo,undefined);
  const task=f.ledger.tasks()[0]!;
  assert.equal(task.followUp?.plan.kind,"person");
  assert.equal(f.ledger.receipt(f.sends[0]!.id)?.recipientId,"named-actor");
  f.channels.receive(incoming("answer","My verified work details",{conversationId:"known-direct-room",senderId:"named-actor",replyTo:"out-1"}));
  await f.app.poll();
  assert.equal(followedTask,task.id);
  assert.equal(f.sends.length,1);
});

test("named lookup never guesses between two actors with the same linked display name",async t=>{
  const f=await fixture(t,async (_options,turn)=>turn.message==="Please ask Named Contact" ? result(outreach({recipientName:"Named Contact"})) : result({action:"ignore"}),{
    async resolveDirectAssistanceRecipient(){assert.fail("An ambiguous known name must not be rerouted.");}
  });
  f.channels.receive(incoming("left","first prior post",{senderId:"actor-a",senderName:"Named Contact"}));
  await f.app.poll();
  f.channels.receive(incoming("right","second prior post",{senderId:"actor-b",senderName:"Named Contact"}));
  await f.app.poll();
  f.channels.receive(incoming("request","Please ask Named Contact"));
  await f.app.poll();
  assert.equal(f.sends.length,0);
  assert.equal(f.ledger.tasks()[0]?.phase,"queued");
  assert.equal(f.ledger.tasks()[0]?.interruption?.reason,"assistance-failed");
  assert.match(f.ledger.tasks()[0]?.interruption?.detail ?? "",/No provider send was attempted/);
});

test("DingTalk exact contact discovery enables only a provider-verified outbound DM",async ()=>{
  let matches=[{openDingTalkId:"actor-a",name:"Named Contact"},{openDingTalkId:"similar",name:"Named Contact Junior"}];
  let conversationId="known-dm", singleChat=true;
  const calls:string[][]=[];
  const transport:DingTalkTransport={
    async run(args){
      calls.push([...args]);
      if(args[0]==="contact" && args[1]==="+search-user")return {success:true,data:{users:matches,count:matches.length}};
      if(args[0]==="chat" && args[1]==="+conversation-info")return {success:true,data:{conversationInfo:{openConversationId:conversationId,singleChat}}};
      if(args[0]==="chat" && args[1]==="+messages-send")return {success:true,data:{sendStatus:"SUCCESS",openMessageId:"confirmed",openConversationId:conversationId}};
      assert.fail("Unexpected provider operation "+args.join(" "));
    },
    async *events(){ assert.fail("Resolving and sending a DM must not start an inbound subscription."); }
  };
  const channel=new DingTalkChannel({selfSenderId:"bot",directPeers:{"known-dm":"actor-a","other-dm":"actor-b"},transport});
  const target=(room:string)=>({channel:"dingtalk",conversationId:room,recipientId:"actor-a"});
  assert.deepEqual(await channel.resolveDirectAssistanceRecipient("Named Contact"),target("known-dm"));

  conversationId="unconfigured-dm";
  const unsubscribed=await channel.resolveDirectAssistanceRecipient("Named Contact");
  assert.deepEqual(unsubscribed,target("unconfigured-dm"));
  const sent=await channel.send({id:"verified-dm",...unsubscribed!,text:"Scoped request."});
  assert.equal(sent.messageId,"confirmed");
  const wires=()=>calls.filter(args=>args[1]==="+messages-send");
  const [wire]=wires();
  assert.equal(wire?.[wire.indexOf("--chat-id")+1],"unconfigured-dm");
  assert.ok(!wire?.includes("--group"));

  channel.setOutboundAuthorization("unconfigured-dm",false);
  assert.equal(await channel.resolveDirectAssistanceRecipient("Named Contact"),undefined);
  assert.equal((await channel.send({id:"blocked-dm",...unsubscribed!,text:"Must not send."})).state,"failed");

  conversationId="other-dm";
  assert.equal(await channel.resolveDirectAssistanceRecipient("Named Contact"),undefined,"another configured actor must not be overwritten");

  conversationId="group-room";
  singleChat=false;
  await assert.rejects(channel.resolveDirectAssistanceRecipient("Named Contact"),/DINGTALK_TARGET_NOT_FOUND/);
  assert.equal(channel.privateRecipient("actor-a","group-room")?.conversationId,"known-dm");
  assert.equal(wires().length,1,"private lookup must not downgrade to a group send");

  conversationId="known-dm";
  singleChat=true;
  matches=[...matches,{openDingTalkId:"actor-b",name:"Named Contact"}];
  await assert.rejects(channel.resolveDirectAssistanceRecipient("Named Contact"),/DINGTALK_TARGET_AMBIGUOUS/);
  matches=matches.slice(0,1);
  channel.setOutboundAuthorization("known-dm",false);
  assert.equal(await channel.resolveDirectAssistanceRecipient("Named Contact"),undefined);
});

test("DingTalk uses a saved subscription name for an authorized private route without directory lookup", async () => {
  const transport: DingTalkTransport = {
    async run() { assert.fail("saved subscription alias should avoid directory lookup"); },
    async *events() {}
  };
  const channel = new DingTalkChannel({selfSenderId:"bot",directPeers:{"sunpeng-dm":"sunpeng-id"},transport});
  channel.registerDirectRecipientName("sunpeng-dm", "孙鹏");
  assert.deepEqual(await channel.resolveDirectAssistanceRecipient("孙鹏"), {
    channel: "dingtalk", conversationId: "sunpeng-dm", recipientId: "sunpeng-id"
  });
});

test("Lead asks the named person for specific missing evidence, not a general investigation method", async t=>{
  const ask = "The build log confirms the calculated total is missing. For the same record, please check the calculation output and the frozen publish payload and tell me whether each contains the total. That distinguishes a missing calculation from a value lost during publishing.";
  let executions=0;
  const f = await fixture(t,async ({role,readOnlyProgress,resume},turn)=>{
    if(role==="router") return turn.message==="The output has the total; the publish payload does not."
      ? result({action:"work",title:"Would otherwise create a duplicate",text:"Starting again",estimateMinutes:3})
      : result({action:"work",title:"Trace a missing value",outline:{conclusion:"我来查一下"},text:"我来查一下",instruction:"Find where the result went missing",estimateMinutes:3});
    if(role==="review") return result({accepted:true,finalApproved:false,reason:"The log confirms the validation error; the upstream inputs are missing."});
    if(!readOnlyProgress){
      if(++executions===1) return result(undefined,"The direct error is confirmed; the calculation output and frozen publish payload have not been compared.");
      assert.equal(resume,"session");
      return result(undefined,"The total existed in the calculation output but was absent from the publish payload.\n<lead-verified>Compared the two values from the named recipient’s fixture reply.</lead-verified>\n<reply-route>request-room</reply-route>");
    }
    assert.match(turn.objective,/smallest specific record, field, value or yes\/no confirmation/);
    assert.match(turn.objective,/what its answer will distinguish/);
    assert.match(turn.objective,/not an ask for a general method/);
    return result({action:"assist",assistance:{recipientName:"Data Owner",text:ask,
      checkAt:date(60_000),nextStep:"Compare the two observed values."}});
  },{async resolveDirectAssistanceRecipient(name){
    assert.equal(name,"Data Owner");
    return {channel:"fixture",conversationId:"owner-dm",recipientId:"owner"};
  }});
  f.channels.receive(incoming("trace-data","Trace a missing value"));
  await f.app.poll(); await f.app.waitForWork();
  const asks=f.sends.filter(x=>x.conversationId==="owner-dm");
  assert.equal(asks.length,1);
  assert.deepEqual(asks[0]?.mentions,["owner"]);
  assert.ok(asks[0]?.text.startsWith(ask));
  assert.ok(!asks[0]?.text.includes("Compare the two observed values"));
  const original=f.ledger.tasks()[0]!;
  assert.equal(original.followUp?.plan.kind,"person");

  f.channels.receive(incoming("actual-evidence","The output has the total; the publish payload does not.",{
    conversationId:"owner-dm",senderId:"owner",replyTo:"out-2"
  }));
  await f.app.poll(); await f.app.waitForWork();
  assert.equal(executions,2);
  assert.equal(f.ledger.tasks().length,1);
  assert.equal(f.ledger.task(original.id)?.phase,"delivered");
  assert.ok(f.ledger.task(original.id)?.requirementSources?.some(item=>item.messageId==="actual-evidence"));
  assert.equal(f.sends.length,3);
  assert.equal(f.sends[2]?.conversationId,room.conversationId);
  assert.equal(f.sends[2]?.text,"The total existed in the calculation output but was absent from the publish payload.");
});
