import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CCApplication } from "./application.ts";
import { ChannelGateway, ChannelStore } from "./channels/index.ts";
import type { ChannelAdapter } from "./channels/index.ts";
import { TaskLedger } from "./ledger/index.ts";
import { openKnowledge } from "./knowledge/index.ts";
import { startConsole } from "./console/index.ts";
import { ConsoleHistory } from "./console/history.ts";
import { openRoleRunner, RoleRunError } from "./role-runner.ts";
import type { ApplicationOptions } from "./application.ts";

export interface ServiceOptions {
  dataDir: string;
  workspace: string;
  adapters: readonly ChannelAdapter[];
  env?: NodeJS.ProcessEnv;
  model?: string;
  console?: { host?: string; port?: number; token?: string };
  run?: ApplicationOptions["run"];
}

export async function startService(options: ServiceOptions) {
  const dataDir = resolve(options.dataDir);
  const workspace = resolve(options.workspace);
  await mkdir(workspace, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  const knowledge = await openKnowledge(dataDir);
  const inbox = new ChannelStore(join(dataDir, "channels.sqlite"));
  const channels = new ChannelGateway({ store: inbox, adapters: options.adapters, onInboxAdded: wakeRouter });
  const ledger = new TaskLedger(join(dataDir, "tasks.sqlite"));
  for (const task of ledger.tasks()) if (task.phase === "running" && !task.interruption) {
    const sessionId = task.sessions.work;
    ledger.record(task.id, { kind: "interrupted", sessionId, reason: sessionId ? "unknown-effect" : "disconnected" });
  }
  const stop = new AbortController();
  const eventHistory = options.console ? new ConsoleHistory(join(dataDir, "console.sqlite")) : undefined;
  const app = new CCApplication({
    dataDir, workspace, channels, ledger, abortController: stop, model: options.model, env: options.env, run: options.run, eventHistory,
    stageRouterMemory: knowledge.stageRouterMemory,
    resources: async role => {
      const { indexPaths, guidance, hooks, ...sdk } = knowledge.session(role);
      return {
        sdk, indexes: [guidance, ...indexPaths.map(path => "Use SDK Read when needed for this index: " + path)],
        hooks, principles: await knowledge.readPrinciples()
      };
    }
  });
  const web = options.console && eventHistory && await startConsole({
    ...options.console, snapshot: () => app.snapshot(),
    history: (before, _, traceId) => eventHistory.page(before, traceId)
  });
  let active: Promise<void> | undefined;
  let activeReplies: Promise<void> | undefined;
  let activeDeliveries: Promise<void> | undefined;
  let activeAssistance: Promise<void> | undefined;
  let activeCorrections: Promise<void> | undefined;
  let routerWake: NodeJS.Immediate | undefined;
  let nextPatrol = 0;
  let nextProbe = 0;
  let lastProblem: string | undefined;
  const wakePatrol = () => { nextPatrol = 0; };

  function wakeRouter() {
    if (stop.signal.aborted || active || routerWake || ledger.modelAvailability() !== "available") return;
    routerWake = setImmediate(() => {
      routerWake = undefined;
      if (!active) tick(true);
    });
  }

  const tick = (inboxOnly = false) => {
    if (stop.signal.aborted) return;
    if (!inboxOnly) {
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
    }
    if (active) return;
    active = (async () => {
      const now = Date.now();
      if (ledger.modelAvailability() !== "available") {
        if (inboxOnly || stop.signal.aborted || now < nextProbe) return;
        nextProbe = now + 60000;
        const probe = new AbortController();
        const probeOptions = { role: "control" as const, dataDir, workspace, model: options.model, env: options.env,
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
      const patrolAt = Date.now();
      if (!inboxOnly && patrolAt >= nextPatrol) {
        nextPatrol = patrolAt + 60000;
        await app.patrol();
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
      await Promise.all([active, activeReplies, activeDeliveries, activeAssistance, activeCorrections]);
      await app.waitForWork();
      await app.close();
      await web?.close();
      eventHistory?.close();
      inbox.close();
      ledger.close();
    }
  };
}
