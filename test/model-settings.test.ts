import assert from "node:assert/strict";
import {mkdtemp,rm,readFile,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";
import {openModelSettings} from "../src/console/model-settings.ts";
import {createWebSettings} from "../src/console/web-settings.ts";
import {createWebAPI} from "../src/console/web-api.ts";

test("model settings persist route credentials and role assignments; activation is live for new sessions", async t=>{
  const dataDir=await mkdtemp(join(tmpdir(),"cc-model-settings-"));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const oldKey="fixture-primary-original-key", nextKey="fixture-secondary-current-key";
  const env={ANTHROPIC_BASE_URL:"https://existing.example.test/v1",ANTHROPIC_AUTH_TOKEN:oldKey,CC_BOT_MODEL:"original",CLAUDE_CODE_AUTO_COMPACT_WINDOW:"472000"};
  const store=openModelSettings(dataDir,env);
  const web=createWebSettings({dataDir,env,modelSettings:store});
  const api=async(path:string,input?:Record<string,unknown>)=>(await web.api({path,query:new URLSearchParams(),base:"http://localhost",sessionId:"fixture",method:input?"PUT":"GET",body:async()=>input??{}}))?.value;
  const ver=()=>web.project().modelVersion;
  const startup=web.project();
  assert.equal(startup.model.contextWindow,472000);
  assert.deepEqual(startup.roleModels.roles.map(r=>r.role),["router","review","task"]);
  assert.equal(store.forRole("router").env?.ANTHROPIC_AUTH_TOKEN,oldKey);
  await api("/settings/provider",{provider:"fixture-2",api:"anthropic-messages",action:"create",model:"fast",baseURL:"https://secondary.example.test/api",expectedVersion:ver()});
  await api("/settings/model-catalog",{provider:"fixture-2",action:"edit",id:"fast",model:"fast",name:"Fast",reasoningEfforts:{low:null},expectedVersion:ver()});
  await api("/settings/secrets/model",{provider:"fixture-2",action:"replace",value:nextKey,confirm:true,expectedVersion:ver()});
  const previous=ver();
  await api("/settings/role-model",{role:"router",provider:"fixture-2",model:"fast",reasoningEffort:"low",expectedVersion:ver()});
  await assert.rejects(api("/settings/role-model",{role:"review",provider:"fixture-2",model:"fast",expectedVersion:previous}),/SETTINGS_VERSION_CONFLICT/);
  await api("/settings/role-model",{role:"review",provider:"fixture-2",model:"fast",expectedVersion:ver()});
  assert.equal(store.forRole("control").model,"fast");
  assert.equal(web.project().roleModels.roles.find(x=>x.role==="router")?.restartRequired,false);
  assert.doesNotMatch(JSON.stringify(await api("/settings/model-catalog")),/fixture-(?:primary|secondary)/);
  const restarted=openModelSettings(dataDir,env);
  assert.equal(restarted.forRole("router").model,"fast");
  assert.deepEqual(restarted.forRole("control"),restarted.forRole("router"));
  assert.equal(restarted.forRole("work").model,"original");
  assert.equal(restarted.forRole("control").effort,"low");
  assert.equal(restarted.forRole("control").env?.ANTHROPIC_API_KEY,nextKey);
  assert.equal(restarted.forRole("control").env?.ANTHROPIC_AUTH_TOKEN,undefined);
  assert.equal(restarted.forRole("review").env?.ANTHROPIC_BASE_URL,"https://secondary.example.test/api");
  assert.equal(restarted.project().restartRequired,false);
  assert.doesNotMatch(await readFile(join(dataDir,"credentials.model-settings.json"),"utf8"),new RegExp(oldKey));
  await restarted.saveProvider({provider:"fixture-2",baseURL:"https://different.example.test",expectedVersion:restarted.project().modelVersion});
  assert.equal(openModelSettings(dataDir,env).forRole("control").env?.ANTHROPIC_API_KEY,undefined);
});

test("an old Control selection does not override Router or keep a retired bridge active", async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-retired-control-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,"credentials.model-settings.json");
  const data={
    version:"legacy",
    providers:[
      {id:"claude",endpoint:"",models:[{id:"router-model",name:null,input:null,efforts:{low:null}}]},
      {id:"openai-chat",api:"openai-completions",endpoint:"https://unused.example.test",models:[]}
    ],
    roles:{router:{provider:"claude",model:"router-model",reasoningEffort:"low"},control:{provider:"openai-chat",model:"old-model"}}
  };
  await writeFile(file,JSON.stringify(data));
  const settings=openModelSettings(dir,{});
  assert.deepEqual(settings.forRole("control"),settings.forRole("router"));
  assert.equal(settings.forRole("control").model,"router-model");
  assert.deepEqual(settings.project().roleModels.roles.map(r=>r.role),["router","review","task"]);
  assert.deepEqual(settings.catalog().providers.map(p=>p.provider),["claude"]);
  await assert.rejects(settings.saveRole({role:"control",provider:"claude",model:"router-model",expectedVersion:settings.catalog().version}),/SETTINGS_INPUT_INVALID/);
  assert.equal(await readFile(file,"utf8"),JSON.stringify(data));
});

