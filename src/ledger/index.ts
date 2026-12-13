import { deliveryFulfillsRequest } from "./types.ts";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type {
  DueNotice, FollowUp, LedgerEvent, ModelAvailability, Receipt, RecordedReceipt,
  Schedule, ScheduleSpec, SourceRef, Task, TaskEvent
} from "./types.ts";

export type * from "./types.ts";
export const unavailableDeliveryChannelEventId = (workEventId: string) => workEventId + ":delivery-channel-unavailable";

type BodyRow = { body: string };
const bodyOf = <T>(row: BodyRow | undefined): T | undefined =>
  row ? JSON.parse(row.body) as T : undefined;
const timestamp = (at?: string) => at === undefined ? new Date().toISOString() : new Date(at).toISOString();
const sameSource = (a: SourceRef, b: SourceRef) =>
  a.channel === b.channel && a.conversationId === b.conversationId && a.messageId === b.messageId;
const isTerminal = (task: Task) => task.phase === "delivered" || task.phase === "closed";

function followUpDetails(plan: FollowUp): FollowUp {
  if (!plan.nextStep.trim() || !plan.assignee.trim()) {
    throw new Error("Follow-up requires a next step and an assignee");
  }
  return { ...plan, checkAt: timestamp(plan.checkAt) };
}

