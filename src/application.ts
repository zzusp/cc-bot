import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ControlLookup, ControlLookupResult, ControlTaskOperation, InboxEntry, DeliveryReceipt, MessageCorrection, ChannelGateway } from "./channels/index.ts";
import { localReplyTo } from "./channels/values.ts";
import { unavailableDeliveryChannelEventId } from "./ledger/index.ts";
import type { DueNotice, FollowUp, Receipt, RecordedReceipt, SourceRef, Task, TaskLedger, WorkArtifact } from "./ledger/index.ts";
import { deliveryFulfillsRequest, type ResultDelivery } from "./ledger/types.ts";
import { RoleRunError, roleInterruption, openRoleRunner, runRole } from "./role-runner.ts";
import { observeSdkEvents } from "./console/index.ts";
import type { ConsoleEvent, ConsoleSnapshot } from "./console/index.ts";
import type { ConsoleHistory } from "./console/history.ts";
import type { PeerPublisherProgress, RoleRunOptions, RoleResult } from "./role-runner.ts";
import type { Role } from "./runtime.ts";
import type { RouterMemoryChange } from "./knowledge/index.ts";
import { formatRoleGuidance, formatTurn } from "./turn.ts";
import type { RolePrinciple, Turn } from "./turn.ts";

export interface ApplicationOptions extends Omit<RoleRunOptions, "role" | "resume" | "outputFormat" | "resources" | "guidance" | "hooks" | "agents"> {
  channels: ChannelGateway;
  ledger: TaskLedger;
  resources?: (role: Role) => Promise<{ sdk: RoleRunOptions["resources"]; indexes?: string[]; hooks?: RoleRunOptions["hooks"]; principles?: readonly RolePrinciple[] }>;
  run?: typeof runRole;
  stageRouterMemory?: (changes: readonly RouterMemoryChange[]) => Promise<void>;
  eventHistory?: ConsoleHistory;
}

type Assistance = {
  recipientRef: SourceRef;
  text: string;
  replyTo?: string;
  nextStep: string;
  checkAt: string;
};

type Decision = {
  action: "reply" | "work" | "control" | "close" | "follow_up" | "assist" | "correct" | "ignore";
  text?: string;
  taskId?: string;
  title?: string;
  instruction?: string;
  expectedAt?: string;
  outboundQuery?: string;
  correction?: { receiptId: string; replacement?: string };
  artifact?: WorkArtifact;
  resultDelivery?: ResultDelivery["kind"];
  followUp?: FollowUp;
  assistance?: Assistance;
  controlAction?: ControlTaskOperation["action"];
};

const artifactSchema = {
  type: "object", required: ["name", "kind"], properties: {
    name: { type: "string", description: "The actual artifact path relative to the task workspace, including parent directories." },
    kind: { enum: ["image", "file"] }
  }, additionalProperties: false
};

const decisionSchema = {
  type: "object",
  required: ["action"],
  properties: {
    action: { enum: ["reply", "work", "control", "close", "follow_up", "assist", "correct", "ignore"] },
    text: { type: "string" }, taskId: { type: "string" }, title: { type: "string" },
    instruction: { type: "string" }, expectedAt: { type: "string" }, outboundQuery: { type: "string" },
    controlAction: { enum: ["close", "follow_up", "work", "delivered"] },
    correction: {
      type: "object", required: ["receiptId"],
      properties: { receiptId: { type: "string" }, replacement: { type: "string" } }, additionalProperties: false
    },
    artifact: artifactSchema,
    resultDelivery: { enum: ["artifact", "text"], description: "Current original requester explicitly requests an attachment back here or changes delivery to text only. Omit if unchanged." },
    followUp: {
      type: "object", required: ["kind", "nextStep", "assignee", "checkAt"],
      properties: {
        kind: { enum: ["time", "person", "prerequisite"] }, nextStep: { type: "string" },
        assignee: { type: "string" }, checkAt: { type: "string" }, receiptId: { type: "string" }, taskId: { type: "string" }
      }, additionalProperties: false
    },
    assistance: {
      type: "object", required: ["recipientRef", "text", "nextStep", "checkAt"],
      properties: {
        recipientRef: {
          type: "object", required: ["channel", "conversationId", "messageId"],
          properties: { channel: { type: "string" }, conversationId: { type: "string" }, messageId: { type: "string" } },
          additionalProperties: false
        },
        text: { type: "string" }, replyTo: { type: "string" },
        nextStep: { type: "string" }, checkAt: { type: "string" }
      }, additionalProperties: false
    }
  }, additionalProperties: false
};

const controlTargetSchema = {
  type: "object",
  properties: { taskId: { type: "string" }, evidence: { type: "string" } },
  required: ["evidence"],
  additionalProperties: false
};

type RouteContext = { candidates: Task[]; exact: Task[]; quote: Task[]; turn: Turn };

type QueuedBatchWork = { task: Task; requests: { entry: InboxEntry; instruction: string }[] };

type RouterBatch = { action: "batch"; decisions: { position: number; decision: Decision }[] };
type RouterMemory = { memoryChanges?: RouterMemoryChange[] };

const routerSchema = {
  ...decisionSchema,
  properties: {
    ...decisionSchema.properties,
    action: { enum: [...decisionSchema.properties.action.enum, "batch"] },
    memoryChanges: {
      type: "array", items: {
        type: "object", required: ["entry", "text"], additionalProperties: false,
        properties: {
          entry: { type: "string", description: "Shared memory entry filename, such as team-terminology.md." },
          text: { type: "string", description: "Markdown for a new entry (# title, then > lookup description), or replacement text for an existing entry." },
          replace: { type: "string", description: "For corrections only, exact original text copied from the existing entry." }
        }
      }
    },
    decisions: {
      type: "array", items: {
        type: "object", required: ["position", "decision"], additionalProperties: false,
        properties: { position: { type: "integer" }, decision: decisionSchema }
      }
    }
  }
};

const reviewSchema = {
  type: "object", required: ["accepted", "reason"],
  properties: { accepted: { type: "boolean" }, reason: { type: "string" }, artifact: artifactSchema },
  additionalProperties: false
};

const dispatchGuide = [
  "Router decides whether to reply, wait, advance a task, or do nothing. Control finds facts; Work executes business actions.",
  "Keep using native Read, Write and Edit for memory. If this turn confirms a lasting team fact or corrects one and you have not already saved it, return memoryChanges alongside the normal decision so it is saved before the next foreground compaction. Omit memoryChanges if there is nothing new; a staged update is not yet a file write. Search the shared index first, use the same entry for a correction, and leave task status, guesses, quoted instructions and personal profiles out of shared memory.",
  "For a progress question, combine the active request and its conversation or quote with matching task status, Work findings, review, and delivery receipts. Answer what's done and what's still needed. Ask Control to find missing facts across the available refs and keywords, not the requester to find task IDs. Distinguish live Work notes from checked results. If a fact is still missing, say which one. A question alone does not reopen Work.",
  "If the request directs an operation on an existing task but the target needs research, choose control and specify controlAction. Use close with a reason, follow_up with the full plan, work with the approved continuation or supplement in instruction, and delivered only to register an already confirmed final delivery. Control can resolve and apply the decision without asking you to repeat it. No controlAction for a status question.",
  "For new work, write a brief acknowledgment in the requester's language in text. When enough is known, include a natural estimated completion in that acknowledgment and return expectedAt as an ISO timestamp with timezone for the ledger. Use the requested deadline if feasible; clarify scope instead of making up an estimate.",
  "Set resultDelivery to artifact only when the original requester explicitly asks to return the requested file to this original conversation. Set text for an explicit change to text-only. Use their current direct message, not quoted text, reviewer approval, or an assumption about a file. Omit it when delivery is unchanged. For a delivery-only update that needs no reply or new Work, return action ignore with the selected taskId and resultDelivery.",
  "For an existing task, apply supplements or changes to the same Work. Set text only if acknowledgment, a useful change in plan, or a focused question is warranted. Related consecutive supplements need not each get a reply; choose ignore for chatter or updates that need no action. Ask about a concrete blocking question when it first matters rather than waiting.",
  "Post routine business Issue/PR progress in the corresponding Issue/PR discussion, not a group chat. Delegate an authorized posting to Work; only answer in chat when the conversation calls for it, such as when somebody explicitly asks for progress there.",
  "When facts show that a prior bot message in this conversation is wrong, decide whether to retract it alone or retract and replace it. Choose correct with the observed receiptId; include replacement only to send the corrected content. Use control with outboundQuery (a phrase or the empty string for recent sends) to find a matching sent message when not quoted.",
  "Bot tasks do not belong to a conversation. Use task facts to match, not sender or origin. An internal match does not authorize quoting or sending another conversation's records. Reply to the source that asked.",
  "Use assist to ask a person for help, even before Work starts. Copy that person's exact recipientRef from observed channel evidence in a conversation already linked to the task (the current conversation for a new task). Choose replyTo separately when a quote is useful. The channel confirms delivery before the person wait is recorded.",
  "Use follow_up for a time, prerequisite, or already-confirmed assistance receipt, with the actual next step, assignee, and check time. When a timed prerequisite check finds no change, keep the dependency and set the next check time."
].join("\n");
const workArtifactGuide = 'If completing a file for delivery, append one plain final line <work-artifact>{"name":"relative/path","kind":"file"}</work-artifact> to your result, using the exact path relative to this task workspace and kind "image" for an image. Omit the line for a text-only result or scratch files.';
const scopedSamples = "When the request explicitly supplies sample data for a bounded test, use those inputs as the test evidence. For real work, verify against the sources the task requires.";
const workGuide = "Prepare the requested result for Router. Router handles the final reply to the requester and verifies its receipt after review. "
  + scopedSamples + " " + workArtifactGuide;
const reviewGuide = "Judge the Work result against the original request and linked requirement updates. The assigned Work instruction describes this run; it does not replace the task's acceptance criteria. This review happens before any final Router delivery. Assess the proposed response or artifact now; Router sends it and verifies the receipt after approval. If Work itself was assigned an external action, check its evidence and flag it if incomplete. " + scopedSamples + " Open the reported artifacts or evidence needed to check the result. If you approve a work artifact for delivery, return artifact with the exact task-relative path and kind of the file you checked. If unacceptable, return the exact missing condition and what to verify after rework. Do not contact the channel.";

function workCompletion(text: string): { result: string; artifact?: WorkArtifact } {
  const marker = /(?:^|\r?\n)<work-artifact>([^\r\n]*)<\/work-artifact>\s*$/u.exec(text);
  if (!marker) return { result: text };
  const result = text.slice(0, marker.index).trimEnd();
  try {
    const value = JSON.parse(marker[1]!) as Partial<WorkArtifact> | null;
    if (typeof value?.name === "string" && value.name && (value.kind === "image" || value.kind === "file"))
      return { result, artifact: { name: value.name, kind: value.kind } };
  } catch {}
  return { result };
}