test("adds a text and image model with custom effort from both catalog forms", async t => {
  const dataDir=await mkdtemp(join(tmpdir(),"cc-model-add-"));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const env={CC_BOT_MODEL:"cortex-cowork"};
  const store=openModelSettings(dataDir,env);
  for (const [id,legacy] of [["cortex-cowork-pearl",false],["legacy-pearl",true]] as const) {
    const reasoningEfforts={...(legacy?{off:null}:{}),low:"low",medium:"medium",high:"high"};
    const receipt=await store.saveCatalog({action:"add",provider:"claude",model:id,name:"GPT-6.1 Terra",
      input:["text","image"],reasoningEfforts,expectedVersion:store.catalog().version});
    assert.equal(receipt.changed,true);
    const model=openModelSettings(dataDir,env).catalog().providers[0]?.models.find(m=>m.id===id);
    assert.equal(model?.configuredName,"GPT-6.1 Terra");
    assert.deepEqual(model?.input,["text","image"]);
    assert.deepEqual(model?.reasoningEfforts,["low","medium","high"]);
    assert.deepEqual(model?.configuredReasoningEfforts,reasoningEfforts);
  }
  assert.equal(store.forRole("router").model,"cortex-cowork");
});

test("context window is saved per model and becomes the selected role's effective SDK window immediately", async t => {
  const dataDir=await mkdtemp(join(tmpdir(),"cc-model-context-window-"));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const env={CC_BOT_MODEL:"default-router",CLAUDE_CODE_AUTO_COMPACT_WINDOW:"472000"};
  const store=openModelSettings(dataDir,env);
  const edit=(fields:Record<string,unknown>)=>store.saveCatalog({provider:"claude",expectedVersion:store.catalog().version,...fields});
  await edit({action:"add",model:"other-model",contextWindow:100000});
  await store.saveRole({role:"task",provider:"claude",model:"other-model",expectedVersion:store.catalog().version});
  await edit({action:"edit",id:"default-router",model:"default-router",contextWindow:272000});
  assert.equal(store.catalog().providers[0]?.models.find(m=>m.id==="default-router")?.configuredContextWindow,272000);
  assert.equal(store.project().model.contextWindow,272000);
  assert.equal(store.project().restartRequired,false);
  await assert.rejects(edit({action:"edit",id:"default-router",model:"default-router",contextWindow:0}),/SETTINGS_INPUT_INVALID/);
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW,"472000");
  const reopened=openModelSettings(dataDir,env);
  assert.equal(reopened.project().model.contextWindow,272000);
  assert.equal(reopened.forRole("router").env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW,"272000");
  assert.equal(reopened.forRole("control").env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW,"272000");
  assert.equal(reopened.project().restartRequired,false);
  await reopened.saveCatalog({action:"edit",provider:"claude",id:"default-router",model:"default-router",contextWindow:null,expectedVersion:reopened.catalog().version});
  assert.equal(openModelSettings(dataDir,env).project().model.contextWindow,472000);
});

