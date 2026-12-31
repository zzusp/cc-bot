import { access, mkdir } from "node:fs/promises";
import { isAbsolute, relative, sep, join, resolve } from "node:path";
import { CCApplication } from "./application.ts";
import { ChannelGateway, ChannelStore } from "./channels/index.ts";
import { startChannelLookup } from "./channels/lookup.ts";
import type { ChannelAdapter } from "./channels/index.ts";
import type { DingTalkSubscriptionConfig } from "./channels/dingtalk-subscriptions.ts";
import { TaskLedger } from "./ledger/index.ts";
import { openModelSettings } from "./console/model-settings.ts";
import { ChatGPTAuth } from "./models/chatgpt-auth.ts";
import { startChatGPTBridge } from "./models/chatgpt-responses.ts";
import { contactFactsForTurn, openKnowledge } from "./knowledge/index.ts";
import { reviewMemory } from "./knowledge/review.ts";
import { SkillUsageStore } from "./knowledge/skill-usage.ts";
import { MemoryUsageStore } from "./knowledge/memory-usage.ts";
import { startConsole } from "./console/index.ts";
import { openConsoleChanges } from "./console/changes.ts";
import { consoleAssets } from "./console/web.ts";
import { createWorkLog } from "./console/work-log.ts";
import { createWebAPI, createWebChannel } from "./console/web-api.ts";
import { ConsoleHistory } from "./console/history.ts";
import { NativeUsageHistory } from "./console/usage-history.ts";
import { openRoleRunner, RoleRunError } from "./role-runner.ts";
import type { ApplicationOptions } from "./application.ts";

export interface ServiceOptions {
  dataDir: string;
  workspace: string;
  adapters: readonly ChannelAdapter[];
  dingtalkSubscriptions?: DingTalkSubscriptionConfig;
  env?: NodeJS.ProcessEnv;
  model?: string;
  channelStatus?: (channel: string) => { connected: boolean; degraded: boolean } | undefined;
  conversationName?: (channel: string, conversationId: string) => string | undefined;
  conversationConnected?: (channel: string, conversationId: string) => boolean | undefined;
  console?: { host?: string; port?: number; token?: string };
  run?: ApplicationOptions["run"];
  shadowRouterCompaction?: boolean;
}

