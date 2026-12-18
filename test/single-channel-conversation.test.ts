import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebAPI } from "../src/console/web-api.ts";

test("single-conversation channel opens one history across legacy routes", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-ticket-plugin-recent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const records = [
    { channel: "ticket-plugin", conversationId: "ticket:T-101", updatedAt: 2000 },
    { channel: "dingtalk", conversationId: "chat-1", updatedAt: 3000 },
    { channel: "ticket-plugin", conversationId: "ticket:fx-102", updatedAt: 4000 },
    { channel: "web", conversationId: "primary", updatedAt: 1000 },
  ];
  const loads: string[] = [];
  const { api } = createWebAPI({
    dataDir: dir, workspace: dir, knowledge: { skillsDir: dir }, options: {},
    adapters: [{ id: "ticket-plugin", singleConversation: {id:"ticket-plugin",name:"Ticket inbox"} }, { id: "dingtalk" }, { id: "web" }],
    channels: { store: {
      conversationSummaries: () => records,
      intake: () => ({ paused: false }),
      conversationMessages: (channel: string, id: string | undefined) => {
        loads.push(JSON.stringify([channel, id]));
        return { items: [], total: 0, revision: 0 };
      }
    } },
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const get = async <T>(path: string, query = "") => (await api({
    method: "GET", path, query: new URLSearchParams(query), base: "http://127.0.0.1", sessionId: "test", body: async () => null,
  }))?.value as T;
  const first = await get<{ total: number; nextOffset: number; items: { id: string; title: string; kind: string; updatedAt: string }[] }>("/recent-conversations", "limit=1");
  assert.equal(first.total, 3);
  assert.equal(first.nextOffset, 1);
  assert.deepEqual(first.items, [{ id: JSON.stringify(["ticket-plugin","ticket-plugin"]), title: "Ticket inbox", kind: "channel", updatedAt: new Date(4000).toISOString() }]);
  const rest = await get<{ items: { kind: string }[] }>("/recent-conversations", "offset=1");
  assert.deepEqual(rest.items.map(x => x.kind), ["channel", "web"]);
  const rooms = await get<{ items: { id: string; name: string; channelId: string }[] }>("/conversations");
  const tickets = rooms.items.filter(x => x.channelId === "ticket-plugin");
  assert.deepEqual(tickets.map(x => x.name), ["Ticket inbox"]);
  for (const ticket of tickets) await get("/conversations/" + encodeURIComponent(ticket.id) + "/messages");
  assert.deepEqual(loads, [JSON.stringify(["ticket-plugin",undefined])]);
});