test("OpenAI Chat uses a fixed Messages bridge and keeps explicit Claude roles and secrets isolated", async t => {
  const dir=await mkdtemp(join(tmpdir(),"cc-chat-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const env={ANTHROPIC_BASE_URL:"https://fixture.example/api",ANTHROPIC_AUTH_TOKEN:"upstream-secret",
    CC_BOT_MODEL:"original",CC_BOT_OPENAI_MODEL:"chat-model",CC_BOT_OPENAI_BRIDGE_URL:"http://bridge:4000",
    CC_BOT_OPENAI_BRIDGE_TOKEN:"bridge-secret",ANTHROPIC_CUSTOM_HEADERS:"other-secret"};
  const settings=openModelSettings(dir,env);
  for (const role of ["router","control","work","review","goal-review"] as const) {
    const route=settings.forRole(role);
    assert.equal(route.model,"chat-model");
    assert.equal(route.env?.ANTHROPIC_BASE_URL,env.CC_BOT_OPENAI_BRIDGE_URL);
    assert.equal(route.env?.ANTHROPIC_AUTH_TOKEN,"bridge-secret");
    assert.equal(route.env?.ANTHROPIC_CUSTOM_HEADERS,undefined);
  }
  assert.equal(settings.project().model.api,"openai-completions");
  assert.equal(settings.project().model.baseURL,env.ANTHROPIC_BASE_URL);
  assert.doesNotMatch(JSON.stringify(settings.project()),/bridge-secret|upstream-secret/);
  const change={expectedVersion:settings.catalog().version,provider:"openai-chat"};
  await assert.rejects(settings.saveProvider({...change,baseURL:"https://other.example"}));
  await assert.rejects(settings.saveSecret({...change,action:"replace",confirm:true,value:"other"}));
  await settings.saveRole({...change,provider:"claude",role:"review",model:"original"});
  const restarted=openModelSettings(dir,env);
  assert.equal(restarted.forRole("review").env?.ANTHROPIC_AUTH_TOKEN,"upstream-secret");
  assert.equal(restarted.forRole("work").model,"chat-model");
  assert.doesNotMatch(await readFile(join(dir,"credentials.model-settings.json"),"utf8"),/bridge-secret|upstream-secret/);
  assert.throws(()=>openModelSettings(dir,{...env,CC_BOT_OPENAI_BRIDGE_TOKEN:""}),/OpenAI bridge/);
});

test("provider defaults persist without changing effective protocol or redirecting bridge credentials",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-provider-save-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const env={ANTHROPIC_BASE_URL:"https://fixture.example/api",CC_BOT_MODEL:"original",
    CC_BOT_OPENAI_MODEL:"chat",CC_BOT_OPENAI_BRIDGE_URL:"http://bridge:4000",CC_BOT_OPENAI_BRIDGE_TOKEN:"private"};
  for (const [provider,api] of [["openai-chat","openai-completions"],["claude","anthropic-messages"]]) {
    const settings=openModelSettings(dir,env);
    const body={provider,api:"",baseURL:env.ANTHROPIC_BASE_URL,expectedVersion:settings.catalog().version};
    const receipt=await settings.saveProvider(body);
    assert.equal(receipt.changed,true);
    assert.equal(receipt.restartRequired,false);
    const reopened=openModelSettings(dir,env);
    const route=()=>reopened.catalog().providers.find(p=>p.provider===provider)!;
    assert.equal(route().api,api);
    assert.equal(route().useDefaultApi,true);
    assert.equal(reopened.forRole("work").env?.ANTHROPIC_BASE_URL,env.CC_BOT_OPENAI_BRIDGE_URL);
    await assert.rejects(reopened.saveProvider(body),/SETTINGS_VERSION_CONFLICT/);
    const current={...body,expectedVersion:receipt.version};
    assert.equal((await reopened.saveProvider(current)).changed,false);
    if(provider==="openai-chat"){
      await assert.rejects(reopened.saveProvider({...current,baseURL:"https://other.example"}),/SETTINGS_ENDPOINT_MANAGED/);
      await assert.rejects(reopened.saveProvider({...current,api:"anthropic-messages"}),/SETTINGS_INPUT_INVALID/);
    }
    assert.equal((await reopened.saveProvider({...current,api})).changed,true);
    assert.equal(route().useDefaultApi,false);
  }
});

const original = { ANTHROPIC_BASE_URL:"https://fixture.example/api", CC_BOT_MODEL:"original" };
const bridged = { ...original, CC_BOT_OPENAI_MODEL:"chat", CC_BOT_OPENAI_BRIDGE_URL:"http://bridge:4000",
  CC_BOT_OPENAI_BRIDGE_TOKEN:"fixture-bridge-secret" };

