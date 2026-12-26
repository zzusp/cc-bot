import { DatabaseSync, type StatementSync } from "node:sqlite";
import { eventPageSize, projectEvent, type ConsoleEvent, type ConsoleHistoryPage, type ConsoleSnapshot } from "./index.ts";

export const consoleHistoryLimit = 2_000;

  const beijingOffsetMs = 8 * 60 * 60 * 1000;
  const beijingBucketKey = (timestamp: number, unit: "hour" | "day") => {
    const local = new Date(timestamp + beijingOffsetMs);
    const date = local.toISOString();
    return unit === "hour" ? date.slice(0, 13) + ":00:00+08:00" : date.slice(0, 10);
  };


export class ConsoleHistory {
  readonly #db: DatabaseSync;
  readonly #insert: StatementSync;
  readonly #trim: StatementSync;
  readonly #insertLeadDuration: StatementSync;
  readonly #leadDuration: StatementSync;
  readonly #recent: StatementSync;
  readonly #cursor: StatementSync;
  readonly #older: StatementSync;
  readonly #trace: StatementSync;
  readonly #event: StatementSync;
  readonly #receiptEvents: StatementSync;
  readonly #tokenUsage: StatementSync;
  readonly #scope: StatementSync;
  readonly #scopeTask: StatementSync;
  readonly #contextScope: StatementSync;
  readonly #contextTask: StatementSync;
  readonly #compactScope: StatementSync;
  readonly #compactTask: StatementSync;
  #writeFailed = false;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS console_events (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        event TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS console_events_trace ON console_events (json_extract(event, '$.traceId'), seq);
      CREATE INDEX IF NOT EXISTS console_events_role ON console_events (json_extract(event, '$.role'), seq);
      CREATE INDEX IF NOT EXISTS console_events_task ON console_events (json_extract(event, '$.taskId'), json_extract(event, '$.role'), seq);
    `);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS lead_execution_turns (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        milliseconds INTEGER NOT NULL CHECK (milliseconds >= 0)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS lead_execution_turns_task ON lead_execution_turns (task_id);
    `);
    // Before execution turns were tagged, only a persisted Work result identifies
    // the preceding Lead run. Leave ambiguous or already trimmed history alone.
    if (this.#db.prepare("PRAGMA user_version").get()?.user_version === 0) {
      this.#db.exec(`
        BEGIN IMMEDIATE;
        WITH scoped AS (
          SELECT seq, id, event, json_extract(event, '$.taskId') AS task_id,
            json_extract(event, '$.kind') AS kind
          FROM console_events WHERE json_extract(event, '$.role') = 'work'
        ), turns AS (
          SELECT *, max(CASE WHEN kind IN ('role.start', 'peer.relay') THEN seq END)
            OVER (PARTITION BY task_id ORDER BY seq) AS start_seq
          FROM scoped
          WHERE task_id IS NOT NULL AND kind IN ('role.start', 'peer.relay', 'session.result', 'work.recorded')
        )
        INSERT OR IGNORE INTO lead_execution_turns (id, task_id, milliseconds)
        SELECT result.id, result.task_id, json_extract(result.event, '$.timingMs')
        FROM turns AS result
        JOIN scoped AS start ON start.seq = result.start_seq AND start.kind = 'role.start'
        WHERE result.kind = 'session.result'
          AND json_extract(result.event, '$.leadExecution') IS NULL
          AND json_extract(result.event, '$.timingSource') = 'sdk'
          AND json_type(result.event, '$.timingMs') = 'integer'
          AND json_extract(result.event, '$.timingMs') >= 0
          AND EXISTS (SELECT 1 FROM turns AS recorded WHERE recorded.start_seq = result.start_seq
            AND recorded.kind = 'work.recorded' AND recorded.seq > result.seq);
        PRAGMA user_version = 1;
        COMMIT;
      `);
    }
    this.#insertLeadDuration = this.#db.prepare(
      "INSERT INTO lead_execution_turns (id, task_id, milliseconds) VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING");
    this.#leadDuration = this.#db.prepare("SELECT sum(milliseconds) AS total FROM lead_execution_turns WHERE task_id = ?");
    this.#insert = this.#db.prepare("INSERT INTO console_events(id, event) VALUES (?, ?) ON CONFLICT(id) DO NOTHING");
    this.#trim = this.#db.prepare("DELETE FROM console_events WHERE seq <= ?");
    this.#recent = this.#db.prepare("SELECT event FROM console_events ORDER BY seq DESC LIMIT ?");
    this.#cursor = this.#db.prepare("SELECT seq FROM console_events WHERE id = ?");
    this.#older = this.#db.prepare("SELECT event FROM console_events WHERE seq < ? ORDER BY seq DESC LIMIT ?");
    this.#trace = this.#db.prepare("SELECT event FROM console_events WHERE json_extract(event, '$.traceId') = ? AND seq < ? ORDER BY seq DESC LIMIT ?");
    this.#scope = this.#db.prepare("SELECT event FROM console_events WHERE json_extract(event, '$.role') = ? AND seq < ? ORDER BY seq DESC LIMIT ?");
    this.#scopeTask = this.#db.prepare("SELECT event FROM console_events WHERE json_extract(event, '$.taskId') = ? AND json_extract(event, '$.role') = ? AND seq < ? ORDER BY seq DESC LIMIT ?");
    const context = `(json_extract(event, '$.contextWindow') IS NOT NULL OR
      (json_extract(event, '$.usage.source') = 'provider' AND
        (json_extract(event, '$.usage.inputTokens') > 0 OR json_extract(event, '$.usage.cacheReadTokens') > 0 OR
         json_extract(event, '$.usage.cacheWriteTokens') > 0)))`;
    this.#contextScope = this.#db.prepare(`SELECT event FROM console_events WHERE json_extract(event, '$.role') = ? AND ${context} ORDER BY seq DESC LIMIT 60`);
    this.#contextTask = this.#db.prepare(`SELECT event FROM console_events WHERE json_extract(event, '$.taskId') = ? AND json_extract(event, '$.role') = ? AND ${context} ORDER BY seq DESC LIMIT 60`);
    const autoCompact = "json_extract(event, '$.compact.trigger') = 'auto' AND json_extract(event, '$.compact.beforeTokens') > 0";
    this.#compactScope = this.#db.prepare(`SELECT event FROM console_events WHERE json_extract(event, '$.role') = ? AND ${autoCompact} ORDER BY seq DESC LIMIT 1`);
    this.#compactTask = this.#db.prepare(`SELECT event FROM console_events WHERE json_extract(event, '$.taskId') = ? AND json_extract(event, '$.role') = ? AND ${autoCompact} ORDER BY seq DESC LIMIT 1`);
    this.#event = this.#db.prepare("SELECT event FROM console_events WHERE id = ?");
    this.#receiptEvents = this.#db.prepare(`SELECT id, json_extract(event, '$.kind') AS kind, json_extract(event, '$.at') AS at
      FROM console_events WHERE id GLOB 'receipt:*' ORDER BY seq DESC LIMIT 400`);
    this.#tokenUsage = this.#db.prepare(`SELECT id, json_extract(event, '$.at') AS at,
      COALESCE(json_extract(event, '$.requestId'), id) AS requestId,
      json_extract(event, '$.usage.source') AS source,
      json_extract(event, '$.usage.inputTokens') AS inputTokens,
      json_extract(event, '$.usage.outputTokens') AS outputTokens,
      json_extract(event, '$.usage.cacheReadTokens') AS cacheReadTokens,
      json_extract(event, '$.usage.cacheWriteTokens') AS cacheWriteTokens
      FROM console_events WHERE json_extract(event, '$.usage.source') IS NOT NULL`);
  }

  append(events: readonly ConsoleEvent[]) {
    if (!events.length) return;
    try {
      this.#db.exec("BEGIN");
      let newest = 0;
      for (const event of events) {
        const row = this.#insert.run(event.id, JSON.stringify(projectEvent(event)));
        if (row.changes) newest = Number(row.lastInsertRowid);
        if (event.kind === "session.result" && event.role === "work" && event.leadExecution
          && event.taskId && event.timingSource === "sdk" && Number.isSafeInteger(event.timingMs) && event.timingMs! >= 0)
          this.#insertLeadDuration.run(event.id, event.taskId, event.timingMs!);
      }
      if (newest > consoleHistoryLimit) this.#trim.run(newest - consoleHistoryLimit);
      this.#db.exec("COMMIT");
      this.#writeFailed = false;
    } catch {
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
      if (!this.#writeFailed) console.error("Console event history write failed");
      this.#writeFailed = true;
    }
  }

  leadExecutionMilliseconds(taskId: string): number | null {
    return this.#leadDuration.get(taskId)?.total as number | null;
  }

  event(id: string): ConsoleEvent | undefined {
    const row = this.#event.get(id);
    return row ? JSON.parse(row.event as string) as ConsoleEvent : undefined;
  }

  page(before?: string, traceId?: string): ConsoleHistoryPage {
    const cursor = before === undefined ? undefined : this.#cursor.get(before);
    if (before !== undefined && !cursor) return { events: [], cursorUnavailable: true };
    const rows = traceId
      ? this.#trace.all(traceId, cursor?.seq ?? Number.MAX_SAFE_INTEGER, eventPageSize + 1)
      : cursor ? this.#older.all(cursor.seq, eventPageSize + 1) : this.#recent.all(eventPageSize + 1);
    const events = rows.slice(0, eventPageSize).map(row => JSON.parse(row.event as string) as ConsoleEvent);
    return { events, nextCursor: rows.length > eventPageSize ? events.at(-1)?.id : undefined };
  }

  pageScope(role: NonNullable<ConsoleEvent["role"]>, { taskId, before, limit }: { taskId?: string; before?: string; limit: number }): ConsoleHistoryPage {
    const cursor = before === undefined ? undefined : this.#cursor.get(before);
    if (before !== undefined && !cursor) return { events: [], cursorUnavailable: true };
    const args = [role, cursor?.seq ?? Number.MAX_SAFE_INTEGER, limit + 1] as const;
    const rows = taskId ? this.#scopeTask.all(taskId, ...args) : this.#scope.all(...args);
    const events = rows.slice(0, limit).map(row => JSON.parse(row.event as string) as ConsoleEvent);
    return { events, nextCursor: rows.length > limit ? events.at(-1)?.id : undefined };
  }

  contextEvents(role: "router" | "work", taskId?: string): ConsoleEvent[] {
    const rows = taskId ? this.#contextTask.all(taskId, role) : this.#contextScope.all(role);
    const compact = taskId ? this.#compactTask.get(taskId, role) : this.#compactScope.get(role);
    if (compact) rows.push(compact);
    return rows.map(row => JSON.parse(row.event as string) as ConsoleEvent);
  }

  tokenUsage() {
    type Source = "provider" | "sdk" | "estimated";
    type Row = { id: string; at: string; requestId: string; source: Source; inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null };
    type Request = { source: Source; at: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
    const requests = new Map<string, Request>();
    let recordedEvents = 0;
    for (const row of this.#tokenUsage.all() as Row[]) {
      if (!(row.source === "provider" || row.source === "sdk" || row.source === "estimated")) continue;
      recordedEvents++;
      const key = row.source + ":" + row.requestId;
      const previous = requests.get(key) ?? { source: row.source, at: row.at, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      if (row.at > previous.at) previous.at = row.at;
      for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
        if (Number.isSafeInteger(row[field]) && row[field]! >= 0) previous[field] = Math.max(previous[field], row[field]!);
      }
      requests.set(key, previous);
    }
    const source = (["provider", "sdk", "estimated"] as const).find(candidate => [...requests.values()].some(row => row.source === candidate)) ?? null;
    const selected = [...requests.values()].filter(row => row.source === source);
    const totals = selected.reduce((sum, row) => ({
      inputTokens: sum.inputTokens + row.inputTokens,
      outputTokens: sum.outputTokens + row.outputTokens,
      cacheReadTokens: sum.cacheReadTokens + row.cacheReadTokens,
      cacheWriteTokens: sum.cacheWriteTokens + row.cacheWriteTokens
    }), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    const hourly = new Map<string, number>();
    const daily = new Map<string, number>();
    for (const row of selected) {
      const total = row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens;
      const timestamp = Date.parse(row.at);
      if (!Number.isFinite(timestamp)) continue;
      const hour = beijingBucketKey(timestamp, "hour");
      const day = beijingBucketKey(timestamp, "day");
      hourly.set(hour, (hourly.get(hour) ?? 0) + total);
      daily.set(day, (daily.get(day) ?? 0) + total);
    }
    const anchor = selected.map(row => Date.parse(row.at)).filter(Number.isFinite).reduce((max, value) => Math.max(max, value), Date.now());
    const filledBuckets = (values: Map<string, number>, count: number, unit: "hour" | "day") => {
      const local = new Date(anchor + beijingOffsetMs);
      const end = unit === "hour"
        ? Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), local.getUTCHours()) - beijingOffsetMs
        : Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) - beijingOffsetMs;
      const step = unit === "hour" ? 60 * 60 * 1000 : 24 * 60 * 60 * 1000;
      return Array.from({length: count}, (_, index) => {
        const timestamp = end - (count - index - 1) * step;
        const key = beijingBucketKey(timestamp, unit);
        return {at: key, tokens: values.get(key) ?? 0};
      });
    };
    return { status: "ready" as const, basis: "retained-console-history" as const, source,
      ...totals, totalTokens: totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens,
      requests: selected.length, recordedEvents, hourly: filledBuckets(hourly, 24, "hour"), daily: filledBuckets(daily, 7, "day") };
  }

  recentReceipts(): NonNullable<ConsoleSnapshot["receipts"]> {
    type Receipt = NonNullable<ConsoleSnapshot["receipts"]>[number];
    const latest = new Map<string, Receipt>();
    for (const row of this.#receiptEvents.all() as { id: string; kind: string; at: string }[]) {
      const match = /^receipt:(.+):(prepared|sent|failed|unknown)$/.exec(row.id);
      const kind = row.kind === "channel.reply" || row.kind === "channel.ack" ? "reply"
        : row.kind === "channel.delivery" ? "delivery" : row.kind === "channel.assistance" ? "assistance" : undefined;
      if (!match || !kind || latest.has(match[1]!)) continue;
      latest.set(match[1]!, { id: match[1]!, kind, state: match[2] as Receipt["state"], at: row.at });
      if (latest.size === 100) break;
    }
    return [...latest.values()];
  }

  close() { this.#db.close(); }
}
