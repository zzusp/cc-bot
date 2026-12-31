import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CCApplication } from "../src/application.ts";
import { ChannelGateway, ChannelStore } from "../src/channels/index.ts";
import { TaskLedger } from "../src/ledger/index.ts";
import { RoleRunError } from "../src/role-runner.ts";

const result = (sessionId: string, output: unknown) => ({ sessionId, text: JSON.stringify(output), output, durationMs: 1, usage: { inputTokens: 1, outputTokens: 1 } });

test("Watch is woken by the existing recurring schedule and records a run", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-watch-"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const channels = new ChannelGateway({ store, adapters: [] });
  const roles: string[] = [];
  const app = new CCApplication({
    workspace: dir, dataDir: dir, ledger, channels,
    run: async (options) => {
      roles.push(options.role);
      assert.equal(options.role, "watch");
      return result("watch-session", { status: "healthy", conclusion: "No issues", findings: [], actions: [], verification: [] });
    }
  });
  t.after(async () => { await app.close(); store.close(); ledger.close(); await rm(dir, { recursive: true, force: true }); });
  ledger.saveSchedule({ id: "watch-self-check", instruction: "Wake Watch", checkAt: new Date(Date.now() - 1_000).toISOString(), recurrence: { kind: "interval", minutes: 240 }, taskId: null });
  await app.patrol();
  await app.waitForPatrol();
  assert.deepEqual(roles, ["watch"]);
  const run = ledger.watchRuns()[0];
  assert.equal(run?.status, "healthy");
  assert.equal(run?.sessionId, "watch-session");
  assert.ok(Date.parse(ledger.schedules().find(item => item.id === "watch-self-check")!.checkAt) > Date.now());
});

test("Watch resumes the last session after a process restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-watch-restart-"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  ledger.recordWatchRun({ id: "prior-watch", startedAt: new Date(Date.now() - 60_000).toISOString(), sessionId: "prior-watch-session", status: "healthy" });
  const channels = new ChannelGateway({ store, adapters: [] });
  let resume: string | undefined;
  const app = new CCApplication({
    workspace: dir, dataDir: dir, ledger, channels,
    run: async (options) => { resume = options.resume; return result("new-watch-session", { status: "healthy", conclusion: "No issues", findings: [], actions: [], verification: [] }); }
  });
  t.after(async () => { await app.close(); store.close(); ledger.close(); await rm(dir, { recursive: true, force: true }); });
  ledger.saveSchedule({ id: "watch-self-check", instruction: "Wake Watch", checkAt: new Date(Date.now() - 1_000).toISOString(), recurrence: { kind: "interval", minutes: 240 }, taskId: null });
  await app.patrol();
  await app.waitForPatrol();
  assert.equal(resume, "prior-watch-session");
});

test("a failed Watch occurrence advances the recurring schedule for the next check", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-watch-failure-"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const channels = new ChannelGateway({ store, adapters: [] });
  const app = new CCApplication({
    workspace: dir, dataDir: dir, ledger, channels,
    run: async options => options.role === "watch" ? Promise.reject(new RoleRunError("watch-test-failure")) : result("router", { action: "ignore" })
  });
  t.after(async () => { await app.close(); store.close(); ledger.close(); await rm(dir, { recursive: true, force: true }); });
  ledger.saveSchedule({ id: "watch-self-check", instruction: "Wake Watch", checkAt: new Date(Date.now() - 1_000).toISOString(), recurrence: { kind: "interval", minutes: 240 }, taskId: null });
  await app.patrol();
  await app.waitForPatrol();
  assert.equal(ledger.watchRuns()[0]?.status, "failed");
  assert.ok(Date.parse(ledger.schedules().find(item => item.id === "watch-self-check")!.checkAt) > Date.now());
});


