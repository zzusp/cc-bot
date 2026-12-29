import { DatabaseSync } from "node:sqlite";
import { open, readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { createInterface } from "node:readline";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { committedEnd, nativeUsageFields } from "./native-usage.ts";

const hour = 3_600_000;
const day = 24 * hour;
const offset = 8 * hour;
const usagePath = (dataDir: string) => join(dataDir, "token-usage.sqlite");
export const usageDate = (at = Date.now()) => new Date(at + offset).toISOString().slice(0, 10);
export function validUsageDate(date: string) {
  const ts = Date.parse(date + "T00:00:00+08:00");
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(ts) && usageDate(ts) === date && date <= usageDate();
}

function openIndex(dataDir: string) {
  const db = new DatabaseSync(usagePath(dataDir));
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS native_usage_requests (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL,
      input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS native_usage_at ON native_usage_requests(at);
    CREATE TABLE IF NOT EXISTS native_usage_files (
      path TEXT PRIMARY KEY, device TEXT NOT NULL, inode TEXT NOT NULL,
      size INTEGER NOT NULL, modified TEXT NOT NULL, committed INTEGER NOT NULL
    ) STRICT;`);
  return db;
}

const known = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
// Index only usage metadata from SDK-owned transcript files. Forked sessions and
// separate content blocks can contain identical response IDs; count them once,
// independently of the console event ring or role/session used to produce them.
export async function indexNativeUsage(dataDir: string) {
  const db = openIndex(dataDir);
  const root = join(dataDir, "claude", "projects");
  const cursor = db.prepare("SELECT * FROM native_usage_files WHERE path = ?");
  const saveFile = db.prepare(`INSERT INTO native_usage_files VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET device=excluded.device, inode=excluded.inode,
      size=excluded.size, modified=excluded.modified, committed=excluded.committed`);
  const max = (field: string) => `max(coalesce(${field}, excluded.${field}), coalesce(excluded.${field}, ${field}))`;
  const save = db.prepare(`INSERT INTO native_usage_requests VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET at=min(at,excluded.at),
      input=${max("input")}, output=${max("output")}, cache_read=${max("cache_read")}, cache_write=${max("cache_write")}`);
  try {
    const files = await readdir(root, { recursive: true, withFileTypes: true }).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    db.exec("BEGIN IMMEDIATE");
    for (const entry of files) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const path = join(entry.parentPath, entry.name), key = relative(root, path);
      const fileStat = await stat(path, { bigint: true }).catch(error => { if (error.code === "ENOENT") return; throw error; });
      if (!fileStat) continue;
      // Windows file IDs can exceed Number.MAX_SAFE_INTEGER; retain exact identity.
      const device = String(fileStat.dev), inode = String(fileStat.ino), modified = String(fileStat.mtimeNs), size = Number(fileStat.size);
      const previous = cursor.get(key);
      const sameFile = previous?.device === device && previous.inode === inode;
      if (sameFile && previous.size === size && previous.modified === modified) continue;
      const file = await open(path, "r").catch(error => { if (error.code === "ENOENT") return; throw error; });
      if (!file) continue;
      try {
        const start = sameFile && Number(previous.size) < size ? Number(previous.committed) : 0;
        const end = await committedEnd(file, start, size);
        if (end > start) {
          const input = file.createReadStream({ start, end: end - 1, autoClose: false, encoding: "utf8" });
          const lines = createInterface({ input, crlfDelay: Infinity });
          try {
            for await (const line of lines) {
              let row: { type?: string; timestamp?: string; message?: { id?: string; model?: string; usage?: Record<string, unknown> } };
              try { row = JSON.parse(line); } catch { continue; }
              const message = row?.message;
              if (row?.type !== "assistant" || typeof message?.id !== "string" || !message.id || message.model === "<synthetic>") continue;
              const at = Date.parse(row.timestamp ?? "");
              if (!Number.isFinite(at)) continue;
              // Subagent/sidechain responses are real model requests too. Only
              // committed snapshots count; unknown fields remain null.
              const usage = message.usage;
              save.run(message.id, at, known(usage?.[nativeUsageFields.input]), known(usage?.[nativeUsageFields.output]),
                known(usage?.[nativeUsageFields.cacheRead]), known(usage?.[nativeUsageFields.cacheWrite]));
            }
          } finally { lines.close(); }
        }
        saveFile.run(key, device, inode, size, modified, end);
      } finally { await file.close(); }
    }
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  } finally { db.close(); }
}

export function readNativeUsage(dataDir: string, date = usageDate()) {
  const db = new DatabaseSync(usagePath(dataDir), { readOnly: true });
  const start = Date.parse(date + "T00:00:00+08:00"), end = start + day, weekStart = start - 6 * day;
  const tokenSum = "coalesce(input,0)+coalesce(output,0)+coalesce(cache_read,0)+coalesce(cache_write,0)";
  const select = `SELECT count(*) AS requests, coalesce(sum(input),0) AS inputTokens, coalesce(sum(output),0) AS outputTokens,
    coalesce(sum(cache_read),0) AS cacheReadTokens, coalesce(sum(cache_write),0) AS cacheWriteTokens,
    coalesce(sum(${tokenSum}),0) AS totalTokens,
    count(CASE WHEN input IS NULL OR output IS NULL OR cache_read IS NULL OR cache_write IS NULL THEN 1 END) AS incompleteRequests
    FROM native_usage_requests`;
  type Totals = { requests: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; totalTokens: number; incompleteRequests: number };
  const interval = db.prepare(`${select} WHERE at>=? AND at<?`);
  const bucket = (from: number, until: number, step: number, count: number, hourly: boolean) => {
    const rows = db.prepare(`SELECT CAST((at-?)/? AS INTEGER) AS bucket, sum(${tokenSum}) AS tokens
      FROM native_usage_requests WHERE at>=? AND at<? GROUP BY bucket`).all(from, step, from, until);
    const values = new Map(rows.map(r => [Number(r.bucket), Number(r.tokens)]));
    return Array.from({ length: count }, (_, i) => {
      const at = new Date(from + i * step + offset).toISOString();
      return { at: hourly ? at.slice(0, 13) + ":00:00+08:00" : at.slice(0, 10), tokens: values.get(i) ?? 0 };
    });
  };
  try {
    const first = db.prepare("SELECT min(at) AS at FROM native_usage_requests").get()?.at;
    return { status: "ready" as const, basis: "committed-native-entries" as const, date, today: usageDate(),
      firstDate: typeof first === "number" ? usageDate(first) : null,
      lifetime: db.prepare(select).get() as Totals,
      day: interval.get(start, end) as Totals, week: interval.get(weekStart, end) as Totals,
      hourly: bucket(start, end, hour, 24, true), daily: bucket(weekStart, end, day, 7, false) };
  } finally { db.close(); }
}

// The initial history import may read gigabytes of SDK files. Do it off the
// application thread, and reuse one in-flight refresh for overlapping date queries.
export class NativeUsageHistory {
  #lastRefresh = 0;
  #pending?: Promise<void>;
  readonly dataDir: string;
  constructor(dataDir: string) { this.dataDir = dataDir; }
  async refresh() {
    if (Date.now() - this.#lastRefresh >= 15_000) {
      this.#pending ??= new Promise<void>((resolve, reject) => {
        const worker = new Worker(new URL(import.meta.url), { workerData: { usageDataDir: this.dataDir },
          execArgv: process.execArgv.filter(arg => arg.startsWith("--disable-warning")) });
        worker.once("message", resolve);
        worker.once("error", reject);
        worker.once("exit", () => reject(new Error("Native usage index unavailable")));
      }).then(() => { this.#lastRefresh = Date.now(); }).finally(() => { this.#pending = undefined; });
      await this.#pending;
    }
  }
  async idle() { await this.#pending; }
  async read(date = usageDate()) {
    await this.refresh();
    return readNativeUsage(this.dataDir, date);
  }
}

if (!isMainThread && workerData?.usageDataDir) {
  await indexNativeUsage(workerData.usageDataDir);
  parentPort!.postMessage(true);
}