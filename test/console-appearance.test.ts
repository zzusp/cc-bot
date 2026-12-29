import assert from "node:assert/strict";
import test from "node:test";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createAppearance} from "../src/console/web.ts";

test("console defaults to the CC Bot mark and preserves existing custom icon choices", async t=>{
  const directory=await mkdtemp(join(tmpdir(),"cc-console-appearance-"));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const path=join(directory,"appearance.json");
  const appearance=createAppearance(path);
  const initial=await appearance.get();
  assert.equal(initial.name,"CC Bot");
  assert.equal(initial.icon,"cc-bot");

  // Existing installations remain explicitly customized, including the old
  // moon default if it was saved as part of their selected appearance.
  for(const icon of ["moon","star","robot","leaf"]){
    await writeFile(path,JSON.stringify({name:"Custom Bot",icon}));
    const saved=await appearance.get();
    assert.equal(saved.name,"Custom Bot");
    assert.equal(saved.icon,icon);
  }

  const prior=await appearance.get();
  const saved=await appearance.save({name:"Custom Bot",icon:"cc-bot",expectedVersion:prior.version});
  assert.equal(saved.icon,"cc-bot");
  assert.deepEqual(JSON.parse(await readFile(path,"utf8")),{name:"Custom Bot",icon:"cc-bot"});
  await assert.rejects(appearance.save({name:"Custom Bot",icon:"not-an-icon",expectedVersion:saved.version}),/SETTINGS_INPUT_INVALID/);
});
