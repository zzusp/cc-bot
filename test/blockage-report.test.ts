import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import type { SendIntent } from "../src/channels/types.ts";
import { TaskLedger } from "../src/ledger/index.ts";

test("a stuck delivery mechanism alerts the configured fallback once and does not finish or pause the task", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-blockage-report-"));
  const store = new ChannelStore(join(dir, "channels.sqlite")), ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const reported: SendIntent[] = [];
  const source = {channel:"fixture",conversationId:"private-source",messageId:"source"};
  const channels = new ChannelGateway({store,adapters:[{id:"fixture",async send(i) {
    reported.push(i);
    return {id:i.id,channel:i.channel,conversationId:i.conversationId,state:"sent",messageId:"verified-alert"};
  }}]});
  const app = new CCApplication({dataDir:dir,workspace:dir,ledger,channels,
    run:async()=>({sessionId:"lead",text:"",output:{action:"ignore"},durationMs:1,usage:{inputTokens:1,outputTokens:1}})});
  t.after(async()=>{await app.close();ledger.close();store.close();await rm(dir,{recursive:true,force:true});});
  assert.equal(app.setAssistanceFallbackChannel("fixture","fallback"),true);
  ledger.createTask({id:"mechanism",title:"Private ticket",source});
  ledger.record("mechanism",{kind:"start"});
  ledger.record("mechanism",{kind:"link-session",role:"work",sessionId:"lead"});
  for (const id of ["first-observation","continued-observation"]) {
    ledger.record("mechanism",{id,kind:"interrupted",reason:"delivery-failed",detail:"PRIVATE_DRAFT"});
    await app.patrol("2090-01-01T00:00:00.000Z");
  }
  assert.equal(reported.length,1);
  assert.equal(reported[0]!.conversationId,"fallback");
  assert.equal(reported[0]!.mentions,undefined);
  assert.doesNotMatch(reported[0]!.text,/PRIVATE_DRAFT|Private ticket/);
  assert.equal(store.receipt(reported[0]!.id)?.messageId,"verified-alert");
  assert.equal(ledger.task("mechanism")?.phase,"running");
  assert.equal(ledger.task("mechanism")?.followUp,undefined);
  assert.equal(ledger.recentAssistanceReceipts("mechanism").length,0);
});