export class TaskLedger {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 1000;
      CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, body TEXT NOT NULL);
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
      CREATE TABLE IF NOT EXISTS due_acknowledgements (id TEXT PRIMARY KEY, at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS model_availability (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        status TEXT NOT NULL,
        at TEXT NOT NULL
      );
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

  tasksInScope(source: Pick<SourceRef, "channel" | "conversationId">): Task[] {
    const rows = this.#db.prepare(`
      SELECT t.body FROM tasks t WHERE EXISTS (
        SELECT 1 FROM json_each(t.body, '$.sources') s
        WHERE json_extract(s.value, '$.channel')=? AND json_extract(s.value, '$.conversationId')=?
      ) ORDER BY t.rowid
    `).all(source.channel, source.conversationId) as BodyRow[];
    return rows.map(row => bodyOf<Task>(row)!);
  }

  pendingDeliveries(): RecordedReceipt[] {
    const rows = this.#db.prepare(`
      SELECT r.body FROM receipts r
      JOIN tasks t ON t.id=json_extract(r.body, '$.taskId')
      WHERE json_extract(r.body, '$.purpose')='reply' AND json_extract(r.body, '$.final')=1 AND (
        json_extract(r.body, '$.outcome')='unknown' OR (
          json_extract(r.body, '$.outcome')='sent'
          AND json_extract(t.body, '$.phase')='completed'
          AND json_extract(t.body, '$.work.eventId')=json_extract(r.body, '$.workEventId')
          AND (json_extract(t.body, '$.resultDelivery.kind') IS NULL OR
            (json_extract(t.body, '$.resultDelivery.kind')='artifact')=json_extract(r.body, '$.fileAttached'))
          AND json_extract(t.body, '$.review.accepted')=1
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
    input: Pick<Task, "id" | "title" | "closure">): Task | undefined {
    return this.#transaction(() => {
      if (!this.#pendingScheduleNotice(notice) || notice.taskId && notice.taskId !== input.id) return;
      const current = this.task(input.id) ?? this.#createTask(input);
      if (current.phase === "closed" && current.closure?.eventId !== input.closure?.eventId) return;
      const beforeStart = structuredClone(current);
      if (current.phase === "delivered" || current.phase === "closed") this.#record(current, { kind: "resume" });
      this.#record(current, { kind: "start" });
      this.#acknowledgeDue(notice.id, timestamp());
      return beforeStart;
    });
  }

  applyScheduledTaskDecision(notice: Extract<DueNotice, { kind: "schedule" }>,
    event: Extract<TaskEvent, { kind: "close" | "follow-up" }>): void {
    this.#transaction(() => {
      if (!notice.taskId || !this.#pendingScheduleNotice(notice)) return;
      this.#record(this.#requireTask(notice.taskId), event);
      this.#acknowledgeDue(notice.id, timestamp());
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
    if (interruption && (!assistance || (assistance.assistanceIntentSeq !== undefined &&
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

  recordReceipt(receipt: Receipt, channelRecorded = false): RecordedReceipt {
    return this.#transaction(() => {
      const task = this.#requireTask(receipt.taskId);
      const current = this.receipt(receipt.id);
      const next: RecordedReceipt = { ...receipt, purpose: receipt.purpose ?? "reply", at: timestamp(receipt.at) };
      if (current && (
        current.taskId !== next.taskId || current.purpose !== next.purpose ||
        !sameSource(current.source, next.source) ||
        (current.assistance && next.assistance && !isDeepStrictEqual(current.assistance, next.assistance)) ||
        (current.recipientId !== undefined && next.recipientId !== undefined &&
          current.recipientId !== next.recipientId)
      )) {
        throw new Error("Receipt belongs to a different delivery");
      }
      if (current?.outcome === "sent") return current;
      if (next.outcome === "sent" && !next.messageId?.trim()) {
        throw new Error("A sent receipt requires the channel message ID");
      }
      if (current?.recipientId && !next.recipientId) next.recipientId = current.recipientId;
      if (current?.assistance) next.assistance = current.assistance;
      if (current?.assistanceIntentSeq !== undefined) next.assistanceIntentSeq = current.assistanceIntentSeq;
      else if (!current && next.purpose === "assistance" && next.assistance) {
        next.assistanceIntentSeq = Number(
          this.#db.prepare("SELECT max(seq) AS seq FROM task_events WHERE task_id=?").get(next.taskId)?.seq
        );
      }
      if (next.purpose === "reply") {
        const workEventId = current?.workEventId ?? next.workEventId;
        next.final = current?.final ?? next.final;
        if (current?.fileAttached !== undefined) next.fileAttached = current.fileAttached;
        else if (current) delete next.fileAttached;
        if (workEventId !== undefined) next.workEventId = workEventId;
      }
      if (channelRecorded && next.purpose === "reply" && next.final && next.workEventId && next.id === next.workEventId + ":delivery" &&
        task.phase === "completed" && task.work?.eventId === next.workEventId && task.review?.accepted === true &&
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
      if (next.purpose === "reply" && next.final && next.outcome === "failed" &&
        task.phase === "completed" && task.work?.eventId === next.workEventId && task.review?.accepted === true &&
        !task.interruption && task.sources.some(source => sameSource(source, next.source))) {
        this.#record(task, { id: "delivery-failure:" + next.id, at: next.at, kind: "interrupted",
          reason: "delivery-failed", detail: "The channel did not deliver the approved result." });
      }
      if (channelRecorded && next.purpose === "reply" && next.final && next.outcome === "sent" &&
        task.phase === "completed" && task.work?.eventId === next.workEventId && task.review?.accepted === true &&
        task.source && sameSource(task.source, next.source) && !deliveryFulfillsRequest(task, next)) {
        const detail = "The earlier delivery was confirmed. The newer requested format remains open for Router; do not resend the earlier delivery.";
        this.#record(task, { id: "delivery-format-changed:" + next.id, at: next.at, kind: "interrupted", reason: "delivery-failed", detail });
      }
      if (next.purpose === "assistance" && next.assistance && next.recipientId && !isTerminal(task)) {
        const laterDecision = next.assistanceIntentSeq !== undefined
          ? this.#db.prepare(`SELECT 1 FROM task_events WHERE task_id=? AND seq > ?
              AND json_extract(body,'$.kind') IN ('follow-up','start','resume') LIMIT 1`).get(next.taskId, next.assistanceIntentSeq)
          : current && this.#db.prepare(`SELECT 1 FROM task_events WHERE task_id=? AND json_extract(body,'$.at') > ?
              AND json_extract(body,'$.kind') IN ('follow-up','start','resume') LIMIT 1`).get(next.taskId, current.at);
        const laterRequest = this.#db.prepare(`SELECT 1 FROM receipts WHERE rowid > (SELECT rowid FROM receipts WHERE id=?)
          AND json_extract(body,'$.taskId')=? AND json_extract(body,'$.assistance') IS NOT NULL LIMIT 1`).get(next.id, next.taskId);
        if (laterDecision || laterRequest) return next;
        if (next.outcome === "sent") {
          const { nextStep, checkAt } = next.assistance;
          this.#record(task, { id: "assistance:" + next.id, at: next.at, kind: "follow-up",
            plan: { kind: "person", receiptId: next.id, assignee: next.recipientId, nextStep, checkAt } }, next);
        } else if (next.outcome === "failed") {
          this.#record(task, { id: "assistance-failure:" + next.id, at: next.at, kind: "interrupted",
            reason: "assistance-failed", detail: "Assistance to " + next.recipientId + " was not sent." });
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

  saveSchedule(input: ScheduleSpec, at?: string): Schedule {
    return this.#transaction(() => {
      const current = this.#schedule(input.id);
      const taskId = input.taskId === undefined ? current?.taskId : input.taskId ?? undefined;
      if (taskId) this.#requireTask(taskId);
      const spec = { id: input.id, instruction: input.instruction, checkAt: timestamp(input.checkAt),
        ...(taskId === undefined ? {} : { taskId }), enabled: input.enabled ?? current?.enabled ?? true };
      if (current && isDeepStrictEqual(
        spec,
        { id: current.id, instruction: current.instruction, checkAt: current.checkAt,
          ...(current.taskId === undefined ? {} : { taskId: current.taskId }), enabled: current.enabled }
      )) return this.#withScheduleAcknowledgement(current);
      const schedule: Schedule = { ...spec, revision: randomUUID(), updatedAt: timestamp(at) };
      this.#db.prepare(`INSERT INTO schedules (id,body) VALUES (?,?)
        ON CONFLICT(id) DO UPDATE SET body=excluded.body`).run(input.id, JSON.stringify(schedule));
      return schedule;
    });
  }

  schedules(): Schedule[] {
    const rows = this.#db.prepare("SELECT body FROM schedules ORDER BY rowid").all() as BodyRow[];
    return rows.map(row => this.#withScheduleAcknowledgement(bodyOf<Schedule>(row)!));
  }

  nextDue(at?: string, hasActiveWork?: (taskId: string) => boolean): DueNotice | undefined {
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
        if (!restoringDelivery) add({ id: "interruption:" + eventId, kind: "interruption", taskId: task.id, dueAt, reason });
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
    return unresolved.sort((a, b) => a.dueAt.localeCompare(b.dueAt))
      .find(notice => !acknowledgement.get(notice.id));
  }

  acknowledgeDue(notice: DueNotice, at?: string): void {
    this.#acknowledgeDue(notice.id, timestamp(at));
  }

  #acknowledgeDue(id: string, at: string): void {
    this.#db.prepare("INSERT OR IGNORE INTO due_acknowledgements (id,at) VALUES (?,?)").run(id, at);
  }

  #apply(task: Task, event: LedgerEvent): void {
    const { at } = event;
    switch (event.kind) {
      case "created":
        return;
      case "add-source":
        if (!task.sources.some(source => sameSource(source, event.source))) {
          task.sources.push(event.source);
          task.source ??= event.source;
        }
        if (event.requirement && !task.requirementSources?.some(source => sameSource(source, event.source))) {
          (task.requirementSources ??= []).push(event.source);
        }
        if (event.resultDelivery) task.resultDelivery = event.resultDelivery;
        return;
      case "link-session":
        task.sessions[event.role] = event.sessionId;
        return;
      case "estimate":
        task.expectedAt = timestamp(event.expectedAt);
        return;
      case "start":
        if (isTerminal(task)) throw new Error("Resume the closed task before starting");
        task.phase = "running";
        task.interruption = undefined;
        task.followUp = undefined;
        return;
      case "work-complete":
        if (isTerminal(task)) throw new Error("Resume the closed task before recording work");
        this.#sameSession(task, "work", event.sessionId);
        task.phase = "completed";
        task.work = { eventId: event.id, sessionId: event.sessionId, result: event.result, instruction: event.instruction,
          ...(event.artifact && { artifact: event.artifact }), at };
        task.review = undefined;
        task.interruption = undefined;
        return;
      case "review":
        if (task.phase !== "completed" || !task.work ||
          (event.workEventId && event.workEventId !== task.work.eventId)) {
          throw new Error("Review has no matching work result");
        }
        this.#sameSession(task, "review", event.sessionId);
        task.review = { sessionId: event.sessionId, accepted: event.accepted, reason: event.reason,
          ...(event.accepted && event.artifact && { artifact: event.artifact }), at };
        return;
      case "interrupted":
        if (isTerminal(task)) throw new Error("Cannot interrupt a closed task");
        if (event.sessionId) this.#sameSession(task, "work", event.sessionId);
        task.interruption = { eventId: event.id, sessionId: event.sessionId, reason: event.reason,
          detail: event.detail, at };
        return;
      case "resume":
        task.phase = "queued";
        task.interruption = undefined;
        task.followUp = undefined;
        task.delivery = undefined;
        task.closure = undefined;
        task.review = undefined;
        return;
      case "delivered": {
        const receipt = this.#sentReceipt(task, event.receiptId, "reply");
        if (!task.work || task.phase !== "completed") {
          throw new Error("There is no work result ready for delivery");
        }
        if (!receipt.final || !receipt.workEventId) throw new Error("No confirmed delivery for this work result");
        if (!deliveryFulfillsRequest(task, receipt)) throw new Error("Receipt does not match the requested delivery mode");
        if (receipt.at < task.work.at || receipt.workEventId !== task.work.eventId) {
          throw new Error("Receipt belongs to an earlier work result");
        }
        if (task.review?.accepted !== true) throw new Error("There is no approved review for this work result");
        task.phase = "delivered";
        task.delivery = { eventId: event.id, receiptId: receipt.id, at };
        task.followUp = undefined;
        task.interruption = undefined;
        return;
      }
      case "close":
      case "cancel":
        task.phase = "closed";
        task.closure = { eventId: event.id, reason: event.reason, cancelled: event.kind === "cancel", at };
        task.followUp = undefined;
        task.interruption = undefined;
        return;
      case "follow-up": {
        if (!event.plan) {
          task.followUp = undefined;
          return;
        }
        if (isTerminal(task)) throw new Error("Cannot follow up a closed task");
        const plan = followUpDetails(event.plan);
        if (plan.kind === "person") {
          const receipt = this.#sentReceipt(task, plan.receiptId, "assistance");
          if (receipt.recipientId !== plan.assignee) throw new Error("Assistance was sent to a different recipient");
          if (task.interruption?.reason === "assistance-failed") task.interruption = undefined;
        }
        if (plan.kind === "prerequisite") {
          if (plan.taskId === task.id) throw new Error("A task cannot depend on itself");
          this.#requireTask(plan.taskId);
        }
        if (!isDeepStrictEqual(plan, task.followUp?.plan)) task.followUp = { eventId: event.id, plan };
        return;
      }
    }
  }

  #sameSession(task: Task, role: "work" | "review", sessionId: string): void {
    if (task.sessions[role] && task.sessions[role] !== sessionId) {
      throw new Error(role + " result belongs to a different session");
    }
    task.sessions[role] = sessionId;
  }

  #sentReceipt(task: Task, id: string, purpose: "reply" | "assistance"): RecordedReceipt {
    const receipt = this.receipt(id);
    if (!receipt || receipt.taskId !== task.id || receipt.purpose !== purpose || receipt.outcome !== "sent" ||
      !task.sources.some(source => sameSource(source, receipt.source))) {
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
