import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { nextScheduleTime, scheduleSummary } from "../src/ledger/schedule-recurrence.ts";
import { createWebAPI } from "../src/console/web-api.ts";
import { TaskLedger } from "../src/ledger/index.ts";

const script = fileURLToPath(new URL("../src/operators/schedules.ts", import.meta.url));

test("schedule CLI updates the ledger across running processes", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-bot-operator-"));
  const ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  t.after(async () => {
    ledger.close();
    await rm(dir, { recursive: true, force: true });
  });
  ledger.createTask({ id: "release", title: "Prepare release" });

  function run(...args: string[]) {
    const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", script, ...args], {
      env: { ...process.env, CC_BOT_DATA_DIR: dir },
      encoding: "utf8"
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return JSON.parse(result.stdout);
  }

  assert.deepEqual(run("list"), []);
  const original = run("create", "check-release", "--at", "2026-01-01T09:00:00+08:00",
    "--instruction", "核对发布结果", "--task", "release");
  assert.equal(original.enabled, true);
  assert.equal(original.checkAt, "2026-01-01T01:00:00.000Z");
  assert.equal(original.taskId, "release");

  const disabled = run("disable", "check-release");
  assert.equal(disabled.enabled, false);
  const edited = run("edit", "check-release", "--instruction", "核对最新发布结果",
    "--at", "2026-01-01T02:00:00Z");
  assert.equal(edited.enabled, false);
  assert.equal(edited.taskId, "release");
  assert.equal(ledger.nextDue("2026-01-01T03:00:00Z"), undefined);

  const standalone = run("edit", "check-release", "--clear-task");
  assert.equal(standalone.taskId, undefined);
  const enabled = run("enable", "check-release");
  assert.equal(enabled.checkAt, "2026-01-01T02:00:00.000Z");
  assert.notEqual(enabled.revision, edited.revision);
  const notice = ledger.nextDue("2026-01-01T03:00:00Z")!;
  assert.equal(notice.kind, "schedule");
  assert.equal(notice.kind === "schedule" && notice.instruction, "核对最新发布结果");
  ledger.acknowledgeDue(notice, "2026-01-01T03:00:00Z");
  assert.deepEqual(run("list"), [{ ...enabled, acknowledgedAt: "2026-01-01T03:00:00.000Z" }]);
  assert.equal(run("enable", "check-release").revision, enabled.revision);
  assert.equal(ledger.nextDue("2026-01-01T04:00:00Z"), undefined);
});

test("recurring schedule survives restart, retains its cadence and consumes only the current occurrence", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-bot-recurring-"));
  let ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  t.after(async () => { ledger.close(); await rm(dir, { recursive: true, force: true }); });
  const checkAt = "2026-12-24T01:00:00.000Z";
  const schedule = ledger.saveSchedule({ id: "interval", instruction: "Check progress", checkAt, recurrence: { kind: "interval", minutes: 90 } });
  const due = ledger.nextDue(checkAt)!;
  assert.equal(due.id, "schedule:" + schedule.revision);
  ledger.acknowledgeDue(due, "2026-12-24T05:00:00Z");
  ledger.close();
  ledger = new TaskLedger(join(dir, "tasks.sqlite"));
  const next = ledger.schedules()[0];
  assert.equal(next.checkAt, "2026-12-24T05:30:00.000Z");
  assert.equal(next.enabled, true);
  assert.equal(next.acknowledgedAt, undefined);
  assert.equal(next.lastTriggeredAt, "2026-12-24T05:00:00.000Z");
  assert.notEqual(next.revision, schedule.revision);
  assert.equal(ledger.nextDue("2026-12-24T05:29:59Z"), undefined);
  ledger.acknowledgeDue(due, "2026-12-24T05:05:00Z");
  assert.deepEqual(ledger.schedules()[0], next);
  const second = ledger.nextDue(next.checkAt)!;
  assert.notEqual(second.id, due.id);
  ledger.acknowledgeDue(second, next.checkAt);
  assert.equal(ledger.schedules()[0].checkAt, "2026-12-24T07:00:00.000Z");
});

test("calendar recurrence supports weekday, multiple times, monthly and timezone transitions", () => {
  assert.equal(nextScheduleTime({kind:"cron",expression:"0 9,17 * * 1-5",timezone:"Asia/Shanghai"}, "2026-12-25T09:00:00Z"), "2026-12-28T01:00:00.000Z");
  assert.equal(nextScheduleTime({kind:"cron",expression:"0 9,17 * * 1-5",timezone:"Asia/Shanghai"}, "2026-12-28T01:00:00Z"), "2026-12-28T09:00:00.000Z");
  assert.equal(nextScheduleTime({kind:"cron",expression:"30 10 1 * *",timezone:"Asia/Shanghai"}, "2026-12-31T12:00:00Z"), "2027-01-01T02:30:00.000Z");
  assert.equal(nextScheduleTime({kind:"cron",expression:"0 9 * * *",timezone:"America/New_York"}, "2026-03-07T14:00:00Z"), "2026-03-08T13:00:00.000Z");
  assert.equal(scheduleSummary({kind:"cron",expression:"0 9 * * 1-5",timezone:"Asia/Shanghai"}), "周一至周五 09:00 · Asia/Shanghai");
  assert.throws(()=>nextScheduleTime({kind:"cron",expression:"not valid",timezone:"Asia/Shanghai"}, "2026-12-24T01:00:00Z"));
});

