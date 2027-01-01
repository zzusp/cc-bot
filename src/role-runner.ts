import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { type SDKControlGetContextUsageResponse, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { openConversation } from "./conversation.ts";
import { latestTranscriptEntry } from "./knowledge/history.ts";
import { waitNativeTranscriptMessage } from "./console/web-sessions.ts";
import type { SessionOptions } from "./runtime.ts";
import type { InterruptionReason, WorkMemoryEvidence, WorkPermissionDenial, WorkToolReceipt } from "./ledger/types.ts";
import { formatTurn, peerThinkingContext } from "./turn.ts";
import type { Turn } from "./turn.ts";
import { nativePeerBodies, nativePeerMembers } from "./native-peer.ts";
import { parseSettlement } from "./ledger/settlement.ts";

export type TeamModelOption = Pick<SessionOptions,"env"|"model"|"effort"> & {
  id:string; provider:string; label:string; description?:string; input:("text"|"image")[]|null; contextWindow:number|null; reasoningEfforts:string[]|null;
};

export type RoleRunOptions = Omit<SessionOptions, "input"> & {
  teamLead?: boolean;
  teamKey?: string;
  teamModels?: readonly TeamModelOption[];
  thinkMember?: { address:string; task:string; resume?:string; context:Turn; guidance?:string; onSession:(sessionId:string)=>void };
  onLeadInput?: (id:string)=>void;
  onLeadWaiting?: (waiting:boolean)=>void;
};
type Observer = (event: SDKMessage, readContext?: () => Promise<SDKControlGetContextUsageResponse>) => void;

export type PeerPublisherProgress = { ready(): void; submitted(): void; failed(error?:RoleRunError): void };

export interface RoleResult {
  sessionId: string;
  output: unknown;
  text: string;
  durationMs: number;
  firstOutputMs?: number;
  transcriptEntryId?: string;
  usage: { inputTokens: number; outputTokens: number };
  contextUsage?: SDKControlGetContextUsageResponse;
  memoryEvidence?: WorkMemoryEvidence;
  toolReceipts?: WorkToolReceipt[];
  permissionDenials?: WorkPermissionDenial[];
  supplementInterruption?: "unknown-effect" | "refused";
  dispatchIntentSubmitted?: boolean;
  nativeRelayAccepted?: boolean;
}

export type RouterShadowSession = {
  sessionId: string;
  summary: string;
  runner: ReturnType<typeof openRoleRunner>;
};

export class RoleRunError extends Error {
  readonly code: string;
  readonly availability?: "unavailable" | "quota";
  readonly sessionId?: string;
  readonly previousResult?: RoleResult;

  constructor(code: string, availability?: "unavailable" | "quota", sessionId?: string, previousResult?: RoleResult) {
    super(code);
    this.name = "RoleRunError";
    this.code = code;
    this.availability = availability;
    this.sessionId = sessionId;
    this.previousResult = previousResult;
  }
}

export function roleInterruption(error: unknown): { reason: InterruptionReason; detail?: string } {
  if (!(error instanceof RoleRunError)) return { reason: "disconnected" };
  const reason = error.code === "refusal" ? "refused"
    : error.code === "unknown-effect" ? "unknown-effect"
    : error.availability === "quota" ? "model-quota"
    : error.availability === "unavailable" ? "model-unavailable" : "disconnected";
  return { reason, detail: error.code };
}

const providerAvailability = (error: string | undefined, status?: number | null) => {
  if (status === 402 || status === 429 || error === "rate_limit" || error === "billing_error") return "quota" as const;
  if (status === 400) return;
  if (status === 401 || status === 408 || (status != null && status >= 500) ||
    error === "authentication_failed" || error === "model_not_found" || error === "server_error" || error === "overloaded") return "unavailable" as const;
};

/**
 * The SDK can surface a failed automatic compaction as a synthetic provider
 * error instead of an ordinary HTTP 400. Keep this classification narrow and
 * expose it to the host so a resident Router can be reopened with its ledger
 * and transcript intact.
 */
export const isCompactionFailure = (error?: string, detail?: string) =>
  /(?:automatic compaction failed|summarization produced (?:an )?empty response|prompt is too long|context\s+(?:window|length|overflow)|\binvalid_request\b)/iu
    .test([error, detail].filter(Boolean).join(" "));

const nativeSessionReadyMs = 30_000;
const maxStandaloneDrainMs = 15 * 60_000;

type ActiveSupplement = {
  onReceived?: () => void;
  attempted?: true;
  inputId?: string;
};

interface Pending {
  start: number;
  inputId?: string;
  first?: number;
  error?: string;
  permissionDenials?: Map<string, string>;
  resultEntry?: { id: string; text: string };
  dependencies: Map<string, { runId?: string; parallel: boolean; wakesRole: boolean; shell: boolean }>;
  nativeWakePending?: Set<string>;
  supplements?: Map<string, ActiveSupplement>;
  supplementResult?: RoleResult;
  memberResult?: RoleResult;
  supplementRefused?: true;
  peer?: { remaining: Set<string>; received: boolean; publisher: AbortController; stopOnReceipt?: symbol; receiptOnly?: boolean; sending?: Promise<void>; timer?: ReturnType<typeof setTimeout> };
  observe?: Observer;
  resolve(result: RoleResult): void;
  reject(error: unknown): void;
}

// SDK 0.3.341 的 initialize 可能早于 --name 生效。只核对本进程启动的接收方，
// 名字尚未注册时不发布地址，消息仍由 SDK 原生 SendMessage 发送。
async function namedPeerReady(session: ReturnType<typeof openConversation>["session"],
  options: RoleRunOptions, name: string) {
  const init = await session.initializationResult();
  if (!("pid" in init) || typeof init.pid !== "number" || !Number.isSafeInteger(init.pid))
    throw new RoleRunError("peer-pid-unavailable");
  const path = join(options.dataDir, "claude", "sessions", init.pid + ".json");
  const deadline = performance.now() + nativeSessionReadyMs;
  do {
    options.abortController?.signal.throwIfAborted();
    try {
      const entry = JSON.parse(await readFile(path, "utf8"));
      if (entry?.pid === init.pid && entry.name === name && typeof entry.messagingSocketPath === "string" && entry.messagingSocketPath) return "uds:" + entry.messagingSocketPath;
    } catch (error) {
      // SDK 就地刷新注册文件，创建和改名期间可能暂时缺失或只写入了部分 JSON。
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await pause(25, undefined, {signal:options.abortController?.signal});
  } while (performance.now() < deadline);
  throw new RoleRunError("peer-name-not-ready");
}

export function openRoleRunner(options: RoleRunOptions, observePeer?: (event: SDKUserMessage) => void) {
  const members: ReturnType<typeof openConversation>[] = [];
  const assigned = new Map<string, string>();
  const memberStarts = new Map<string, Promise<void>>();
  // A member's native turn and its actual reply, not a wall-clock deadline, determine its lifecycle.
  const drains: Promise<void>[] = [];
  const lead = options.teamLead && options.sessionName;
  if (lead) {
    // Native names identify logical teammates across Lead turns. Process handles
    // may close, but the same name resumes the same SDK conversation on demand.
    const prefix = "cc-member-" + createHash("sha256").update(JSON.stringify([options.dataDir,options.workspace,options.teamKey ?? lead])).digest("hex").slice(0,12) + "-";
    const memberDirectory = join(options.dataDir,"team-sessions",prefix);
    const memberAddresses = new Map<string,string>();
    const teamModels = options.thinkingPeer ? [] : options.teamModels??[];
    const profileFor = (name:string) => teamModels.find(p=>name.slice(prefix.length).endsWith("--"+p.id));
    let leadPeerAddress: string | undefined;
    const prepare = async (sessionName: string) => {
      const { workspace, dataDir, model, effort, env, abortController, resources } = options;
      const selected = profileFor(sessionName);
      const identity = join(memberDirectory,sessionName + ".json");
      const resume = await readFile(identity,"utf8").then(text=>JSON.parse(text) as string).catch((error:NodeJS.ErrnoException)=>{if(error.code==="ENOENT")return undefined;throw error;});
      const member = openConversation({
        role:"work", workspace, dataDir, model, effort, env, ...(selected&&{model:selected.model,effort:selected.effort,env:selected.env}), abortController, resources, sessionName, resume,
        guidance: "You are an independent team member assigned only to " + lead +
          ". Your address is " + sessionName + "; members of this Team use addresses beginning with " + prefix +
          ". Accept this Lead's scoped assignments and keep responsibility for your part. " +
          (options.thinkingPeer ? "Your assignment supports Think's independent advice: investigate the scoped question, challenge assumptions and return useful analysis or evidence, rather than carrying out the underlying business task. " : "") +
          "When actual dependencies require cooperation, use native ListAgents to discover existing members of this Team and SendMessage to collaborate with them directly. Share only a new fact, decision, request or correction that advances the work; do not repeat known information or ask for redundant confirmation. A one-way fact does not require a reply. Execute the Lead's assignment, return the concrete result or blocker directly to the Lead, and do not make task decisions on the Lead's behalf. Do not contact sessions outside this Team, perform external actions or review outward replies."
      });
      members.push(member);
      drains.push((async () => {
        const peerCalls=new Set<string>();
        let sentPeerMessage=false;
        for await (const event of member.session) {
          if(event.type==="system" && event.subtype==="init") {
            await mkdir(memberDirectory,{recursive:true});
            const temporary=identity+"."+randomUUID()+".tmp";
            await writeFile(temporary,JSON.stringify(event.session_id));
            await rename(temporary,identity);
          }
          if (event.type === "user" && event.origin?.kind === "peer") {
            // A teammate may wake a member whose earlier assignment has already
            // finished. Track this actual native turn, just like a Lead assignment.
            // No reservation is made merely because a peer attempted a send.
            if (![...assigned.values()].includes(sessionName) && nativePeerMembers(event.origin).some(peer=>
              !!peer.name && memberStarts.has(peer.name) || !!peer.from && memberAddresses.has(peer.from)))
              assigned.set(event.uuid ?? randomUUID(),sessionName);
            peerCalls.clear();sentPeerMessage=false;
          }
          if(event.type==="assistant" && !event.parent_tool_use_id)
            for(const block of event.message.content) if(block.type==="tool_use" && block.name==="SendMessage") {
              const to=(block.input as {to?:string}).to;
              if(to===lead || to && (to===leadPeerAddress || memberStarts.has(to) || memberAddresses.has(to))) peerCalls.add(block.id);
            }
          if(event.type==="user" && Array.isArray(event.message.content) &&
            (event.tool_use_result as {success?:boolean}|undefined)?.success===true)
            for(const block of event.message.content) if(block.type==="tool_result" && !block.is_error && peerCalls.has(block.tool_use_id)) sentPeerMessage=true;
          if (event.type === "result") {
            if (event.subtype !== "success" || event.is_error)
              throw new RoleRunError("team-member-failed", undefined, sessionId);
            // A confirmed same-Team handoff can wake the member with a dependency's
            // result later; yielding the native turn does not finish its assignment.
            // Preserve the existing no-message completion path when no such handoff occurred.
            if(!sentPeerMessage) {
              for(const [id,name] of assigned) if(name===sessionName) assigned.delete(id);
              const turn=pending;
              if(turn?.memberResult && !assigned.size && !turn.dependencies.size && !turn.nativeWakePending?.size && !turn.supplements?.size) {
                take();
                turn.resolve(turn.memberResult);
              }
            }
          }
        }
        if(!closed && !abortController?.signal.aborted && [...assigned.values()].includes(sessionName))
          throw new RoleRunError("team-member-failed", undefined, sessionId);
      })().catch(() => {
        member.close();
        memberStarts.delete(sessionName);
        for (const [address,name] of memberAddresses) if(name===sessionName) memberAddresses.delete(address);
        const outstanding=[...assigned].filter(([,name])=>name===sessionName);
        for(const [call] of outstanding) assigned.delete(call);
        if(closed || abortController?.signal.aborted || !pending || !outstanding.length) return;
        // A failed teammate is a transport fact, not a failed Lead execution.
        // The existing Lead receives the fact and can address the same original
        // SDK conversation again; the host neither retries its assignment nor settles.
        const notice=randomUUID();
        (pending.nativeWakePending ??= new Set()).add(notice);
        pending.memberResult=undefined;
        handle.send([{type:"text",text:"Runtime fact: the Team session "+sessionName+" disconnected before its outstanding result was received. Its named address remains available for resuming the original conversation."}],false,notice);
      }));
      memberAddresses.set(await namedPeerReady(member.session, options, sessionName),sessionName);
      leadPeerAddress ??= await namedPeerReady(handle.session, options, lead);
    };
    options = { ...options, guidance: [options.guidance,
      ...(options.thinkingPeer ? [] : ["简单或能直接查证的事项自己处理。需要协作时，围绕整体目标和实际依赖，确定跨成员共用的设计决策、接口约定及共同验收事实，沿能力边界分派可独立交付和验收的 Goal。给成员目标、必要背景和验收标准，由成员自主实现、自验并返回证据；可独立推进的并行，有实际依赖时直接协作。不要按开发、测试、文档等阶段或操作步骤机械拆分，高度耦合时保留为一个 Goal。根据成果和依赖动态调整分工，Lead 协调跨边界决策与共享变更，整合验证整体结果。"]),
      "Your own address is " + lead + ". Choose how many independent members you need, including none. " +
      "To enlist one, use SendMessage with a new name starting with " + prefix +
      " followed by a short role label (1-32 lowercase letters, digits or hyphens). The first assignment starts that session. " +
      "ListAgents discovers existing sessions; reuse the same name for follow-ups. Let members exchange dependent evidence directly and return results or decisions requiring you. " +
      "If a send explicitly failed, confirm availability with ListAgents before retrying. Never replay an uncertain assignment. " +
      "Team processes can close between turns. The same named member resumes its original conversation when you send a new assignment. Remember the named address, not the temporary transport socket.",
      ...(teamModels.length ? ["Choose a model profile by its actual capabilities and operator description to fit the Goal. Use native address "+prefix+"<short-role>--<profile-id>, for example "+prefix+"worker--"+teamModels[0]!.id+". Keep the combined role label, separator and profile ID within 32 characters. Without a profile it uses your model. Reuse the exact address; the model and effort stay fixed. Null capabilities are unknown; selected reasoningEffort is not proof of model support. Send only the assignment in the message body. Available Team model profiles: "+JSON.stringify(teamModels.map(({id,provider,label,model,effort,description,input,contextWindow,reasoningEfforts})=>({id,provider,label,model,reasoningEffort:effort??"model-default",description,input,contextWindow,reasoningEfforts})))+"." ]:[])
    ].join("\n"), hooks:{ ...options.hooks, PreToolUse:[...(options.hooks?.PreToolUse ?? []),
      { matcher:"^SendMessage$", hooks:[async event => {
        if (event.hook_event_name !== "PreToolUse" || event.agent_id || closed) return {};
        const {to} = event.tool_input as {to?:unknown};
        if (typeof to !== "string" || !to.startsWith(prefix) && !memberAddresses.has(to)) return {};
        const name = memberAddresses.get(to) ?? to.split(" ")[0]!;
        if (!/^[a-z0-9-]{1,32}$/.test(name.slice(prefix.length)))
          return {decision:"block",reason:"Use a short lowercase role label after your team prefix."};
        if (teamModels.length && name.slice(prefix.length).includes("--") && !profileFor(name))
          return {decision:"block",reason:"The selected Team model profile is not configured; use a profile from the supplied list."};
        if (!memberStarts.has(name)) memberStarts.set(name, prepare(name));
        await memberStarts.get(name);
        assigned.set(event.tool_use_id, name);
        return {};
      }] }
    ] } };
  }
  // Think is an optional advisor, not a task decision gate. Once consulted,
  // reuse the native member lifecycle until its actual work and advice return.
  const think = options.thinkMember;
  const leadAddress = options.sessionName;
  let thinkPeerAddress: string | undefined;
  let thinkLeadAddress: string | undefined;
  let thinkIdle = false;
  let thinkRequests = 0;
  let thinkAdviceSent = 0;
  let thinkAdviceReceived = 0;
  const isThink = (member: {name?:string;from?:string}) => !!think &&
    (member.name===think.address || !!thinkPeerAddress && member.from===thinkPeerAddress);
  const releaseThink = (failed = false) => {
    if (!think) return;
    const requests = [...assigned].filter(([,name])=>name===think.address);
    if (!failed && (!thinkIdle || thinkRequests<requests.length || thinkAdviceReceived<thinkAdviceSent)) return;
    for(const [id] of requests) assigned.delete(id);
    thinkRequests=thinkAdviceSent=thinkAdviceReceived=0;
    const turn=pending;
    if(turn?.memberResult && !assigned.size && !turn.dependencies.size && !turn.nativeWakePending?.size && !turn.supplements?.size) {
      take();
      turn.resolve(turn.memberResult);
    }
  };
  const advisors: ReturnType<typeof openRoleRunner>[] = [];
  if (think && leadAddress) {
    let started: Promise<void> | undefined;
    const prepareThink = async () => {
      const { workspace, dataDir, model, effort, env, abortController, resources } = options;
      thinkLeadAddress=await namedPeerReady(handle.session, options, leadAddress);
      const member = openRoleRunner({
        role:"work", thinkingPeer:true, teamLead:true, workspace, dataDir, model, effort, env, abortController, resources,
        sessionName:think.address, resume:think.resume,
        guidance: ["Task Thread: " + think.task + ". Your current Lead address is " + leadAddress + ".",
          think.guidance].filter(Boolean).join("\n")
      });
      advisors.push(member);
      const calls=new Set<string>();
      const observeThink: Observer = event => {
        if (event.type === "system" && event.subtype === "init") {
          think.resume=event.session_id;
          think.onSession(event.session_id);
        }
        if(event.type==="user" && event.origin?.kind==="peer") {
          thinkRequests+=nativePeerMembers(event.origin).filter(p=>p.name===leadAddress || p.from===thinkLeadAddress).length;
          thinkIdle=false;
        }
        if(event.type==="assistant" && !event.parent_tool_use_id)
          for(const block of event.message.content) if(block.type==="tool_use" && block.name==="SendMessage") {
            const to=(block.input as {to?:string}).to;
            if(to===leadAddress || to===thinkLeadAddress) calls.add(block.id);
          }
        if(event.type==="user" && Array.isArray(event.message.content))
          for(const block of event.message.content) if(block.type==="tool_result" && calls.delete(block.tool_use_id) && !block.is_error &&
            (event.tool_use_result as {success?:boolean}|undefined)?.success===true) thinkAdviceSent++;
      };
      // No second host message: the existing native peer receiver waits for the
      // real consultation. Its team handling is the same as the Lead's.
      let ready!:()=>void;
      const listening=new Promise<void>(resolve=>{ready=resolve;});
      drains.push((async () => {
        while(!closed && !member.isClosed()) {
          await member.receivePeer([],async()=>{ready();},observeThink);
          thinkIdle=true;
          releaseThink();
        }
      })().catch(() => {}).finally(async () => {
        ready();
        started=undefined;
        thinkPeerAddress=undefined;
        releaseThink(true);
        await member.close();
      }));
      try {
        thinkPeerAddress=await member.peerAddress();
        await listening;
      } catch (error) { await member.close(); throw error; }
    };
    options = { ...options, guidance: [options.guidance,
      "Think is your fixed independent thinking member in this Thread at " + think.address + ". " +
      "Throughout understanding the goal, shaping a solution, executing or adjusting it and judging the result, proactively consult Think early via native SendMessage whenever independent reasoning could clarify the real intent, improve a decision or advance the work. Share the objective, your understanding, relevant facts and open questions; continue independent work while Think investigates. " +
      "Discuss material changes with the same Think and weigh its evidence when making decisions that depend on it. You own the decision and execution. Think advises; consultation is not an approval or mandatory step."
    ].join("\n"), hooks: {...options.hooks, PreToolUse:[...(options.hooks?.PreToolUse ?? []),
      {matcher:"^SendMessage$",hooks:[async event=>{
        if (event.hook_event_name!=="PreToolUse" || event.agent_id || closed) return {};
        const packet=event.tool_input as {to?:string;message?:string};
        if (packet.to!==think.address && (!thinkPeerAddress || packet.to!==thinkPeerAddress)) return {};
        const first=!started;
        started ??= prepareThink();
        try { await started; } catch { started=undefined; return {}; }
        if(closed || !thinkPeerAddress) return {};
        assigned.set(event.tool_use_id,think.address);
        if (!first) return {};
        // Preserve the Lead's message and attach the original task input as data.
        return {hookSpecificOutput:{hookEventName:"PreToolUse",updatedInput:{
          ...event.tool_input as object, message:(packet.message ?? "") + "\n\nTask context:\n" +
            peerThinkingContext(think.context,join(options.workspace,"TASK.md"))
        }}};
      }]}
    ]}};
  }

  const handle = openConversation(options);
  let contextRead: Promise<SDKControlGetContextUsageResponse> | undefined;
  const readContext = () => contextRead = handle.session.getContextUsage({ detail: "summary" });
  async function drainContextRead() {
    if (!contextRead || options.abortController?.signal.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([contextRead.catch(() => {}),new Promise<void>(resolve=>{timer=setTimeout(resolve,750);})]);
    } finally { clearTimeout(timer); }
  }
  let pending: Pending | undefined;
  let closed: RoleRunError | undefined;
  let sessionId = options.resume;
  const standalone = new Map<string, string | undefined>();
  let standaloneDrain: ReturnType<typeof setTimeout> | undefined;
  let completedTurn = false;

  function closeNow() {
    clearTimeout(standaloneDrain);
    standaloneDrain = undefined;
    if (!closed) end(new RoleRunError("session-closed", undefined, sessionId));
    handle.close();
  }

  function take() {
    const turn = pending;
    pending = undefined;
    clearTimeout(turn?.peer?.timer);
    return turn;
  }

  function rejectTurn(turn: Pending, error: unknown) {
    if (error instanceof RoleRunError && turn.supplementResult) {
      const unknown = [...(turn.supplements?.values() ?? [])].some(item => item.attempted) && !error.availability && error.code !== "refusal";
      error = new RoleRunError(unknown ? "unknown-effect" : error.code, error.availability, error.sessionId, turn.supplementResult);
    }
    if (!turn.peer) {
      turn.reject(error);
      return;
    }
    turn.peer.publisher.abort();
    void Promise.resolve(turn.peer.sending).catch(() => {}).then(() => turn.reject(error));
  }

  function end(error: RoleRunError) {
    closed = error;
    const turn = take();
    if (turn) rejectTurn(turn, error);
  }

  const consume = async () => {
    try {
      for await (const event of handle.session) {
        if (event.type === "user" && event.origin?.kind === "peer") observePeer?.(event);
        const turn = pending;
        if (event.type === "system" && event.subtype === "init") {
          sessionId = event.session_id;
        }
        if (event.type === "system" && event.subtype === "task_notification" && standalone.has(event.task_id)) {
          const runId = standalone.get(event.task_id);
          if (!runId || !event.run_id || runId === event.run_id) {
            standalone.delete(event.task_id);
            if (standaloneDrain && !standalone.size) {
              closeNow();
              return;
            }
          }
        }
        if (!turn) continue;
        if(event.type==="user" && event.uuid) turn.nativeWakePending?.delete(event.uuid);
        if (assigned.size && event.type === "user" && !event.parent_tool_use_id) {
          const receipt = event.tool_use_result;
          const failed = receipt && typeof receipt === "object" && "success" in receipt && receipt.success === false;
          if (Array.isArray(event.message.content)) for (const block of event.message.content)
            if (block.type === "tool_result" && (block.is_error || failed)) {
              const failedThink=!!think && assigned.get(block.tool_use_id)===think.address;
              assigned.delete(block.tool_use_id);
              if(failedThink) releaseThink();
            }
          if (event.origin?.kind === "peer") {
            const thinkMessages=nativePeerMembers(event.origin).filter(isThink).length;
            if(thinkMessages) {
              thinkAdviceReceived+=thinkMessages;
              turn.memberResult=undefined;
              options.onLeadInput?.(event.uuid ?? think!.address);
              releaseThink();
            }
          }
          if (event.origin?.kind === "peer") for (const [id,name] of assigned)
            if (name!==think?.address && nativePeerMembers(event.origin).some(member=>member.name === name)) {
              assigned.delete(id);
              turn.memberResult=undefined;
              options.onLeadInput?.(event.uuid ?? id);
            }
        }
        // The resident Router may still be finishing an unsolicited native Lead
        // message when the next channel input is queued. Match the SDK result to
        // this input; the earlier peer receipt still reaches observePeer above.
        if (turn.inputId && event.type==="result") {
          const ids = "user_message_uuids" in event && event.user_message_uuids?.length
            ? event.user_message_uuids : "user_message_uuid" in event && event.user_message_uuid ? [event.user_message_uuid] : [];
          if (ids.length ? !ids.includes(turn.inputId) : event.origin?.kind==="peer") continue;
        }
        if (turn.peer && !turn.peer.received) {
          if (event.type === "user" && event.origin?.kind === "peer") {
            for (const reference of turn.peer.remaining) {
              if (nativePeerBodies(event.origin).some(body=>body?.includes(reference))) turn.peer.remaining.delete(reference);
            }
            if (!turn.peer.remaining.size) {
              turn.peer.received = true;
              clearTimeout(turn.peer.timer);
              if (turn.peer.stopOnReceipt) turn.peer.publisher.abort(turn.peer.stopOnReceipt);
              if (turn.peer.receiptOnly) {
                turn.observe?.(event);
                take();
                const receivedSession = event.session_id ?? sessionId;
                if (receivedSession) turn.resolve({ sessionId: receivedSession, output: undefined, text: "", usage: { inputTokens: 0, outputTokens: 0 }, durationMs: performance.now() - turn.start });
                else turn.reject(new RoleRunError("peer-not-received"));
                return;
              }
            } else {
              turn.observe?.(event);
              continue;
            }
          } else {
            if (event.type === "system" && event.subtype === "init") turn.observe?.(event);
            if (event.type !== "result" || (event.subtype === "success" && !event.is_error && event.stop_reason !== "refusal")) continue;
          }
        }
        if (turn.nativeWakePending?.size && event.type === "user" && !event.parent_tool_use_id &&
          event.origin?.kind === "task-notification" && !event.origin.subkind) {
          const body = event.message.content;
          const text = typeof body === "string" ? [body] : body.flatMap(block => block.type === "text" ? [block.text] : []);
          for (const block of text) {
            const taskId = /^<task-notification>\s*<task-id>([^<]+)<\/task-id>/.exec(block)?.[1];
            if (taskId && turn.nativeWakePending.delete(taskId)) options.onLeadInput?.(taskId);
          }
        }
        if (turn.supplements?.size) {
          // Native peer batches expose their bodies. Direct SDK user inputs
          // instead carry the client UUID, including when folded into a turn.
          const bodies = event.type === "user" && event.origin?.kind === "peer" ? nativePeerBodies(event.origin) : [];
          const ids = "user_message_uuids" in event && event.user_message_uuids?.length
            ? event.user_message_uuids : "user_message_uuid" in event && event.user_message_uuid ? [event.user_message_uuid] : [];
          for (const [reference, supplement] of turn.supplements) {
            const directReceipt = supplement.inputId && (ids.includes(supplement.inputId) ||
              event.type === "user" && !event.parent_tool_use_id && event.uuid === supplement.inputId);
            if (supplement.inputId ? !directReceipt : !bodies.some(body => body?.includes(reference))) continue;
            turn.supplements.delete(reference);
            supplement.onReceived?.();
          }
        }
        if (event.type === "stream_event" && event.event.type === "content_block_delta" && turn.first === undefined) {
          turn.first = performance.now() - turn.start;
        }
        if (event.type === "assistant" && event.error) turn.error = event.error;
        if (options.role === "lead" && event.type === "assistant" && !event.parent_tool_use_id && !event.error) {
          const parts = event.message.content.flatMap((part, i) => part.type === "text" && part.text.trim()
            ? [{ id: event.uuid + ":" + i, text: part.text.trim() }] : []);
          if (parts.length) turn.resultEntry = parts.length === 1 ? parts[0] : undefined;
        }
        // Some native wakeups expose only the result. An init alone is not a receipt.
        if (turn.nativeWakePending?.size && event.type==="result" && event.origin?.kind==="task-notification" &&
            event.subtype==="success" && !event.is_error && event.stop_reason!=="refusal" &&
            (event.num_turns>0 || event.structured_output!==undefined)) {
          for (const id of turn.nativeWakePending) options.onLeadInput?.(id);
          turn.nativeWakePending.clear();
        }
        const sampleWindow = event.type === "system" && event.subtype === "compact_boundary" ||
          (options.role === "router" || options.role === "lead") && event.type === "result" && event.subtype === "success" && !event.is_error &&
          event.stop_reason !== "refusal" && event.num_turns > 0 && !assigned.size && !turn.dependencies.size && !turn.nativeWakePending?.size;
        turn.observe?.(event, sampleWindow ? readContext : undefined);
        // 常驻 Router 的回信可能单独成轮，其 result 不属于原输入。收齐后沿用原轮结果。
        if (turn.inputId && turn.supplementResult && !turn.supplements?.size && event.type === "user" && event.origin?.kind === "peer") {
          take();
          turn.resolve(turn.supplementRefused ? {...turn.supplementResult, supplementInterruption:"refused"} : turn.supplementResult);
          continue;
        }
        if (options.role === "lead") {
          // SDK records, not text generated by a model. Do not retain command arguments or private denial details.
          const denied = event.type === "system" && event.subtype === "permission_denied" ? [event]
            : event.type === "result" ? event.permission_denials ?? [] : [];
          for (const { tool_use_id, tool_name } of denied) if (tool_use_id && tool_name)
            (turn.permissionDenials ??= new Map()).set(tool_use_id, tool_name);
        }
        const refused = event.type === "stream_event" && !event.parent_tool_use_id &&
          event.event.type === "message_delta" && event.event.delta.stop_reason === "refusal"
          || event.type === "assistant" && !event.parent_tool_use_id && event.message.stop_reason === "refusal"
          || event.type === "result" && event.stop_reason === "refusal";
        if (refused) {
          end(new RoleRunError("refusal", undefined, event.session_id));
          handle.close();
          return;
        }
        if (event.type === "system" && event.subtype === "task_started") {
          const parallel = event.task_type === "local_agent" || event.task_type === "local_workflow";
          // Join SDK Agent/Workflow results, not the lifetime of standalone tools that
          // the SDK has moved to the background. A model result is not a tool outcome.
          if (parallel || event.is_backgrounded !== true) turn.dependencies.set(event.task_id, {
            runId: event.run_id, parallel, wakesRole: parallel && event.is_backgrounded !== false,
            shell: event.task_type === "local_bash"
          });
          else if (!event.ambient) standalone.set(event.task_id, event.run_id);
        }
        if (event.type === "system" && event.subtype === "task_updated" && event.patch.is_backgrounded === true) {
          const task = turn.dependencies.get(event.task_id);
          if (task && !task.parallel && (!task.runId || !event.run_id || task.runId === event.run_id)) {
            turn.dependencies.delete(event.task_id);
            standalone.set(event.task_id, event.run_id ?? task.runId);
          }
        }
        if (event.type === "system" && event.subtype === "task_notification") {
          const task = turn.dependencies.get(event.task_id);
          if (task && (!task.runId || !event.run_id || task.runId === event.run_id)) {
            turn.dependencies.delete(event.task_id);
            // A shell exit failure is an SDK tool result, not a lost Lead. A
            // stopped/orphaned task still follows the interruption path.
            const shellExit = task.shell && event.status === "failed" && !event.reason;
            if (!shellExit && event.status !== "completed" && (!task.parallel || event.reason)) {
              take();
              rejectTurn(turn, new RoleRunError("background-" + event.status, undefined, sessionId));
            } else if (task.wakesRole && !event.reason) (turn.nativeWakePending ??= new Set()).add(event.task_id);
          }
        }
        if (event.type !== "result") continue;
        if (event.subtype !== "success" || event.is_error) {
          const status = event.subtype === "success" ? event.api_error_status : undefined;
          const cancelled = event.terminal_reason === "aborted_streaming" || event.terminal_reason === "aborted_tools";
          const availability = cancelled ? undefined : providerAvailability(turn.error, status);
          const detail = [event.subtype, event.stop_reason, event.terminal_reason].filter(Boolean).join(" ");
          const code = cancelled ? "session-cancelled" : event.subtype !== "success" && event.startup_failure_reason === "resume_target_not_found" ? "resume-target-not-found" : isCompactionFailure(turn.error, detail) ? "compaction-failed" :
            status === 400 && !availability ? "http-400" : (status != null && (!turn.error || turn.error === "unknown") ? "http-" + status : turn.error ?? event.subtype);
          take();
          rejectTurn(turn, new RoleRunError(code, availability, event.session_id));
          continue;
        }
        if (event.num_turns === 0 && !event.result && event.structured_output === undefined &&
          (options.resume || event.origin?.kind === "task-notification")) continue;
        // An explicit final Lead decision owns the task; outstanding internal
        // assignments must not postpone it or wake the completed turn again.
        const decision = options.role === "lead" ? parseSettlement(event.structured_output)?.decision.kind : undefined;
        const terminal = decision === "close" || decision === "quiet_close" || decision === "complete";
        options.onLeadWaiting?.(!terminal && !!(assigned.size || turn.dependencies.size || turn.nativeWakePending?.size));
        if (!terminal && (turn.dependencies.size || turn.nativeWakePending?.size)) continue;
        const deniedTools = new Map<string, number>();
        for (const tool of turn.permissionDenials?.values() ?? []) deniedTools.set(tool, (deniedTools.get(tool) ?? 0) + 1);
        completedTurn = true;
        const contextUsage = options.role === "router" ? await readContext().catch(() => undefined) : undefined;
        const result: RoleResult = {
          ...(deniedTools.size && { permissionDenials: [...deniedTools].map(([tool, count]) => ({ tool, count })) }),
          sessionId: event.session_id, output: event.structured_output, text: event.result,
          ...((options.role === "router" && event.uuid) ? { transcriptEntryId: event.uuid } :
            (turn.resultEntry?.text === event.result?.trim() && turn.resultEntry ? { transcriptEntryId: turn.resultEntry.id } : {})),
          durationMs: performance.now() - turn.start, firstOutputMs: turn.first,
          usage: { inputTokens: event.usage.input_tokens, outputTokens: event.usage.output_tokens },
          ...(contextUsage && { contextUsage })
        };
        if (!terminal && assigned.size) {
          turn.memberResult=result;
          continue;
        }
        if (turn.supplements?.size) {
          turn.supplementResult = result;
          // A queued native message can arrive in another SDK turn. Its delay is not a send failure.
          continue;
        }
        take();
        if (turn.peer?.stopOnReceipt) await turn.peer.sending?.catch(() => {});
        turn.resolve(turn.supplementRefused ? { ...result, supplementInterruption: "refused" } : result);
        // Completing the task is the Lead's decision. Retire this execution's
        // SDK process immediately so a subsequently arriving Team message can
        // never start another model turn. Its transcript remains resumable.
        if (terminal) closeNow();
      }
      if (!closed) end(new RoleRunError("session-ended", providerAvailability(pending?.error), sessionId));
    } catch (error) {
      if (!closed) end(error instanceof RoleRunError ? error : new RoleRunError(
        options.abortController?.signal.aborted ? "session-cancelled" : "session-disconnected",
        options.abortController?.signal.aborted ? undefined : providerAvailability(pending?.error), sessionId
      ));
    } finally {
      for (const member of members) member.close();
      await Promise.all(advisors.map(member=>member.close()));
      await Promise.all(drains);
      clearTimeout(standaloneDrain);
    }
  };
  const done = consume();

  return {
    run(turn: Turn, observe?: Observer, inputId?: SDKUserMessage["uuid"]): Promise<RoleResult> {
      if (closed) return Promise.reject(closed);
      if (pending) return Promise.reject(new Error("A role turn is still running"));
      completedTurn = false;
      const sentId = inputId ?? (options.role==="router" ? randomUUID() : undefined);
      return new Promise<RoleResult>((resolve, reject) => {
        pending = { start: performance.now(), inputId:options.role==="router"?sentId:undefined, dependencies: new Map(), observe, resolve, reject };
        const text = formatTurn(turn);
        const images = turn.event === "reply-review" && options.role === "review" && turn.reviewImages;
        handle.send(images && images.length ? [
          {type:"text", text},
          ...images.flatMap(({origin, ...image}) => [
            {type:"text" as const, text:origin},
            {type:"image" as const, source:{type:"base64" as const, ...image}}
          ])
        ] : text, false, sentId);
      });
    },
    canReserveSupplement() {
      return !!pending && (!pending.peer || pending.peer.received);
    },
    reserveSupplement(reference: string, onReceived?: () => void) {
      const turn = pending;
      if (!turn || (turn.peer && !turn.peer.received)) return undefined;
      const supplements = turn.supplements ??= new Map();
      if (supplements.has(reference)) return undefined;
      const supplement: ActiveSupplement = { onReceived };
      supplements.set(reference, supplement);
      const waiting = () => pending === turn && supplements.get(reference) === supplement;
      const release = (refused: boolean) => {
        if (!waiting()) return;
        supplements.delete(reference);
        if (refused) turn.supplementRefused = true;
        if (!supplements.size) {
          if (turn.supplementResult) {
            take();
            turn.resolve(turn.supplementRefused
              ? { ...turn.supplementResult, supplementInterruption: "refused" }
              : turn.supplementResult);
          }
        }
      };
      return {
        beginSend() {
          if (!waiting()) return false;
          supplement.attempted = true;
          return true;
        },
        submitDirect(content: string) {
          if (!waiting() || supplement.attempted) return false;
          const uuid = randomUUID();
          supplement.inputId = uuid;
          supplement.attempted = true;
          handle.send(content, false, uuid);
          return true;
        },
        releaseUnsent: () => release(false),
        preserveAfterRefusal: () => release(true)
      };
    },
    receivePeer(reference: string | readonly string[], send: (publisher: AbortController, progress: PeerPublisherProgress) => Promise<void>, observe?: Observer,
      waitMs = 0, stopOnReceipt?: symbol, receiptOnly = false, readyFirst = false): Promise<RoleResult> {
      if (closed) return Promise.reject(closed);
      if (pending) return Promise.reject(new Error("A role turn is still running"));
      return new Promise<RoleResult>((resolve, reject) => {
        const peer: NonNullable<Pending["peer"]> = {
          remaining: new Set(typeof reference === "string" ? [reference] : reference),
          received: false, publisher: new AbortController(), stopOnReceipt, receiptOnly
        };
        const turn = pending = { start: performance.now(), peer, dependencies: new Map(), observe, resolve, reject };
        const fail = (error: unknown) => {
          if (pending !== turn || peer.received) return;
          end(error instanceof RoleRunError ? error : new RoleRunError("peer-not-received", undefined, sessionId));
          handle.close();
        };
        let stage: "receiver" | "publisher" | "send" | "receipt" = "receiver";
        const waitFor = () => {
          if (pending !== turn || peer.received) return;
          clearTimeout(peer.timer);
          if (waitMs > 0) peer.timer = setTimeout(() => fail(new RoleRunError("peer-not-received", undefined, sessionId)), waitMs);
        };
        if (!readyFirst) waitFor();
        const ready = options.sessionName ? namedPeerReady(handle.session, options, options.sessionName) : handle.session.initializationResult();
        peer.sending = ready.then(() => {
          if (pending !== turn) return;
          stage = "publisher";
          if (!readyFirst) waitFor();
          return send(peer.publisher, {
            ready() {
              if (stage !== "publisher") return;
              stage = "send";
              waitFor();
            },
            submitted() {
              if (stage === "receipt") return;
              stage = "receipt";
              // A successful SendMessage tool result only means that the
              // message was accepted into the destination session's inbox.
              // Keep a separate receipt window until that session actually
              // emits the peer message.  Clearing the timer here turns an
              // unread inbox entry into an infinite wait.
              waitFor();
            },
            failed(error) {
              fail(error ?? new RoleRunError("peer-send-failed", undefined, sessionId));
            }
          });
        });
        void peer.sending.catch(fail);
      });
    },
    initialization: () => handle.session.initializationResult(),
    peerAddress: ():Promise<string> => namedPeerReady(handle.session,options,options.sessionName!),
    isClosed: () => !!closed,
    completion: () => done,
    async close() {
      closeNow();
      await done;
    },
    async cancel() {
      if (!closed) {
        // A human cancellation stops the actual SDK turn, not just its ledger
        // status. Interrupt the Lead and its currently running internal peers.
        await Promise.allSettled([
          handle.session.interrupt(),
          ...members.map(member=>member.session.interrupt()),
          ...advisors.map(member=>member.cancel())
        ]);
      }
      closeNow();
      await done;
    },
    appendTranscript(contents: readonly string[]) {
      if (closed || !sessionId) return Promise.resolve(false);
      let last: ReturnType<typeof randomUUID> | undefined;
      for (const content of contents) {
        last = randomUUID();
        handle.send(content, true, last, false);
      }
      return last ? waitNativeTranscriptMessage(options.dataDir, sessionId, last, done) : Promise.resolve(true);
    },
    async shadowCompact(upToMessageId: string): Promise<RouterShadowSession> {
      if (options.role !== "router" || !sessionId || !upToMessageId) throw new RoleRunError("shadow-fork-unavailable", undefined, sessionId);
      const summary = { value: "" };
      const shadowHooks = {
        ...options.hooks,
        PostCompact: [...(options.hooks?.PostCompact ?? []), { hooks: [async (event: any) => {
          if (event.hook_event_name === "PostCompact" && typeof event.compact_summary === "string") summary.value = event.compact_summary;
          return {};
        }] }]
      };
      const shadow = openConversation({ ...options, resume: sessionId, forkSession: true, resumeSessionAt: upToMessageId,
        sessionName: undefined, outputFormat: undefined, hooks: shadowHooks });
      let shadowSessionId: string | undefined;
      try {
        shadow.send("/compact");
        for await (const event of shadow.session) {
          if (event.type === "system" && event.subtype === "init") shadowSessionId = event.session_id;
          if (event.type === "result") break;
        }
        if (!summary.value.trim() || !shadowSessionId) throw new RoleRunError("shadow-compaction-failed", undefined, sessionId);
        shadow.close();
        const runner = openRoleRunner({ ...options, resume: shadowSessionId, forkSession: false, resumeSessionAt: undefined }, observePeer);
        try {
          await runner.initialization();
          return { sessionId: shadowSessionId, summary: summary.value, runner };
        } catch (error) {
          await runner.close();
          throw error;
        }
      } catch (error) {
        shadow.close();
        throw error;
      }
    },
    contextUsage: () => readContext(),
    async latestTranscriptEntry(): Promise<string | undefined> {
      if (!sessionId) return;
      return latestTranscriptEntry(options.dataDir, sessionId);
    },
    finishStandaloneBy(deadline?: string) {
      if (!standaloneDrain) return;
      const remaining = deadline ? Date.parse(deadline) - Date.now() : 0;
      if (!(remaining > 0)) { closeNow(); return; }
      clearTimeout(standaloneDrain);
      standaloneDrain = setTimeout(closeNow, Math.min(remaining, maxStandaloneDrainMs));
      standaloneDrain.unref();
    },
    async closeAfterTurn() {
      if (options.role === "lead" && completedTurn && !closed && standalone.size && !options.abortController?.signal.aborted) {
        // Keep only the native owner of standalone operations alive, not the caller
        // that must persist/review the completed turn. Shutdown still aborts the SDK.
        standaloneDrain ??= setTimeout(closeNow, maxStandaloneDrainMs);
        standaloneDrain.unref();
        return;
      }
      // Let short-lived Work telemetry land before closing; the result was already handed off.
      if (options.role === "lead" && completedTurn && !closed) await drainContextRead();
      closeNow();
      await done;
    }
  };
}

// Persist admitted results before teardown; a stuck stream must not hold the task open.
export async function finishRoleRun(run: () => Promise<RoleResult>, close: () => Promise<void>,
  onResult?: (result: RoleResult) => void, cleanupMs = 5_000): Promise<RoleResult> {
  try {
    const result = await run();
    onResult?.(result);
    return result;
  } finally {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.resolve().then(close).catch(() => {}),
        new Promise<void>(resolve => { timer = setTimeout(resolve, cleanupMs); })]);
    } finally { clearTimeout(timer); }
  }
}