test("removing the bridge requires releasing explicit role references, not deleting the saved catalog", async t => {
  const dir=await mkdtemp(join(tmpdir(),"cc-bridge-off-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const store=openModelSettings(dir,bridged);
  await store.saveRole({role:"router",provider:"openai-chat",model:"chat",expectedVersion:store.catalog().version});
  assert.throws(()=>openModelSettings(dir,original),/OpenAI/);
  for (const role of ["router","review","task"]) {
    await store.saveRole({role,provider:"claude",model:"original",expectedVersion:store.catalog().version});
  }
  const restarted=openModelSettings(dir,bridged);
  assert.ok(restarted.project().roleModels.roles.every(r=>r.running.provider==="claude"));
  const disabled=openModelSettings(dir,original);
  assert.deepEqual(disabled.catalog().providers.map(p=>p.provider),["claude"]);
  assert.ok(disabled.project().roleModels.roles.every(r=>r.running.provider==="claude"));
  assert.equal(disabled.forRole("work").env?.ANTHROPIC_BASE_URL,original.ANTHROPIC_BASE_URL);
  assert.equal(disabled.project().restartRequired,false);
});

test("deployment changes invalidate stale role edits even when the saved file has not changed", async t => {
  const dir=await mkdtemp(join(tmpdir(),"cc-bridge-version-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const settings=openModelSettings(dir,bridged);
  const edit={role:"review",provider:"claude",model:"original"};
  const initial=settings.catalog().version;
  const other={...bridged,CC_BOT_OPENAI_MODEL:"other"};
  assert.notEqual(openModelSettings(dir,other).catalog().version,initial);
  const saved=await settings.saveRole({...edit,expectedVersion:initial});
  const file=join(dir,"credentials.model-settings.json");
  const before=await readFile(file,"utf8");
  assert.equal(openModelSettings(dir,bridged).catalog().version,saved.version);
  assert.equal(openModelSettings(dir,{...bridged,CC_BOT_OPENAI_BRIDGE_TOKEN:"rotated"}).catalog().version,saved.version);
  for (const env of [other, {...bridged,ANTHROPIC_BASE_URL:"https://new.example/api"},
    {...bridged,CC_BOT_OPENAI_BRIDGE_URL:"http://next:4000"}, original]) {
    const reopened=openModelSettings(dir,env);
    const version=reopened.catalog().version;
    assert.notEqual(version,saved.version);
    assert.equal(reopened.project().modelVersion,version);
    assert.doesNotMatch(version,/fixture-bridge-secret|https?:/);
    await assert.rejects(reopened.saveRole({...edit,role:"router",expectedVersion:saved.version}),/SETTINGS_VERSION_CONFLICT/);
    assert.equal(await readFile(file,"utf8"),before);
  }
});

test("feedback drafts redact upstream and bridge credentials on creation, edit and readback", async t => {
  const dataDir=await mkdtemp(join(tmpdir(),"cc-feedback-"));
  t.after(()=>rm(dataDir,{recursive:true,force:true}));
  const env={...bridged,ANTHROPIC_AUTH_TOKEN:"fixture-upstream-token"};
  const modelSettings=openModelSettings(dataDir,env);
  const {api}=createWebAPI({dataDir,workspace:dataDir,options:{env},adapters:[],knowledge:{skillsDir:dataDir},
    modelSettings} as unknown as Parameters<typeof createWebAPI>[0]);
  const request=(method:string,path:string,input={})=>api({method,path,body:async()=>input,
    query:new URLSearchParams(),sessionId:"fixture",base:"http://localhost"});
  const pair=env.ANTHROPIC_AUTH_TOKEN+" "+env.CC_BOT_OPENAI_BRIDGE_TOKEN;
  const created=await request("POST","/feedback/draft",{title:"title "+pair,description:"body "+pair});
  assert.equal(created?.status,201);
  const draft=created!.value as {id:string;title:string;body:string};
  const path="/feedback/"+draft.id;
  // A newly saved credential can share a prefix with the still-running one.
  const replacement=env.ANTHROPIC_AUTH_TOKEN+"-replacement";
  await modelSettings.saveSecret({provider:"claude",action:"replace",value:replacement,confirm:true,
    expectedVersion:modelSettings.catalog().version});
  const updated=pair+" "+replacement;
  const edited=await request("PATCH",path,{title:"edited "+updated,body:"updated "+updated});
  const read=await request("GET",path);
  const masked="[redacted] [redacted]";
  assert.equal(draft.title,"title "+masked);
  assert.equal(draft.body,"body "+masked);
  for (const response of [edited,read]) {
    const value=response?.value as typeof draft;
    assert.equal(value.title,"edited "+masked+" [redacted]");
    assert.equal(value.body,"updated "+masked+" [redacted]");
  }
});

test("Team model profiles expose capability facts and apply configured provider/model/effort to new members", async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-team-models-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const env={CC_BOT_MODEL:"lead-model",ANTHROPIC_BASE_URL:"https://lead.example.test",ANTHROPIC_AUTH_TOKEN:"lead-secret"};
  const store=openModelSettings(dir,env);
  const ver=()=>store.project().modelVersion;
  await store.saveProvider({provider:"worker",action:"create",model:"fast",baseURL:"https://worker.example.test",expectedVersion:ver()});
  await store.saveCatalog({provider:"worker",action:"edit",id:"fast",model:"fast",name:"Fast Worker",input:["text","image"],contextWindow:100000,reasoningEfforts:{low:"low",high:"high"},expectedVersion:ver()});
  await store.saveSecret({provider:"worker",action:"replace",value:"worker-secret",confirm:true,expectedVersion:ver()});
  const profiles=[{id:"fast",provider:"worker",model:"fast",reasoningEffort:"low",description:"Suitable for scoped implementation"},
    {id:"deep",provider:"worker",model:"fast",reasoningEffort:"high",description:"Deep verification"}];
  const web=createWebSettings({dataDir:dir,env,modelSettings:store});
  const res=(await web.api({path:"/settings/team-models",method:"PUT",body:async()=>({models:profiles,expectedVersion:ver()}),query:new URLSearchParams(),base:"http://localhost",sessionId:"fixture"}))?.value as any;
  assert.equal(res.ok,true);
  assert.deepEqual(res.teamModels.saved,profiles);
  assert.equal(res.teamModels.restartRequired,false);
  assert.equal(store.forTeam().length,2);
  assert.equal(store.project().restartRequired,false);
  assert.doesNotMatch(JSON.stringify(store.project()),/worker-secret|lead-secret/);
  assert.deepEqual(store.catalog().providers.find(p=>p.provider==="worker")?.models[0]?.references,["team:fast","team:deep"]);
  await assert.rejects(store.saveTeamModels({models:[{...profiles[0],reasoningEffort:"medium"}],expectedVersion:ver()}),/SETTINGS_INPUT_INVALID/);
  const restarted=openModelSettings(dir,env),team=restarted.forTeam();
  assert.equal(team[0]?.model,"fast");assert.equal(team[0]?.effort,"low");assert.equal(team[1]?.effort,"high");
  assert.equal(team[0]?.description,"Suitable for scoped implementation");
  assert.equal(team[0]?.contextWindow,100000);assert.deepEqual(team[0]?.input,["text","image"]);
  assert.deepEqual(team[0]?.reasoningEfforts,["low","high"]);
  assert.equal(team[0]?.env?.ANTHROPIC_BASE_URL,"https://worker.example.test");
  assert.equal(team[0]?.env?.ANTHROPIC_API_KEY,"worker-secret");assert.equal(team[0]?.env?.ANTHROPIC_AUTH_TOKEN,undefined);
  assert.equal(restarted.forRole("work").model,"lead-model");
  assert.equal(restarted.project().restartRequired,false);
  await restarted.saveTeamModels({models:[],expectedVersion:restarted.project().modelVersion});
  assert.equal(restarted.forTeam().length,0);
  assert.equal(openModelSettings(dir,env).forTeam().length,0);
});

test("Goal Review inherits Reviewer selection, with no independent model configuration or active reference",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"cc-goal-review-model-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=join(dir,"credentials.model-settings.json");
  const data={version:"legacy",providers:[{id:"claude",endpoint:"",models:[
    {id:"reviewer",name:null,input:null,efforts:{low:null}},
    {id:"old-goal-model",name:null,input:null,efforts:{high:null}},
    {id:"next-reviewer",name:null,input:null,efforts:{medium:null}}
  ]}],roles:{review:{provider:"claude",model:"reviewer",reasoningEffort:"low"},goalReview:{provider:"claude",model:"old-goal-model",reasoningEffort:"high"}}};
  await writeFile(file,JSON.stringify(data));
  const store=openModelSettings(dir,{});
  assert.deepEqual(store.project().roleModels.roles.map(r=>r.role),["router","review","task"]);
  assert.deepEqual(store.forRole("goal-review"),store.forRole("review"));
  assert.equal(store.forRole("goal-review").model,"reviewer");
  assert.equal(store.forRole("goal-review").effort,"low");
  assert.equal(store.catalog().providers[0]?.models.find(m=>m.id==="old-goal-model")?.references.length,0);
  // Loading existing deployments never overwrites the old rollback selection.
  assert.equal(await readFile(file,"utf8"),JSON.stringify(data));
  await assert.rejects(store.saveRole({role:"goalReview",provider:"claude",model:"old-goal-model",expectedVersion:store.catalog().version}),/SETTINGS_INPUT_INVALID/);
  await store.saveRole({role:"review",provider:"claude",model:"next-reviewer",reasoningEffort:"medium",expectedVersion:store.catalog().version});
  assert.deepEqual(store.forRole("goal-review"),store.forRole("review"));
  assert.equal(store.forRole("goal-review").model,"next-reviewer");
  assert.equal(store.forRole("goal-review").effort,"medium");
  const restarted=openModelSettings(dir,{});
  assert.deepEqual(restarted.forRole("goal-review"),restarted.forRole("review"));
  assert.equal(restarted.forRole("goal-review").model,"next-reviewer");
});