import assert from "node:assert/strict";
import { utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { openKnowledge } from "../src/knowledge/index.ts";
import { MemoryUsageStore, countMemoryUpdatesToday } from "../src/knowledge/memory-usage.ts";
import { createWebAPI } from "../src/console/web-api.ts";
import { startSession } from "../src/runtime.ts";
import { fixture } from "./sdk-fixture.ts";

test("memory update dates use Beijing midnight rather than UTC midnight", () => {
  assert.equal(countMemoryUpdatesToday([
    "2026-12-13T15:59:00.000Z", "2026-12-13T16:00:00.000Z", "2026-12-14T15:59:00.000Z"
  ], new Date("2026-12-13T16:01:00.000Z")), 2);
});

test("native memory counters count successful body reads and explicit searches, not failed tools and maintenance", { timeout: 35000 }, async t => {
  let requests: { name: string; input: Record<string, string> }[] = [];
  const f = await fixture(t, (_body, n) => {
    const next = requests[n - 1];
    return next ? { type:"tool_use", id:"toolu_memory_usage_" + n, ...next } : {type:"text", text:"done"};
  });
  const usagePath = join(f.dataDir, "memory.sqlite");
  let usage = new MemoryUsageStore(usagePath, "2026-12-14T16:01:00.000Z");
  const k = await openKnowledge(f.dataDir, usage);
  const body = join(k.memoryEntriesDir, "demo.md"), old = join(k.memoryEntriesDir, "old.md");
  try {
    await writeFile(body, "# Memory demo\n\n> A real fixture body.\n\nMemory body.\n");
    await writeFile(old, "# Old record");
    const earlier = new Date(Date.now() - 86400000 * 3);
    await utimes(old, earlier, earlier);
    await k.refreshIndexes();
    const api = async () => {
      const { api } = createWebAPI({ dataDir:f.dataDir, workspace:f.workspace, knowledge:k, options:{}, adapters:[] } as Parameters<typeof createWebAPI>[0]);
      const out = await api({ path:"/evolution", method:"GET", query:new URLSearchParams("kind=memory&limit=1"),
        base:"http://localhost", sessionId:"fixture", body:async()=>({}) });
      return (out?.value as {memory:{acceptedCount:number; todayUpdatedCount:number; readCount:number; searchCount:number; trackingSince:string}}).memory;
    };
    assert.deepEqual(await api().then(({ acceptedCount, todayUpdatedCount, readCount, searchCount })=>({ acceptedCount,todayUpdatedCount,readCount,searchCount })),
      { acceptedCount:2, todayUpdatedCount:1, readCount:0, searchCount:0 });
    requests = [
      { name:"Read", input:{file_path:body} },
      { name:"Read", input:{file_path:k.memoryIndexPath} },
      { name:"Read", input:{file_path:join(k.memoryEntriesDir,"no-such-body.md")} },
      { name:"Grep", input:{path:k.memoryDir, pattern:"not-present-fixture-pattern"} },
      { name:"Grep", input:{path:k.contactsDir, pattern:"not-present-fixture-pattern"} }
    ];
    let sessionId = "";
    for await (const event of startSession({ ...f, role:"router", input:"Read the evidence.", maxTurns:10, resources:k.session("router"), hooks:k.session("router").hooks })) {
      if (event.type === "result") { assert.equal(event.subtype,"success"); sessionId = event.session_id; }
    }
    assert.ok(sessionId);
    await usage.observe(k.memoryDir, {hook_event_name:"PostToolUse", session_id:sessionId, transcript_path:"unused",
      cwd:f.workspace, tool_name:"Read", tool_use_id:"toolu_memory_usage_1", tool_input:{file_path:body}, tool_response:{}});
    const metrics = await api();
    assert.equal(metrics.readCount,1);
    assert.equal(metrics.searchCount,1);
    const entry = k.readMemoryEntryUsage?.("entries/demo.md");
    assert.equal(entry?.readCount,1);
    assert.equal(entry?.searchCount,0,"a directory search is not attributed to an entry");
    assert.equal(entry?.lastAccess.counter,"read");
    assert.ok(entry?.lastAccess.at);
    assert.equal(k.readMemoryEntryUsage?.("entries/old.md"),undefined,"no observations remain unknown");
    const page = createWebAPI({ dataDir:f.dataDir, workspace:f.workspace, knowledge:k, options:{}, adapters:[] } as Parameters<typeof createWebAPI>[0]);
    const rows = await page.api({path:"/evolution",method:"GET",query:new URLSearchParams("kind=memory"),base:"http://localhost",sessionId:"fixture",body:async()=>({})});
    const data = (rows?.value as {items:{name:string;memoryUse?:typeof entry;memoryPath?:string}[]}).items;
    assert.equal(data.find(x=>x.name==="Memory demo")?.memoryUse?.readCount,1);
    assert.equal(data.find(x=>x.name==="Old record")?.memoryUse,undefined);
    assert.ok(data.every(x=>x.memoryPath===undefined),"inventory paths remain private");
    assert.equal(metrics.trackingSince,"2026-12-14T16:01:00.000Z");
    usage.close();
    usage = new MemoryUsageStore(usagePath);
    assert.equal(usage.snapshot()?.readCount,1);
    assert.equal(usage.snapshot()?.searchCount,1);
    assert.deepEqual(usage.snapshotEntry("entries/demo.md"),entry);
    assert.equal(usage.snapshot()?.trackingSince,"2026-12-14T16:01:00.000Z");
  } finally { usage.close(); }
});