export async function startService(options: ServiceOptions) {
  const dataDir = resolve(options.dataDir);
  const workspace = resolve(options.workspace);
  await mkdir(workspace, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  let memoryUsage: MemoryUsageStore | undefined;
  try { memoryUsage = new MemoryUsageStore(join(dataDir, "memory-usage.sqlite")); }
  catch { console.error("Memory usage tracking unavailable"); }
  let skillUsage: SkillUsageStore | undefined;
  try { skillUsage = new SkillUsageStore(join(dataDir, "skill-usage.sqlite")); }
  catch { console.error("Skill usage tracking unavailable"); }
  const knowledge = await openKnowledge(dataDir, memoryUsage, skillUsage).catch(error => { skillUsage?.close(); memoryUsage?.close(); throw error; });
  const chatgptAuth = new ChatGPTAuth(dataDir);
  const chatgptBridge = await startChatGPTBridge(chatgptAuth);
  const modelSettings = openModelSettings(dataDir, options.env, options.model, {auth:chatgptAuth,...chatgptBridge});
  const inbox = new ChannelStore(join(dataDir, "channels.sqlite"));
  const hasLegacyAssets = options.console && await access(new URL("index.html", consoleAssets)).then(() => true, () => false);
  const adapters = hasLegacyAssets && !options.adapters.some(adapter => adapter.id === "web")
    ? [...options.adapters, createWebChannel(inbox, dataDir)] : options.adapters;
  const stop = new AbortController();
  const channels = new ChannelGateway({ store: inbox, adapters, onInboxAdded: wakeRouter, signal: stop.signal });
  const ledger = new TaskLedger(join(dataDir, "tasks.sqlite"));
  // Watch is a session woken by the existing schedule/ledger path. It is not a
  // separate process and carries no business task identity.
  const watchSchedule = ledger.schedules().find(schedule => schedule.id === "watch-self-check");
  ledger.saveSchedule({
    id: "watch-self-check",
    instruction: "Wake the Watch session for the four-hour internal runtime and collaboration self-check.",
    checkAt: watchSchedule?.checkAt ?? new Date(Date.now() + 240 * 60_000).toISOString(),
    recurrence: { kind: "interval", minutes: 240 },
    taskId: null,
    enabled: true
  });
  const learning=ledger.enableLearning();
  learning.recover();
  const workLog = await createWorkLog(dataDir, ledger, (date,timezone)=>learning.enqueueDaily(date,timezone));
  // A running task with an open settlement is already owned by the
  // settlement/recovery path.  It may legitimately have no candidate event
  // while a round-scoped autonomous result is being resumed.  Treating every
  // such task as a crashed Work session creates a false unknown-effect
  // breakpoint during a normal deployment restart.
  for (const task of ledger.tasks()) if (task.phase === "running" && !task.candidateEventId && !task.interruption && !task.followUp && !task.settlement) {
    const sessionId = task.sessions.lead;
    ledger.record(task.id, { kind: "interrupted", sessionId, reason: sessionId ? "unknown-effect" : "disconnected" });
  }
  const eventHistory = options.console ? new ConsoleHistory(join(dataDir, "console.sqlite")) : undefined;
  const app = new CCApplication({
    dataDir, workspace, channels, ledger, abortController: stop, model: options.model, env: options.env, run: options.run, shadowRouterCompaction: options.shadowRouterCompaction, eventHistory, modelForRole: modelSettings.forRole, modelForTeam: modelSettings.forTeam,
    stageRouterMemory: knowledge.saveLessons,
    stageRouterContacts: knowledge.saveContacts,
    findMemoryHints: knowledge.findMemoryHints,
    readMemoryIndex: knowledge.readMemoryIndex,
    resources: async role => {
      const { indexPaths, guidance, hooks, ...sdk } = knowledge.session(role);
      hooks.PreToolUse=[...(hooks.PreToolUse??[]),{matcher:"^(Write|Edit|NotebookEdit)$",hooks:[async event=>{
        if(event.hook_event_name!=="PreToolUse")return {};
        const input=event.tool_input as {file_path?:string;notebook_path?:string};
        const path=relative(knowledge.memoryDir,resolve(event.cwd,input.file_path??input.notebook_path??"."));
        if(!isAbsolute(path)&&path!==".."&&!path.startsWith(".."+sep))return {decision:"block",reason:"Shared memory is saved via memoryChanges or a Lead evidence checkpoint. Keep contacts separate."};
        return {};
      }]}];
      const [principles, contactIndex, bot] = await Promise.all([
        knowledge.readPrinciples(),
        role === "router" || role === "lead" || role === "contact" ? knowledge.readContactsIndex() : "",
        knowledge.operatorPrinciples.read("bot")
      ]);
      return {
        sdk, indexes: [guidance, ...indexPaths.filter(path => role === "review" || path !== knowledge.contactsIndexPath).map(path => "Use SDK Read when needed for this index: " + path),
          ...(contactIndex ? ["Current private contacts index, one lookup entry per person. Use it directly; do not reread the index or quote it in a reply. Resolve profile links under " + knowledge.contactsDir + " and open only the relevant profile if needed.\n" + contactIndex] : [])],
          ...(contactIndex && (role === "router" || role === "lead" || role === "contact") && { contactFacts: (message: string) => contactFactsForTurn(contactIndex, message) }),
        hooks, memoryDirectory: knowledge.memoryDir, botProfile: bot.text, principles
      };
    }
  });
  await app.startRouter().catch(() => {}); // Bring up the resident before channel polling; the service tick retries a disconnected session.
  const usageHistory = hasLegacyAssets ? new NativeUsageHistory(dataDir) : undefined;
  const legacy = hasLegacyAssets && eventHistory ? createWebAPI({ app, channels, ledger, knowledge, history: eventHistory, options, adapters, dataDir, workspace, workLog, modelSettings, usageHistory }) : undefined;
  let changes: ReturnType<typeof openConsoleChanges> | undefined;
  if (legacy) try { changes=openConsoleChanges(dataDir,legacy.changeState); }
  catch { console.error("Console change notifications unavailable; existing read API remains available"); }
  const web = options.console && eventHistory && await startConsole({
    ...options.console, snapshot: () => app.snapshot(),
    legacy: legacy ? {...legacy,changes} : undefined,
    history: (before, _, traceId) => eventHistory.page(before, traceId),
    reviews: (taskId, before, limit) => ledger.reviewHistory(taskId, before, limit)
  });
  const channelLookup = await startChannelLookup(dataDir, channels);
  let active: Promise<void> | undefined;
  let activeReplies: Promise<void> | undefined;
  let activeDeliveries: Promise<void> | undefined;
  let activeAssistance: Promise<void> | undefined;
  let activeCorrections: Promise<void> | undefined;
  let routerWake: NodeJS.Immediate | undefined;
  let patrolWake: NodeJS.Immediate | undefined;
  let nextIndexRefresh = 0;
  let nextUsageRefresh = 0;
  let contactSequence = 0;
  let nextContactScan = 0;
  let contactScan: Promise<void> | undefined;
  let nextPatrol = 0;
  let nextProbe = 0;
  let lastProblem: string | undefined;
  const wakePatrol = () => { nextPatrol = 0; };
  let nextAssistanceLedgerCheck = 0;

  function wakeRouter() {
    if (stop.signal.aborted || active || routerWake || ledger.modelAvailability() !== "available") return;
    routerWake = setImmediate(() => {
      routerWake = undefined;
      if (!active) tick(true);
    });
  }

  const tick = (inboxOnly = false) => {
    if(!inboxOnly&&!stop.signal.aborted&&ledger.modelAvailability()==="available"){
      void learning.tick(knowledge,()=>({role:"review",workspace,dataDir,...modelSettings.forRole("review"),abortController:stop}),options.run ? (k,o,e,_run,daily)=>reviewMemory(k,o,e,options.run,daily) : undefined);
    }
    if (stop.signal.aborted) return;
    if (!inboxOnly) void app.startRouter().catch(() => {});
    if (!inboxOnly) {
      const now = Date.now();
      if (usageHistory && now >= nextUsageRefresh) {
        nextUsageRefresh = now + 5 * 60_000;
        void usageHistory.refresh().catch(() => console.error("Native usage indexing failed"));
      }
      if (!contactScan && now >= nextContactScan) {
        contactScan = (async () => {
          const senders = inbox.observedContactSenders(contactSequence);
          await knowledge.observeContactSenders(senders);
          contactSequence = senders.at(-1)?.sequence ?? contactSequence;
          nextContactScan = Date.now() + (senders.length === 200 ? 0 : 10_000);
        })().catch((error: unknown) => {
          nextContactScan = Date.now() + 60_000;
          if (!stop.signal.aborted) console.error("Contact roster update failed", error instanceof Error ? error.name : "unknown", (error as NodeJS.ErrnoException | undefined)?.code ?? "");
        }).finally(() => { contactScan = undefined; });
      }
      if (now >= nextAssistanceLedgerCheck) {
        nextAssistanceLedgerCheck = now + 60000;
        try { if (ledger.auditAssistance(new Date(now).toISOString())) wakePatrol(); }
        catch { if (!stop.signal.aborted) console.error("Assistance ledger audit failed"); }
      }
      void workLog.tick().catch(() => console.error("Daily Work Log check failed"));
      activeReplies ??= app.reconcileReplies().catch(() => {
        if (!stop.signal.aborted) console.error("Ordinary reply receipt check failed");
      }).finally(() => { activeReplies = undefined; });
      activeDeliveries ??= app.reconcileDeliveries(wakePatrol).catch(() => {
        if (!stop.signal.aborted) console.error("Final delivery receipt check failed");
      }).finally(() => { activeDeliveries = undefined; });
      activeAssistance ??= app.reconcileAssistance(wakePatrol).catch(() => {
        if (!stop.signal.aborted) console.error("Assistance receipt check failed");
      }).finally(() => { activeAssistance = undefined; });
      activeCorrections ??= app.reconcileCorrections().catch(() => {
        if (!stop.signal.aborted) console.error("Message correction check failed");
      }).finally(() => { activeCorrections = undefined; });
      if (!patrolWake && now >= nextPatrol && ledger.modelAvailability() === "available") {
        nextPatrol = now + 60000;
        // Let inbox polling claim Router first, without joining its promise.
        patrolWake = setImmediate(() => {
          patrolWake = undefined;
          if (stop.signal.aborted) return;
          try { app.auditUntrackedTasks(); }
          catch { if (!stop.signal.aborted) console.error("Untracked task ledger audit failed"); }
          try { app.dispatchPatrol(); }
          catch { if (!stop.signal.aborted) console.error("Ledger patrol dispatch failed"); }
        });
      }
    }
    if (active) return;
    active = (async () => {
      const now = Date.now();
      if (ledger.modelAvailability() !== "available") {
        if (inboxOnly || stop.signal.aborted || now < nextProbe) return;
        nextProbe = now + 60000;
        const probe = new AbortController();
        const probeOptions = { role: "control" as const, dataDir, workspace, ...modelSettings.forRole("router"),
          abortController: probe, maxTurns: 1 };
        const turn = { objective: "Verify the model is responding. Reply with OK.", message: "Service health probe." };
        const runner = options.run ? undefined : openRoleRunner(probeOptions);
        const cancelProbe = () => {
          probe.abort();
          void runner?.close();
        };
        const deadline = setTimeout(cancelProbe, 20000);
        stop.signal.addEventListener("abort", cancelProbe, { once: true });
        try {
          if (options.run) await options.run(probeOptions, turn);
          else await runner!.run(turn);
          if (!probe.signal.aborted) ledger.setModelAvailability("available");
        } catch (error) {
          if (!probe.signal.aborted && error instanceof RoleRunError && error.availability) ledger.setModelAvailability(error.availability);
        } finally {
          clearTimeout(deadline);
          stop.signal.removeEventListener("abort", cancelProbe);
          await runner?.close();
        }
        return;
      }
      await app.poll();
      const refreshAt = Date.now();
      if (!inboxOnly && !stop.signal.aborted && refreshAt >= nextIndexRefresh) {
        nextIndexRefresh = refreshAt + 60000;
        await knowledge.refreshIndexes();
      }
      lastProblem = undefined;
    })().catch((error: unknown) => {
      const problem = error instanceof Error ? error.name + ": " + error.message : "Service iteration failed";
      if (problem !== lastProblem && !stop.signal.aborted) {
        lastProblem = problem;
        console.error(problem);
      }
    }).finally(() => { active = undefined; });
  };
  const timer = setInterval(tick, 1000);
  tick();

  return {
    app, channels, ledger, knowledge,
    consoleUrl: web?.url,
    signal: stop.signal,
    async close() {
      stop.abort();
      clearInterval(timer);
      if (routerWake) clearImmediate(routerWake);
      if (patrolWake) clearImmediate(patrolWake);
      await Promise.all([active, activeReplies, activeDeliveries, activeAssistance, activeCorrections,
        contactScan, app.waitForPatrol()]);
      await learning.idle();
      await app.waitForWork();
      await app.close();
      await channelLookup.close();
      await web?.close();
      changes?.close();
      await usageHistory?.idle().catch(() => {});
      chatgptAuth.close();
      await chatgptBridge.close();
      eventHistory?.close();
      skillUsage?.close();
      memoryUsage?.close();
      inbox.close();
      await workLog.close();
      ledger.close();
    }
  };
}
