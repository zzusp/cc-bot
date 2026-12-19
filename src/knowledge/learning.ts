import type { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import type { LedgerEvent } from "../ledger/types.ts";
import type { Knowledge } from "./index.ts";
import { history, sensitive, type Observation } from "./history.ts";
import { reviewMemory, type ReviewResult } from "./review.ts";
import type { RoleRunOptions } from "../role-runner.ts";
import { dailyEvidence, type ReviewDay } from "./daily-learning.ts";

type Job = { id: number; task: string; seq: number; source: string; session?: string; attempt: number; result?: string };
type Options = () => RoleRunOptions;
type Reviewer = typeof reviewMemory;
const settled = "('changes','unchanged','insufficient-evidence','covered')";
export class Learning {
  #db: DatabaseSync;
  #active?: Promise<void>;

  constructor(db: DatabaseSync) {
    this.#db = db;
    // 与任务事实原子登记，旧账本首次升级不回放历史业务。
    db.exec(
      "CREATE TABLE IF NOT EXISTS learning (id INTEGER PRIMARY KEY, task TEXT NOT NULL, seq INTEGER NOT NULL, source TEXT NOT NULL, session TEXT, marker TEXT UNIQUE, state TEXT DEFAULT 'pending', attempt INTEGER DEFAULT 0, due INTEGER DEFAULT 0, result TEXT, error TEXT);" +
        "CREATE INDEX IF NOT EXISTS learning_pending ON learning(state,due);" +
        "CREATE INDEX IF NOT EXISTS learning_task ON learning(task,id);" +
        "CREATE TRIGGER IF NOT EXISTS learn_event AFTER INSERT ON task_events WHEN json_extract(new.body,'$.kind') IN ('work-complete','review','interrupted','follow-up','delivered','close','cancel') BEGIN " +
        "INSERT INTO learning(task,seq,source) VALUES(new.task_id,new.seq,json_extract(new.body,'$.kind')); END;",
    );
  }
  recover() {
    this.#db.exec("UPDATE learning SET state='pending' WHERE state='reviewing'");
  }
  recordConversation(source: string, writes: ReviewResult["writes"]) {
    const failed = writes.find((x) => ["rejected", "failed", "conflict"].includes(x.status));
    const state = failed ? "failed" : writes.some((x) => x.status !== "unchanged") ? "changes" : "unchanged";
    this.#db
      .prepare("INSERT INTO learning(task,seq,source,state,error,result) VALUES(?,0,?,?,?,?)")
      .run("router", source, state, failed?.status ?? null, JSON.stringify({ writes }));
  }
  checkpoint(task: string, session: string, source: string, marker: string) {
    this.#db
      .prepare(
        "INSERT OR IGNORE INTO learning(task,seq,session,source,marker) SELECT ?,coalesce(max(seq),0),?,?,? FROM task_events WHERE task_id=?",
      )
      .run(
        task,
        session,
        source,
        createHash("sha256")
          .update(JSON.stringify([task, session, marker]))
          .digest("hex"),
        task,
      );
  }
  enqueueDaily(date: string, timezone: string) {
    this.#db.prepare("INSERT OR IGNORE INTO learning(task,seq,source,marker,result) VALUES(?,0,?,?,?)")
      .run("day:"+date,"daily-review","daily-review:"+date,JSON.stringify({day:{date,timezone}}));
  }
  snapshot() {
    const counts = this.#db
      .prepare(
        "SELECT count(*) total, count(*) FILTER(WHERE state IN " +
          settled +
          ") completed, count(*) FILTER(WHERE state='failed') failed, count(*) FILTER(WHERE state='changes') changed, coalesce(sum(json_extract(result,'$.reads')),0) maintenanceReads, coalesce(sum(json_extract(result,'$.tokens')),0) tokens, count(*) FILTER(WHERE json_extract(result,'$.use')='applied') applied FROM learning",
      )
      .get()!;
    return {
      ...counts,
      recent: this.#db
        .prepare("SELECT id,task,source,state,error,result FROM learning ORDER BY id DESC LIMIT 20")
        .all()
        .map((row) => ({ ...row, result: row.result ? this.#summary(String(row.result)) : undefined })),
    };
  }
  #summary(json: string) {
    const { positions, ...summary } = JSON.parse(json);
    return summary;
  }
  tick(k: Knowledge, options: Options, review: Reviewer = reviewMemory) {
    if (this.#active) return this.#active;
    const db = this.#db;
    const job = db
      .prepare("SELECT * FROM learning WHERE state='pending' AND due<=? ORDER BY id LIMIT 1")
      .get(Date.now()) as Job | undefined;
    if (!job) return;
    const session = options();
    const last = Number(
      db.prepare("SELECT max(id) id FROM learning WHERE task=? AND state='pending'").get(job.task)!.id,
    );
    const batch = db
      .prepare("SELECT * FROM learning WHERE task=? AND state='pending' AND id<=? ORDER BY id")
      .all(job.task, last) as Job[];
    db.prepare("UPDATE learning SET state='reviewing' WHERE task=? AND state='pending' AND id<=?").run(job.task, last);
    this.#active = Promise.resolve()
      .then(() => this.#run(k, session, batch, review))
      .catch((error) => {
        const reason =
          error instanceof Error &&
          /^(invalid-lesson|invalid-decision|unverified-target|conflict|failed|rejected|history unavailable|history boundary unavailable)$/.test(
            error.message,
          )
            ? error.message
            : "review-error";
        const aborted = session.abortController?.signal.aborted;
        db.prepare(
          "UPDATE learning SET state=?,error=?,attempt=attempt+?,due=? WHERE task=? AND state='reviewing' AND id<=?",
        ).run(
          !aborted && job.attempt >= 2 ? "failed" : "pending",
          reason,
          aborted ? 0 : 1,
          aborted ? 0 : Date.now() + 5000 * (job.attempt + 1),
          job.task,
          last,
        );
        console.error("Memory review incomplete", last, reason);
      })
      .finally(() => {
        this.#active = undefined;
      });
    return this.#active;
  }
  async idle() {
    await this.#active;
  }
  async #run(k: Knowledge, options: RoleRunOptions, batch: Job[], review: Reviewer) {
    const db = this.#db,
      last = batch.at(-1)!,
      task = last.task;
    if (last.source === "daily-review") {
      const day = (JSON.parse(last.result ?? "{}") as {day: ReviewDay}).day;
      const evidence = dailyEvidence(db,day);
      const result = evidence.length >= 2 || evidence.some(x => x.kind === "daily-bot-change") ? await review(k,options,evidence,undefined,true) : undefined;
      db.prepare("UPDATE learning SET state=?,result=?,error=NULL WHERE id=?")
        .run(result?.outcome ?? "insufficient-evidence", JSON.stringify({...result,day,use:"unknown",sampledTasks:evidence.length}),last.id);
      return;
    }
    const since = Number(
      db.prepare("SELECT coalesce(max(seq),0) seq FROM learning WHERE task=? AND state IN " + settled).get(task)!.seq,
    );
    const events = db
      .prepare("SELECT body FROM task_events WHERE task_id=? AND seq>? AND seq<=? ORDER BY seq")
      .all(task, since, last.seq)
      .map((x) => JSON.parse(String(x.body)) as LedgerEvent);
    const evidence: Observation[] = [];
    const sessions = new Map<string, string | undefined>();
    const add = (id: string, kind: string, text?: string) => {
      if (text?.trim() && !sensitive.test(text)) evidence.push({ id, kind, text: text.slice(0, 1800) });
    };
    const reviewed = events.some((e) => e.kind === "review" && e.workEventId);
    for (const e of events) {
      if (e.kind === "work-complete" && !e.operation?.authorization) {
        add(e.id, "reported finding", e.result);
        add(e.id + "/request", "assignment", e.instruction);
        add(e.id + "/reads", "work-time reads", JSON.stringify(e.memoryEvidence));
        sessions.set(e.sessionId, e.transcriptEntryId?.split(":")[0]);
      } else if (e.kind === "review") add(e.id, e.accepted ? "review" : "rework", e.reason);
      else if (e.kind === "interrupted" && e.sessionId) sessions.set(e.sessionId, undefined);
      else if (e.kind === "close" || e.kind === "cancel") add(e.id, e.kind, e.reason);
    }
    if (reviewed || events.some((e) => e.kind === "delivered" || e.kind === "close" || e.kind === "cancel")) {
      const prior = db
        .prepare(
          "SELECT body FROM task_events WHERE task_id=? AND seq<=? AND json_extract(body,'$.kind')='work-complete' ORDER BY seq DESC LIMIT 3",
        )
        .all(task, since);
      if (evidence.length)
        for (const row of prior) {
          const old = JSON.parse(String(row.body)) as LedgerEvent;
          if (old.kind === "work-complete" && !old.operation?.authorization)
            add(old.id, "earlier finding, verify against current evidence", old.result.slice(0, 500));
        }
    }
    for (const j of batch) if (j.session && !sessions.has(j.session)) sessions.set(j.session, undefined);
    const positions: Record<string, string> = {};
    for (const [session, until] of sessions) {
      const prior = db
        .prepare(
          "SELECT value FROM learning,json_each(result,'$.positions') WHERE task=? AND key=? ORDER BY learning.id DESC LIMIT 1",
        )
        .get(task, session);
      const h = await history(options.dataDir, { session, after: prior?.value as string | undefined, until });
      if (h.last) positions[session] = h.last;
      evidence.push(...h.observations);
    }
    let result: ReviewResult | undefined;
    if (evidence.length) {
      const title = db.prepare("SELECT json_extract(body,'$.title') title FROM tasks WHERE id=?").get(task)?.title;
      if (typeof title === "string") add("task", "scope", title);
      result = await review(k, options, evidence);
      if (result.use === "applied" && !events.some((e) => e.kind === "work-complete" && e.memoryEvidence?.reads.length))
        result.use = "unknown";
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("UPDATE learning SET state='covered',error=NULL WHERE task=? AND state='reviewing' AND id<?").run(
        task,
        last.id,
      );
      db.prepare("UPDATE learning SET state=?,result=?,error=NULL WHERE id=?").run(
        result?.outcome ?? "covered",
        JSON.stringify({ ...result, positions }),
        last.id,
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}
