import assert from "node:assert/strict";
import test from "node:test";
import { createWebAPI } from "../src/console/web-api.ts";

test("task list sorts the filtered ledger by updated time before paginating", async () => {
  const stamp = (s: string) => "2026-12-14T" + s + ":00.000Z";
  const task = (id: string, time: string, phase = "closed") => ({
    id, title: id, phase, createdAt: stamp("02:00"), updatedAt: stamp(time), sessions: {}, sources: []
  });
  const unordered = [
    task("old", "03:00"), task("tie-b", "06:00"), task("newest", "07:00", "running"),
    task("tie-a", "06:00"), task("mid", "04:00")
  ];
  const { api } = createWebAPI({
    dataDir: ".", workspace: ".", knowledge: { skillsDir: "." }, adapters: [], options: {},
    ledger: { tasks: () => [...unordered] }
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const page = async (query: string) => {
    const out = await api({ path: "/tasks", query: new URLSearchParams(query), method: "GET",
      base: "http://127.0.0.1", sessionId: "test", body: async () => ({}) });
    const data = out?.value as { items: {taskId: string}[]; nextOffset: number | null };
    return { ids: data.items.map(x => x.taskId), next: data.nextOffset };
  };
  assert.deepEqual(await page("limit=2"), { ids: ["newest", "tie-a"], next: 2 });
  assert.deepEqual(await page("state=finished&limit=2"), { ids: ["tie-a", "tie-b"], next: 2 });
  assert.deepEqual(await page("state=finished&limit=2&offset=2"), { ids: ["mid", "old"], next: null });
});


test("Router overview puts executing tasks first and sorts each group before the limit", async () => {
  const stamp = (hour: number) => new Date(Date.UTC(2026, 11, 14, hour)).toISOString();
  const task = (id: string, time: number, phase = "closed") => ({
    id, title: id, phase, createdAt: stamp(0), updatedAt: stamp(time), sessions: {}, sources: []
  });
  const finished = Array.from({ length: 12 }, (_, i) => task("closed-" + i, i + 5));
  const pending = { ...task("waiting-with-running-phase", 19, "running"), followUp: {
    plan: { nextStep: "Check again", assignee: "Bot", checkAt: stamp(22) }
  } };
  const interrupted = { ...task("interrupted-with-running-phase", 18, "running"), interruption: { reason: "disconnected" } };
  const unordered = [...finished, task("running-old", 1, "running"), pending, task("running-new", 2, "running"), interrupted];
  const { api } = createWebAPI({
    dataDir: ".", workspace: ".", knowledge: { skillsDir: "." }, adapters: [], options: {},
    channels: { store: { conversationSummaries: () => [] } },
    ledger: { tasks: () => [...unordered] }
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const out = await api({ path: "/overview", query: new URLSearchParams(), method: "GET",
    base: "http://127.0.0.1", sessionId: "test", body: async () => ({}) });
  const data = out?.value as { tasks: { items: {taskId: string}[]; total: number }; running: {total: number} };
  assert.equal(data.running.total, 2);
  assert.equal(data.tasks.total, 16);
  assert.equal(data.tasks.items.length, 10);
  assert.deepEqual(data.tasks.items.slice(0, 6).map(row => row.taskId), [
    "running-new", "running-old", "waiting-with-running-phase", "interrupted-with-running-phase", "closed-11", "closed-10"
  ]);
});

test("legacy blocked closures show the current linked receipt, not the old send snapshot", async () => {
  const at = "2026-12-15T02:02:00.000Z";
  const reason = "The cause is still unknown.";
  const task = {id:"old",title:"Old report",phase:"closed",createdAt:at,updatedAt:at,sessions:{},sources:[],
    closure:{eventId:"work:blocked-close",at,reason:reason+"（原路汇报未确认送达，见回执）",cancelled:false}};
  let outcome = "unknown";
  const {api} = createWebAPI({
    dataDir:".",workspace:".",knowledge:{skillsDir:"."},adapters:[],options:{},
    ledger:{tasks:()=>[task],receipt:(id:string)=>{
      assert.equal(id,"work:blocked-report");
      return {taskId:task.id,outcome};
    }}
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const closeReason = async () => {
    const out = await api({path:"/tasks",query:new URLSearchParams(),method:"GET",base:"http://127.0.0.1",sessionId:"test",body:async()=>({})});
    return (out?.value as {items:{closeReason:string}[]}).items[0]!.closeReason;
  };
  assert.match(await closeReason(), /未确认送达/u);
  outcome = "failed";
  assert.match(await closeReason(), /发送失败/u);
  outcome = "sent";
  assert.equal(await closeReason(),reason);
  assert.match(task.closure.reason,/未确认送达/u, "historical closure event is not mutated");
});

test("task list exposes separate public commitments while keeping the legacy compatibility field", async () => {
  const at = "2026-12-17T10:50:00.000Z";
  const base = {title:"Example",createdAt:at,updatedAt:at,sessions:{},sources:[]};
  const tasks = [
    {...base,id:"active",phase:"running",expectedAt:at,expectedAtIsCheck:true},
    {...base,id:"legacy",phase:"running",checkInAt:at},
    {...base,id:"both",phase:"running",expectedAt:at,checkInAt:"2026-12-17T10:30:00.000Z",followUp:{eventId:"follow",plan:{kind:"time",assignee:"Lead",nextStep:"check",checkAt:"2026-12-17T10:10:00.000Z",condition:"test"}}},
    {...base,id:"done",phase:"delivered",expectedAt:at}
  ];
  const {api} = createWebAPI({
    dataDir:".",workspace:".",knowledge:{skillsDir:"."},adapters:[],options:{},
    ledger:{tasks:()=>tasks}
  } as unknown as Parameters<typeof createWebAPI>[0]);
  const out = await api({path:"/tasks",query:new URLSearchParams(),method:"GET",base:"http://127.0.0.1",sessionId:"test",body:async()=>({})});
  const {items} = out?.value as {items:{taskId:string; pendingFollowUp:boolean; recoveryCheckAt?:string; expectedAt?:string; checkInAt?:string; followUpPlan?:{expectedAt?:string}}[]};
  const byId = new Map(items.map(row => [row.taskId, row]));
  assert.equal(byId.get("active")?.pendingFollowUp,false);
  assert.equal(byId.get("active")?.recoveryCheckAt,at);
  assert.equal(byId.get("legacy")?.recoveryCheckAt,at);
  assert.equal(byId.get("done")?.recoveryCheckAt,undefined);
  assert.equal(byId.get("active")?.expectedAt,at);
  assert.equal(byId.get("legacy")?.checkInAt,at);
  assert.equal(byId.get("both")?.expectedAt,at);
  assert.equal(byId.get("both")?.checkInAt,"2026-12-17T10:30:00.000Z");
  assert.equal(byId.get("both")?.followUpPlan?.expectedAt,"2026-12-17T10:10:00.000Z");
  assert.equal(byId.get("done")?.expectedAt,undefined);
});