test("recurring CLI create edit pause resume and convert to once, with actual schedule list projection", async t => {
  const dir = await mkdtemp(join(tmpdir(), "cc-bot-recurring-cli-"));
  const ledger = new TaskLedger(join(dir,"tasks.sqlite"));
  t.after(async()=>{ledger.close();await rm(dir,{recursive:true,force:true})});
  function run(...args:string[]) {
    const result=spawnSync(process.execPath,["--disable-warning=ExperimentalWarning",script,...args],{
      env:{...process.env,CC_BOT_DATA_DIR:dir},encoding:"utf8"
    });
    assert.equal(result.status,0,result.error?.message??result.stderr);
    return JSON.parse(result.stdout);
  }
  const created=run("create","weekly","--cron","0 17 * * 5","--timezone","Asia/Shanghai",
    "--at","2026-12-25T17:00:00+08:00","--instruction","Review releases");
  assert.deepEqual(created.recurrence,{kind:"cron",expression:"0 17 * * 5",timezone:"Asia/Shanghai"});
  const interval=run("create","interval","--every","90m","--instruction","Check updates");
  assert.equal(interval.recurrence.minutes,90);
  run("disable","weekly");
  const edited=run("edit","weekly","--cron","30 10 * * 1","--at","2026-12-28T10:30:00+08:00");
  assert.equal(edited.enabled,false);
  assert.equal(edited.recurrence.timezone,"Asia/Shanghai");
  const active=run("enable","weekly");
  const {api}=createWebAPI({ledger,dataDir:dir,workspace:dir,knowledge:{skillsDir:dir},options:{},adapters:[]} as unknown as Parameters<typeof createWebAPI>[0]);
  const list=async(state:string)=>(await api({path:"/schedules",query:new URLSearchParams({state}),method:"GET",base:"http://127.0.0.1",sessionId:"test",body:async()=>({})}))?.value as {items:Array<{id:string;kind:string;scheduledAt:string;scheduleSummary:string}>};
  assert.deepEqual((await list("active")).items.find(x=>x.id==="weekly"),
    {id:"weekly",title:"Review releases",state:"active",kind:"cron",scheduledAt:active.checkAt,scheduleSummary:"每周一 10:30 · Asia/Shanghai"});
  assert.equal((await list("active")).items.find(x=>x.id==="interval")?.scheduleSummary,"每 90 分钟");
  const once=run("edit","weekly","--once","--at","2026-12-28T12:00:00+08:00");
  assert.equal(once.recurrence,undefined);
  assert.equal((await list("active")).items.find(x=>x.id==="weekly")?.scheduleSummary,"单次");
  run("disable","weekly");
  assert.equal((await list("inactive")).items.find(x=>x.id==="weekly")?.kind,"once");
});

test("a suspended recurring occurrence keeps the next independent occurrence, without marking it sent", t => {
  const ledger=new TaskLedger(":memory:");
  t.after(()=>ledger.close());
  const now=new Date();
  const schedule=ledger.saveSchedule({id:"retry-weekly",instruction:"Check",checkAt:now.toISOString(),recurrence:{kind:"interval",minutes:60}});
  const due=ledger.nextDue(now.toISOString())!;
  ledger.suspendDue(due,"no-progress");
  const next=ledger.schedules()[0];
  assert.notEqual(next.revision,schedule.revision);
  assert.equal(next.acknowledgedAt,undefined);
  assert.equal(next.lastTriggeredAt,undefined);
  assert.ok(next.checkAt>now.toISOString());
  assert.equal(ledger.nextDue(now.toISOString()),undefined);
});

test("a recurring schedule advances when the original Lead starts or receives a task disposition",t=>{
  const ledger=new TaskLedger(":memory:");
  t.after(()=>ledger.close());
  const now=new Date().toISOString();
  ledger.createTask({id:"existing",title:"Check"});
  ledger.saveSchedule({id:"linked",instruction:"Review",checkAt:now,taskId:"existing",recurrence:{kind:"interval",minutes:60}});
  const notice=ledger.nextDue(now)!;
  assert.equal(notice.kind,"schedule");
  if(notice.kind!=="schedule")throw Error("Expected schedule");
  assert.ok(ledger.startScheduledWork(notice,{id:"existing",title:"Check",closure:undefined},"round"));
  assert.equal(ledger.task("existing")?.phase,"running");
  const next=ledger.schedules()[0];
  assert.ok(next.checkAt>now);
  assert.equal(ledger.startScheduledWork(notice,{id:"existing",title:"Check",closure:undefined}),undefined);
  assert.equal(ledger.nextDue(next.checkAt,()=>true),undefined);
  const second=ledger.nextDue(next.checkAt)!;
  if(second.kind!=="schedule")throw Error("Expected schedule");
  ledger.applyScheduledTaskDecision(second,{kind:"close",reason:"Current check complete"});
  assert.equal(ledger.task("existing")?.phase,"closed");
  assert.ok(ledger.schedules()[0].checkAt>next.checkAt);
  assert.equal(ledger.schedules()[0].enabled,true);
});
