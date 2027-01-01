import { nextScheduleTime } from "./schedule-recurrence.ts";
import { parseSettlement } from "./settlement.ts";
import type { LeadSettlement } from "./types.ts";
import { Learning } from "../knowledge/learning.ts";
import { operationCheckpoint } from "../operation-evidence.ts";
import { deliveryFulfillsRequest } from "./types.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type {
  DueNotice, FollowUp, RecordedFollowUp, LedgerEvent, ModelAvailability, Receipt, RecordedReceipt,
  Schedule, ScheduleOccurrence, ScheduleSpec, SourceRef, Task, TaskEvent
} from "./types.ts";

export type * from "./types.ts";
export const unavailableDeliveryChannelEventId = (workEventId: string) => workEventId + ":delivery-channel-unavailable";

export const roundAssistance = (receiptId:string,roundId:string|undefined) =>
  roundId!==undefined && (receiptId===roundId+":assistance" || receiptId.startsWith(roundId+":assistance:"));

type BodyRow = { body: string };
type TaskDue = Exclude<DueNotice, {kind: "schedule"}>;
const untrackedGraceMs = 60_000;
const untrackedPageSize = 80;
const untrackedCandidateFilter = `
  json_extract(body, '$.followUp') IS NULL AND json_extract(body, '$.interruption') IS NULL
  AND json_extract(body, '$.phase') IN ('queued','running')
`;
export const untrackedQueuedDetail = "Ledger audit: the queued task has no active dispatch, pending source, or schedule.";
export const untrackedRunningDetail = "Ledger audit: the task was running without a live owner. Verify the prior operation's result; do not replay an unconfirmed operation.";
export type EstimateDue = { id: string; taskId: string; expectedAt: string; promiseReceiptId: string; kind?: "expectedAt" | "checkInAt" };
const bodyOf = <T>(row: BodyRow | undefined): T | undefined => {
  if (!row) return undefined;
  const value = JSON.parse(row.body) as T & { sessions?: { lead?: string; work?: string } };
  // Tasks created before the Lead role was explicit stored the owner session
  // under `work`. Keep those records readable while making Lead canonical for
  // every new recovery/reminder path.
  if (value.sessions && !value.sessions.lead && value.sessions.work)
    value.sessions.lead = value.sessions.work;
  return value as T;
};
const timestamp = (at?: string) => at === undefined ? new Date().toISOString() : new Date(at).toISOString();
const sameSource = (a: SourceRef, b: SourceRef) =>
  a.channel === b.channel && a.conversationId === b.conversationId && a.messageId === b.messageId;
const isTerminal = (task: Task) => task.phase === "delivered" || task.phase === "closed";

export function validFollowUp(plan:RecordedFollowUp|undefined):boolean {
  return !!plan && typeof plan==="object" && !("taskId" in plan) && validRecordedPlan(plan);
}

export function validTimedCondition(plan:FollowUp) {
  if (plan.kind!=="time") return false;
  const condition=typeof plan.condition==="string" && plan.condition.trim();
  return !!condition && condition!==plan.assignee.trim() && condition!==plan.nextStep.trim()
    && (plan.trigger==="automatic" || plan.trigger==="agreed");
}

function validRecordedPlan(plan:RecordedFollowUp):boolean {
  const present=(value:unknown)=>typeof value==="string" && !!value.trim();
  return !!plan && present(plan.assignee) && present(plan.nextStep) &&
    typeof plan.checkAt==="string" && Number.isFinite(Date.parse(plan.checkAt)) &&
    (plan.kind==="time" || plan.kind==="person" && present(plan.receiptId) || plan.kind==="prerequisite" && present(plan.taskId));
}

function followUpDetails(plan: RecordedFollowUp): RecordedFollowUp {
  if (!validRecordedPlan(plan)) {
    throw new Error("Follow-up requires a valid kind, dependency, check time, next step and assignee");
  }
  return { ...plan, checkAt: timestamp(plan.checkAt) };
}

const assistanceBreakpointId = (receiptId: string) => "assistance-audit:" + receiptId;
const assistanceDeadline = (at: unknown) => typeof at === "string" &&
  /T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(at) && Number.isFinite(Date.parse(at));

