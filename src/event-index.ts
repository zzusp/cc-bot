import { join } from "node:path";

export interface EventIndexScope {
  taskId?: string;
  traceId?: string;
  role?: string;
  event?: string;
}

export interface EventIndexReference {
  kind: "task" | "trace" | "source" | "receipt" | "message";
  value: string;
}

/**
 * A complete, read-only map of the authoritative event streams. It deliberately
 * contains query locations and stable scope values, rather than a host-selected
 * summary. The receiving session decides which streams and rows to read.
 */
export function buildEventIndex(dataDir: string, scope: EventIndexScope = {}, references: readonly EventIndexReference[] = []) {
  const stores = {
    taskEvents: {
      path: join(dataDir, "tasks.sqlite"),
      table: "task_events",
      query: "SELECT seq,id,task_id,body FROM task_events WHERE (?1 IS NULL OR task_id=?1) ORDER BY seq"
    },
    tasks: {
      path: join(dataDir, "tasks.sqlite"),
      table: "tasks",
      query: "SELECT id,body FROM tasks WHERE (?1 IS NULL OR id=?1) ORDER BY rowid"
    },
    receipts: {
      path: join(dataDir, "tasks.sqlite"),
      table: "receipts",
      query: "SELECT id,body FROM receipts WHERE (?1 IS NULL OR json_extract(body,'$.taskId')=?1) ORDER BY rowid"
    },
    consoleEvents: {
      path: join(dataDir, "console.sqlite"),
      table: "console_events",
      query: "SELECT seq,id,event FROM console_events WHERE (?1 IS NULL OR json_extract(event,'$.taskId')=?1) AND (?2 IS NULL OR json_extract(event,'$.traceId')=?2) ORDER BY seq"
    },
    channelInbox: {
      path: join(dataDir, "channels.sqlite"),
      table: "channel_inbox",
      query: "SELECT rowid,* FROM channel_inbox ORDER BY rowid"
    },
    channelReceipts: {
      path: join(dataDir, "channels.sqlite"),
      table: "channel_receipt",
      query: "SELECT rowid,* FROM channel_receipt ORDER BY rowid"
    }
  } as const;
  return JSON.stringify({ version: 1, scope, references: [...references], stores });
}
