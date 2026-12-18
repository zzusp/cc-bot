import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { PostToolUseHookInput } from "@anthropic-ai/claude-agent-sdk";

export type SkillUsage = { modelUseCount: number; fileReadCount: number; lastUsedAt: string | null };
const keyOf = (value: string) => createHash("sha256").update(value).digest("hex");
const namespace = "cc-bot-knowledge:";

export class SkillUsageStore {
  readonly #db: DatabaseSync;
  #degraded = false;
  constructor(path: string, startedAt = new Date().toISOString()) {
    const db = this.#db = new DatabaseSync(path);
    try {
      db.exec(`
        PRAGMA busy_timeout=1000;
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS tracking (id INTEGER PRIMARY KEY CHECK(id=1), since TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS observed (
          id TEXT PRIMARY KEY, skill TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('call','read')), at TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS totals (
          skill TEXT PRIMARY KEY, calls INTEGER NOT NULL, reads INTEGER NOT NULL, last_used TEXT NOT NULL
        ) STRICT;
        CREATE TRIGGER IF NOT EXISTS tally AFTER INSERT ON observed BEGIN
          INSERT INTO totals VALUES (NEW.skill, NEW.kind='call', NEW.kind='read', NEW.at)
          ON CONFLICT(skill) DO UPDATE SET calls=calls+excluded.calls, reads=reads+excluded.reads,
            last_used=max(last_used,excluded.last_used);
        END;
      `);
      db.prepare("INSERT OR IGNORE INTO tracking VALUES (1,?)").run(startedAt);
    } catch (error) { db.close(); throw error; }
  }

  /** Observe successful SDK tools only. No transcript parsing or content is stored. */
  async observe(root: string, event: PostToolUseHookInput) {
    if (!event.session_id || !event.tool_use_id) return;
    const input = event.tool_input as { skill?: unknown; file_path?: unknown } | undefined;
    const kind = event.tool_name === "Skill" ? "call" : event.tool_name === "Read" ? "read" : undefined;
    if (!kind) return;
    const skillRef = input?.skill;
    const readPath = input?.file_path;
    const matchedCall = kind === "call" && typeof skillRef === "string" && skillRef.startsWith(namespace)
      ? skillRef.slice(namespace.length) : undefined;
    const candidate = kind === "read" && typeof readPath === "string" && readPath ? resolve(event.cwd, readPath) : undefined;
    const pieces = candidate ? relative(root, candidate).split(sep) : [];
    const name = kind === "call" ? matchedCall : pieces.length >= 2 ? pieces[0] : undefined;
    if (!name || name === "." || name === ".." || /[\\/:]/.test(name)) return;
    try {
      const actualRoot = await realpath(root);
      const definition = join(root, name, "SKILL.md");
      const actualSkill = join(actualRoot, name);
      const target = candidate ?? definition;
      const [actual, marker, stat] = await Promise.all([realpath(target), realpath(definition), lstat(definition)]);
      if (!stat.isFile() || marker !== join(actualSkill, "SKILL.md") ||
          actual !== join(actualRoot, relative(root, target)) || !actual.startsWith(actualSkill + sep)) return;
      this.#db.prepare("INSERT OR IGNORE INTO observed VALUES (?,?,?,?)").run(
        keyOf(JSON.stringify([event.session_id,event.tool_use_id])), keyOf(name), kind, new Date().toISOString());
    } catch (error) {
      if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
      if (!this.#degraded) console.error("Skill usage recording failed");
      this.#degraded = true;
    }
  }

  snapshot() {
    if (this.#degraded) return;
    const trackingSince = (this.#db.prepare("SELECT since FROM tracking WHERE id=1").get() as {since:string}).since;
    const rows = this.#db.prepare("SELECT skill,calls modelUseCount,reads fileReadCount,last_used lastUsedAt FROM totals")
      .all() as (SkillUsage & {skill:string})[];
    const lookup = new Map(rows.map(({skill, ...counts}) => [skill, counts]));
    return {
      trackingSince,
      modelUseCount: rows.reduce((sum, row) => sum + row.modelUseCount, 0),
      fileReadCount: rows.reduce((sum, row) => sum + row.fileReadCount, 0),
      lastUsedAt: rows.reduce<string | null>((last, row) => !last || row.lastUsedAt && row.lastUsedAt > last ? row.lastUsedAt : last, null),
      entry: (name: string): SkillUsage => lookup.get(keyOf(name)) ?? {modelUseCount:0,fileReadCount:0,lastUsedAt:null}
    };
  }

  close() { this.#db.close(); }
}