export class TaskLedger {
  readonly #db: DatabaseSync;
  learning?:Learning;
  enableLearning(){return this.learning??=new Learning(this.#db);}
  #untrackedCursor = "";

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 1000;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS untracked_task_candidates_v3 ON tasks(id) WHERE ${untrackedCandidateFilter};
      DROP INDEX IF EXISTS untracked_task_candidates;
      DROP INDEX IF EXISTS untracked_task_candidates_v2;
      UPDATE tasks SET body=json_set(body, '$.phase', 'running', '$.candidateEventId', json_extract(body, '$.work.eventId'))
        WHERE json_extract(body, '$.phase')='completed';
      CREATE TABLE IF NOT EXISTS task_events (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_events_task ON task_events (task_id, seq);
      CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS pending_reply_receipts ON receipts(id)
        WHERE json_extract(body, '$.purpose')='reply' AND json_extract(body, '$.final') IS NOT 1
          AND json_extract(body, '$.outcome')='unknown';
      CREATE INDEX IF NOT EXISTS receipts_task_recent
        ON receipts (json_extract(body, '$.taskId'), json_extract(body, '$.at') DESC);
      CREATE TABLE IF NOT EXISTS schedules (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS schedule_occurrences (id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, due_at TEXT NOT NULL, triggered_at TEXT NOT NULL, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS schedule_occurrences_schedule ON schedule_occurrences (schedule_id, due_at DESC);
      CREATE TABLE IF NOT EXISTS due_acknowledgements (id TEXT PRIMARY KEY, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS due_suspensions (id TEXT PRIMARY KEY, reason TEXT NOT NULL, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS model_availability (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        status TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS watch_runs (
        id TEXT PRIMARY KEY,
        started_at TEXT NOT NULL,
        body TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS watch_runs_started ON watch_runs (started_at DESC);
    `);
  }

  close(): void {
    this.#db.close();
  }

  task(id: string): Task | undefined {
    return bodyOf<Task>(this.#db.prepare("SELECT body FROM tasks WHERE id=?").get(id) as BodyRow | undefined);
  }

  hasTasks(): boolean {
    return !!this.#db.prepare("SELECT 1 FROM tasks LIMIT 1").get();
  }

  tasks(): Task[] {
    return (this.#db.prepare("SELECT body FROM tasks ORDER BY rowid").all() as BodyRow[])
      .map(row => bodyOf<Task>(row)!);
  }

  executingTaskCount(isRecovering: (task: Task) => boolean): number {
    const underway="json_extract(body,'$.phase') IN ('running','queued') AND json_extract(body,'$.followUp') IS NULL";
    const {total}=this.#db.prepare("SELECT count(*) AS total FROM tasks WHERE "+underway+
      " AND json_extract(body,'$.phase')='running' AND json_extract(body,'$.interruption') IS NULL").get() as {total:number};
    const interrupted=this.#db.prepare("SELECT body FROM tasks WHERE "+underway+
      " AND json_extract(body,'$.interruption') IS NOT NULL").all() as BodyRow[];
    return total+interrupted.filter(row=>isRecovering(bodyOf<Task>(row)!)).length;
  }

  openSettlements():Task[] {
    const rows=this.#db.prepare("SELECT body FROM tasks WHERE json_extract(body, '$.settlement.state')='open'").all() as BodyRow[];
    return rows.map(row=>bodyOf<Task>(row)!);
  }

  tasksInScope(source: {channel: string; conversationId?: string}): Task[] {
    const rows = this.#db.prepare(`
      SELECT t.body FROM tasks t WHERE EXISTS (
        SELECT 1 FROM json_each(t.body, '$.sources') s
        WHERE json_extract(s.value, '$.channel')=? ${source.conversationId === undefined ? '' : "AND json_extract(s.value, '$.conversationId')=?"}
      ) ORDER BY t.rowid
    `).all(source.channel, ...(source.conversationId === undefined ? [] : [source.conversationId])) as BodyRow[];
    return rows.map(row => bodyOf<Task>(row)!);
  }

  pendingDeliveries(): RecordedReceipt[] {
    const rows = this.#db.prepare(`
      SELECT r.body FROM receipts r
      JOIN tasks t ON t.id=json_extract(r.body, '$.taskId')
      WHERE json_extract(r.body, '$.purpose')='reply' AND json_extract(r.body, '$.final')=1 AND (
        json_extract(r.body, '$.outcome')='unknown' OR (
          json_extract(r.body, '$.outcome')='sent'
          AND json_extract(t.body, '$.phase')='running'
          AND (json_extract(t.body, '$.settlement.decision.kind') IS NULL OR json_extract(t.body, '$.settlement.decision.kind') IN ('complete','close','quiet_close'))
          AND json_extract(t.body, '$.candidateEventId')=json_extract(r.body, '$.workEventId')
          AND json_extract(t.body, '$.work.eventId')=json_extract(r.body, '$.workEventId')
          AND (json_extract(t.body, '$.resultDelivery.kind') IS NULL OR
            (json_extract(t.body, '$.resultDelivery.kind')='artifact')=json_extract(r.body, '$.fileAttached'))
          AND (json_extract(t.body, '$.review.accepted')=1 OR json_extract(t.body, '$.settlement.decision.kind')='complete')
        )
      )
    `).all() as BodyRow[];
    return rows.map(row => bodyOf<RecordedReceipt>(row)!);
  }

  pendingReplies(after: string, limit: number): RecordedReceipt[] {
    const rows = this.#db.prepare(`SELECT body FROM receipts
      WHERE id > ? AND json_extract(body, '$.purpose')='reply' AND json_extract(body, '$.final') IS NOT 1
        AND json_extract(body, '$.outcome')='unknown'
      ORDER BY id LIMIT ?`).all(after, limit) as BodyRow[];
    return rows.map(row => bodyOf<RecordedReceipt>(row)!);
  }

  pendingAssistance(): RecordedReceipt[] {
    const rows = this.#db.prepare(`
      SELECT body FROM receipts
      WHERE json_extract(body, '$.assistance') IS NOT NULL AND json_extract(body, '$.outcome')='unknown'
    `).all() as BodyRow[];
    return rows.map(row => bodyOf<RecordedReceipt>(row)!);
  }

  #currentAssistanceIntent(receipt: RecordedReceipt): boolean {
    const laterDecision = receipt.assistanceIntentSeq !== undefined
      ? this.#db.prepare(`SELECT 1 FROM task_events WHERE task_id=? AND seq > ?
          AND json_extract(body,'$.kind') IN ('follow-up','start','resume') LIMIT 1`).get(receipt.taskId, receipt.assistanceIntentSeq)
      : this.#db.prepare(`SELECT 1 FROM task_events WHERE task_id=? AND json_extract(body,'$.at') > ?
          AND json_extract(body,'$.kind') IN ('follow-up','start','resume') LIMIT 1`).get(receipt.taskId, receipt.at);
    const laterRequest = this.#db.prepare(`SELECT 1 FROM receipts WHERE rowid > (SELECT rowid FROM receipts WHERE id=?)
      AND json_extract(body,'$.taskId')=? AND json_extract(body,'$.assistance') IS NOT NULL LIMIT 1`).get(receipt.id, receipt.taskId);
    return !laterDecision && !laterRequest;
  }

  auditUntrackedTasks(isOwned: (task: Task) => boolean, at?: string): number {
    const now = timestamp(at);
    const before = new Date(Date.parse(now) - untrackedGraceMs).toISOString();
    return this.#transaction(() => {
      const candidates = this.#db.prepare(`
        SELECT t.id, t.body FROM tasks t INDEXED BY untracked_task_candidates_v3
        WHERE t.id > ? AND json_extract(t.body, '$.updatedAt') <= ? AND (${untrackedCandidateFilter})
          AND NOT EXISTS (
            SELECT 1 FROM schedules s
            WHERE json_extract(s.body, '$.enabled')=1 AND json_extract(s.body, '$.taskId')=t.id
              AND NOT EXISTS (SELECT 1 FROM due_acknowledgements a
                  WHERE a.id='schedule:' || json_extract(s.body, '$.revision'))
          )
        ORDER BY t.id LIMIT ?
      `).all(this.#untrackedCursor, before, untrackedPageSize) as Array<BodyRow & {id:string}>;
      let detected = 0;
      const priorOutcome = this.#db.prepare(`
        SELECT 1 FROM receipts
        WHERE json_extract(body,'$.taskId')=? AND json_extract(body,'$.workEventId')=?
          AND json_extract(body,'$.final')=1 AND json_extract(body,'$.outcome') IN ('unknown','sent')
        LIMIT 1
      `);
      const autonomousRoundClosed = this.#db.prepare(`
        SELECT 1 FROM task_events
        WHERE task_id=? AND json_extract(body,'$.kind')='round-close'
        ORDER BY seq DESC LIMIT 1
      `);
      for (const row of candidates) {
        const task = bodyOf<Task>(row)!;
        // An autonomous-work item may keep its parent task running after a
        // round-scoped quiet close so the scheduler can reuse its context.
        // That is not an untracked operation and must not be turned into an
        // unknown-effect breakpoint by the stale-owner audit.
        if (task.scheduleId === "autonomous-work" && !task.settlement && !task.followUp && autonomousRoundClosed.get(task.id)) continue;
        if (task.settlement || isOwned(task) || task.candidateEventId && priorOutcome.get(task.id, task.candidateEventId)) continue;
        const next = task.phase === "queued"
          ? {reason:"disconnected" as const, detail:untrackedQueuedDetail}
          : !task.candidateEventId
            ? {reason:"unknown-effect" as const, detail:untrackedRunningDetail}
            : task.review
              ? {reason:"review-decision-missing" as const, detail:"Ledger audit: a reviewed result has no delivery, closure, or active follow-up. Resume this exact result."}
              : {reason:"unreviewed-result" as const, detail:"Ledger audit: a saved result has no current Lead conclusion. Continue that result without rerunning completed work."};
        this.#record(task, {kind:"interrupted", ...next, at:now});
        detected++;
      }
      this.#untrackedCursor = candidates.length < untrackedPageSize ? "" : candidates.at(-1)!.id;
      return detected;
    });
  }

  auditAssistance(at?: string): number {
    const now = timestamp(at);
    return this.#transaction(() => {
      let detected = 0;
      const flag = (task: Task, receiptId: string, confirmed: boolean, hasDeadline: boolean, activeWait: boolean) => {
        if (confirmed && hasDeadline) return;
        const id = assistanceBreakpointId(receiptId);
        if (activeWait) this.#record(task, { id: id + ":clear-wait", kind: "follow-up", plan: null, at: now });
        if (task.interruption || this.event(id)) return;
        const detail = [
          ...(!confirmed ? ["No confirmed delivery to the named assistance recipient."] : []),
          ...(!hasDeadline ? ["No valid assistance deadline is recorded."] : [])
        ].join(" ");
        this.#record(task, { id, kind: "interrupted", reason: "assistance-unconfirmed", detail, at: now });
        detected++;
      };
      const missingReceipts = this.#db.prepare(`SELECT t.body FROM tasks t
        WHERE json_extract(t.body,'$.phase') NOT IN ('closed','delivered')
          AND json_extract(t.body,'$.followUp.plan.kind')='person'
          AND NOT EXISTS (SELECT 1 FROM receipts r
            WHERE r.id=json_extract(t.body,'$.followUp.plan.receiptId')
              AND json_extract(r.body,'$.taskId')=t.id AND json_extract(r.body,'$.purpose')='assistance')`).all() as BodyRow[];
      for (const row of missingReceipts) {
        const task = bodyOf<Task>(row)!;
        const plan = task.followUp?.plan;
        if (plan?.kind === "person") flag(task, plan.receiptId, false, assistanceDeadline(plan.checkAt), true);
      }
      const rows = this.#db.prepare(`SELECT r.body FROM receipts r JOIN tasks t ON t.id=json_extract(r.body,'$.taskId')
        WHERE json_extract(r.body,'$.purpose')='assistance'
        AND json_extract(t.body,'$.phase') NOT IN ('closed','delivered')
        ORDER BY r.rowid DESC`).all() as BodyRow[];
      for (const row of rows) {
        const receipt = bodyOf<RecordedReceipt>(row)!;
        const task = this.task(receipt.taskId);
        const waiting = task?.followUp?.plan;
        const activeWait = waiting?.kind === "person" && waiting.receiptId === receipt.id;
        if (!task || task.settlement && !activeWait || (!activeWait && !this.#currentAssistanceIntent(receipt))) continue;
        const addressee = receipt.recipientId ?? (receipt.assistance?.conversationWide ? receipt.assistance.conversationId : undefined);
        const confirmed = receipt.outcome === "sent" && !!receipt.messageId?.trim() && !!addressee;
        const hasDeadline = assistanceDeadline(receipt.assistance?.checkAt)
          && (!activeWait || assistanceDeadline(waiting.checkAt));
        // Let the ordinary receipt reconciliation finish its first minute.
        if (receipt.outcome === "unknown" && !activeWait &&
            Date.parse(now) - Date.parse(receipt.assistance?.requestedAt ?? receipt.at) < 60000) continue;
        flag(task, receipt.id, confirmed, hasDeadline, activeWait);
      }
      return detected;
    });
  }

  taskForAssistanceReply(source: SourceRef, recipientId: string): Task | undefined {
    const rows = this.#db.prepare(`
      SELECT DISTINCT t.body FROM receipts r JOIN tasks t ON t.id=json_extract(r.body, '$.taskId')
      WHERE json_extract(r.body, '$.purpose')='assistance'
        AND json_extract(r.body, '$.outcome')='sent'
        AND json_extract(r.body, '$.assistance.channel')=?
        AND json_extract(r.body, '$.assistance.conversationId')=?
        AND json_extract(r.body, '$.messageId')=?
        AND (json_extract(r.body, '$.recipientId')=? OR json_extract(r.body, '$.assistance.conversationWide')=1)
      LIMIT 2
    `).all(source.channel, source.conversationId, source.messageId, recipientId) as BodyRow[];
    return rows.length === 1 ? bodyOf<Task>(rows[0]) : undefined;
  }

  tasksForMessage(source: SourceRef): Task[] {
    const rows = this.#db.prepare(`
      SELECT t.body
      FROM tasks t
      WHERE EXISTS (
        SELECT 1 FROM json_each(t.body, '$.sources') s
        WHERE json_extract(s.value, '$.channel')=?
          AND json_extract(s.value, '$.conversationId')=?
          AND json_extract(s.value, '$.messageId')=?
      ) OR EXISTS (
        SELECT 1 FROM receipts r
        WHERE json_extract(r.body, '$.taskId')=t.id
          AND json_extract(r.body, '$.outcome')='sent'
          AND coalesce(json_extract(r.body, '$.assistance.channel'), json_extract(r.body, '$.source.channel'))=?
          AND coalesce(json_extract(r.body, '$.assistance.conversationId'), json_extract(r.body, '$.source.conversationId'))=?
          AND json_extract(r.body, '$.messageId')=?
      )
      ORDER BY t.rowid
    `).all(source.channel, source.conversationId, source.messageId,
      source.channel, source.conversationId, source.messageId) as BodyRow[];
    return rows.map(row => bodyOf<Task>(row)!);
  }

  events(taskId?: string): LedgerEvent[] {
    const rows = taskId === undefined
      ? this.#db.prepare("SELECT body FROM task_events ORDER BY seq").all()
      : this.#db.prepare("SELECT body FROM task_events WHERE task_id=? ORDER BY seq").all(taskId);
    return (rows as BodyRow[]).map(row => bodyOf<LedgerEvent>(row)!);
  }

  latestFollowUpPlan(taskId: string): RecordedFollowUp | undefined {
    const row = this.#db.prepare(`SELECT body FROM task_events WHERE task_id=?
      AND json_extract(body, '$.kind')='follow-up' AND json_type(body, '$.plan')='object'
      ORDER BY seq DESC LIMIT 1`).get(taskId) as BodyRow | undefined;
    const event = bodyOf<LedgerEvent>(row);
    return event?.kind === "follow-up" ? event.plan ?? undefined : undefined;
  }

  workLogEvents(from: string, to: string) {
    return this.#db.prepare(`
      SELECT e.task_id AS taskId, json_extract(t.body, '$.title') AS title,
        json_extract(e.body, '$.at') AS at, json_extract(e.body, '$.kind') AS kind,
        json_extract(e.body, '$.accepted') AS accepted
      FROM task_events e JOIN tasks t ON t.id=e.task_id
      WHERE json_extract(e.body, '$.at') >= ? AND json_extract(e.body, '$.at') < ?
        AND json_extract(e.body, '$.kind') IN ('work-complete', 'review', 'delivered')
      ORDER BY e.seq
    `).all(from, to) as {
      taskId: string; title: string; at: string; kind: "work-complete" | "review" | "delivered"; accepted: number | null;
    }[];
  }

  reviewHistory(taskId: string, before: string | undefined, limit: number) {
    const cursor = before === undefined ? undefined : this.#db.prepare(`
      SELECT seq FROM task_events WHERE task_id=? AND id=? AND json_extract(body, '$.kind')='review'
    `).get(taskId, before);
    if (before !== undefined && !cursor) return { reviews: [], cursorUnavailable: true as const };
    const rows = this.#db.prepare(`
      SELECT id, json_extract(body, '$.accepted') AS accepted, json_extract(body, '$.at') AS at,
        json_extract(body, '$.workEventId') AS workEventId
      FROM task_events WHERE task_id=? AND seq < ? AND json_extract(body, '$.kind')='review'
      ORDER BY seq DESC LIMIT ?
    `).all(taskId, cursor?.seq ?? Number.MAX_SAFE_INTEGER, limit + 1) as
      { id: string; accepted: number; at: string; workEventId: string | null }[];
    const reviews = rows.slice(0, limit).map(({ id, accepted, at, workEventId }) =>
      ({ id, accepted: accepted === 1, at, workEventId: workEventId ?? undefined }));
    return { reviews, nextCursor: rows.length > limit ? reviews.at(-1)?.id : undefined };
  }

  createTask(input: { id?: string; title: string; source?: SourceRef; at?: string }): Task {
    return this.#transaction(() => this.#createTask(input));
  }

  #createTask(input: { id?: string; title: string; source?: SourceRef; at?: string }): Task {
    const id = input.id ?? randomUUID();
    const at = timestamp(input.at);
    const previous = this.task(id);
    if (previous) return previous;
    const task: Task = {
      id, title: input.title, phase: "queued", source: input.source,
      sources: input.source ? [input.source] : [], sessions: {}, createdAt: at, updatedAt: at
    };
    this.#db.prepare("INSERT INTO tasks (id,body) VALUES (?,?)").run(id, JSON.stringify(task));
    this.#append({ id: randomUUID(), taskId: id, at, kind: "created", title: task.title, source: input.source });
    return task;
  }

  startScheduledWork(notice: Extract<DueNotice, { kind: "schedule" }>,
    input: Pick<Task, "id" | "title" | "closure">, roundId?:string): Task | undefined {
    return this.#transaction(() => {
      if (!this.#pendingScheduleNotice(notice) || notice.taskId && notice.taskId !== input.id) return;
      const current = this.task(input.id) ?? this.#createTask(input);
      if (current.phase === "closed" && current.closure?.eventId !== input.closure?.eventId) return;
      const beforeStart = structuredClone(current);
      this.#recordScheduleOccurrence(notice, input.id, "running");
      if (current.phase === "delivered" || current.phase === "closed") this.#record(current, { kind: "resume" });
      this.#record(current, { kind: "start", roundId, scheduleId: notice.scheduleId });
      this.#acceptSchedule(notice, timestamp());
      return beforeStart;
    });
  }

  applyScheduledTaskDecision(notice: Extract<DueNotice, { kind: "schedule" }>,
    event: Extract<TaskEvent, { kind: "close" | "follow-up" }>): void {
    this.#transaction(() => {
      if (!this.#pendingScheduleNotice(notice)) return;
      if (notice.taskId) this.#record(this.#requireTask(notice.taskId), event);
      this.#recordScheduleOccurrence(notice, notice.taskId, event.kind === "close" ? "completed" : "triggered",
        event.kind === "close" ? event.reason : undefined);
      this.#acceptSchedule(notice, timestamp());
    });
  }

  #interruptionDueId(task: Task): string | undefined {
    if (!task.interruption) return;
    const base = "interruption:" + task.interruption.eventId;
    // Old versions parked these status replies after reviewing them as final
    // delivery. Give the same saved outcome one attempt under the corrected
    // reply contract, without waking the original operation again.
    if (task.interruption.reason === "reply-review-rejected" && !task.followUp &&
        task.work?.verificationReceiptId && task.work.operation?.stage !== "verified" &&
        this.#db.prepare("SELECT 1 FROM due_suspensions WHERE id=? AND reason='no-progress'").get(base))
      return base + ":round-status";
    if (task.interruption.reason === "review-decision-missing" && task.reviewDisposition?.decision.action === "reply" &&
        this.#db.prepare("SELECT 1 FROM due_suspensions WHERE id=? AND reason='no-progress'").get(base))
      return base + ":lead-next-step";
    // 旧版将残缺的跟进计划停在原断点。只补一次决策提醒，不重放业务操作。
    if (task.interruption.reason==="review-decision-missing" && !task.followUp && task.review?.accepted &&
        task.review.finalApproved===false && task.reviewDisposition?.reviewId===task.review.eventId &&
        task.reviewDisposition?.decision.action==="follow_up" && !validFollowUp(task.reviewDisposition.decision.followUp) &&
        this.#db.prepare("SELECT 1 FROM due_suspensions WHERE id=? AND reason='no-progress'").get(base))
      return base + ":repair-follow-up-clock";
    return base;
  }

  currentDueTask(notice: TaskDue): Task | undefined {
    if (this.#db.prepare("SELECT 1 FROM due_acknowledgements WHERE id=? UNION ALL SELECT 1 FROM due_suspensions WHERE id=?").get(notice.id, notice.id)) return;
    const task = this.task(notice.taskId);
    if (!task || isTerminal(task)) return;
    if (notice.kind === "interruption") {
      return notice.id === this.#interruptionDueId(task) ? task : undefined;
    }
    if (!task.followUp) return;
    const id = "follow-up:" + task.followUp.eventId;
    if (notice.trigger === "time") return notice.id === id ? task : undefined;
    const priorId = task.followUp.plan.kind === "prerequisite" ? task.followUp.plan.taskId : undefined;
    const prior = priorId ? this.task(priorId) : undefined;
    const result = prior?.phase === "delivered" ? prior.delivery : prior?.closure;
    return result && notice.id === id + ":" + result.eventId ? task : undefined;
  }

  startDueWork(notice: TaskDue, roundId?:string): Task | undefined {
    return this.#transaction(() => {
      const task = this.currentDueTask(notice);
      if (!task) return;
      const beforeStart = structuredClone(task);
      this.#record(task, {id: notice.id + ":start", kind:"start",roundId,...(notice.kind==="follow-up" && {checkedFollowUp:notice.plan})});
      this.#acknowledgeDue(notice.id, timestamp());
      return beforeStart;
    });
  }

  // 收尾与任务共用账本事务。旧轮次的回调不能替当前输入作决定。
  leadInput(taskId:string, roundId:string, inputId:string, waitId?:string) {
    return this.#transaction(()=>{
      const task=this.#requireTask(taskId), s=task.settlement;
      const id="lead-input:"+roundId+":"+inputId;
      if (!s || s.roundId!==roundId || s.state==="cancelled" || isTerminal(task) || this.event(id) ||
          waitId && task.followUp?.eventId!==waitId) return;
      const checkedFollowUp=waitId ? task.followUp?.plan : s.checkedFollowUp;
      if (task.followUp) {
        this.#acknowledgeDue("follow-up:"+task.followUp.eventId,timestamp());
        this.#record(task,{kind:"follow-up",plan:null});
      }
      const value:LeadSettlement={roundId,sessionId:s.sessionId,requirement:task.requirementEventId,
        inputSeq:s.inputSeq+1,attempts:0,state:"open",...(checkedFollowUp && {checkedFollowUp})};
      this.#record(task,{id,kind:"settlement",value});
      return value.inputSeq;
    });
  }

  leadResult(taskId:string, roundId:string, inputSeq:number, resultId:string, output:unknown) {
    const parsed=parseSettlement(output);
    return this.#transaction(()=>{
      const task=this.#requireTask(taskId), s=task.settlement;
      const id="lead-result:"+roundId+":"+resultId;
      if (!s || s.state!=="open" || s.roundId!==roundId || s.inputSeq!==inputSeq ||
          task.requirementEventId!==s.requirement || isTerminal(task) || this.event(id) ||
          task.followUp || s.pending) return false;
      const reject=(rejection:string)=>{
        if (s.rejection!==rejection) this.#record(task,{kind:"settlement",value:{...s,rejection}});
        return false;
      };
      if (!parsed) return reject("Invalid decision or missing follow_up plan. Check kind, required fields and checkAt with timezone.");
      const {plan,decision}=parsed;
      if (plan && !this.canScheduleFollowUp(plan)) return reject("Invalid follow-up or checkAt is not in the future.");
      if (plan?.kind==="time" && !validTimedCondition(plan)) return reject("Missing time trigger or condition.");
      // Lead 选择续等哪一笔求助，账本只按提交的 ID 查证投递事实。
      const receipt=plan?.kind==="person" ? this.receipt(plan.receiptId) : undefined;
      if (plan?.kind === "person" && !receipt)
        return reject("receiptId is not a recorded assistance receipt for this task.");
      if (receipt && (receipt.taskId!==taskId || receipt.purpose!=="assistance"))
        return reject("receiptId is not an assistance receipt for this task.");
      if (receipt?.outcome==="failed") return reject("Assistance delivery failed.");
      const value={...s,decision,resultId,rejection:undefined};
      if (plan?.kind==="person") value.pending=plan;
      if (plan?.kind==="time") {
        value.waitEventId=id+":wait";
        this.#record(task,{kind:"follow-up",id:value.waitEventId,plan});
      }
      this.#record(task,{id,kind:"settlement",value});
      if (receipt && value.pending) this.#confirmLeadWait(task,receipt);
      return true;
    });
  }

  recordSettlementProposal(taskId:string, roundId:string, inputSeq:number, resultId:string, output:unknown) {
    return this.#transaction(()=>{
      const task=this.#requireTask(taskId), s=task.settlement;
      if (!s || s.state!=="open" || s.roundId!==roundId || s.inputSeq!==inputSeq ||
          task.requirementEventId!==s.requirement || isTerminal(task) || task.followUp) return false;
      if (s.proposal?.resultId===resultId) return true;
      if (s.proposal) {
        // A terminal output made before Goal Review is only a proposal. Once
        // the Lead receives the verdict, a new terminal output is the Lead's
        // actual lifecycle decision and may replace the stale proposal.
        const events = this.events(taskId);
        const reviewIndex = task.review?.role === "goal-review" && task.review.eventId
          ? events.findIndex(event => event.id === task.review?.eventId) : -1;
        const previousIndex = events.findLastIndex(event => event.kind === "settlement" &&
          event.value.proposal?.resultId === s.proposal?.resultId);
        if (reviewIndex < 0 || previousIndex < 0 || reviewIndex <= previousIndex) return false;
      }
      this.#record(task,{kind:"settlement",value:{...s,proposal:{resultId,output}}});
      return true;
    });
  }

  #confirmLeadWait(task:Task, receipt:RecordedReceipt) {
    const s=task.settlement, plan=s?.pending;
    if (!s || !plan || s.state!=="open" || s.requirement!==task.requirementEventId ||
        task.followUp || plan.receiptId!==receipt.id || receipt.outcome==="unknown" || isTerminal(task)) return;
    const value={...s,pending:undefined};
    if (receipt.outcome==="sent" && assistanceDeadline(receipt.assistance?.checkAt) &&
        Date.parse(plan.checkAt)>Date.now()) {
      value.waitEventId="lead-result:"+s.roundId+":"+s.resultId+":wait";
      this.#record(task,{kind:"follow-up",id:value.waitEventId,plan},receipt);
    } else value.rejection="Assistance is not confirmed with a valid deadline and future checkAt.";
    this.#record(task,{kind:"settlement",value});
  }

  // 领取与计数同事务。进程重启沿用未返回的尝试，只有收到结果才结束领取。
  checkLead(taskId:string, roundId:string, inputSeq:number, action:"check"|"claim"|"returned"|"cancel"="check") {
    return this.#transaction(()=>{
      const task=this.#requireTask(taskId), s=task.settlement;
      if (!s || s.state!=="open" || s.roundId!==roundId || s.inputSeq!==inputSeq ||
          s.requirement!==task.requirementEventId) return;
      const value={...s};
      if (action==="cancel" || task.closure?.cancelled) value.state="cancelled";
      else if (action==="returned") delete value.claimed;
      else if (s.pending) {
        // 只在发送路径已结束后验收。无投递记录的计划不能永远等一张不存在的回执。
        if (this.receipt(s.pending.receiptId)?.outcome==="unknown") return;
        delete value.pending;
        value.rejection="No delivery receipt for the submitted assistance receiptId.";
      }
      else if (task.followUp && task.followUp.eventId===s.waitEventId && !task.interruption ||
          (s.decision?.kind==="close" || s.decision?.kind==="quiet_close") && task.closure ||
          s.decision?.kind==="complete" && task.delivery &&
            this.receipt(task.delivery.receiptId)?.workEventId===roundId) value.state="passed";
      else if (action==="claim" && !isTerminal(task) && !task.followUp) {
        if (s.claimed) return s;
        if (s.attempts>=2) {
          value.state="exhausted";
          if (!task.interruption) this.#record(task,{kind:"interrupted",
            reason:task.candidateEventId && !task.review && !s.decision ? "unreviewed-result" : "review-decision-missing",
            detail:"Lead settlement still incomplete after two attempts."});
        } else value.claimed=roundId+":"+inputSeq+":"+(++value.attempts);
      } else return s;
      if (value.state!=="open") delete value.claimed;
      this.#record(task,{kind:"settlement",value});
      return value;
    });
  }

  finishGoalReviewedDelivery(taskId:string, roundId:string, receiptId:string) {
    return this.#transaction(()=>{
      const task=this.#requireTask(taskId), s=task.settlement, receipt=this.receipt(receiptId);
      if (s && (s.state!=="open" || s.roundId!==roundId || s.requirement!==task.requirementEventId ||
          s.decision && s.decision.kind!=="complete") || task.followUp ||
          receipt?.outcome!=="sent" ||
          !receipt.final || receipt.workEventId!==roundId || !deliveryFulfillsRequest(task,receipt)) return;
      if (task.phase==="running" && task.candidateEventId===roundId) this.#record(task,{kind:"delivered",receiptId});
      if (task.phase!=="delivered" || task.delivery?.receiptId!==receiptId) return;
      if (s) {
        const value={...s,state:"passed" as const};
        delete value.claimed;
        this.#record(task,{kind:"settlement",value});
      }
      return this.#requireTask(taskId);
    });
  }

  allowsTimer(task:Task,plan:Extract<FollowUp,{kind:"time"}>) {
    if (plan.condition===plan.assignee) return false;
    if (!task.source || task.work?.reviewOwner!=="lead") return true;
    return task.followUp?.plan.kind!=="person" && validTimedCondition(plan);
  }

  canScheduleFollowUp(plan:RecordedFollowUp|undefined, at?:string):boolean {
    return !!plan && validFollowUp(plan) && Date.parse(plan.checkAt)>Date.parse(timestamp(at));
  }

  applyDueTaskDecision(notice: TaskDue, event: Extract<TaskEvent, {kind:"close" | "follow-up"}>, at?: string): boolean {
    return this.#transaction(() => {
      const task = this.currentDueTask(notice);
      if (!task) return false;
      if (event.kind==="follow-up" && event.plan && (!this.canScheduleFollowUp(event.plan,at) ||
          event.plan.kind==="time" && !this.allowsTimer(task,event.plan))) return false;
      this.#record(task, event);
      this.#acknowledgeDue(notice.id, timestamp());
      return true;
    });
  }

  interruptDueReply(notice: Extract<TaskDue, {kind:"follow-up"}>, detail: string): boolean {
    return this.#transaction(() => {
      const task = this.currentDueTask(notice);
      if (!task) return false;
      const current = this.#record(task, {kind:"follow-up",plan:null});
      this.#record(current, {kind:"interrupted",reason:"reply-review-rejected",detail});
      this.#acknowledgeDue(notice.id, timestamp());
      return true;
    });
  }

  recordDueReview(notice: Extract<TaskDue, {kind:"interruption"}>, review: Extract<TaskEvent, {kind:"review" | "lead-verified"}>): Task | undefined {
    return this.#transaction(() => {
      const current = this.currentDueTask(notice);
      if (!current || (current.interruption?.reason !== "unreviewed-result" && current.interruption?.reason !== "review-decision-missing") || current.phase !== "running" || current.candidateEventId !== review.workEventId ||
          !current.work || current.work.eventId !== review.workEventId || current.review || current.followUp) return;
      const judged = this.#record(current, review);
      this.#acknowledgeDue(notice.id, timestamp());
      return judged;
    });
  }

  #pendingScheduleNotice(notice: Extract<DueNotice, { kind: "schedule" }>): boolean {
    const schedule = this.#schedule(notice.scheduleId);
    return !!schedule?.enabled && notice.id === "schedule:" + schedule.revision && schedule.taskId === notice.taskId
      && !this.#db.prepare("SELECT 1 FROM due_acknowledgements WHERE id=?").get(notice.id);
  }

  record(taskId: string, event: TaskEvent): Task {
    return this.#transaction(() => this.#record(this.#requireTask(taskId), event));
  }

  #record(task: Task, event: TaskEvent, assistance?: RecordedReceipt): Task {
    const taskId = task.id;
    const id = event.id ?? randomUUID();
    const old = this.#db.prepare("SELECT task_id FROM task_events WHERE id=?").get(id);
    if (old) {
      if (old.task_id !== taskId) throw new Error("Event belongs to a different task");
      return task;
    }
    const at = timestamp(event.at);
    const operation = { ...event, id, at, taskId } as LedgerEvent;
    const interruption = operation.kind === "follow-up" && operation.plan ? task.interruption : undefined;
    this.#apply(task, operation);
    task.updatedAt = at;
    this.#db.prepare("UPDATE tasks SET body=? WHERE id=?").run(JSON.stringify(task), taskId);
    this.#append(operation);
    if (interruption && (!assistance || interruption.eventId === assistanceBreakpointId(assistance.id) || (assistance.assistanceIntentSeq !== undefined &&
      Number(this.#db.prepare("SELECT seq FROM task_events WHERE id=?").get(interruption.eventId)?.seq) <= assistance.assistanceIntentSeq))) {
      this.#acknowledgeDue("interruption:" + interruption.eventId, at);
    }
    return task;
  }

  event(id: string): LedgerEvent | undefined {
    return bodyOf<LedgerEvent>(this.#db.prepare("SELECT body FROM task_events WHERE id=?").get(id) as BodyRow | undefined);
  }

  finalReceiptsForWork(workEventId: string): RecordedReceipt[] {
    const rows = this.#db.prepare(`
      SELECT body FROM receipts
      WHERE json_extract(body, '$.workEventId')=? AND json_extract(body, '$.final')=1
    `).all(workEventId) as BodyRow[];
    return rows.map(row => bodyOf<RecordedReceipt>(row)!);
  }

  receipt(id: string): RecordedReceipt | undefined {
    return bodyOf<RecordedReceipt>(this.#db.prepare("SELECT body FROM receipts WHERE id=?").get(id) as BodyRow | undefined);
  }

  assistanceReceipts(taskId: string): RecordedReceipt[] {
    const rows = this.#db.prepare(`
      SELECT body FROM receipts
      WHERE json_extract(body, '$.taskId')=? AND json_extract(body, '$.purpose')='assistance'
      ORDER BY json_extract(body, '$.at') DESC, rowid DESC
    `).all(taskId) as BodyRow[];
    return rows.map(row => bodyOf<RecordedReceipt>(row)!);
  }

  recentReceiptsInScope(taskId: string, scope: Pick<SourceRef, "channel" | "conversationId">): RecordedReceipt[] {
    const rows = this.#db.prepare(`
      SELECT body FROM receipts
      WHERE json_extract(body, '$.taskId')=?
        AND coalesce(json_extract(body, '$.assistance.channel'), json_extract(body, '$.source.channel'))=?
        AND coalesce(json_extract(body, '$.assistance.conversationId'), json_extract(body, '$.source.conversationId'))=?
      ORDER BY json_extract(body, '$.at') DESC, rowid DESC LIMIT 4
    `).all(taskId, scope.channel, scope.conversationId) as BodyRow[];
    return rows.map(row => bodyOf<RecordedReceipt>(row)!);
  }

  recordReceipt(receipt: Receipt, channelRecorded?: boolean): RecordedReceipt;
  recordReceipt(receipt: Receipt, channelRecorded: false, replacing: Extract<TaskDue, {kind:"follow-up"}> | undefined): RecordedReceipt | undefined;
  recordReceipt(receipt: Receipt, channelRecorded = false, replacing?: Extract<TaskDue, {kind:"follow-up"}>): RecordedReceipt | undefined {
    return this.#transaction(() => {
      // Commit the old wait and its replacement intent together, before channel I/O.
      if (replacing) {
        const prior = this.currentDueTask(replacing);
        if (!prior || prior.id !== receipt.taskId || prior.followUp?.plan.kind !== "person" ||
            receipt.purpose !== "assistance" || !receipt.assistance || this.receipt(receipt.id)) return;
        this.#record(prior, {kind:"follow-up",plan:null});
        this.#acknowledgeDue(replacing.id, timestamp());
      }
      const task = this.#requireTask(receipt.taskId);
      const current = this.receipt(receipt.id);
      const next: RecordedReceipt = { ...receipt, purpose: receipt.purpose ?? "reply", at: timestamp(receipt.at) };
      // The first Feishu DM learns its chat ID from the provider receipt. Preserve every other intent field.
      if (channelRecorded && current?.outcome === "unknown" && current.assistance && next.assistance &&
          current.assistance.channel === next.assistance.channel && (!current.recipientId || current.recipientId === current.assistance.conversationId) &&
          current.assistance.conversationId.startsWith("ou_") && next.assistance.conversationId.startsWith("oc_") && next.outcome === "sent")
        current.assistance.conversationId = next.assistance.conversationId;
      if (current && (
        current.taskId !== next.taskId || current.purpose !== next.purpose ||
        !sameSource(current.source, next.source) ||
        (current.assistance && next.assistance && !isDeepStrictEqual(current.assistance, next.assistance)) ||
        (current.recipientId !== undefined && next.recipientId !== undefined &&
          current.recipientId !== next.recipientId)
      )) {
        throw new Error("Receipt belongs to a different delivery");
      }
      // Router may send the approved reply before the Lead persists its result.
      // Link that same confirmed message to the final work without sending again.
      const linkNativeFinal = channelRecorded && current?.outcome === "sent" && !current.final &&
        next.outcome === "sent" && current.messageId === next.messageId && next.final &&
        (!next.fileAttached || current.fileAttached === true) &&
        task.phase === "running" && task.review?.finalApproved === true && !!task.work &&
        next.workEventId === task.work.eventId && next.id === next.workEventId + ":delivery";
      if (current?.outcome === "sent" && !linkNativeFinal) return current;
      if (next.outcome === "sent" && !next.messageId?.trim()) {
        throw new Error("A sent receipt requires the channel message ID");
      }
      if (current?.toolCallId) next.toolCallId = current.toolCallId;
      if (current?.recipientId && !next.recipientId) next.recipientId = current.recipientId;
      if (current?.assistance) next.assistance = current.assistance;
      if (current?.assistanceIntentSeq !== undefined) next.assistanceIntentSeq = current.assistanceIntentSeq;
      else if (!current && next.purpose === "assistance" && next.assistance) {
        next.assistanceIntentSeq = Number(
          this.#db.prepare("SELECT max(seq) AS seq FROM task_events WHERE task_id=?").get(next.taskId)?.seq
        );
      }
      if (next.purpose === "reply") {
        if (current?.promisedAt) next.promisedAt = current.promisedAt;
        if (current?.commitments) next.commitments = current.commitments;
        const workEventId = current?.workEventId ?? next.workEventId;
        next.final = current?.final ?? next.final;
        if (current?.fileAttached !== undefined) next.fileAttached = current.fileAttached;
        else if (current && !linkNativeFinal) delete next.fileAttached;
        if (workEventId !== undefined) next.workEventId = workEventId;
      }
      if (channelRecorded && next.purpose === "reply" && next.final && next.workEventId && next.id === next.workEventId + ":delivery" &&
        task.phase === "running" && task.candidateEventId === next.workEventId && task.work?.eventId === next.workEventId && task.review?.accepted === true &&
        task.source && sameSource(task.source, next.source) &&
        task.interruption?.eventId === unavailableDeliveryChannelEventId(next.workEventId)) {
        this.#acknowledgeDue("interruption:" + task.interruption.eventId, next.at);
        task.interruption = undefined;
        task.updatedAt = next.at;
        this.#db.prepare("UPDATE tasks SET body=? WHERE id=?").run(JSON.stringify(task), task.id);
      }
      if (current && isDeepStrictEqual({ ...next, at: current.at }, current)) return current;
      this.#db.prepare(`INSERT INTO receipts (id,body) VALUES (?,?)
        ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(next.id, JSON.stringify(next));
      // A provider receipt may arrive after the original final send returned
      // unknown. Project the already approved result immediately instead of
      // waiting for a later reconciliation pass.
      if (channelRecorded && next.purpose === "reply" && next.final && next.outcome === "sent" &&
          next.workEventId && task.phase === "running" && task.candidateEventId === next.workEventId &&
          task.work?.eventId === next.workEventId &&
          task.settlement?.decision?.kind === "complete" &&
          deliveryFulfillsRequest(task, next)) {
        const delivered = this.#record(task, {kind:"delivered", receiptId:next.id});
        if (delivered.phase === "delivered" && delivered.delivery?.receiptId === next.id && delivered.settlement?.state === "open") {
          const value = {...delivered.settlement, state:"passed" as const};
          delete value.claimed;
          this.#record(task, {kind:"settlement", value});
        }
      }
      if (next.purpose === "reply" && next.commitments && next.outcome === "sent" && next.messageId &&
          (current?.outcome !== "sent" || !current.messageId) && !isTerminal(task)) {
        // Provider confirmations may arrive out of issue order. Keep each
        // public commitment field from the newest confirmed message that set it.
        const commitments = {...next.commitments};
        const superseded = this.#db.prepare(`SELECT 1 FROM receipts
          WHERE rowid > (SELECT rowid FROM receipts WHERE id=?)
            AND json_extract(body, '$.taskId')=?
            AND json_extract(body, '$.purpose')='reply'
            AND json_extract(body, '$.outcome')='sent'
            AND json_extract(body, '$.messageId') IS NOT NULL
            AND json_type(body, ?) IS NOT NULL LIMIT 1`);
        for (const key of ["expectedAt","checkInAt"] as const) {
          if (commitments[key] !== undefined && superseded.get(next.id, task.id, "$.commitments."+key)) delete commitments[key];
        }
        if (Object.keys(commitments).length) this.#record(task, { id: "commitments:" + next.id, at: next.at, kind: "commitments", commitments });
      }
      if (next.purpose === "reply" && next.final && next.outcome === "failed" &&
        task.phase === "running" && task.candidateEventId === next.workEventId && task.work?.eventId === next.workEventId && task.review?.accepted === true &&
        !task.interruption && task.sources.some(source => sameSource(source, next.source))) {
        this.#record(task, { id: unavailableDeliveryChannelEventId(next.workEventId ?? next.id), at: next.at, kind: "interrupted",
          reason: "delivery-failed", detail: "The channel did not deliver the approved result; reuse the verified Work evidence and choose an available route or fallback." });
      }
      if (channelRecorded && next.purpose === "reply" && next.final && next.outcome === "sent" &&
        task.phase === "running" && task.candidateEventId === next.workEventId && task.work?.eventId === next.workEventId && task.review?.accepted === true &&
        task.source && sameSource(task.source, next.source) && !deliveryFulfillsRequest(task, next)) {
        const detail = "The earlier delivery was confirmed. The newer requested format remains open for Router; do not resend the earlier delivery.";
        this.#record(task, { id: "delivery-format-changed:" + next.id, at: next.at, kind: "interrupted", reason: "delivery-failed", detail });
      }
      const addressee = next.recipientId ?? (next.assistance?.conversationWide ? next.assistance.conversationId : undefined);
      if (next.purpose === "assistance" && next.assistance && addressee && !isTerminal(task)) {
        if (task.settlement) {
          // 新 Lead 必须已有本人提交的计划。历史求助和 Router 直接办理的事项仍沿用原约定。
          this.#confirmLeadWait(task,next);
          if (next.outcome!=="failed" || !roundAssistance(next.id,task.settlement.roundId)) return next;
        }
        if (!this.#currentAssistanceIntent(next)) return next;
        if (next.outcome === "sent" && next.messageId && assistanceDeadline(next.assistance.checkAt)) {
          const { nextStep, checkAt } = next.assistance;
          this.#record(task, { id: "assistance:" + next.id, at: next.at, kind: "follow-up",
            plan: { kind: "person", receiptId: next.id, assignee: addressee, nextStep, checkAt } }, next);
        } else if (next.outcome === "failed") {
          this.#record(task, { id: "assistance-failure:" + next.id, at: next.at, kind: "interrupted",
            reason: "assistance-failed", detail: "Assistance was not sent to its recorded destination." +
              (assistanceDeadline(next.assistance.checkAt) ? "" : " No valid assistance deadline is recorded.") });
        }
      }
      return next;
    });
  }

  setModelAvailability(status: ModelAvailability, at?: string): void {
    this.#db.prepare(`INSERT INTO model_availability (singleton,status,at) VALUES (1,?,?)
      ON CONFLICT(singleton) DO UPDATE SET status=excluded.status, at=excluded.at`)
      .run(status, timestamp(at));
  }

  modelAvailability(): ModelAvailability {
    const current = this.#db.prepare("SELECT status FROM model_availability WHERE singleton=1").get();
    return (current?.status ?? "available") as ModelAvailability;
  }

  latestWatchSession(): string | undefined {
    const row = this.#db.prepare("SELECT json_extract(body, '$.sessionId') sessionId FROM watch_runs WHERE json_extract(body, '$.sessionId') IS NOT NULL ORDER BY started_at DESC LIMIT 1").get() as {sessionId?: string} | undefined;
    return row?.sessionId;
  }

  recordWatchRun(run: { id: string; startedAt: string; sessionId?: string; finishedAt?: string; status: string; conclusion?: string; scope?: readonly string[]; findings?: readonly unknown[]; actions?: readonly unknown[]; verification?: readonly unknown[]; error?: string }): void {
    this.#db.prepare("INSERT INTO watch_runs (id, started_at, body) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body")
      .run(run.id, timestamp(run.startedAt), JSON.stringify(run));
  }

  watchRuns(limit = 20): Array<Record<string, unknown>> {
    return (this.#db.prepare("SELECT body FROM watch_runs ORDER BY started_at DESC LIMIT ?").all(limit) as BodyRow[])
      .map(row => bodyOf<Record<string, unknown>>(row)!);
  }

  saveSchedule(input: ScheduleSpec, at?: string): Schedule {
    return this.#transaction(() => {
      const current = this.#schedule(input.id);
      const taskId = input.taskId === undefined ? current?.taskId : input.taskId ?? undefined;
      if (taskId) this.#requireTask(taskId);
      const recurrence = input.recurrence === undefined ? current?.recurrence : input.recurrence ?? undefined;
      const checkAt = timestamp(input.checkAt);
      if (recurrence) nextScheduleTime(recurrence, checkAt, checkAt, input.id);
      const spec = { id: input.id, instruction: input.instruction, checkAt,
        ...(taskId === undefined ? {} : { taskId }), ...(recurrence ? { recurrence } : {}), enabled: input.enabled ?? current?.enabled ?? true };
      if (current && isDeepStrictEqual(
        spec,
        { id: current.id, instruction: current.instruction, checkAt: current.checkAt,
          ...(current.taskId === undefined ? {} : { taskId: current.taskId }),
          ...(current.recurrence ? { recurrence: current.recurrence } : {}), enabled: current.enabled }
      )) return this.#withScheduleAcknowledgement(current);
      const schedule: Schedule = { ...spec, revision: randomUUID(), updatedAt: timestamp(at),
        ...(current?.lastTriggeredAt ? { lastTriggeredAt: current.lastTriggeredAt } : {}) };
      this.#db.prepare(`INSERT INTO schedules (id,body) VALUES (?,?)
        ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(input.id, JSON.stringify(schedule));
      return schedule;
    });
  }

  schedules(): Schedule[] {
    const rows = this.#db.prepare("SELECT body FROM schedules ORDER BY rowid").all() as BodyRow[];
    return rows.map(row => this.#withScheduleAcknowledgement(bodyOf<Schedule>(row)!));
  }

  scheduleOccurrences(scheduleId: string, limit = 50): ScheduleOccurrence[] {
    const rows = this.#db.prepare("SELECT body FROM schedule_occurrences WHERE schedule_id=? ORDER BY due_at DESC LIMIT ?")
      .all(scheduleId, Math.min(Math.max(limit, 1), 200)) as BodyRow[];
    return rows.map(row => bodyOf<ScheduleOccurrence>(row)!).map(item => {
      const task = item.taskId ? this.task(item.taskId) : undefined;
      if (!task) return item;
      const taskTitle = task.title || undefined;
      const status = task.phase === "delivered" || task.phase === "closed" ? "completed"
        : task.interruption ? "failed" : task.phase === "running" ? "running" : item.status;
      return status === item.status && taskTitle === item.taskTitle ? item : { ...item, status, ...(taskTitle ? { taskTitle } : {}) };
    });
  }

  recordScheduleOccurrence(notice: Extract<DueNotice, { kind: "schedule" }>, taskId?: string,
    status: ScheduleOccurrence["status"] = "triggered", detail?: string): void {
    this.#transaction(() => this.#recordScheduleOccurrence(notice, taskId, status, detail));
  }

  #recordScheduleOccurrence(notice: Extract<DueNotice, { kind: "schedule" }>, taskId: string | undefined,
    status: ScheduleOccurrence["status"], detail?: string): void {
    const id = "schedule-occurrence:" + notice.scheduleId + ":" + notice.dueAt;
    const triggeredAt = timestamp();
    const current = this.#db.prepare("SELECT body FROM schedule_occurrences WHERE id=?").get(id) as BodyRow | undefined;
    const occurrence: ScheduleOccurrence = { ...(current ? bodyOf<ScheduleOccurrence>(current)! : {
      id, scheduleId: notice.scheduleId, dueAt: timestamp(notice.dueAt), triggeredAt
    }), ...(taskId ? { taskId } : {}), status, ...(detail ? { detail } : {}) };
    this.#db.prepare("INSERT INTO schedule_occurrences (id,schedule_id,due_at,triggered_at,body) VALUES (?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body")
      .run(id, notice.scheduleId, occurrence.dueAt, occurrence.triggeredAt, JSON.stringify(occurrence));
  }

  nextEstimateDue(at?: string, busy?: (taskId: string) => boolean): EstimateDue | undefined {
    if (this.modelAvailability() !== "available") return;
    const rows = this.#db.prepare(`
      WITH promises AS (
        SELECT t.id taskId, p.value expectedAt, p.key kind, r.id promiseReceiptId,
               'estimate:' || t.id || ':' || p.value id
        FROM tasks t, json_each(json_object('expectedAt',json_extract(t.body,'$.expectedAt'),'checkInAt',json_extract(t.body,'$.checkInAt'))) p
        JOIN receipts r ON json_extract(r.body, '$.taskId')=t.id
        WHERE json_extract(t.body, '$.phase') NOT IN ('closed','delivered')
          AND (json_extract(t.body, '$.sessions.lead') IS NOT NULL OR json_extract(t.body, '$.sessions.work') IS NOT NULL)
          AND p.value <= ?
          AND (json_extract(r.body, '$.commitments.' || p.key)=p.value OR
               (json_extract(r.body,'$.commitments') IS NULL AND json_extract(r.body,'$.promisedAt')=p.value))
          AND json_extract(r.body, '$.outcome')='sent'
          AND json_extract(r.body, '$.messageId') IS NOT NULL
        ORDER BY expectedAt, r.rowid DESC
      )
      SELECT p.* FROM promises p
      WHERE NOT EXISTS (SELECT 1 FROM due_acknowledgements a WHERE a.id=p.id)
    `).all(timestamp(at)) as EstimateDue[];
    return rows.find(entry => !busy?.(entry.taskId) && !!this.currentEstimate(entry));
  }

  currentEstimate(notice: EstimateDue): {task: Task; promise: RecordedReceipt} | undefined {
    if (this.#db.prepare("SELECT 1 FROM due_acknowledgements WHERE id=?").get(notice.id)) return;
    const task = this.task(notice.taskId), promise = this.receipt(notice.promiseReceiptId);
    if (!task || isTerminal(task) ||
        (notice.kind ? task[notice.kind] : task.expectedAt ?? task.checkInAt) !== notice.expectedAt || promise?.taskId !== task.id ||
        (notice.kind && promise.commitments ? promise.commitments[notice.kind] : promise.promisedAt) !== notice.expectedAt ||
        promise.outcome !== "sent" || !promise.messageId) return;
    // A reopened task must not inherit a previous closed task's promise.
    const last = this.#db.prepare(`SELECT json_extract(body, '$.kind') kind FROM task_events
      WHERE task_id=? AND json_extract(body, '$.kind') IN ('estimate','commitments','resume')
      ORDER BY seq DESC LIMIT 1`).get(task.id);
    if (last?.kind === "resume") return;
    return {task, promise};
  }

  estimateReplyReceipts(notice: EstimateDue): RecordedReceipt[] {
    const base=notice.id+":reply",prefix=base+":call:";
    const rows=this.#db.prepare(`SELECT body FROM receipts WHERE (id=? OR substr(id,1,length(?))=?)
      AND json_extract(body,'$.taskId')=? AND json_extract(body,'$.purpose')='reply' ORDER BY rowid`).all(base,prefix,prefix,notice.taskId) as BodyRow[];
    return rows.map(row=>bodyOf<RecordedReceipt>(row)!);
  }

  finishEstimate(notice: EstimateDue): boolean {
    return this.#transaction(() => {
      const current = this.currentEstimate(notice);
      if (!current) return false;
      const reply=this.estimateReplyReceipts(notice).find(r=>r.outcome==="sent" && r.messageId && sameSource(r.source,current.promise.source));
      if(!reply) return false;
      if (reply.promisedAt && reply.promisedAt > notice.expectedAt)
        this.#record(current.task, {kind:"estimate", expectedAt:reply.promisedAt});
      this.#acknowledgeDue(notice.id, timestamp());
      return true;
    });
  }
  nextDue(at?: string, hasActiveWork?: (taskId: string) => boolean, alreadyTried?: ReadonlySet<string>,
    eligible?: (notice: DueNotice) => boolean): DueNotice | undefined {
    if (this.modelAvailability() !== "available") return undefined;
    const now = timestamp(at);
    const unresolved: DueNotice[] = [];
    const add = (notice: DueNotice) => { if (notice.dueAt <= now) unresolved.push(notice); };
    const acknowledgement = this.#db.prepare("SELECT 1 FROM due_acknowledgements WHERE id=?");
    const observedPrerequisite = this.#db.prepare(`
      SELECT 1 FROM task_events AS plan
      JOIN due_acknowledgements AS notice ON notice.id = 'follow-up:' || plan.id || ':' || ?
      WHERE plan.task_id = ? AND json_extract(plan.body, '$.plan.kind') = 'prerequisite'
        AND json_extract(plan.body, '$.plan.taskId') = ?
      LIMIT 1
    `);
    const tasks = this.#db.prepare(`
      SELECT body FROM tasks
      WHERE json_extract(body, '$.phase') NOT IN ('closed', 'delivered')
        AND (json_type(body, '$.interruption') IS NOT NULL OR json_type(body, '$.followUp') IS NOT NULL)
      ORDER BY rowid
    `).all() as BodyRow[];
    for (const row of tasks) {
      const task = bodyOf<Task>(row)!;
      if (task.interruption) {
        const { eventId, at: dueAt, reason } = task.interruption;
        const restoringDelivery = task.work && eventId === unavailableDeliveryChannelEventId(task.work.eventId) && hasActiveWork?.(task.id);
        if (!restoringDelivery) add({ id: this.#interruptionDueId(task)!, kind: "interruption", taskId: task.id, dueAt, reason });
      }
      if (task.followUp) {
        const { eventId, plan } = task.followUp;
        const predecessor = plan.kind === "prerequisite" ? this.task(plan.taskId) : undefined;
        const disposition = predecessor?.phase === "delivered" ? predecessor.delivery : predecessor?.closure;
        const timerId = "follow-up:" + eventId;
        if (predecessor && disposition && disposition.at <= now) {
          const id = timerId + ":" + disposition.eventId;
          if (acknowledgement.get(id)) continue;
          if (!observedPrerequisite.get(disposition.eventId, task.id, predecessor.id)) {
            const dueAt = plan.checkAt < disposition.at && !acknowledgement.get(timerId)
              ? plan.checkAt : disposition.at;
            const { id: predecessorId, phase, closure, delivery } = predecessor;
            add({ id, kind: "follow-up", taskId: task.id, plan, dueAt, trigger: "prerequisite",
              prerequisite: { id: predecessorId, phase, closure, delivery } });
            continue;
          }
        }
        add({ id: timerId, kind: "follow-up", taskId: task.id, plan, dueAt: plan.checkAt, trigger: "time" });
      }
    }
    const schedules = this.#db.prepare("SELECT body FROM schedules ORDER BY rowid").all() as BodyRow[];
    for (const row of schedules) {
      const schedule = bodyOf<Schedule>(row)!;
      if (!schedule.enabled || schedule.taskId && hasActiveWork?.(schedule.taskId)) continue;
      add({ id: "schedule:" + schedule.revision, kind: "schedule", dueAt: schedule.checkAt,
        scheduleId: schedule.id, taskId: schedule.taskId, instruction: schedule.instruction });
    }
    const suspension = this.#db.prepare("SELECT 1 FROM due_suspensions WHERE id=?");
    return unresolved.sort((a, b) => a.dueAt.localeCompare(b.dueAt))
      .find(notice => !alreadyTried?.has(notice.id) && !acknowledgement.get(notice.id) && !suspension.get(notice.id) &&
        (!eligible || eligible(notice)));
  }

  suspendDue(notice: Pick<DueNotice, "id"> | DueNotice, reason: "refused" | "invalid-request" | "no-progress"): void {
    this.#transaction(() => {
      const at = timestamp();
      this.#db.prepare("INSERT OR IGNORE INTO due_suspensions (id,reason,at) VALUES (?,?,?)").run(notice.id, reason, at);
      if ("kind" in notice && notice.kind === "schedule") this.#advanceSchedule(notice, at);
    });
  }

  resumeSuspendedDue(id: string): boolean {
    return this.#transaction(() => this.#db.prepare("DELETE FROM due_suspensions WHERE id=?").run(id).changes > 0);
  }

  acknowledgeDue(notice: DueNotice | EstimateDue, at?: string): void {
    const time = timestamp(at);
    if (notice.kind === "schedule") this.#transaction(() => this.#acceptSchedule(notice, time));
    else this.#acknowledgeDue(notice.id, time);
  }

  #acceptSchedule(notice: Extract<DueNotice, { kind: "schedule" }>, at: string): void {
    if (!this.#pendingScheduleNotice(notice)) return;
    this.#advanceSchedule(notice, at, true);
    this.#acknowledgeDue(notice.id, at);
  }

  #advanceSchedule(notice: Extract<DueNotice, { kind: "schedule" }>, at: string, accepted = false): void {
    const schedule = this.#schedule(notice.scheduleId);
    if (!schedule?.recurrence || !this.#pendingScheduleNotice(notice)) return;
    // If recovery was late, the pending occurrence runs once; resume the
    // cadence after now rather than replaying all missed occurrences.
    const after = schedule.checkAt > at ? schedule.checkAt : at;
    const next: Schedule = { ...schedule, checkAt: nextScheduleTime(schedule.recurrence, after, schedule.checkAt, schedule.id),
      revision: randomUUID(), ...(accepted ? { lastTriggeredAt: at } : {}) };
    this.#db.prepare("UPDATE schedules SET body=? WHERE id=?").run(JSON.stringify(next), schedule.id);
  }

  #acknowledgeDue(id: string, at: string): void {
    this.#db.prepare("INSERT OR IGNORE INTO due_acknowledgements (id,at) VALUES (?,?)").run(id, at);
  }

  #apply(task: Task, event: LedgerEvent): void {
    const { at } = event;
    switch (event.kind) {
      case "settlement":
        task.settlement=event.value;
        if (event.value.decision?.kind === "complete" && task.phase === "running" && task.work &&
            task.candidateEventId === task.work.eventId) {
          const receipt = this.finalReceiptsForWork(task.work.eventId)
            .find(item => item.outcome === "sent" && deliveryFulfillsRequest(task, item));
          if (receipt) {
            delete task.candidateEventId;
            task.phase = "delivered";
            task.delivery = {eventId:event.id, receiptId:receipt.id, at};
            task.followUp = undefined;
            task.interruption = undefined;
            task.settlement = {...event.value, state:"passed" as const};
            delete task.settlement.claimed;
          }
        }
        return;
      case "created":
        return;
      case "add-source":
        if (event.requirement || event.resultDelivery || event.responsiblePerson || event.responsibilityOwners?.length) task.requirementEventId = event.id;
        if (!task.sources.some(source => sameSource(source, event.source))) {
          task.sources.push(event.source);
          task.source ??= event.source;
        }
        if (event.requirement && !task.requirementSources?.some(source => sameSource(source, event.source))) {
          (task.requirementSources ??= []).push(event.source);
        }
        if (event.resultDelivery) task.resultDelivery = event.resultDelivery;
        if (event.responsiblePerson) task.responsiblePerson = event.responsiblePerson;
        if (event.responsibilityOwners?.length) {
          const key = (scope: string) => scope.normalize("NFKC").trim().toLowerCase();
          const owners = new Map((task.responsibilityOwners ?? []).map(owner => [key(owner.scope), owner]));
          for (const owner of event.responsibilityOwners) owners.set(key(owner.scope), owner);
          task.responsibilityOwners = [...owners.values()];
        }
        if (event.requirement && event.updatedTitle) task.title = event.updatedTitle;
        return;
      case "link-session":
        task.sessions[event.role] = event.sessionId;
        if ((event.role==="lead" || event.role==="work") && task.settlement?.state==="open") task.settlement.sessionId??=event.sessionId;
        return;
      case "estimate":
        if (event.progressOnly) task.checkInAt = timestamp(event.expectedAt);
        else task.expectedAt = timestamp(event.expectedAt);
        return;
      case "commitments":
        for (const key of ["expectedAt","checkInAt"] as const) {
          if (event.commitments[key] === null) delete task[key];
          else if (event.commitments[key] !== undefined) task[key] = timestamp(event.commitments[key]!);
        }
        return;
      case "operation-goal":
        task.operationGoal = event.goal;
        return;
      case "start":
        task.settlement=event.roundId ? {roundId:event.roundId,requirement:task.requirementEventId,
          inputSeq:0,attempts:0,state:"open",...(event.checkedFollowUp && {checkedFollowUp:event.checkedFollowUp})} : undefined;
        if (event.scheduleId) task.scheduleId = event.scheduleId;
        delete task.candidateEventId;
        if (isTerminal(task)) throw new Error("Resume the closed task before starting");
        task.phase = "running";
        task.interruption = undefined;
        task.followUp = undefined;
        return;
      case "work-complete": {
        if (isTerminal(task)) throw new Error("Resume the closed task before recording work");
        // Lead owns the result; the old Work slot is only a compatibility alias.
        if (event.reviewOwner === "lead") {
          task.sessions.lead = event.sessionId;
          task.sessions.work = event.sessionId;
        } else this.#sameSession(task, "work", event.sessionId);
        task.phase = "running";
        task.candidateEventId = event.id;
        delete task.goalReview;
        task.reviewDisposition = undefined;
        const operation = operationCheckpoint(event.operation, event.toolReceipts ?? []);
        task.work = { eventId: event.id, sessionId: event.sessionId, result: event.result, instruction: event.instruction,
          ...(event.artifact && { artifact: event.artifact }), ...(event.leadVerification && { leadVerification: event.leadVerification }),
          ...(event.reviewEvidence && { reviewEvidence: event.reviewEvidence }),
          ...(event.memoryEvidence && { memoryEvidence: event.memoryEvidence }),
          ...(event.toolReceipts && { toolReceipts: event.toolReceipts }),
          ...(operation && { operation }),
          ...(event.permissionDenials?.length && { permissionDenials: event.permissionDenials }),
          ...(event.progressRequest && { progressRequest: event.progressRequest }),
          ...(event.resultRequest && { resultRequest: event.resultRequest }),
          ...(event.responseRequest && { responseRequest: event.responseRequest }),
          ...(event.deliveryTarget && { deliveryTarget: event.deliveryTarget }),
          ...(event.operationInputSequence !== undefined && { operationInputSequence: event.operationInputSequence }),
          ...(event.verificationReceiptId && { verificationReceiptId: event.verificationReceiptId }),
          ...(event.replySelection && { replySelection: event.replySelection }),
          ...(event.reviewOwner && { reviewOwner:event.reviewOwner }),
          ...(event.transcriptEntryId && { transcriptEntryId: event.transcriptEntryId }), at };
        task.review = undefined;
        const interruptionReceipt=task.interruption?.eventId.replace(/^assistance-(?:failure|audit):/, "");
        if (!interruptionReceipt || !roundAssistance(interruptionReceipt,event.id))
          task.interruption = undefined;
        return;
      }
      case "restore-review-candidate": {
        if (task.phase!=="running" || task.interruption?.reason!=="unreviewed-result" || task.review ||
            task.candidateEventId!==event.workEventId || task.work?.eventId!==event.workEventId ||
            task.work.result.trim() || !event.result.trim()) throw new Error("No matching empty review candidate");
        task.work.result=event.result;
        if(!task.work.reviewEvidence && event.reviewEvidence) task.work.reviewEvidence=event.reviewEvidence;
        delete task.work.transcriptEntryId;
        return;
      }
      case "lead-verified":
        if (task.phase !== "running" || task.candidateEventId !== event.workEventId || task.operationGoal || !task.work?.leadVerification || task.work.eventId !== event.workEventId)
          throw new Error("Lead verification has no matching work result");
        this.#sameSession(task, "work", event.sessionId);
        task.reviewDisposition = undefined;
        task.review = { eventId: event.id, workEventId: event.workEventId, requirements: event.requirements, requirementEventId: task.requirementEventId, sessionId: event.sessionId, accepted: true, finalApproved: true,
          verifiedBy: "lead", reason: task.work.leadVerification, artifact: task.work.artifact, at };
        if (task.interruption?.reason === "unreviewed-result") task.interruption = undefined;
        return;
      case "review": {
        if (task.phase !== "running" || !task.work || task.candidateEventId !== task.work.eventId ||
          (event.workEventId && event.workEventId !== task.work.eventId)) {
          throw new Error("Review has no matching work result");
        }
        this.#sameSession(task, event.role ?? "review", event.sessionId);
        if (event.role === "goal-review" && event.completionOnly) {
          task.goalReview = { eventId:event.id, workEventId:task.work.eventId, requirementEventId:task.requirementEventId,
            requirements:event.requirements, sessionId:event.sessionId, accepted:event.accepted, reason:event.reason,
            ...(event.accepted && event.finalApproved !== undefined && {finalApproved:event.finalApproved}), at };
          if (task.interruption?.reason === "unreviewed-result" || task.interruption?.reason === "review-decision-missing") task.interruption = undefined;
          return;
        }
        task.reviewDisposition = undefined;
        if (task.operationGoal && !task.work.operation && event.accepted && event.finalApproved && event.verification?.stage === "verified")
          task.work.operation = operationCheckpoint(event.verification, task.work.toolReceipts ?? []);
        const finalApproved = event.finalApproved;
        task.review = { eventId: event.id, workEventId: task.work.eventId, requirements: event.requirements, requirementEventId: task.requirementEventId, sessionId: event.sessionId, ...(event.role && {role:event.role}), accepted: event.accepted, reason: event.reason,
          ...(event.accepted && event.artifact && { artifact: event.artifact }),
          ...((event.role === "goal-review" || event.accepted) && finalApproved !== undefined && { finalApproved }),
          ...(event.accepted && event.authorizationHandoffApproved !== undefined && { authorizationHandoffApproved: event.authorizationHandoffApproved }),
          ...(event.accepted && finalApproved && event.requesterReply && { requesterReply: event.requesterReply }), at };
        if (task.interruption?.reason === "unreviewed-result" || task.interruption?.reason === "review-decision-missing") task.interruption = undefined;
        return;
      }
      case "review-disposition": {
        const { workEventId, reviewId, requirements, decision } = event;
        if (task.phase !== "running" || task.candidateEventId !== workEventId || task.work?.eventId !== workEventId || !task.review?.accepted ||
            reviewId !== (task.review.eventId ?? workEventId + ":legacy-review:" + task.review.at) ||
            task.review.requirementEventId !== task.requirementEventId || task.review.requirements && task.review.requirements !== requirements)
          throw new Error("Disposition does not match the current reviewed result");
        task.reviewDisposition = { workEventId, reviewId, requirements, decision, ...(event.nativeReviewedText && {nativeReviewedText:event.nativeReviewedText}) };
        return;
      }
      case "interrupted":
        if (isTerminal(task)) throw new Error("Cannot interrupt a closed task");
        if (event.sessionId) {
          if (task.sessions.lead === event.sessionId) task.sessions.work = event.sessionId;
          else this.#sameSession(task, "work", event.sessionId);
        }
        task.interruption = { eventId: event.id, sessionId: event.sessionId, reason: event.reason,
          detail: event.detail, ...(event.unsentAssignment && {unsentAssignment:event.unsentAssignment}), at };
        return;
      case "resume":
        delete task.settlement;
        delete task.expectedAt;
        delete task.checkInAt;
        delete task.candidateEventId;
        task.phase = "queued";
        task.interruption = undefined;
        task.followUp = undefined;
        task.delivery = undefined;
        task.closure = undefined;
        task.review = undefined;
        delete task.goalReview;
        task.reviewDisposition = undefined;
        return;
      case "delivered": {
        const receipt = this.#sentReceipt(task, event.receiptId, "reply");
        // Compatibility: a legacy inbox recovery could reopen a delivered task
        // without starting any new work. Restore only its exact recorded receipt.
        const legacyRecovery = task.phase === "queued" && this.events(task.id).at(-1)?.id === "inbox-recovery:" + task.id &&
          this.events(task.id).some(prior=>prior.kind === "delivered" && prior.receiptId === event.receiptId || prior.kind === "settlement" && prior.value.roundId === receipt.workEventId && prior.value.decision?.kind === "complete");
        if (!task.work || !legacyRecovery && (task.phase !== "running" || task.candidateEventId !== task.work.eventId)) {
          throw new Error("There is no work result ready for delivery");
        }
        if (!receipt.final || !receipt.workEventId) throw new Error("No confirmed delivery for this work result");
        if (!deliveryFulfillsRequest(task, receipt)) throw new Error("Receipt does not match the requested delivery mode");
        // The native sender can receive a channel receipt before the Lead records work.
        // Its explicit workEventId, not the later persistence timestamp, identifies the round.
        if (receipt.workEventId !== task.work.eventId) {
          throw new Error("Receipt belongs to an earlier work result");
        }
        if (legacyRecovery) {
          const prior = this.events(task.id).findLast(item=>item.kind === "settlement" && item.value.roundId === receipt.workEventId && item.value.decision?.kind === "complete");
          if (prior?.kind === "settlement") task.settlement={...prior.value,state:"passed",claimed:undefined,rejection:undefined};
        }
        delete task.candidateEventId;
        task.phase = "delivered";
        task.delivery = { eventId: event.id, receiptId: receipt.id, at };
        task.followUp = undefined;
        task.interruption = undefined;
        return;
      }
      case "close":
      case "cancel":
        if (task.settlement && (task.settlement.state === "open" || event.kind === "close" && task.settlement.decision?.kind === "close")) {
          task.settlement = { ...task.settlement, state: "passed" };
          delete task.settlement.claimed;
        }
        delete task.candidateEventId;
        task.phase = "closed";
        task.closure = { eventId: event.id, reason: event.reason, cancelled: event.kind === "cancel", at,
          ...(event.kind === "close" && event.reportReceiptId && { reportReceiptId: event.reportReceiptId }),
          ...(event.kind === "close" && event.waiting && { waiting: event.waiting }) };
        task.followUp = undefined;
        task.interruption = undefined;
        return;
      case "round-close":
        if (!task.settlement || task.settlement.roundId !== event.roundId || isTerminal(task))
          throw new Error("Round close has no matching open settlement");
        delete task.settlement;
        delete task.candidateEventId;
        task.followUp = undefined;
        task.interruption = undefined;
        // The current round is finished, but the parent task remains active.
        task.phase = "running";
        return;
      case "follow-up": {
        if (!event.plan) {
          task.followUp = undefined;
          return;
        }
        if (isTerminal(task)) throw new Error("Cannot follow up a closed task");
        const plan = followUpDetails(event.plan);
        if (plan.kind==="time" && !this.allowsTimer(task,plan))
          throw new Error("A Lead timer requires an independent timed event");
        if (plan.kind === "person") {
          const receipt = this.#sentReceipt(task, plan.receiptId, "assistance");
          if (!assistanceDeadline(receipt.assistance?.checkAt)) throw new Error("Assistance requires a recorded deadline");
          // 首次等待沿用发送期限。原 Lead 根据后续回复决定的复核时间独立保留。
          if (task.interruption?.reason === "assistance-failed" || task.interruption?.eventId === assistanceBreakpointId(plan.receiptId)) task.interruption = undefined;
        }
        if (plan.kind === "prerequisite") {
          if (plan.taskId === task.id) throw new Error("A task cannot depend on itself");
          this.#requireTask(plan.taskId);
        }
        if (!isDeepStrictEqual(plan, task.followUp?.plan)) task.followUp = { eventId: event.id, plan };
        if (task.interruption?.reason === "review-decision-missing" || task.interruption?.reason === "unreviewed-result" || task.interruption?.reason === "review-requirements-changed")
          task.interruption = undefined;
        return;
      }
    }
  }

  #sameSession(task: Task, role: "lead" | "work" | "review" | "goal-review", sessionId: string): void {
    if (task.sessions[role] && task.sessions[role] !== sessionId) {
      throw new Error(role + " result belongs to a different session");
    }
    task.sessions[role] = sessionId;
  }

  #sentReceipt(task: Task, id: string, purpose: "reply" | "assistance"): RecordedReceipt {
    const receipt = this.receipt(id);
    // A final result belongs to the exact destination selected by Lead, even
    // when the original request came from another conversation.
    const destinations = purpose === "reply" && task.work?.resultRequest ? [task.work.resultRequest.source] : task.sources;
    if (!receipt || receipt.taskId !== task.id || receipt.purpose !== purpose || receipt.outcome !== "sent" ||
      !destinations.some(source => sameSource(source, receipt.source)) &&
      !(purpose === "reply" && receipt.final && receipt.workEventId === task.work?.eventId && deliveryFulfillsRequest(task, receipt))) {
      throw new Error("No confirmed " + purpose + " receipt for this task and source");
    }
    return receipt;
  }

  #requireTask(id: string): Task {
    const task = this.task(id);
    if (!task) throw new Error("Task not found: " + id);
    return task;
  }

  #schedule(id: string): Schedule | undefined {
    return bodyOf<Schedule>(this.#db.prepare("SELECT body FROM schedules WHERE id=?").get(id) as BodyRow | undefined);
  }

  #withScheduleAcknowledgement(schedule: Schedule): Schedule {
    const acknowledgement = this.#db.prepare("SELECT at FROM due_acknowledgements WHERE id=?")
      .get("schedule:" + schedule.revision);
    return acknowledgement ? { ...schedule, acknowledgedAt: acknowledgement.at as string } : schedule;
  }

  #append(event: LedgerEvent): void {
    this.#db.prepare("INSERT INTO task_events (id,task_id,body) VALUES (?,?,?)")
      .run(event.id, event.taskId, JSON.stringify(event));
  }

  #transaction<T>(run: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }
}