export async function runRole(options: RoleRunOptions, turn: Turn, onEvent?: Observer,
  publisher?: PeerPublisherProgress, onResult?: (result: RoleResult) => void): Promise<RoleResult> {
  const runner = openRoleRunner(options);
  return finishRoleRun(async () => {
    if (!publisher) return runner.run(turn, onEvent);
    void runner.initialization().then(publisher.ready, () => {});
    const sends=new Set<string>();
    let submitted=false;
    const result=await runner.run(turn, (event, readContext) => {
      if (event.type === "assistant" && !event.parent_tool_use_id) {
        for (const block of event.message.content)
          if (block.type === "tool_use" && block.name === "SendMessage") sends.add(block.id);
      }
      if (event.type === "user" && !event.parent_tool_use_id && Array.isArray(event.message.content) &&
        event.message.content.some(block => block.type === "tool_result" && sends.has(block.tool_use_id) && !block.is_error) &&
        (event.tool_use_result as {success?:boolean}|undefined)?.success===true) {
        submitted=true;
        publisher.submitted();
      }
      onEvent?.(event, readContext);
    });
    // The model may handle a native tool failure itself within the turn.
    // Only the finished publisher with no successful send leaves no reply to await.
    if(!submitted) publisher.failed(new RoleRunError(sends.size?"peer-send-failed":"peer-not-sent",undefined,result.sessionId));
    return result;
  }, () => runner.closeAfterTurn(), onResult);
}