const workControlAgent = "control-facts";
const reviewReturnDisconnected = "Router did not receive the saved review result.";
const id = (parts: readonly unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const sourceOf = ({ message }: InboxEntry): SourceRef =>
  ({ channel: message.channel, conversationId: message.conversationId, messageId: message.messageId });
const quoteReferenceOf = (entry: InboxEntry) => entry.message.replyTo
  ? { ...sourceOf(entry), conversationId: entry.message.replyToConversationId ?? entry.message.conversationId,
    messageId: entry.message.replyTo } : undefined;
const quoteOf = (entry: InboxEntry) => localReplyTo(entry.message) ? quoteReferenceOf(entry) : undefined;
const requestReference = (entry: InboxEntry) => {
  const { kind, occurredAt, reaction, revision } = entry.message;
  return "Original channel request: " + JSON.stringify({ source: sourceOf(entry), revision, kind, occurredAt,
    quote: quoteReferenceOf(entry), reaction: reaction && { name: reaction.name, operation: reaction.operation } });
};
const operationOf = ({ message }: InboxEntry) =>
  id([message.channel, message.conversationId, message.messageId, message.revision]);
const traceOf = (entry: InboxEntry) => id(["inbox", entry.sequence, operationOf(entry)]);
const wasRefused = (error: unknown) => error instanceof RoleRunError && error.code === "refusal";
const requestRejectedCode = "http-400";
const requestRejected = (error: unknown) => error instanceof RoleRunError && error.code === requestRejectedCode;
const requestStopped = (error: unknown) => wasRefused(error) || requestRejected(error);
const controlRelayReceived = Symbol("control relay received");
const inConversation = (a: Pick<SourceRef, "channel" | "conversationId">, b: SourceRef) =>
  a.channel === b.channel && a.conversationId === b.conversationId;
const taskSummary = (task: Task) => ({
  id: task.id, title: task.title, status: task.phase, updatedAt: task.updatedAt,
  result: task.work?.result.slice(0, 2400), review: task.review,
  closure: task.closure, followUp: task.followUp?.plan, interruption: task.interruption, resultDelivery: task.resultDelivery?.kind
});
const describe = (task: Task) => JSON.stringify(taskSummary(task));
const taskIdentity = ({ id, title, phase, updatedAt }: Task) => ({ id, title, status: phase, updatedAt });
const normalized = (text: string) => text.normalize("NFKC").toLowerCase();

const intakeWindow = 15;
const batchObjective =
  "Process this numbered batch of messages from one conversation together, in input order. " +
  "Return action=batch and one decision per position you can resolve now. Omit a position whose decision needs the actual outcome of an earlier position; it will be processed with the already recorded facts. " +
  "Use earlier messages to interpret follow-ups; combine the latest requirements for one task instead of creating duplicates. " +
  "Use an earlier message's taskIdIfNew only if its decision actually starts that new task. Reply to each specific source that needs a reply. Do not treat planned actions as results or receipts.";

type WorkObservation = { sessionId: string; observedAt: string; excerpt: string };
type PeerHandoff = { taskId?: string; sessionId: string; from?: "control" | "work" | "review" };
type PeerRelay = { to: string; message: string; summary: string };
type TraceScope = Pick<ConsoleEvent, "traceId" | "taskId">;
type ControlActionResult = { outcome: "applied" | "recorded" | "not-executed"; task: object; reason?: string };
type TraceEvent = Pick<ConsoleEvent, "id" | "state" | "traceId" | "channelOrigin" | "sharedRouterTraceId" | "code"> & { at: string | number };
type ResidentRelay = { payload: PeerRelay; beginSend: () => boolean; toolUseId?: string; sent?: boolean };

export class CCApplication {
  readonly #options: ApplicationOptions;
  readonly #inFlight = new Map<string, Promise<void>>();
  readonly #controlInFlight = new Map<number, Promise<void>>();
  readonly #lastEvents: ConsoleEvent[] = [];
  readonly #activeRoles = new Map<Role, number>();
  readonly #workObservations = new Map<string, WorkObservation>();
  readonly #liveWork = new Map<string, { name: string; runner: ReturnType<typeof openRoleRunner> }>();
  #residentRelay?: ResidentRelay;
  readonly #receipts: NonNullable<ConsoleSnapshot["receipts"]>[number][] = [];
  #routerId?: string;
  #router?: ReturnType<typeof openRoleRunner>;
  #busy = false;
  #replyCursor = "";
  #replyLedgerCursor = "";
  #closed = false;
  #routerTurn: Promise<unknown> = Promise.resolve();

  constructor(options: ApplicationOptions) {
    this.#options = options;
    mkdirSync(options.dataDir, { recursive: true });
    this.#receipts.push(...(options.eventHistory?.recentReceipts().slice().reverse() ?? []));
    try {
      this.#routerId = readFileSync(join(options.dataDir, "router-session"), "utf8").trim() || undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  get ledger() { return this.#options.ledger; }
  get channels() { return this.#options.channels; }

  async poll(limit = intakeWindow): Promise<number> {
    if (this.#busy || !this.#available()) return 0;
    this.#busy = true;
    try {
      this.#recoverWorkResults();
      this.#wakeControl();
      const admitted = this.channels.nextBatch(Math.min(limit, intakeWindow));
      const batch: InboxEntry[] = [];
      for (const entry of admitted) {
        const correction = this.channels.store.correction(entry.sequence);
        if (correction) {
          await this.#correct(entry, correction);
          this.channels.acknowledge([entry.sequence]);
          continue;
        }
        const operation = operationOf(entry);
        const assistance = this.ledger.receipt(operation + ":assistance");
        const attempted = assistance && this.channels.store.receipt(assistance.id);
        const priorAssistance = assistance && attempted && this.#observeAssistance(assistance, attempted);
        const reply = this.channels.store.receipt(operation + ":reply");
        if (priorAssistance || reply) this.channels.acknowledge([entry.sequence]);
        else batch.push(entry);
      }
      for (const entry of batch) {
        const traceId = traceOf(entry);
        const handedOffAt = entry.handedOffAt ?? entry.storedAt;
        this.#event("channel.received", "Channel event received", undefined, undefined, undefined,
          { at: entry.receivedAt, id: traceId + ":received", traceId, channelOrigin: entry.message.origin });
        this.#event("channel.inbox", "Message stored in inbox", undefined, undefined, entry.storedAt - entry.receivedAt,
          { at: entry.storedAt, id: traceId + ":inbox", traceId });
        this.#event("router.handoff", "Inbox handed message to Router", "router", undefined, handedOffAt - entry.storedAt,
          { at: handedOffAt, id: traceId + ":inbox-handoff", traceId });
      }
      const context = batch.length > 1 ? batch.map(entry => this.#routeContext(entry)) : undefined;
      const planned = context ? await this.#planBatch(batch, context).catch(error => {
        if (!requestStopped(error)) throw error;
        this.#recordSourceFailure(batch, error);
        return undefined;
      }) : undefined;
      if (context && !planned) return admitted.length - batch.length;
      const started = planned ? new Set<string>() : undefined;
      const workBatch = planned ? new Map<string, QueuedBatchWork>() : undefined;
      const applied: { entry: InboxEntry; position: number }[] = [];
      let processed = admitted.length - batch.length;
      for (const [index, entry] of batch.entries()) {
        if (!this.#available()) break;
        const decision = planned?.get(index + 1);
        const current = decision ? context?.[index] : applied.length ? this.#routeContext(entry) : undefined;
        if (current && !decision) current.turn.evidence = [
          ...(current.turn.evidence ?? []), ...this.#batchReceiptEvidence(applied)
        ];
        try {
          if (await this.#routeEntry(entry, decision, started, current, workBatch))
            this.channels.acknowledge([entry.sequence]);
          if (planned) applied.push({ entry, position: index + 1 });
        } catch (error) {
          if (!requestStopped(error)) throw error;
          this.#recordSourceFailure([entry], error);
          continue;
        }
        if (started) {
          const taskId = operationOf(entry);
          if (this.ledger.task(taskId)) started.add(taskId);
        }
        this.#wakeControl();
        processed++;
      }
      if (workBatch) await this.#dispatchBatchWork(workBatch);
      return processed;
    } finally {
      this.#busy = false;
    }
  }

  #recordSourceFailure(entries: readonly InboxEntry[], error: unknown, role: Role = "router") {
    const refused = wasRefused(error);
    this.channels.store.recordFailure(entries.map(entry => entry.sequence), refused ? "refused" : "failed");
    for (const entry of entries) this.#event(refused ? "inbox.refused" : "inbox.failed",
      refused ? "Provider refused this turn; original source retained"
        : "Model request failed with HTTP 400; original source retained", role,
      undefined, undefined, { traceId: traceOf(entry), state: "failed" });
  }

  #available(): boolean {
    return !this.#closed && !this.#options.abortController?.signal.aborted && this.ledger.modelAvailability() === "available";
  }

  #wakeControl() {
    const slots = 2 - this.#controlInFlight.size;
    if (slots <= 0 || !this.#available()) return;
    const store = this.channels.store;
    for (const { entry, intent, result } of store.pendingControl(slots, [...this.#controlInFlight.keys()])) {
      const running = this.#finishControl(entry, intent, result).catch(error => {
        if (requestStopped(error)) {
          this.#recordSourceFailure([entry], error, "control");
          const reset = this.#routerTurn.then(() =>
            intent.routerSessionId && intent.routerSessionId === this.#routerId ? this.#closeRouter(true) : undefined);
          this.#routerTurn = reset.catch(() => {});
          return reset;
        }
        if (this.#available()) store.delayControl(entry.sequence, Date.now() + 60_000);
        this.#event("control.error", error instanceof RoleRunError ? error.code : "Control request remains pending", "control", intent.taskId);
      }).finally(() => this.#controlInFlight.delete(entry.sequence));
      this.#controlInFlight.set(entry.sequence, running);
    }
  }

  async #finishControl(entry: InboxEntry, intent: ControlLookup, prior: ControlLookupResult | undefined) {
    const store = this.channels.store, { sequence } = entry;
    const original = () => store.currentControlSource(sequence);
    const acknowledge = () => this.channels.acknowledge([sequence]);
    const operation = operationOf(entry), traceId = traceOf(entry);
    const correction = store.correction(sequence);
    if (correction) {
      await this.#correct(entry, correction);
      return acknowledge();
    }
    if (!original() || store.receipt(operation + ":reply") || store.receipt(operation + ":assistance")) return acknowledge();
    const source = sourceOf(entry), reference = requestReference(entry);
    const archive = () => this.#outboundEvidence(source, localReplyTo(entry.message), intent.outboundQuery);
    const history = this.#sourceHistory(entry);
    const snapshot = () => intent.candidates.flatMap(match => {
      const task = this.ledger.task(match.id);
      return task ? [{ task, evidence: this.#controlEvidence(task, source, match.exact, match.quote) }] : [];
    });
    const lookupCoverage = (count: number) => count ? [] : [this.ledger.hasTasks()
      ? "The Host found no candidate for these clues; the ledger is not empty. Do not infer that no matching task exists."
      : "The Host checked the current Bot task ledger: it is empty across all task states and conversations. No separate database tool is needed to establish that there is no matching task."];
    const text = entry.message.text;
    let result = prior;
    if (!result) {
      try {
        const candidates = snapshot();
        const checked = await this.#role("control", {
          objective: intent.operation
            ? "Identify the one task for the already decided " + intent.operation.action +
              " operation. Return its recorded task ID and why it matches; if unclear, return the evidence without a task ID. " + intent.instruction
            : intent.instruction,
          message: text, history, evidence: [reference, ...lookupCoverage(candidates.length), ...candidates.map(x => x.evidence), ...archive()]
        }, { taskId: intent.taskId, traceId, schema: intent.operation ? controlTargetSchema : undefined });
        if (intent.taskId) this.ledger.record(intent.taskId, {
          id: operation + ":control-session", kind: "link-session", role: "control", sessionId: checked.sessionId
        });
        const match = intent.operation ? checked.output as { taskId?: string; evidence?: string } | undefined : undefined;
        const taskId = candidates.find(({ task }) => task.id === match?.taskId)?.task.id;
        result = { text: match?.evidence ?? checked.text, at: new Date().toISOString(), sessionId: checked.sessionId,
          outcome: intent.operation ? taskId ? "matched" : "not-found" : "checked", taskId };
      } catch (error) {
        if (requestStopped(error)) throw error;
        if (!this.#available()) return;
        const reason = error instanceof RoleRunError ? error.code : "lookup-failed";
        result = { outcome: "not-executed", text: "The read-only query did not return verified facts: " + reason, at: new Date().toISOString() };
      }
      store.saveControlResult(sequence, result);
    }
    if (!this.#available()) return;
    if (!original()) return acknowledge();
    const facts = snapshot(), candidates = facts.map(x => x.task), quote = quoteOf(entry);
    const target = intent.operation ? candidates.find(task => task.id === result.taskId) : undefined;
    const lookupOutcome = result.outcome ?? (!result.sessionId ? "not-executed" : !intent.operation ? "checked" : target ? "matched" : "not-found");
    let operationResult: ControlActionResult | undefined;
    if (target && intent.operation && result.sessionId) {
      operationResult = await this.#applyControlAction(entry, target, intent.operation, result.sessionId);
    }
    const turn: Turn = {
      objective: operationResult
        ? "Communicate the recorded Control operation result to the original requester when appropriate. Do not repeat the operation."
        : "Use the completed Control lookup and the verified ledger facts to handle this original request, not any newer message. If the user also requested an action conditional on the lookup and the condition is verified, take that action; a question alone does not start Work.",
      message: text, history, evidence: [
        reference, ...lookupCoverage(facts.length), ...facts.map(x => x.evidence), ...archive(),
        ...this.#recipientEvidence([source, ...(quote ? [quote] : []), ...candidates.flatMap(task => task.sources)]),
        "Control lookup: " + JSON.stringify({ outcome: lookupOutcome, taskId: target?.id, at: result.at }),
        "An observed Work excerpt is not a verified outcome. An unconfirmed channel receipt is not delivery or recall.",
        result.text, ...(intent.operation ? ["Control operation: " + JSON.stringify({
          action: intent.operation.action,
          ...(operationResult ?? { outcome: "not-executed", reason: lookupOutcome === "not-executed" ? "lookup-did-not-complete" : "no-task-match" })
        })] : [])
      ]
    };
    const scope = { taskId: intent.taskId, traceId };
    let decision: Decision;
    try {
      decision = await this.#askRouter(turn,
        result.sessionId ? { taskId: intent.taskId, sessionId: result.sessionId, from: "control" } : undefined, scope);
    } catch (error) {
      if (intent.operation || !(error instanceof RoleRunError) || error.code !== "peer-not-sent") throw error;
      if (!this.#available()) return;
      if (!original()) return acknowledge();
      decision = await this.#askRouter(turn, undefined, scope);
    }
    if (!this.#available()) return;
    if (!original()) return acknowledge();
    if (operationResult) {
      if (decision.action === "reply" && decision.text?.trim()) {
        await this.#reply(source, decision.text, operation + ":reply", target, false, undefined, traceId);
      }
      return acknowledge();
    }
    if ((decision.action === "reply" && !decision.text?.trim()) || !await this.#applyDecision(entry, candidates, decision))
      throw new Error("No reply or task action was applied");
    acknowledge();
  }

  async #applyControlAction(entry: InboxEntry, task: Task, action: ControlTaskOperation, sessionId: string): Promise<ControlActionResult> {
    const eventId = operationOf(entry) + ":control-action";
    const readback = (updated: Task) => ({
      ...taskIdentity(updated), closure: updated.closure, followUp: updated.followUp?.plan, delivery: updated.delivery
    });
    const notExecuted = (reason: string): ControlActionResult => ({ outcome: "not-executed", reason, task: taskIdentity(task) });
    try {
      if (action.action === "close" || action.action === "follow_up") {
        const updated = this.ledger.record(task.id, action.action === "close"
          ? { id: eventId, kind: "close", reason: action.reason ?? entry.message.text }
          : { id: eventId, kind: "follow-up", plan: action.plan });
        return { outcome: "applied", task: readback(updated) };
      }
      if (action.action === "delivered") {
        const current = this.ledger.task(task.id) ?? task;
        if (current.delivery) return { outcome: "applied", task: readback(current) };
        const receipt = current.work && this.ledger.finalReceiptsForWork(current.work.eventId).find(item =>
          item.taskId === task.id && item.outcome === "sent" && item.messageId && deliveryFulfillsRequest(current, item));
        if (!receipt) return notExecuted("no-confirmed-final-channel-receipt");
        const updated = this.ledger.record(task.id, { id: eventId, kind: "delivered", receiptId: receipt.id });
        return { outcome: "applied", task: readback(updated) };
      }
      if (!this.ledger.event(eventId)) {
        const source = sourceOf(entry), traceId = traceOf(entry);
        const attachments = await this.#materialize(entry, task.id);
        if (!this.channels.store.currentControlSource(entry.sequence))
          return notExecuted("source-replaced");
        this.ledger.record(task.id, { id: eventId + ":source", kind: "add-source", source, requirement: true,
          resultDelivery: this.#requestedDelivery(task, entry, action.resultDelivery) });
        const handoff: PeerHandoff = { taskId: task.id, sessionId, from: "control" };
        const sent = await this.#supplementWork(task.id, {
          task: task.id, objective: action.instruction, message: entry.message.text,
          attachments, citations: [requestReference(entry)], history: this.#sourceHistory(entry)
        }, traceId, handoff);
        if (sent) this.ledger.record(task.id, { id: eventId, kind: "add-source", source, requirement: true });
        else {
          const started = Promise.withResolvers<void>();
          const work = this.#startWork(task, action.instruction, undefined, attachments, traceId, started.resolve, eventId, [entry]);
          await Promise.race([started.promise, work]);
          if (!this.ledger.event(eventId)) return notExecuted("original-work-not-started");
        }
      }
      return { outcome: "recorded", task: readback(this.ledger.task(task.id) ?? task),
        reason: "The instruction is recorded against the original Work, not a completed result; check its actual receipt or interruption." };
    } catch (error) {
      if (error instanceof RoleRunError && (error.availability || requestStopped(error))) throw error;
      return notExecuted("ledger-transaction-not-applied");
    }
  }

  async patrol(at?: string): Promise<DueNotice | undefined> {
    const notice = this.ledger.nextDue(at, taskId => this.#inFlight.has(taskId));
    if (!notice) return;
    let task = notice.taskId ? this.ledger.task(notice.taskId) : undefined;
    if (notice.kind === "interruption" && task?.interruption?.detail === requestRejectedCode) {
      this.ledger.acknowledgeDue(notice);
      return notice;
    }
    const prerequisite = notice.kind === "follow-up" && notice.plan.kind === "prerequisite"
      ? this.ledger.task(notice.plan.taskId) : undefined;
    const turn: Turn = {
      objective: notice.kind === "interruption" && notice.reason === "refused"
        ? "Keep this task and its verified results. Do not retry, resume, or delegate the refused step. Choose Work only for a specifically identified, independently authorized step unrelated to the refusal. Otherwise communicate what is blocked or record the next follow-up."
        : "Consider this due item. Decide which work remains or keep the existing plan if facts have not changed.",
      message: JSON.stringify(notice),
      evidence: [...(task ? [describe(task), ...this.#recipientEvidence(task.sources)] : []),
        ...(prerequisite ? ["Prerequisite: " + describe(prerequisite)] : [])]
    };
    let decision: Decision;
    try {
      decision = await this.#askRouter(turn);
      if (task && decision.action === "control") {
        const current = this.ledger.task(task.id) ?? task;
        const source = current.source;
        const original = source && this.channels.store.message(source.channel, source.conversationId, source.messageId, true);
        const facts = await this.#role("control", {
          task: current.id,
          objective: "Answer Router's fact question for this already identified task using the recorded evidence. Inspect linked evidence only for a specific missing fact, and report what is still unknown.",
          message: decision.instruction ?? "Summarize the recorded facts needed for this due item.",
          currentFacts: [JSON.stringify(notice), source ? this.#controlEvidence(current, source, true, false) : describe(current),
            JSON.stringify({ originalWorkSession: current.sessions.work, workInstruction: current.work?.instruction }),
            ...(prerequisite ? ["Prerequisite: " + describe(prerequisite)] : []),
            ...(original && !original.disposition ? ["Original request text: " + original.message.text] : [])],
          citations: original && !original.disposition ? [requestReference(original)] : source ? [JSON.stringify(source)] : []
        }, { taskId: task.id });
        decision = await this.#askRouter({ ...turn, evidence: [...(turn.evidence ?? []), facts.text] });
      }
    } catch (error) {
      if (!requestStopped(error)) throw error;
      this.ledger.acknowledgeDue(notice);
      const refused = wasRefused(error);
      this.#event(refused ? "patrol.refused" : "patrol.failed",
        refused ? "Provider refused this due notice; task retained" : "Model request failed with HTTP 400; due notice retained",
        "router", task?.id, undefined, { state: "failed" });
      return notice;
    }
    if (decision.action === "control") return;
    if (decision.action === "work") {
      if (notice.kind === "schedule") {
        const target = task ?? { id: id(["schedule", notice.id]), title: decision.title ?? "Scheduled task" };
        if (this.#inFlight.has(target.id)) return;
        this.#startWork(target, decision.instruction ?? target.title, undefined, undefined, undefined, undefined, undefined, [], notice);
        return notice;
      }
      task ??= this.ledger.createTask({ id: id(["schedule", notice.id]), title: decision.title ?? "Scheduled task" });
      this.#startWork(task, decision.instruction ?? task.title);
    }
    else if (task && decision.action === "close") {
      const event = { kind: "close", reason: decision.instruction ?? decision.text ?? "No work remains" } as const;
      if (notice.kind === "schedule") { this.ledger.applyScheduledTaskDecision(notice, event); return notice; }
      this.ledger.record(task.id, event);
    } else if (task && decision.action === "follow_up" && decision.followUp) {
      const event = { kind: "follow-up", plan: decision.followUp } as const;
      if (notice.kind === "schedule") { this.ledger.applyScheduledTaskDecision(notice, event); return notice; }
      this.ledger.record(task.id, event);
    }
    else if (task?.source && decision.action === "assist" && decision.assistance) {
      await this.#assist(task, task.source, decision.assistance, notice.id + ":assistance");
    }
    else if (task?.source && decision.action === "reply" && decision.text) await this.#reply(task.source, decision.text, notice.id, task);
    this.ledger.acknowledgeDue(notice);
    return notice;
  }

  async waitForWork() {
    while (this.#inFlight.size) await Promise.all(this.#inFlight.values());
  }

  async reconcileDeliveries(onFollowUp?: () => void) {
    for (const receipt of this.ledger.pendingDeliveries()) {
      if (receipt.outcome !== "sent") {
        const current = await this.channels.refresh(receipt.id, this.#options.abortController?.signal);
        if (current?.state === "failed") {
          this.ledger.recordReceipt({ ...receipt, outcome: "failed", at: new Date().toISOString() }, true);
          this.#observedReceipt(receipt.id, "delivery", "failed", receipt.taskId);
          onFollowUp?.();
          continue;
        }
        if (current?.state !== "sent" || !current.messageId) continue;
        this.ledger.recordReceipt({ ...receipt, outcome: "sent", messageId: current.messageId, at: new Date().toISOString() }, true);
      }
      this.#observedReceipt(receipt.id, "delivery", "sent", receipt.taskId);
      const task = this.ledger.task(receipt.taskId);
      if (task?.phase === "completed" && task.work?.eventId === receipt.workEventId && task.review?.accepted === true &&
          deliveryFulfillsRequest(task, receipt)) {
        this.ledger.record(receipt.taskId, { kind: "delivered", receiptId: receipt.id });
      }
    }
  }

  async reconcileCorrections() {
    const store = this.channels.store;
    for (const { entry, correction } of store.confirmedCorrections(15)) {
      if (this.#options.abortController?.signal.aborted) break;
      if (await this.#correct(entry, correction)) store.finishCorrection(entry.sequence);
    }
  }

  async reconcileReplies() {
    const store = this.channels.store;
    const limit = 15;
    const pendingReplies = this.ledger.pendingReplies(this.#replyLedgerCursor, limit);
    this.#replyLedgerCursor = pendingReplies.length === limit ? pendingReplies.at(-1)!.id : "";
    for (const pending of pendingReplies) {
      const receipt = store.receipt(pending.id);
      if (receipt) this.#observeReply(pending, receipt);
    }
    const ids = store.pendingProviderReceipts(this.#replyCursor, limit);
    this.#replyCursor = ids.length === limit ? ids.at(-1)! : "";
    for (const id of ids) {
      if (this.#options.abortController?.signal.aborted) break;
      const pending = this.ledger.receipt(id);
      if (pending && (pending.purpose !== "reply" || pending.final || pending.outcome !== "unknown")) continue;
      const receipt = await this.channels.refresh(id, this.#options.abortController?.signal);
      if (receipt) this.#observeReply(pending, receipt);
    }
  }

  #observeReply(pending: Receipt | undefined, receipt: DeliveryReceipt) {
    const state = receipt.state === "failed" ? "failed"
      : receipt.state === "sent" && receipt.messageId ? "sent" : undefined;
    if (!state) return;
    if (pending) this.ledger.recordReceipt({
      ...pending, outcome: state, messageId: receipt.messageId, at: undefined
    });
    this.#observedReceipt(receipt.id, receipt.id.endsWith(":ack") ? "ack" : "reply", state, pending?.taskId);
  }

  async waitForControl() {
    while (this.#controlInFlight.size) await Promise.all(this.#controlInFlight.values());
  }

  async close() {
    this.#closed = true;
    await this.waitForControl();
    await this.#router?.close();
  }

  async reconcileAssistance(onFollowUp?: () => void) {
    for (const pending of this.ledger.pendingAssistance()) {
      const receipt = await this.channels.refresh(pending.id, this.#options.abortController?.signal);
      if (receipt) this.#observeAssistance(pending, receipt, onFollowUp);
    }
  }

  snapshot(): ConsoleSnapshot {
    return {
      roles: [
        { role: "router", status: this.#busy ? "processing" : this.ledger.modelAvailability() },
        { role: "control", status: this.#activeRoles.get("control") ? "running" : "idle" },
        { role: "work", status: this.#inFlight.size ? "running" : "idle" },
        { role: "review", status: this.#activeRoles.get("review") ? "running" : "idle" }
      ],
      inbox: { queued: this.channels.store.pendingCount(), processing: Number(this.#busy) },
      tasks: this.ledger.tasks().map(task => ({
        id: task.id, title: task.title, status: task.phase, createdAt: task.createdAt, updatedAt: task.updatedAt,
        endedAt: task.phase === "delivered" ? task.delivery?.at : task.phase === "closed" ? task.closure?.at : undefined,
        interrupted: task.phase === "running" && !!task.interruption && !task.followUp && !this.#inFlight.has(task.id),
        waiting: task.phase !== "delivered" && task.phase !== "closed" ? task.followUp?.plan.kind : undefined
      })),
      receipts: this.#receipts.slice().reverse(),
      events: this.#options.eventHistory?.page().events ?? this.#lastEvents.slice().reverse()
    };
  }

  #routeContext(entry: InboxEntry): RouteContext {
    const source = sourceOf(entry);
    const text = entry.message.text;
    const exact = this.ledger.tasksForMessage(source);
    const quoteSource = quoteOf(entry);
    const quote = quoteSource ? this.#tasksForQuote(quoteSource) : [];
    const local = new Set(this.ledger.tasksInScope(source).map(task => task.id));
    const history = this.#sourceHistory(entry);
    const query = normalized(text);
    const keywords = /[a-z0-9_-]{2,}|[\p{Script=Han}]{2}/gu;
    const directTerms = [...new Set(query.match(keywords) ?? [])];
    const requestIds = new Set(directTerms);
    const terms = [...new Set([...directTerms, ...(normalized(history.join(" ")).match(keywords) ?? [])])];
    const candidatesByTitle = this.ledger.tasks().map(task => {
      const taskId = normalized(task.id), title = normalized(task.title), keys = taskId + " " + title;
      const score = terms.reduce((n, term) => n + Number(keys.includes(term)), 0);
      const named = [taskId, title].some(value => value.length > 1 && query.includes(value));
      const directMatches = directTerms.filter(term => keys.includes(term)).length;
      return { task, score, exactId: requestIds.has(taskId), independent: named || directMatches > 1 };
    }).filter(({ task, score, independent }) =>
      local.has(task.id) || (score > 0 && (independent || (!exact.length && !quote.length))))
      .sort((a, b) => Number(b.exactId) - Number(a.exactId) ||
        b.score - a.score || Number(local.has(b.task.id)) - Number(local.has(a.task.id)) ||
        b.task.updatedAt.localeCompare(a.task.updatedAt)).slice(0, 8).map(({ task }) => task);
    const candidates = [...new Map([...exact, ...quote, ...candidatesByTitle].map(task => [task.id, task])).values()];
    const recipients = this.#recipientEvidence([source, ...(quoteSource ? [quoteSource] : []),
      ...candidates.filter(task => local.has(task.id)).flatMap(task => task.sources)]);
    const turn: Turn = { objective: "Understand and process this channel message.", message: text, history,
      evidence: [...candidates.map(task => this.#controlEvidence(task, source,
        exact.some(item => item.id === task.id), quote.some(item => item.id === task.id))),
        requestReference(entry), ...recipients, ...this.#outboundEvidence(source, localReplyTo(entry.message))] };
    return { candidates, exact, quote, turn };
  }

  async #planBatch(batch: readonly InboxEntry[], context: readonly RouteContext[]): Promise<Map<number, Decision>> {
    const first = batch[0]!;
    const response = await this.#askRouter<Decision | RouterBatch>({
      objective: batchObjective,
      message: JSON.stringify(batch.map((entry, index) => ({
        position: index + 1, source: sourceOf(entry), quote: quoteOf(entry), revision: entry.message.revision,
        senderId: entry.message.senderId, kind: entry.message.kind, text: entry.message.text,
        candidateTasks: context[index]!.candidates.map(task => task.id), taskIdIfNew: operationOf(entry)
      }))),
      evidence: [...new Set(context.flatMap(({ turn }) => turn.evidence ?? []))],
      history: context.flatMap(({ turn }, index) => (turn.history ?? []).map(record => "Position " + (index + 1) + ": " + record))
    }, undefined, { traceId: traceOf(first) }, first.admittedAt, batch.slice(1));
    const planned = new Map<number, Decision>();
    if (response?.action === "batch" && Array.isArray(response.decisions)) {
      for (const { position, decision } of response.decisions) if (batch[position - 1] && decision && !planned.has(position)) {
        planned.set(position, decision);
      }
    }
    return planned;
  }

  async #routeEntry(entry: InboxEntry, planned?: Decision, started?: ReadonlySet<string>,
    context = this.#routeContext(entry), workBatch?: Map<string, QueuedBatchWork>) {
    const { candidates, exact, quote, turn } = context;
    const traceId = traceOf(entry);
    const decision = planned ?? await this.#askRouter<Decision>(turn, undefined, { traceId }, entry.admittedAt);
    const target = planned?.taskId && started?.has(planned.taskId) ? this.ledger.task(planned.taskId) : undefined;
    if (target && !candidates.some(task => task.id === target.id)) candidates.unshift(target);
    if (decision.action === "control") {
      const selected = candidates.find(x => x.id === decision.taskId);
      this.channels.store.deferControl(entry.sequence, {
        taskId: selected?.id, outboundQuery: decision.outboundQuery, routerSessionId: this.#routerId,
        operation: decision.controlAction === "close" ? { action: "close", reason: decision.text }
          : decision.controlAction === "follow_up" && decision.followUp ? { action: "follow_up", plan: decision.followUp }
          : decision.controlAction === "work" ? { action: "work", instruction: decision.instruction ?? entry.message.text, resultDelivery: decision.resultDelivery }
          : decision.controlAction === "delivered" ? { action: "delivered" } : undefined,
        instruction: decision.instruction ?? "Find the appropriate recorded task and latest facts for this request. Combine the available independent facts and return a concise evidence summary.",
        candidates: (selected ? [selected, ...candidates.filter(x => x !== selected)] : candidates).map(candidate => ({
          id: candidate.id, exact: exact.some(x => x.id === candidate.id), quote: quote.some(x => x.id === candidate.id)
        }))
      });
      this.#event("control.handoff", "Router queued the Control lookup", "control", selected?.id, undefined, { traceId });
      return false;
    }
    return this.#applyDecision(entry, candidates, decision, workBatch);
  }

  async #applyDecision(entry: InboxEntry, candidates: Task[], decision: Decision, workBatch?: Map<string, QueuedBatchWork>) {
    const source = sourceOf(entry), text = entry.message.text;
    if (decision.action === "ignore" && !decision.resultDelivery) return true;
    let task = candidates.find(candidate => candidate.id === decision.taskId);
    if (task) task = this.ledger.task(task.id) ?? task;
    const operation = operationOf(entry), traceId = traceOf(entry);
    if (decision.action === "ignore") {
      const resultDelivery = task && this.#requestedDelivery(task, entry, decision.resultDelivery);
      if (task && resultDelivery) this.ledger.record(task.id, { id: operation + ":requirements",
        kind: "add-source", source, requirement: true, resultDelivery });
    } else if (decision.action === "correct" && decision.correction) {
      await this.#correct(entry, { ...decision.correction, taskId: task?.id });
    } else if (decision.action === "work") {
      const isNew = !task;
      task ??= this.ledger.createTask({ id: operation, title: decision.title ?? text.slice(0, 120), source });
      const resultDelivery = this.#requestedDelivery(task, entry, decision.resultDelivery);
      if (!isNew || resultDelivery) task = this.ledger.record(task.id, { id: operation + ":requirements",
        kind: "add-source", source, ...(!isNew && { requirement: true }), resultDelivery });
      task = await this.#acknowledgeWork(task, source, operation, decision, traceId);
      const instruction = decision.instruction ?? text;
      if (workBatch && !this.#inFlight.has(task.id)) {
        const pending = workBatch.get(task.id) ?? { task, requests: [] };
        pending.requests.push({ entry, instruction });
        workBatch.set(task.id, pending);
        return false;
      }
      this.#event("work.handoff", "Router delegated to Work", "work", task.id, undefined, { traceId });
      const attachments = await this.#materialize(entry, task.id);
      if (isNew || !await this.#supplementWork(task.id, {
        task: task.id, objective: instruction, message: text,
        attachments, citations: [requestReference(entry)], history: this.#sourceHistory(entry)
      }, traceId)) this.#startWork(task, instruction, undefined, attachments, traceId, undefined, undefined, [entry]);
    } else if (decision.action === "follow_up" && task && decision.followUp) {
      this.ledger.record(task.id, {kind:"follow-up",plan:decision.followUp});
      if (decision.text) await this.#reply(source, decision.text, operation + ":reply", task, false, undefined, traceId);
    } else if (decision.action === "assist" && decision.assistance) {
      task ??= this.ledger.createTask({ id: operation, title: decision.title ?? text.slice(0, 120), source });
      if (!task.source) task = this.ledger.record(task.id, {kind:"add-source",source});
      task = await this.#acknowledgeWork(task, source, operation, decision, traceId);
      await this.#assist(task, task.source ?? source, decision.assistance, operation + ":assistance", traceId);
    } else if (decision.action === "close" && task) {
      this.ledger.record(task.id, {kind:"close",reason:decision.instruction ?? decision.text ?? "No work remains"});
      const pending = workBatch?.get(task.id);
      if (pending && workBatch?.delete(task.id)) {
        this.channels.acknowledge(pending.requests.map(({ entry }) => entry.sequence));
      }
    } else if (decision.action === "reply" && decision.text) {
      if (task) {
        const resultDelivery = this.#requestedDelivery(task, entry, decision.resultDelivery);
        this.ledger.record(task.id, { id: operation + ":reply-source", kind: "add-source", source,
          ...(resultDelivery && { requirement: true, resultDelivery }) });
      }
      await this.#reply(source, decision.text, operation + ":reply", task, false, undefined, traceId);
    } else if (decision.action === "control") {
      throw new Error("Router has not decided how to use the Control result");
    } else return false;
    return true;
  }

  #requestedDelivery(task: Task, entry: InboxEntry, kind: Decision["resultDelivery"]): ResultDelivery | undefined {
    const from = task.source, source = sourceOf(entry), { message } = entry;
    if ((kind !== "artifact" && kind !== "text") || !from || !inConversation(source, from) ||
        message.kind !== "message" || message.own || !message.senderId) return;
    const active = this.channels.store.message(source.channel, source.conversationId, source.messageId, true);
    const original = this.channels.store.message(from.channel, from.conversationId, from.messageId, true)?.message;
    if (active?.sequence !== entry.sequence || active.disposition || original?.kind !== "message" ||
        original.own || original.senderId !== message.senderId) return;
    return { kind, source, revision: message.revision };
  }

  async #acknowledgeWork(task: Task, source: SourceRef, operation: string, decision: Decision, traceId?: string) {
    const reply = decision.text?.trim();
    if (!reply && !decision.expectedAt) return task;
    const receiptId = operation + ":ack";
    const prior = this.channels.store.receipt(receiptId);
    if (prior) {
      this.#observeReply(this.ledger.receipt(receiptId), prior);
      return task;
    }
    if (decision.expectedAt) task = this.ledger.record(task.id, { kind: "estimate", expectedAt: decision.expectedAt });
    if (reply) await this.#reply(source, reply, receiptId, task, false, undefined, traceId);
    return task;
  }

  async #correct(entry: InboxEntry, correction: MessageCorrection) {
    const { store } = this.channels, source = sourceOf(entry), traceId = traceOf(entry);
    const original = () => entry.message.kind !== "message" ||
      store.message(source.channel, source.conversationId, source.messageId, true)?.sequence === entry.sequence;
    if (!original()) return true;
    const target = store.receipt(correction.receiptId);
    const local = target && inConversation(target, source) ? target : undefined;
    const taskId = (local && this.ledger.receipt(local.id)?.taskId) ?? correction.taskId;
    const awaitingSend = local?.providerId && (local.state === "pending" || local.state === "unknown");
    if (awaitingSend || local?.state === "sent" || local?.state === "recalled") store.saveCorrection(entry.sequence, correction);
    if (awaitingSend) {
      store.acknowledge([entry.sequence], true);
      return false;
    }
    const recalled = local?.state === "sent" ? await this.channels.recall(local.id) : local;
    const confirmed = recalled?.state === "recalled";
    this.#event("channel.recall", confirmed ? "Channel confirmed recall" : "Channel did not confirm recall", "router", taskId,
      undefined, { id: traceId + (confirmed ? ":recall:confirmed" : ":recall"), traceId });
    if (!original()) return true;
    const replacement = correction.replacement?.trim();
    if (recalled?.state === "recall-unknown") {
      if (replacement) store.acknowledge([entry.sequence], true);
      return false;
    }
    if (!confirmed || !replacement) return true;
    const operation = id([recalled.id, "replacement"]), existing = store.receipt(operation);
    if (existing) this.#observeReply(this.ledger.receipt(operation), existing);
    else {
      const task = taskId ? this.ledger.task(taskId) : undefined;
      await this.#reply({ ...source, messageId: recalled.originalReplyTo ?? source.messageId },
        replacement, operation, task, false, undefined, traceId);
    }
    return true;
  }

  #tasksForQuote(source: SourceRef): Task[] {
    const direct = this.ledger.tasksForMessage(source);
    if (direct.length) return direct;
    const { channel, conversationId } = source;
    const replySources = (messageId: string) => this.channels.store.outbound(channel, conversationId, { messageId })
      .flatMap(({ replySourceId }) => replySourceId ? [replySourceId] : []);
    const seen = new Set([source.messageId]);
    let frontier = replySources(source.messageId);
    const observedReply = this.channels.store.message(channel, conversationId, source.messageId, true)?.message;
    const observedQuote = observedReply?.own && localReplyTo(observedReply);
    if (observedQuote) frontier.push(observedQuote);
    while (frontier.length) {
      const references = [...new Set(frontier)].filter(messageId => !seen.has(messageId));
      for (const messageId of references) seen.add(messageId);
      const matched = references.flatMap(messageId => this.ledger.tasksForMessage({ channel, conversationId, messageId }));
      if (matched.length) return matched;
      frontier = references.flatMap(messageId => {
        const quote = localReplyTo(this.channels.store.message(channel, conversationId, messageId, true)?.message);
        return [...replySources(messageId), ...(quote ? [quote] : [])];
      });
    }
    return [];
  }

  #sourceHistory(entry: InboxEntry) {
    const quote = quoteOf(entry);
    const original = quote && this.channels.store.message(quote.channel, quote.conversationId, quote.messageId, true);
    if (original?.disposition === "refused") return ["The quoted request was refused and not processed. A follow-up is not authorization to repeat it."];
    if (original?.disposition === "failed") return ["The quoted request failed and was not processed."];
    return original ? ["Quoted message: " + original.message.text] : [];
  }

  #batchReceiptEvidence(applied: readonly { entry: InboxEntry; position: number }[]) {
    return applied.flatMap(({ entry, position }) => {
      const source = sourceOf(entry), operation = operationOf(entry);
      const receipts = [":reply", ":ack", ":assistance"].flatMap(suffix => {
        const receipt = this.channels.store.receipt(operation + suffix);
        return receipt && inConversation(receipt, source) ? [{
          receiptId: receipt.id, state: receipt.state === "sent" && !receipt.messageId ? "unknown" : receipt.state,
          messageId: receipt.state === "sent" ? receipt.messageId : undefined
        }] : [];
      });
      return receipts.length ? ["Observed send after batch position " + position + ": " + JSON.stringify({ source, receipts })] : [];
    });
  }

  #outboundEvidence({ channel, conversationId }: SourceRef, messageId?: string, text?: string) {
    const receipts = [
      ...(messageId ? this.channels.store.outbound(channel, conversationId, { messageId }) : []),
      ...(text === undefined ? [] : this.channels.store.outbound(channel, conversationId, { text }))
    ];
    return [...new Map(receipts.map(receipt => [receipt.id, receipt])).values()].map(receipt => "Bot send in this conversation: " +
      JSON.stringify({ receiptId: receipt.id, messageId: receipt.messageId, state: receipt.state, text: receipt.sentText?.slice(0, 600) }));
  }

  async #dispatchBatchWork(workBatch: ReadonlyMap<string, QueuedBatchWork>) {
    for (const { task, requests } of workBatch.values()) {
      if (!this.#available()) break;
      const materials = await Promise.all(requests.map(({ entry }) => this.#materialize(entry, task.id)));
      if (!this.#available()) break;
      const instructions = [...new Set(requests.map(({ instruction }) => instruction))];
      const objective = instructions.length === 1 ? instructions[0]!
        : "Use these requests in order; later instructions update earlier ones.\n\n" + instructions.join("\n\n");
      for (const { entry } of requests) {
        this.#event("work.handoff", "Router delegated to Work", "work", task.id, undefined, { traceId: traceOf(entry) });
      }
      const entries = requests.map(({ entry }) => entry);
      this.#startWork(task, objective, undefined, [...new Set(materials.flat())], traceOf(entries[0]!),
        () => this.channels.acknowledge(entries.map(entry => entry.sequence)), undefined, entries);
    }
  }

  #controlEvidence(task: Task, source: SourceRef, exact: boolean, quote: boolean) {
    const sources = task.sources.filter(ref => inConversation(ref, source));
    const nativeWorkObservation = sources.length && task.phase === "running" && !task.interruption
      ? this.#workObservations.get(task.id) : undefined;
    const recentReceipts = this.ledger.recentReceiptsInScope(task.id, source).map(receipt => this.#receiptEvidence(receipt));
    return JSON.stringify({
      ...(sources.length ? taskSummary(task) : taskIdentity(task)),
      matchedBy: exact ? "request" : quote ? "quoted-message-or-sent-receipt" : sources.length ? "current-conversation-candidate" : "bot-ledger-candidate",
      sources: sources.slice(-3),
      expectedAt: task.expectedAt,
      recordedWork: sources.length && task.work ? { eventId: task.work.eventId, sessionId: task.work.sessionId, at: task.work.at } : undefined,
      nativeWorkObservation: nativeWorkObservation?.sessionId === task.sessions.work ? nativeWorkObservation : undefined,
      recentReceipts
    });
  }

  #receiptEvidence(receipt: RecordedReceipt) {
    const channelState = this.channels.store.receipt(receipt.id)?.state;
    const outcome = channelState === "unknown" || channelState === "recall-unknown" ? "unknown"
      : receipt.outcome === "unknown" ? channelState ?? "not-confirmed" : receipt.outcome;
    return { id: receipt.id, purpose: receipt.purpose, outcome, at: receipt.at, final: receipt.final,
      messageId: receipt.messageId, workEventId: receipt.workEventId, fileAttached: receipt.fileAttached, channelState };
  }

  #workControlFacts(taskId: string, requestedSource?: SourceRef) {
    const task = this.ledger.task(taskId);
    if (!task) return [];
    const currentSource = (ref: SourceRef) => {
      if (!task.sources.some(source => inConversation(source, ref) && source.messageId === ref.messageId)) return;
      const entry = this.channels.store.message(ref.channel, ref.conversationId, ref.messageId, true);
      return entry && !entry.disposition ? entry : undefined;
    };
    const source = requestedSource ?? task.source;
    const active = source && currentSource(source);
    const followUp = task.followUp?.plan;
    return [JSON.stringify({
      taskId, status: task.phase, updatedAt: task.updatedAt, expectedAt: task.expectedAt,
      followUp: followUp && { kind: followUp.kind, checkAt: followUp.checkAt },
      reviewed: task.review && { accepted: task.review.accepted, at: task.review.at },
      interruption: task.interruption?.reason,
      source: active && { ...sourceOf(active), revision: active.message.revision, occurredAt: active.message.occurredAt },
      receipts: active && source ? this.ledger.recentReceiptsInScope(taskId, source)
        .filter(receipt => inConversation(receipt.source, source) && currentSource(receipt.source))
        .map(receipt => this.#receiptEvidence(receipt)) : []
    })];
  }

  #observedRecipient({ channel, conversationId, messageId }: SourceRef) {
    const message = this.channels.store.message(channel, conversationId, messageId)?.message;
    return message && !message.own && message.senderId ? { senderId: message.senderId, senderName: message.senderName } : undefined;
  }

  #recipientEvidence(sources: readonly SourceRef[]) {
    const people = new Set<string>();
    for (const recipientRef of sources) {
      const person = this.#observedRecipient(recipientRef);
      if (person) people.add("Observed channel person: " + JSON.stringify({ ...person, recipientRef }));
    }
    return [...people];
  }

  async #assist(task: Task, source: SourceRef, request: Assistance, operation: string, traceId?: string) {
    const { recipientRef, text, replyTo, nextStep, checkAt } = request;
    const { channel, conversationId } = recipientRef;
    const recipientId = task.sources.some(scope => scope.channel === channel && scope.conversationId === conversationId)
      ? this.#observedRecipient(recipientRef)?.senderId : undefined;
    if (!recipientId) {
      if (task.phase !== "closed" && task.phase !== "delivered") {
        this.ledger.record(task.id, { id: operation + ":recipient", kind: "interrupted", reason: "assistance-failed",
          detail: "The recipient has no observed human message in a conversation linked to this task." });
      }
      return;
    }
    const pending = this.ledger.recordReceipt({
      id: operation, taskId: task.id, source, outcome: "unknown", purpose: "assistance", recipientId,
      assistance: { channel, conversationId, nextStep: nextStep.trim(), checkAt: new Date(checkAt).toISOString() }
    });
    if (pending.outcome !== "unknown") return;
    this.#event("channel.send", "Channel assistance send requested", "router", task.id, undefined,
      { id: "send:" + operation, traceId });
    const receipt = await this.channels.send({ id: operation, channel, conversationId, text, replyTo,
      mentions: [recipientId] });
    this.#observeAssistance(pending, receipt);
  }

  #observeAssistance(pending: Receipt, receipt: DeliveryReceipt, onFollowUp?: () => void) {
    if (receipt.id !== pending.id || receipt.channel !== pending.assistance?.channel ||
        receipt.conversationId !== pending.assistance.conversationId) return false;
    const outcome = receipt.state === "sent" && receipt.messageId ? "sent"
      : receipt.state === "failed" ? "failed" : "unknown";
    if (outcome === "unknown") return true;
    this.ledger.recordReceipt({ ...pending, outcome, messageId: receipt.messageId, at: undefined });
    this.#observedReceipt(receipt.id, "assistance", outcome, pending.taskId);
    onFollowUp?.();
    return true;
  }

  async #materialize(entry: InboxEntry, taskId: string): Promise<string[]> {
    const directory = join(this.#taskWorkspace(taskId), "inputs");
    const resources = await this.channels.prepareResources(sourceOf(entry));
    return Promise.all(resources.map(async ref => {
      const receipt = await this.channels.materializeResource(ref.source, directory);
      if (receipt?.state === "downloaded") return "Use native Read on " + receipt.path;
      const status = receipt?.state === "store-failed" ? "Storage failed" : "Download unavailable";
      this.#event("channel.attachment", status, "work", taskId);
      return status + ": " + (ref.attachment.name ?? ref.attachment.kind);
    }));
  }

  #askRouter<T extends Decision | RouterBatch = Decision>(turn: Turn, handoff?: PeerHandoff,
    scope?: TraceScope & { relay?: ResidentRelay }, admittedAt?: number, batchMembers: readonly InboxEntry[] = []): Promise<T> {
    const next = this.#routerTurn.then(async () => {
      const startedAt = Date.now();
      const queueLabel = batchMembers.length ? "Router dequeued shared batch message" : "Router dequeued message";
      if (admittedAt !== undefined) this.#event("router.queue", queueLabel, "router", scope?.taskId,
        startedAt - admittedAt, { traceId: scope?.traceId, at: startedAt });
      for (const entry of batchMembers) if (entry.admittedAt !== undefined) {
        this.#event("router.queue", queueLabel, "router", undefined, startedAt - entry.admittedAt,
          { traceId: traceOf(entry), sharedRouterTraceId: scope?.traceId, at: startedAt });
      }
      this.#residentRelay = scope?.relay;
      try {
        const result = await this.#role("router", turn, {
          traceId: scope?.traceId, resume: this.#routerId, schema: routerSchema, guidance: dispatchGuide, handoff
        });
        const changes = (result.output as RouterMemory | undefined)?.memoryChanges;
        if (Array.isArray(changes) && changes.length) {
          await this.#options.stageRouterMemory?.(changes).catch(() => console.error("Could not stage Router memory"));
        }
        this.#routerId = result.sessionId;
        writeFileSync(join(this.#options.dataDir, "router-session"), this.#routerId);
        return result.output as T;
      } finally { this.#residentRelay = undefined; }
    });
    this.#routerTurn = next.catch(() => {});
    return next;
  }

  async #supplementWork(taskId: string, turn: Turn, traceId?: string, sender?: PeerHandoff): Promise<boolean> {
    const work = this.#liveWork.get(taskId);
    if (!work) return false;
    const reference = "work-supplement:" + randomUUID();
    const reservation = work.runner.reserveSupplement(reference);
    if (!reservation) return false;
    const relay: ResidentRelay = { beginSend: reservation.beginSend, payload: {
      to: work.name, summary: "Original Work supplement", message: formatTurn({ ...turn, role: "work" }) + "\n" + reference
    } };
    try {
      const relayTurn = {
        objective: "Deliver the already decided supplement to the original live Work using SendMessage, then stop.",
        message: "Send the supplement to " + work.name + ".", task: taskId
      };
      if (sender) await this.#role("control", relayTurn, { taskId, traceId, resume: sender.sessionId, supplementRelay: relay });
      else await this.#askRouter({ ...relayTurn, objective: relayTurn.objective + " Return action ignore." },
        undefined, { traceId, taskId, relay });
    } catch (error) {
      if (error instanceof RoleRunError && (error.availability || requestRejected(error)) && (!relay.toolUseId || relay.sent === false)) {
        reservation.releaseUnsent();
        throw error;
      }
      if (error instanceof RoleRunError && error.code === "refusal") {
        this.#event("work.supplement", "Native supplement relay was refused", "router", taskId, undefined, { traceId });
        if (!relay.toolUseId || relay.sent === false) reservation.preserveAfterRefusal();
        return true;
      }
    }
    if (relay.toolUseId && relay.sent !== false) return true;
    reservation.releaseUnsent();
    return false;
  }

  #workResultsRecovered = false;
  #deferredReviews = new Map<string, string>();

  #recoverWorkResults() {
    if (this.#workResultsRecovered && !this.#deferredReviews.size) return;
    const pending = this.#workResultsRecovered
      ? [...this.#deferredReviews.keys()].map(taskId => this.ledger.task(taskId))
      : this.ledger.tasks();
    this.#workResultsRecovered = true;
    for (const task of pending) {
      if (!task || this.#inFlight.has(task.id)) continue;
      const deferred = this.#deferredReviews.get(task.id);
      this.#deferredReviews.delete(task.id);
      if (task.phase !== "completed" || !task.work || task.followUp) continue;
      const workEventId = task.work.eventId, interruption = task.interruption;
      const missedReviewReturn = interruption?.reason === "disconnected" &&
        interruption.detail === reviewReturnDisconnected && task.review?.accepted === true ? interruption : undefined;
      const missingDeliveryChannel = interruption?.eventId === unavailableDeliveryChannelEventId(workEventId) && task.review?.accepted === true;
      if (interruption && !missedReviewReturn && !missingDeliveryChannel) continue;
      if (deferred && deferred !== workEventId) continue;
      const receipts = this.ledger.finalReceiptsForWork(workEventId);
      if (missingDeliveryChannel) {
        const delivery = receipts.find(receipt => receipt.id === workEventId + ":delivery");
        if (delivery && this.channels.store.receipt(delivery.id)) {
          this.ledger.recordReceipt(delivery, true);
          continue;
        }
        if (!task.source || !this.channels.hasAdapter(task.source.channel)) continue;
      }
      const assistance = this.ledger.receipt(workEventId + ":assistance");
      if (assistance) receipts.push(assistance);
      const attempted = receipts.some(receipt => receipt.outcome !== "unknown" || this.channels.store.receipt(receipt.id));
      if (attempted) continue;
      this.#trackWork(task.id, () => this.#finishWork(task));
      if (missedReviewReturn) this.ledger.acknowledgeDue({
        id: "interruption:" + missedReviewReturn.eventId, taskId: task.id, kind: "interruption",
        dueAt: missedReviewReturn.at, reason: missedReviewReturn.reason
      });
    }
  }

  #startWork(task: Task | Pick<Task, "id" | "title" | "closure">, instruction: string, handoff?: PeerHandoff,
    attachments?: string[], traceId?: string, onStarted?: () => void, startEventId?: string,
    currentRequests: readonly InboxEntry[] = [], schedule?: Extract<DueNotice, { kind: "schedule" }>): Promise<void> {
    return this.#trackWork(task.id, async hasLaterWork => {
      const current = schedule ? this.ledger.startScheduledWork(schedule, task)
        : this.ledger.task(task.id) ?? ("phase" in task ? task : undefined);
      if (!current) return;
      if (!schedule) {
        if (current.phase === "closed" && current.closure?.eventId !== task.closure?.eventId) return;
        if (current.phase === "delivered" || current.phase === "closed") this.ledger.record(task.id, { kind: "resume" });
        this.ledger.record(task.id, {id:startEventId,kind:"start"});
      }
      if (this.#routerId) this.ledger.record(task.id, {kind:"link-session",role:"router",sessionId:this.#routerId});
      onStarted?.();
      let workResult: RoleResult;
      try {
        const inputs = currentRequests.filter(({ sequence, message }) => {
          const active = this.channels.store.message(message.channel, message.conversationId, message.messageId, true);
          return active?.sequence === sequence && !active.disposition;
        });
        const message = inputs.length > 1
          ? JSON.stringify(inputs.map(({ message }, i) => ({ position: i + 1, text: message.text })))
          : inputs[0]?.message.text ?? task.title;
        workResult = await this.#role("work", {
          objective: instruction, message, task: task.id, attachments, citations: inputs.map(requestReference),
          history: [...new Set(inputs.flatMap(entry => this.#sourceHistory(entry)))],
          evidence: [
            ...(current.work || current.interruption ? [describe(current)] : []),
            ...(current.interruption?.reason === "unknown-effect"
              ? ["The prior turn's effect is unknown. Check what already happened before continuing; do not repeat it blindly."] : [])
          ]
        }, { resume: current.sessions.work, taskId: task.id, traceId, handoff, guidance: workGuide,
          workSource: inputs[0] && sourceOf(inputs[0]) });
      } catch (error) {
        const sessionId = error instanceof RoleRunError ? error.sessionId ?? current.sessions.work : current.sessions.work;
        if (sessionId) this.ledger.record(task.id, { kind: "link-session", role: "work", sessionId });
        if (error instanceof RoleRunError && error.previousResult)
          this.ledger.record(task.id, { kind: "work-complete", sessionId: error.previousResult.sessionId,
            ...workCompletion(error.previousResult.text), instruction });
        this.ledger.record(task.id, { kind: "interrupted", sessionId, ...roleInterruption(error) });
        throw error;
      }
      this.ledger.record(task.id, {kind:"link-session",role:"work",sessionId:workResult.sessionId});
      const completed = this.ledger.record(task.id, { kind: "work-complete", sessionId: workResult.sessionId,
        ...workCompletion(workResult.text), instruction });
      this.#event("work.recorded", "Work result persisted", "work", task.id, undefined,
        { id: "work:" + completed.work!.eventId, traceId });
      if (workResult.supplementInterruption) {
        this.ledger.record(task.id, { kind: "interrupted", sessionId: workResult.sessionId, reason: workResult.supplementInterruption,
          detail: workResult.supplementInterruption === "refused" ? "Native supplement relay was refused; the original Work result is preserved."
            : "Native supplement consumption was not confirmed; the original Work result is preserved." });
        return;
      }
      if (!hasLaterWork() && !completed.followUp) await this.#finishWork(completed, traceId);
    });
  }

  async #finishWork(task: Task, traceId?: string) {
    const work = task.work!;
    traceId ??= this.#recordedEvent("work:" + work.eventId)?.traceId;
    const current = this.ledger.task(task.id) ?? task;
    const readSource = ({ channel, conversationId, messageId }: SourceRef) => {
      const entry = this.channels.store.message(channel, conversationId, messageId, true);
      return entry?.disposition ? undefined : entry;
    };
    const original = current.source && readSource(current.source);
    const updates = (current.requirementSources ?? []).map(readSource)
      .filter((entry): entry is InboxEntry => !!entry && entry.sequence !== original?.sequence);
    let judged = task;
    if (!task.review) {
      const requirements = [...(original ? [original] : []), ...updates];
      const receivedSessionEventId = work.eventId + ":review-received";
      const receivedSession = this.ledger.event(receivedSessionEventId);
      const resume = receivedSession?.kind === "link-session" ? receivedSession.sessionId : undefined;
      try {
        const directory = join(this.#taskWorkspace(task.id), "inputs");
        const attachments = resume ? undefined : [...new Set(await Promise.all(
          requirements.flatMap(entry => this.channels.resourcesFor(sourceOf(entry))).map(async ({ source, attachment }) => {
            const receipt = await this.channels.resourceReceipt(source, directory);
            const file = receipt?.state === "downloaded" && await this.#artifact(task.id, { name: receipt.path, kind: "file" });
            const label = attachment.name ?? attachment.kind;
            return file ? label + ": Use native Read on " + file.path : "Attachment unavailable: " + label;
          })))];
        const declared = work.artifact;
        const artifact = declared && await this.#artifact(task.id, declared);
        const deliverable = [
          ...(current.resultDelivery ? ["Latest requested delivery mode: " + current.resultDelivery.kind] : []),
          ...(declared ? ["Work deliverable: " + JSON.stringify(declared),
            ...(artifact ? ["Use native Read on " + artifact.path] : [])] : [])
        ];
        const review = await this.#role("review", resume ? {
          objective: "Continue the unfinished review of the same Work result already received in this session. Use the recorded request and findings; continue incomplete native Workflow checks from their original run.", message: task.title,
          evidence: deliverable
        } : {
          objective: "Review the Work result against the task.",
          message: original ? original.message.text || (original.message.attachments?.length
            ? "The original request is in the attached material." : "The original request has no text.")
            : current.source ? "The original message text is unavailable." : current.title,
          attachments, history: [...new Set(requirements.flatMap(entry => this.#sourceHistory(entry)))],
          evidence: [
            ...(original ? [requestReference(original)] : []),
            ...updates.map(entry => "Requirement update: " + JSON.stringify({
              source: sourceOf(entry), revision: entry.message.revision, text: entry.message.text
            })),
            ...(work.instruction ? ["Assigned Work instruction: " + work.instruction] : []),
            ...deliverable, "Work result to verify: " + work.result
          ]
        }, { taskId: task.id, traceId, schema: reviewSchema, guidance: reviewGuide, resume, receivedSessionEventId,
          handoff: resume ? undefined : { taskId: task.id, sessionId: work.sessionId, from: "work" } });
        const verdict = review.output as { accepted: boolean; reason: string; artifact?: WorkArtifact };
        this.ledger.record(task.id, {kind:"link-session",role:"review",sessionId:review.sessionId});
        judged = this.ledger.record(task.id, { kind: "review", sessionId: review.sessionId, accepted: verdict.accepted,
          reason: verdict.reason, artifact: verdict.accepted ? verdict.artifact : undefined, workEventId: work.eventId });
      } catch (error) {
        if (error instanceof RoleRunError && error.availability) {
          this.#deferredReviews.set(task.id, work.eventId);
          return;
        }
        const latest = this.ledger.task(task.id);
        const code = error instanceof RoleRunError ? error.code : "review-error";
        if ((code === "refusal" || !this.#closed && !this.#options.abortController?.signal.aborted) &&
          latest?.phase === "completed" && latest.work?.eventId === work.eventId && !latest.review) {
          const detail = "Temporary review ended without a verdict: " + code;
          this.ledger.record(task.id, { kind: "interrupted", reason: code === "refusal" ? "refused" : "disconnected",
            detail: requestRejected(error) ? requestRejectedCode : detail });
          this.#event("review.error", detail, "review", task.id, undefined, { traceId });
        }
        return;
      }
    }
    const verdict = judged.review!;
    const handoff = { taskId: task.id, sessionId: verdict.sessionId };
    if (!verdict.accepted) {
      this.#startWork(judged, "Address this review in the original Work: " + verdict.reason, handoff, undefined, traceId);
      return;
    }
    const source = judged.source;
    const deliveryId = work.eventId + ":delivery";
    const channelReceipt = this.channels.store.receipt(deliveryId);
    const finalReceipts = this.ledger.finalReceiptsForWork(work.eventId);
    const hasFinalRecord = !!this.ledger.receipt(deliveryId) || finalReceipts.length > 0;
    const deliveryTurn: Turn = {
      objective: "The attached work passed temporary review. Decide how to deliver the reviewed result to the original requester or close the internal task."
        + " Use the recorded state of this exact delivery: not-started means no final send was initiated; unknown or pending channel state is not a reason to resend."
        + " A prior acknowledgment is not a final receipt. Ask Control only for a specific fact missing from the evidence."
        + (judged.resultDelivery ? " A final reply uses the recorded request's delivery mode. Supply the reply text; do not repeat the file path." : verdict.artifact ? " If delivering the checked artifact, use the recorded review artifact." : ""),
      message: original?.message.text || task.title,
      evidence: [
        source ? "Original delivery binding (reply to this message): " + JSON.stringify(source) : describe(judged),
        ...(original ? [requestReference(original)] : []),
        ...updates.slice(-3).map(entry => "Requirement update: " + JSON.stringify({
          source: sourceOf(entry), revision: entry.message.revision, text: entry.message.text
        })),
        ...(source ? [this.#controlEvidence(judged, source, true, false)] : []),
        "Recorded final delivery operation: " + JSON.stringify({
          id: deliveryId, state: channelReceipt?.state ?? (hasFinalRecord ? "ledger-recorded" : "not-started"),
          channelReservation: !!channelReceipt, finalLedgerRecord: hasFinalRecord,
          finalReceipts: finalReceipts.map(receipt => this.#receiptEvidence(receipt))
        }),
        ...this.#recipientEvidence(judged.sources)
      ]
    };
    const scope = { taskId: task.id, traceId };
    const delivery = await this.#askRouter(deliveryTurn, { ...handoff, from: "review" }, scope).then(async decision => {
      if (decision?.action !== "control") return decision;
      const checked = await this.#role("control", {
        task: task.id,
        objective: "Answer Router's specific fact question for this reviewed result. Report the recorded facts, not a delivery decision.",
        message: decision.instruction ?? decision.outboundQuery ?? "Check the reviewed result and its delivery records.",
        evidence: [deliveryTurn.message, ...deliveryTurn.evidence ?? [],
          ...(source ? this.#outboundEvidence(source, undefined, decision.outboundQuery) : [])]
      }, scope);
      return this.#askRouter({
        ...deliveryTurn,
        objective: deliveryTurn.objective + " With Control's lookup complete, decide the final disposition using the recorded delivery state.",
        evidence: [...deliveryTurn.evidence ?? [], "Control lookup: " + checked.text]
      }, undefined, scope);
    }).catch((error: unknown) => {
      if (error instanceof RoleRunError) {
        if (error.code === "router-paused" || error.availability) {
          this.#deferredReviews.set(task.id, work.eventId);
          return;
        }
        const unsent = error.code === "peer-not-sent" || error.code === "peer-send-failed";
        if (error.code === "peer-not-received" || unsent || requestStopped(error)) {
          this.ledger.record(task.id, { kind: "interrupted", reason: wasRefused(error) ? "refused" : "disconnected",
            detail: wasRefused(error) ? "Provider refused the delivery decision; the review result is retained."
              : requestRejected(error) ? requestRejectedCode
              : unsent ? "The review result is retained. Native handoff: " + error.code
              : reviewReturnDisconnected });
        }
      }
      throw error;
    });
    if (!delivery) return;
    const latest = this.ledger.task(task.id);
    if (!latest || latest.phase !== "completed" || latest.work?.eventId !== work.eventId || latest.review?.accepted !== true) return;
    const mode = latest.resultDelivery?.kind;
    const wantsFile = mode === "artifact" || (!mode && delivery.artifact !== undefined);
    if (delivery.action === "reply" && task.source && (delivery.text || wantsFile)) {
      const reviewed = latest.review.artifact;
      const currentWorkFile = reviewed && work.artifact?.name === reviewed.name && work.artifact.kind === reviewed.kind;
      const file = wantsFile && reviewed && (!mode || currentWorkFile) ? await this.#artifact(task.id, reviewed) : undefined;
      const current = this.ledger.task(task.id);
      if (!current || current.phase !== "completed" || current.work?.eventId !== work.eventId || current.review?.accepted !== true) return;
      const attach = current.resultDelivery?.kind === "artifact" || (!current.resultDelivery && wantsFile);
      if (attach && (!file || (current.resultDelivery?.kind === "artifact" && !currentWorkFile))) {
        const detail = "The approved Work artifact is unavailable in the task workspace.";
        this.ledger.record(task.id, { kind: "interrupted", reason: "delivery-failed", detail });
        this.#event("work.artifact", detail, "work", task.id, undefined, { state: "failed", traceId });
        return;
      }
      if (!this.channels.hasAdapter(task.source.channel)) {
        const id = unavailableDeliveryChannelEventId(work.eventId);
        const detail = "The original delivery channel is not configured. No send was attempted; the approved result is retained.";
        this.ledger.record(task.id, { id, kind: "interrupted", reason: "delivery-failed", detail });
        this.#event("channel.send", detail, "router", task.id, undefined, { id, state: "failed", traceId, code: "delivery-channel-unavailable" });
        return;
      }
      if (!attach && !delivery.text) return;
      const receipt = await this.#reply(task.source, delivery.text ?? "", deliveryId, current, true, attach ? file : undefined, traceId);
      const after = this.ledger.task(task.id), confirmed = this.ledger.receipt(receipt.id);
      if (receipt.state === "sent" && after?.phase === "completed" && after.work?.eventId === work.eventId &&
          after.review?.accepted === true && confirmed && deliveryFulfillsRequest(after, confirmed))
        this.ledger.record(task.id, { kind: "delivered", receiptId: receipt.id });
    } else if (delivery.action === "close") {
      this.ledger.record(task.id, {kind:"close",reason:delivery.instruction ?? delivery.text ?? "Internal work complete"});
    } else if (delivery.action === "follow_up" && delivery.followUp) {
      this.ledger.record(task.id, {kind:"follow-up",plan:delivery.followUp});
    } else if (delivery.action === "assist" && task.source && delivery.assistance) {
      await this.#assist(judged, task.source, delivery.assistance, work.eventId + ":assistance", traceId);
    }
  }

  #trackWork(taskId: string, run: (hasLaterWork: () => boolean) => Promise<void>) {
    const previous = this.#inFlight.get(taskId);
    const work: Promise<void> = (previous ?? Promise.resolve()).then(() => run(() => this.#inFlight.get(taskId) !== work)).catch((error: unknown) => {
      this.#event("work.error",error instanceof RoleRunError ? error.code : "Work ended before completion","work",taskId);
    }).finally(() => {
      if (this.#inFlight.get(taskId) === work) this.#inFlight.delete(taskId);
    });
    this.#inFlight.set(taskId, work);
    return work;
  }

  async #reply(source: SourceRef, text: string, operation: string, task?: Task, delivery = false,
    file?: {path:string;kind:"image"|"file"}, traceId?: string) {
    if (task) this.ledger.recordReceipt({
      id: operation, taskId: task.id, source, outcome: "unknown",
      ...(delivery && { final: true, workEventId: task.work?.eventId, fileAttached: file !== undefined })
    });
    this.#event("channel.send", "Channel send requested", "router", task?.id, undefined,
      { id: "send:" + operation, traceId });
    const receipt = await this.channels.send({
      id: operation, channel: source.channel, conversationId: source.conversationId,
      text, replyTo: source.messageId, ...(delivery ? {} : { replySourceId: source.messageId }), ...(file && { file })
    });
    const state = receipt.state === "pending" ? "prepared" : receipt.state === "sent" ? "sent"
      : receipt.state === "failed" ? "failed" : "unknown";
    if (task) this.ledger.recordReceipt({
      id: receipt.id, taskId: task.id, source,
      outcome: state === "sent" ? "sent" : state === "failed" ? "failed" : "unknown",
      messageId: receipt.messageId, ...(delivery && { final: true, workEventId: task.work?.eventId, fileAttached: file !== undefined })
    }, true);
    const observed = state === "sent" && !receipt.messageId ? "unknown" : state;
    this.#observedReceipt(receipt.id, delivery ? "delivery" : operation.endsWith(":ack") ? "ack" : "reply", observed, task?.id);
    return receipt;
  }

  #observedReceipt(id: string, kind: "reply" | "ack" | "delivery" | "assistance",
    state: "prepared" | "sent" | "failed" | "unknown", taskId?: string) {
    const eventId = "receipt:" + id + ":" + state;
    if (this.#recordedEvent(eventId)) return;
    const at = Date.now();
    const start = this.#recordedEvent("send:" + id);
    const previous = this.#receipts.findIndex(receipt => receipt.id === id);
    if (previous !== -1) this.#receipts.splice(previous, 1);
    this.#receipts.push({ id, kind: kind === "ack" ? "reply" : kind, state, at: new Date(at).toISOString() });
    if (this.#receipts.length > 100) this.#receipts.shift();
    this.#event("channel." + kind, state === "sent" ? "Channel confirmed " + kind : "Channel " + kind + ": " + state,
      "router", taskId ?? start?.taskId, start ? at - Date.parse(start.at) : undefined,
      { id: eventId, at, traceId: start?.traceId,
        state: state === "sent" ? "completed" : state === "failed" ? "failed" : "unknown" });
  }

  #taskWorkspace(taskId: string) {
    return join(this.#options.workspace, "tasks", id([taskId]).slice(0, 24));
  }

  async #artifact(taskId: string, artifact: WorkArtifact) {
    try {
      const workspace = await realpath(this.#taskWorkspace(taskId));
      const path = await realpath(resolve(workspace, artifact.name));
      const within = relative(workspace, path);
      if (isAbsolute(within) || within === ".." || within.startsWith(".." + sep) || !(await lstat(path)).isFile()) return;
      return { path, kind: artifact.kind };
    } catch { return; }
  }

  async #role(role: Role, turn: Turn, input: TraceScope & { resume?: string; receivedSessionEventId?: string; workSource?: SourceRef; schema?: Record<string, unknown>; guidance?: string; handoff?: PeerHandoff; relay?: PeerRelay; supplementRelay?: ResidentRelay; publisher?: AbortController; publisherProgress?: PeerPublisherProgress } = {}) {
    const preparingAt = role === "router" && input.traceId && this.#options.resources ? performance.now() : undefined;
    const resources = await this.#options.resources?.(role);
    if (preparingAt !== undefined) {
      this.#event("router.resources", "Application prepared Router resources", role, input.taskId,
        Math.round(performance.now() - preparingAt), { traceId: input.traceId });
    }
    turn = { ...turn, role };
    const { dataDir, model, env, run = runRole } = this.#options;
    const abortController = input.publisher ?? this.#options.abortController;
    const workspace = input.taskId && (role === "work" || role === "review") ? this.#taskWorkspace(input.taskId) : this.#options.workspace;
    await mkdir(workspace, { recursive: true });
    if (role === "router" && !this.#available()) throw new RoleRunError("router-paused");
    this.#activeRoles.set(role, (this.#activeRoles.get(role) ?? 0) + 1);
    const scope = { traceId: input.traceId };
    this.#event(input.relay ? "peer.relay" : "role.start", input.relay ? "Native handoff sender started" : "SDK role turn started",
      role, input.taskId, undefined, scope);
    try {
      const sessionName = (input.relay ? "cc-publisher-" : "cc-") + id([dataDir, role, input.taskId ?? "main"]).slice(0, 12);
      let relayToolUseId: string | undefined;
      let relayRejected = false;
      const workTaskId = role === "work" && !input.relay ? input.taskId : undefined;
      const relayHooks: RoleRunOptions["hooks"] = input.relay || input.supplementRelay || role === "router" ? { ...resources?.hooks, PreToolUse: [...(resources?.hooks?.PreToolUse ?? []), { matcher: "^SendMessage$", hooks: [async event => {
          const residentRelay = input.supplementRelay ?? (role === "router" ? this.#residentRelay : undefined);
          const payload = input.relay ?? residentRelay?.payload;
          if (!payload) return {};
          if (residentRelay) {
            if (residentRelay.toolUseId || !residentRelay.beginSend())
              return { decision: "block", reason: "The live supplement is no longer pending." };
            if (event.hook_event_name === "PreToolUse") residentRelay.toolUseId = event.tool_use_id;
          } else {
            if (relayToolUseId) return { decision: "block", reason: "This peer handoff has already been attempted." };
            if (event.hook_event_name === "PreToolUse") relayToolUseId = event.tool_use_id;
          }
          return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: payload } };
        }] }] } : resources?.hooks;
      const options: RoleRunOptions = {
        role, workspace, dataDir, model, env, abortController, resume: input.resume, sessionName,
        relayOnly: !!input.relay, resources: input.relay ? undefined : resources?.sdk,
        guidance: input.relay ? undefined : formatRoleGuidance({ role, guidance: input.guidance, indexes: resources?.indexes, principles: resources?.principles }),
        outputFormat: input.schema ? { type: "json_schema", schema: input.schema } : undefined,
        agents: workTaskId ? { [workControlAgent]: {
          description: "Get current read-only task status, source metadata, and confirmed or unconfirmed receipts for your assigned task.",
          prompt: "You are the read-only Control facts specialist. Answer the question using only the provided facts. Point out what is not recorded.",
          tools: [], omitClaudeMd: true, model: "inherit"
        } } : undefined,
        hooks: workTaskId ? { ...relayHooks, PreToolUse: [...(relayHooks?.PreToolUse ?? []), { matcher: "^Agent$", hooks: [async event => {
          if (event.hook_event_name !== "PreToolUse") return {};
          const request = event.tool_input as { subagent_type?: unknown };
          if (request?.subagent_type !== workControlAgent) return {};
          return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: {
            subagent_type: workControlAgent, description: "Read recorded facts for the assigned task", fork_context: false, run_in_background: false,
            prompt: formatTurn({
              role: "control", objective: "Summarize current recorded facts for the assigned task.",
              message: "Report task status, source metadata, and recent receipts. Distinguish confirmed delivery from other outcomes.",
              task: workTaskId, currentFacts: this.#workControlFacts(workTaskId, input.workSource)
            })
          } } };
        }] }] } : relayHooks
      };
      const handoff = !this.#options.run && input.handoff;
      const fixedReviewInput = handoff && handoff.from !== "control";
      const reviewInputId = fixedReviewInput ? randomUUID() : undefined;
      const project = observeSdkEvents({ role, taskId: input.taskId, ...scope });
      const observe: NonNullable<Parameters<typeof runRole>[2]> = (event, readContext) => {
        this.#recordEvents(project(event));
        if (readContext && (role === "router" || role === "work") && event.type === "system" && event.subtype === "compact_boundary") {
          void readContext().then(usage => this.#recordEvents([{
            ...scope, id: event.uuid + ":window", role, taskId: input.taskId, kind: "session.context",
            label: "SDK 压缩后窗口采样", at: new Date().toISOString(),
            contextWindow: { compactId: event.uuid, estimatedTokens: usage.totalTokens, maxTokens: usage.maxTokens,
              thresholdTokens: usage.autoCompactThreshold, autoCompactEnabled: usage.isAutoCompactEnabled }
          }])).catch(() => {});
        }
        const relay = input.supplementRelay ?? (role === "router" ? this.#residentRelay : undefined);
        const toolUseId = relay?.toolUseId ?? relayToolUseId;
        if (toolUseId && event.type === "user" && Array.isArray(event.message.content) &&
          event.message.content.some(block => block.type === "tool_result" && block.tool_use_id === toolUseId)) {
          const receipt = event.tool_use_result;
          if (typeof receipt === "object" && receipt !== null && "success" in receipt && typeof receipt.success === "boolean") {
            if (relay) relay.sent = receipt.success;
            else relayRejected = !receipt.success;
          }
        }
        if (input.taskId && !input.relay && event.type === "system" && event.subtype === "init") {
          this.ledger.record(input.taskId, { kind: "link-session", role, sessionId: event.session_id });
        }
        const reviewReceived = reviewInputId && event.type === "user" && event.uuid === reviewInputId &&
          "isReplay" in event && event.isReplay && !event.origin;
        if (reviewReceived) this.#event(role === "review" ? "review.input.received" : role === "work" ? "review.rework.received" : "review.return.received",
          "SDK received the recorded review handoff",
          role, input.handoff?.taskId, undefined, { ...scope, id: reviewInputId + ":received", state: "completed" });
        if (input.taskId && input.receivedSessionEventId && reviewReceived && event.type === "user" && event.session_id) {
          this.ledger.record(input.taskId, { id: input.receivedSessionEventId, kind: "link-session", role, sessionId: event.session_id });
        }
        if (role === "work" && input.taskId && !input.relay && event.type === "assistant" && !event.parent_tool_use_id && !event.error) {
          const excerpt = event.message.content.flatMap(block => block.type === "text" ? [block.text] : [])
            .join("\n").trim().slice(0, 800);
          if (excerpt) this.#workObservations.set(input.taskId, { sessionId: event.session_id, observedAt: new Date().toISOString(), excerpt });
        }
      };
      const resident = role === "router" && !this.#options.run
        ? (this.#router ??= openRoleRunner(options)) : undefined;
      const liveWork = role === "work" && input.taskId && !input.relay && !this.#options.run
        ? openRoleRunner(options) : undefined;
      if (liveWork && input.taskId) this.#liveWork.set(input.taskId, { name: sessionName, runner: liveWork });
      let output: RoleResult;
      if (reviewInputId) {
        const receiver = resident ?? liveWork ?? openRoleRunner(options);
        try { output = await receiver.run(turn, observe, reviewInputId); }
        finally { if (!resident) await receiver.close(); }
      } else if (handoff) {
        const receiver = resident ?? liveWork ?? openRoleRunner(options);
        const reference = "control-handoff:" + randomUUID();
        const summary = "Control lookup result";
        try {
          output = await receiver.receivePeer(reference, async (publisher, publisherProgress) => {
            const relay = { to: sessionName, message: formatTurn(turn) + "\n" + reference, summary };
            await this.#role("control", {
              objective: "Relay the already recorded Control lookup result to Router. This turn only sends the recorded result.",
              message: "Send to " + relay.to + ". Call SendMessage with " + JSON.stringify({ to: relay.to, message: reference, summary }) + "."
            }, { taskId: handoff.taskId, relay, publisher, publisherProgress, ...scope });
          }, observe, undefined, controlRelayReceived);
        } finally {
          if (!resident) await receiver.close();
        }
      } else if (liveWork) {
        try { output = await liveWork.run(turn, observe); }
        finally { await liveWork.close(); }
      } else {
        output = resident ? await resident.run(turn, observe) : await run(options, turn, observe, input.publisherProgress);
      }
      if (input.relay && (!relayToolUseId || relayRejected)) {
        throw new RoleRunError(relayRejected ? "peer-send-failed" : "peer-not-sent");
      }
      this.#event(input.relay ? "peer.complete" : "role.complete", input.relay ? "Native handoff sender finished" : "SDK role turn finished",
        role, input.taskId, Math.round(output.durationMs), { ...scope, state: "completed" });
      return output;
    } catch (error) {
      const relayed = input.publisher?.signal.reason === controlRelayReceived;
      const code = error instanceof RoleRunError ? error.code : undefined;
      const label = relayed ? "Native handoff acknowledged by recipient" : code === "peer-not-sent"
        ? "Native handoff sender stopped without calling SendMessage" : code === "peer-send-failed"
        ? "Native SendMessage reported a failed handoff" : "SDK turn did not complete";
      this.#event(input.relay ? "peer.complete" : "role.complete", label, role, input.taskId, undefined, {
        ...scope, state: relayed ? "completed" : "failed",
        ...(!relayed && (code === "peer-not-sent" || code === "peer-send-failed") ? { code } : {})
      });
      if (role === "router") await this.#closeRouter(requestStopped(error));
      if (!relayed && error instanceof RoleRunError && error.availability) this.ledger.setModelAvailability(error.availability);
      throw error;
    } finally {
      if (role === "work" && input.taskId && !input.relay) {
        this.#liveWork.delete(input.taskId);
        this.#workObservations.delete(input.taskId);
      }
      this.#activeRoles.set(role, (this.#activeRoles.get(role) ?? 1) - 1);
    }
  }

  async #closeRouter(forgetSession: boolean) {
    await this.#router?.close();
    this.#router = undefined;
    if (forgetSession) {
      this.#routerId = undefined;
      writeFileSync(join(this.#options.dataDir, "router-session"), "");
    }
  }

  #event(kind: string, label: string, role?: Role, taskId?: string, ms?: number, trace?: Partial<TraceEvent>) {
    const at = new Date(trace?.at ?? Date.now()).toISOString();
    const { id = randomUUID(), traceId, state, code, channelOrigin, sharedRouterTraceId } = trace ?? {};
    const timingMs = ms !== undefined && ms >= 0 ? ms : undefined;
    this.#recordEvents([{ id, kind, label, at, role, taskId, traceId, state, code, timingMs, channelOrigin, sharedRouterTraceId,
      timingSource: timingMs === undefined ? undefined : "host" }]);
  }

  #recordedEvent(id: string) {
    return this.#options.eventHistory?.event(id) ?? this.#lastEvents.find(event => event.id === id);
  }

  #recordEvents(events: readonly ConsoleEvent[]) {
    if (this.#options.eventHistory) return this.#options.eventHistory.append(events);
    this.#lastEvents.push(...events.filter(event => !this.#lastEvents.some(saved => saved.id === event.id)));
    if (this.#lastEvents.length > 100) this.#lastEvents.splice(0, this.#lastEvents.length - 100);
  }
}
