import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadChannelExtension } from "../src/channels/extension.ts";

test("explicit local channel extension keeps its adapter and status external to the bot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cc-extension-"));
  try {
    const fixture = join(dir, "generic.mjs");
    await writeFile(fixture, 'export function setupChannel(dir, env) { return { adapter: {id: env.EXTENSION_NAME}, attach() {}, status() { return {connected: !!dir, degraded: false} } } }');
    assert.equal(await loadChannelExtension(undefined, dir, {}, ["web"]), undefined);
    await assert.rejects(loadChannelExtension("relative.mjs", dir, {}, []), /absolute local file path/);
    await assert.rejects(loadChannelExtension(fixture, dir, { EXTENSION_NAME: "web" }, ["web"]), /existing channel ID/);
    const extension = await loadChannelExtension(fixture, dir, { EXTENSION_NAME: "fixture" }, ["web"]);
    assert.equal(extension?.adapter.id, "fixture");
    assert.deepEqual(extension?.status(), { connected: true, degraded: false });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("receive-only extensions accept inbound traffic without creating an outbound receipt", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cc-extension-ingress-"));
  const {ChannelGateway,ChannelStore}=await import("../src/channels/index.ts");
  const store=new ChannelStore(join(dir,"channels.sqlite"));
  try {
    const channels=new ChannelGateway({store,adapters:[{ id:"tickets" }]});
    assert.equal(channels.isReceiveOnly("tickets"),true);
    assert.deepEqual(channels.outboundChannelIds(),[]);
    assert.equal(channels.receive({channel:"tickets",conversationId:"all",messageId:"event-1",senderId:"provider",
      text:"New assignment",occurredAt:Date.now(),revision:"original",kind:"message"}),true);
    assert.equal(channels.nextBatch(10)[0]?.message.messageId,"event-1");
    const receipt=await channels.send({id:"do-not-send",channel:"tickets",conversationId:"all",text:"External reply"});
    assert.equal(receipt.state,"failed");
    assert.equal(receipt.reason,"channel-receive-only");
    assert.equal(store.receipt("do-not-send"),undefined);
  } finally { store.close(); await rm(dir,{recursive:true,force:true}); }
});
