import { DatabaseSync, type StatementSync } from "node:sqlite";
import { eventPageSize, projectEvent, type ConsoleEvent, type ConsoleHistoryPage } from "./index.ts";

export const consoleHistoryLimit = 2_000;

export class ConsoleHistory {
  readonly #db: DatabaseSync;
  readonly #insert: StatementSync;
  readonly #trim: StatementSync;
  readonly #recent: StatementSync;
  readonly #cursor: StatementSync;
  readonly #older: StatementSync;
  readonly #trace: StatementSync;
  readonly #event: StatementSync;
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
    `);
    this.#insert = this.#db.prepare("INSERT INTO console_events(id, event) VALUES (?, ?) ON CONFLICT(id) DO NOTHING");
    this.#trim = this.#db.prepare("DELETE FROM console_events WHERE seq <= ?");
    this.#recent = this.#db.prepare("SELECT event FROM console_events ORDER BY seq DESC LIMIT ?");
    this.#cursor = this.#db.prepare("SELECT seq FROM console_events WHERE id = ?");
    this.#older = this.#db.prepare("SELECT event FROM console_events WHERE seq < ? ORDER BY seq DESC LIMIT ?");
    this.#trace = this.#db.prepare("SELECT event FROM console_events WHERE json_extract(event, '$.traceId') = ? AND seq < ? ORDER BY seq DESC LIMIT ?");
    this.#event = this.#db.prepare("SELECT event FROM console_events WHERE id = ?");
  }

  append(events: readonly ConsoleEvent[]) {
    if (!events.length) return;
    try {
      this.#db.exec("BEGIN");
      let newest = 0;
      for (const event of events) {
        const row = this.#insert.run(event.id, JSON.stringify(projectEvent(event)));
        if (row.changes) newest = Number(row.lastInsertRowid);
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

  close() { this.#db.close(); }
}
