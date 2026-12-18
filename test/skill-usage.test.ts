import assert from "node:assert/strict";
import { mkdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { openKnowledge } from "../src/knowledge/index.ts";
import { SkillUsageStore } from "../src/knowledge/skill-usage.ts";
import { createWebAPI } from "../src/console/web-api.ts";
import { startSession } from "../src/runtime.ts";
import { fixture } from "./sdk-fixture.ts";

test("native Skill and Read report separate durable counts to the Skills page", {timeout:35000}, async t => {
  let calls: {name:string;input:Record<string,string>}[] = [];
  const f = await fixture(t, (_body,n) => calls[n-1]
    ? {type:"tool_use",id:"toolu_skill_metrics_"+n,...calls[n-1]} : {type:"text",text:"Done"});
  const db = join(f.dataDir,"skills.sqlite");
  const started = new Date().toISOString();
  let store = new SkillUsageStore(db,started);
  try {
    const k = await openKnowledge(f.dataDir,undefined,store);
    const setup = async (name:string) => {
      const dir = join(k.skillsDir,name);
      await mkdir(dir);
      const file = join(dir,"SKILL.md");
      await writeFile(file,"---\nname: "+name+"\ndescription: Fixture skill.\n---\n\n# "+name+"\n\nUse these fixture instructions.\n");
      return {dir,file};
    };
    const fresh = await setup("alpha-fixture");
    const supporting = join(fresh.dir,"reference.md");
    await writeFile(supporting,"Fixture reference.");
    const unrelated = join(f.workspace,"reference.md");
    await writeFile(unrelated,"Unrelated reference.");
    const old = await setup("old-fixture");
    const date = new Date(Date.now()-259200000);
    await utimes(old.file,date,date);
    const api = async (query:string) => {
      const {api} = createWebAPI({ dataDir:f.dataDir, workspace:f.workspace, knowledge:k, options:{}, adapters:[] } as Parameters<typeof createWebAPI>[0]);
      const result = await api({path:"/evolution",method:"GET",query:new URLSearchParams(query),
        base:"http://localhost",sessionId:"fixture",body:async()=>({})});
      return result?.value as {skills:{totalCount:number; modelUseCount:number;fileReadCount:number;todayUpdatedCount:number;trackingSince:string};
        items:{name:string;modelUseCount:number;fileReadCount:number;lastUsedAt:string|null;temperature:string;skillKey?:string}[]};
    };
    const initial = await api("kind=skill");
    assert.equal(initial.skills.totalCount,2);
    assert.equal(initial.skills.todayUpdatedCount,1);
    assert.equal(initial.skills.modelUseCount,0);
    assert.equal(initial.skills.fileReadCount,0);
    calls = [
      {name:"Skill",input:{skill:"cc-bot-knowledge:alpha-fixture"}},
      {name:"Read",input:{file_path:supporting}},
      {name:"Read",input:{file_path:unrelated}},
      {name:"Read",input:{file_path:join(fresh.dir,"missing.md")}}
    ];
    let sessionId = "";
    const resources = k.session("work");
    for await (const event of startSession({...f,role:"work",input:"Use the fixture to complete the check.",maxTurns:10,resources,hooks:resources.hooks})) {
      if (event.type === "result") { assert.equal(event.subtype,"success"); sessionId=event.session_id; }
    }
    assert.ok(sessionId);
    await store.observe(k.skillsDir,{hook_event_name:"PostToolUse", session_id:sessionId, transcript_path:"unused",
      cwd:f.workspace, tool_name:"Read", tool_use_id:"toolu_skill_metrics_2", tool_input:{file_path:supporting}, tool_response:{}});
    const final = await api("kind=skill&sort=usage&limit=1");
    assert.equal(final.skills.modelUseCount,1);
    assert.equal(final.skills.fileReadCount,1);
    assert.equal(final.skills.trackingSince,started);
    assert.deepEqual(final.items.map(x=>[x.name,x.modelUseCount,x.fileReadCount,x.temperature]),[["alpha-fixture",1,1,"hot"]]);
    assert.ok(final.items[0]?.lastUsedAt);
    assert.equal(final.items[0]?.skillKey,undefined);
    const byTime = await api("kind=skill&sort=lastUsed&direction=asc");
    assert.deepEqual(byTime.items.map(x=>[x.name,x.temperature]),[["alpha-fixture","hot"],["old-fixture","cold"]]);
    assert.equal(byTime.items[1]?.lastUsedAt,null);
    store.close();
    store = new SkillUsageStore(db);
    assert.deepEqual(store.snapshot()?.entry("alpha-fixture"),{modelUseCount:1,fileReadCount:1,lastUsedAt:final.items[0]?.lastUsedAt});
    assert.equal(store.snapshot()?.trackingSince,started);
  } finally { store.close(); }
});