test("Watch sends the Router's operational report through the configured fallback, with an actual channel receipt", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-watch-route-"));
  const store = new ChannelStore(join(dir, "channels.sqlite"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const sends: {id:string;conversationId:string;text:string}[] = [];
  const channels = new ChannelGateway({store,adapters:[{id:"fixture",async send(intent) {
    sends.push(intent);
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"actual-alert"};
  }}]});
  let routerRuns=0;
  const app = new CCApplication({workspace:dir,dataDir:dir,ledger,channels,
    run:async (options,turn)=>{
      if(options.role==="watch") {
        assert.doesNotMatch(turn.message,/routerAddress/);
        return result("watch", {status:"needs_router",conclusion:"Need help with unknown channel receipt",findings:["Receipt remains unknown"],actions:[],verification:["Provider outcome not confirmed"]});
      }
      assert.equal(options.role,"router");
      routerRuns++;
      assert.match(turn.message,/Receipt remains unknown/);
      return result("router",{action:"assist",assistance:{text:"Please confirm the provider receipt.",nextStep:"Verify provider outcome",checkAt:"2090-01-01T00:00:00Z"}});
    }});
  t.after(async()=>{await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  app.setAssistanceFallbackChannel("fixture","fallback");
  ledger.saveSchedule({id:"watch-self-check",instruction:"Wake Watch",checkAt:new Date(Date.now()-1000).toISOString(),recurrence:{kind:"interval",minutes:240},taskId:null});
  await app.patrol();
  await app.waitForPatrol();
  assert.equal(routerRuns,1);
  assert.equal(sends.length,1);
  assert.equal(sends[0]?.conversationId,"fallback");
  assert.equal(sends[0]?.text,"Please confirm the provider receipt.");
  assert.equal(store.receipt(sends[0]!.id)?.messageId,"actual-alert");
  assert.equal(store.receipt(sends[0]!.id)?.state,"sent");
  const run=ledger.watchRuns()[0]!;
  assert.match(JSON.stringify(run.verification),/actual-alert/);
  assert.match(JSON.stringify(run.verification),/Provider outcome not confirmed/);
  assert.equal(ledger.tasks().length,0);
  assert.ok(Date.parse(ledger.schedules()[0]!.checkAt)>Date.now());
});

test("Watch runtime failure and normal report share Router fallback execution", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-watch-error-route-"));
  const store = new ChannelStore(join(dir,"channels.sqlite"));
  const ledger = new TaskLedger(join(dir,"tasks.sqlite"));
  let sent=0;
  const channels = new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    sent++;
    assert.equal(intent.conversationId,"fallback");
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"sent",messageId:"watch-error-alert"};
  }}]});
  const app = new CCApplication({workspace:dir,dataDir:dir,ledger,channels,run:async (options,turn)=>{
    if(options.role==="watch") throw new RoleRunError("watch-failed");
    assert.equal(options.role,"router");
    assert.match(turn.message,/watch-failed/);
    assert.equal(turn.event,"watch-check");
    return result("router",{action:"assist",assistance:{text:"Watch failed, investigate.",nextStep:"Inspect the session",checkAt:"2090-01-01T00:00:00Z"}});
  }});
  t.after(async()=>{await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  app.setAssistanceFallbackChannel("fixture","fallback");
  ledger.saveSchedule({id:"watch-self-check",instruction:"Wake Watch",checkAt:new Date(Date.now()-1000).toISOString(),recurrence:{kind:"interval",minutes:240},taskId:null});
  await app.patrol();
  await app.waitForPatrol();
  assert.equal(sent,1);
  const run=ledger.watchRuns()[0]!;
  assert.equal(run.status,"failed");
  assert.match(JSON.stringify(run.verification),/watch-error-alert/);
  assert.equal(store.receipt(run.id+":fallback")?.state,"sent");
  assert.equal(ledger.tasks().length,0);
  assert.ok(Date.parse(ledger.schedules()[0]!.checkAt)>Date.now());
});

test("Watch does not reroute repaired checks or invent a missing original task", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-watch-repaired-"));
  const store = new ChannelStore(join(dir,"channels.sqlite"));
  const ledger = new TaskLedger(join(dir,"tasks.sqlite"));
  const channels = new ChannelGateway({store,adapters:[]});
  const roles:string[]=[];
  let status="repaired";
  const app = new CCApplication({workspace:dir,dataDir:dir,ledger,channels,run:async options=>{
    roles.push(options.role);
    if(options.role==="watch")return result("watch",{status,conclusion:"Checked",findings:[],actions:[],verification:[]});
    return result("router",{action:"lead",taskId:"missing",title:"Must not create",instruction:"Resume"});
  }});
  t.after(async()=>{await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  const due=()=>ledger.saveSchedule({id:"watch-self-check",instruction:"Wake Watch",checkAt:new Date(Date.now()-1000).toISOString(),recurrence:{kind:"interval",minutes:240},taskId:null});
  due();await app.patrol();await app.waitForPatrol();
  assert.deepEqual(roles,["watch"]);
  status="needs_lead";
  due();await app.patrol();await app.waitForPatrol();
  assert.deepEqual(roles,["watch","watch","router"]);
  assert.equal(ledger.tasks().length,0);
  assert.match(JSON.stringify(ledger.watchRuns()[0]!.verification),/No existing task was selected/);
});

test("Watch preserves an unconfirmed fallback receipt rather than declaring delivery", async t => {
  const dir=await mkdtemp(join(tmpdir(),"cc-watch-unconfirmed-"));
  const store=new ChannelStore(join(dir,"channels.sqlite")),ledger=new TaskLedger(join(dir,"tasks.sqlite"));
  let sends=0;
  const channels=new ChannelGateway({store,adapters:[{id:"fixture",async send(intent){
    sends++;
    return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"unknown",reason:"Provider unavailable"};
  }}]});
  const app=new CCApplication({workspace:dir,dataDir:dir,ledger,channels,run:async options=>options.role==="watch"
    ? result("watch",{status:"needs_router",conclusion:"Provider receipt unresolved",findings:[],actions:[],verification:[]})
    : result("router",{action:"assist",assistance:{text:"Please verify.",nextStep:"Check provider",checkAt:"2090-01-01T00:00:00Z"}})});
  t.after(async()=>{await app.close();store.close();ledger.close();await rm(dir,{recursive:true,force:true});});
  app.setAssistanceFallbackChannel("fixture","fallback");
  ledger.saveSchedule({id:"watch-self-check",instruction:"Wake Watch",checkAt:new Date(Date.now()-1000).toISOString(),recurrence:{kind:"interval",minutes:240},taskId:null});
  await app.patrol();await app.waitForPatrol();
  const run=ledger.watchRuns()[0]!;
  assert.equal(store.receipt(run.id+":fallback")?.state,"unknown");
  assert.match(JSON.stringify(run.verification),/unknown/);
  assert.doesNotMatch(JSON.stringify(run.verification),/messageId/);
  assert.equal(run.status,"needs_router");
  assert.equal(ledger.tasks().length,0);
  await app.patrol();await app.waitForPatrol();
  assert.equal(sends,1);
});
