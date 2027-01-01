import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { test } from "node:test";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import type { ChannelAdapter, InboundMessage, ReceiveResource } from "../src/channels/index.ts";

const gif = Buffer.from("R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=", "base64");
function message(messageId: string, conversationId = "room", replyTo?: string): InboundMessage {
  return { channel: "fixture", conversationId, messageId, kind: "message", senderId: "human",
    revision: "original", occurredAt: 125, text: messageId, replyTo, attachments: [{ id: "media", kind: "image" }] };
}

test("current and quoted materials use the exact source, and local downloads survive restart", async t => {
  const directory = await mkdtemp(join(tmpdir(), "cc-channel-material-"));
  const database = join(directory, "channels.sqlite");
  const input = join(directory, "task", "inputs");
  const downloads: ReceiveResource[] = [];
  const adapter: ChannelAdapter = {
    id: "fixture",
    async send() { throw new Error("no sends in attachment lookup"); },
    async receiveResource(resource) { downloads.push(resource); return gif; }
  };
  let store = new ChannelStore(database);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  let gateway = new ChannelGateway({ store, adapters: [adapter] });
  gateway.receive(message("quoted", "other-room"), 1000);
  gateway.receive(message("current", "room", "quoted"), 2000);
  assert.deepEqual(gateway.resourcesFor(message("current")).map(item => item.source.messageId), ["current"]);

  gateway.receive(message("quoted"), 1500);
  const materials = gateway.resourcesFor(message("current"));
  assert.deepEqual(materials.map(item => [item.source.conversationId, item.source.messageId, item.receivedAt]),
    [["room", "current", 2000], ["room", "quoted", 1500]]);
  const original = materials[1]!.source;
  assert.equal(await gateway.materializeResource({ ...original, attachmentId: "invented" }, input), undefined);
  assert.equal((await gateway.resourceReceipt(original, input))?.state, "received");
  assert.equal(downloads.length, 0);

  const [first, parallel] = await Promise.all([
    gateway.materializeResource(original, input), gateway.materializeResource(original, input)
  ]);
  assert.deepEqual(first, parallel);
  assert.equal(downloads.length, 1);
  assert.deepEqual(downloads[0], { channel: "fixture", conversationId: "room", messageId: "quoted",
    attachment: { id: "media", kind: "image" } });
  assert.equal(first?.state, "downloaded");
  if (first?.state !== "downloaded") assert.fail("no exact material receipt");
  assert.equal(first.bytes, gif.byteLength);
  assert.equal(extname(first.path), ".gif");
  assert.deepEqual(await readFile(first.path), gif);

  store.close();
  store = new ChannelStore(database);
  gateway = new ChannelGateway({ store, adapters: [adapter] });
  assert.deepEqual(await gateway.resourceReceipt(original, input), first);
  assert.deepEqual(await gateway.materializeResource(original, input), first);
  assert.equal(downloads.length, 1);
  assert.equal((await gateway.resourceReceipt(original, join(directory, "different-task")))?.state, "received");

  await unlink(first.path);
  assert.equal((await gateway.resourceReceipt(original, input))?.state, "received");
  assert.equal((await gateway.materializeResource(original, input))?.state, "downloaded");
  assert.equal(downloads.length, 2);
});

test("a failed provider download is not reported as a failed local write or a readable file", async t => {
  const directory = await mkdtemp(join(tmpdir(), "cc-channel-material-failure-"));
  const database = join(directory, "channels.sqlite");
  const workInput = join(directory, "inputs");
  const pathIsFile = join(directory, "not-a-directory");
  let providerFails = true;
  const adapter: ChannelAdapter = {
    id: "fixture",
    async send() { throw new Error("unexpected send"); },
    async receiveResource() {
      if (providerFails) throw new Error("provider unavailable");
      return gif;
    }
  };
  let store = new ChannelStore(database);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  let gateway = new ChannelGateway({ store, adapters: [adapter] });
  gateway.receive(message("source"));
  const source = gateway.resourcesFor(message("source"))[0]!.source;
  const failed = await gateway.materializeResource(source, workInput);
  assert.equal(failed?.state, "download-failed");
  assert.equal(failed?.state === "download-failed" && failed.reason, "provider");
  assert.equal(failed?.state === "download-failed" && failed.detail, "provider unavailable");
  assert.equal(failed && ("path" in failed), false);

  providerFails = false;
  await writeFile(pathIsFile, "fixture");
  const stored = await gateway.materializeResource(source, pathIsFile);
  assert.equal(stored?.state, "store-failed");
  assert.equal(stored?.state === "store-failed" && stored.bytes, gif.byteLength);
  assert.equal(stored && ("path" in stored), false);

  store.close();
  store = new ChannelStore(database);
  gateway = new ChannelGateway({ store, adapters: [adapter] });
  assert.deepEqual(await gateway.resourceReceipt(source, workInput), failed);
  assert.deepEqual(await gateway.resourceReceipt(source, pathIsFile), stored);
  assert.equal((await gateway.materializeResource(source, workInput))?.state, "downloaded");
});
test("an edited attachment with unchanged provider identifiers gets its own material", async t => {
  const directory = await mkdtemp(join(tmpdir(), "cc-channel-edited-material-"));
  const database = join(directory, "channels.sqlite"), input = join(directory, "inputs");
  let store = new ChannelStore(database);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  let downloads = 0, content = Buffer.from("value\n12\n11\n");
  const adapter: ChannelAdapter = {
    id: "fixture", async send() { throw new Error("unexpected send"); },
    async receiveResource() { downloads++; return content; }
  };
  let gateway = new ChannelGateway({ store, adapters: [adapter] });
  const original = { ...message("editable"), attachments: [{ id: "same", name: "report.csv", kind: "file" as const }] };
  gateway.receive(original);
  const firstSource = gateway.resourcesFor(original)[0]!.source;
  const first = await gateway.materializeResource(firstSource, input);
  assert.equal(first?.state, "downloaded");
  if (first?.state !== "downloaded") assert.fail("missing initial attachment");
  assert.equal(await readFile(first.path, "utf8"), "value\n12\n11\n");
  content = Buffer.from("value\n31\n11\n");
  const edited = { ...original, revision: "1800000000000", text: "replacement report" };
  gateway.receive(edited);
  const replacement = gateway.resourcesFor(edited)[0]!.source;
  assert.equal((await gateway.resourceReceipt(replacement, input))?.state, "received");
  const [second, parallel] = await Promise.all([
    gateway.materializeResource(replacement, input), gateway.materializeResource(replacement, input)
  ]);
  assert.equal(second?.state, "downloaded");
  if (second?.state !== "downloaded") assert.fail("missing updated attachment");
  assert.deepEqual(second, parallel);
  assert.notEqual(second.path, first.path);
  assert.equal(await readFile(second.path, "utf8"), "value\n31\n11\n");
  assert.equal(await readFile(first.path, "utf8"), "value\n12\n11\n");
  assert.equal(downloads, 2);
  store.close();
  store = new ChannelStore(database);
  gateway = new ChannelGateway({ store, adapters: [adapter] });
  assert.deepEqual(await gateway.materializeResource(replacement, input), second);
  assert.equal(downloads, 2);
});
