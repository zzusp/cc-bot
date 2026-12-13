import { DatabaseSync } from "node:sqlite";
import type { AttachmentReceipt, ControlLookup, ControlLookupResult, DeliveryReceipt, InboxEntry, InboundMessage, MessageCorrection } from "./types.ts";

type Row = { sequence: number; body: string; received_at: number; stored_at: number; handed_off_at: number | null; acknowledged?: number };
export const echoReceiptWindowMs = 15_000;
const refused = -1;
const failed = -2;

function epochRevision(row: string): string {
  return `length(${row}.revision) BETWEEN 12 AND 15 AND ${row}.revision NOT GLOB '*[^0-9]*'`;
}

function sameMessage(a: string, b: string): string {
  return `${a}.channel = ${b}.channel AND ${a}.conversation_id = ${b}.conversation_id
    AND ${a}.message_id = ${b}.message_id`;
}

function superseded(row: string, includeRecall = true): string {
  return `${row}.kind = 'message' AND EXISTS (
    SELECT 1 FROM channel_inbox AS newer WHERE ${sameMessage("newer", row)}
      AND (${includeRecall ? "newer.kind = 'recall' OR " : ""}
        (newer.kind = 'message' AND ${epochRevision("newer")}
          AND (${row}.revision = 'original' OR (${epochRevision(row)}
            AND CAST(newer.revision AS INTEGER) > CAST(${row}.revision AS INTEGER)))))
  )`;
}

function currentMessageSequence(row: string): string {
  return `SELECT version.sequence FROM channel_inbox AS version
    WHERE ${sameMessage("version", row)} AND version.kind = 'message' AND NOT (${superseded("version")})
    ORDER BY version.sequence DESC LIMIT 1`;
}

function entry(row: Row): InboxEntry {
  return {
    sequence: row.sequence,
    message: JSON.parse(row.body) as InboundMessage,
    receivedAt: row.received_at,
    storedAt: row.stored_at,
    ...(row.acknowledged === refused ? { disposition: "refused" as const }
      : row.acknowledged === failed ? { disposition: "failed" as const } : {}),
    ...(row.handed_off_at === null ? {} : { handedOffAt: row.handed_off_at })
  };
}

export class ChannelStore {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 1000;
      CREATE TABLE IF NOT EXISTS channel_inbox (
        sequence INTEGER PRIMARY KEY,
        channel TEXT NOT NULL, conversation_id TEXT NOT NULL, message_id TEXT NOT NULL,
        kind TEXT NOT NULL, revision TEXT NOT NULL, body TEXT NOT NULL,
        received_at INTEGER NOT NULL, stored_at INTEGER NOT NULL,
        handed_off_at INTEGER, acknowledged INTEGER NOT NULL DEFAULT 0,
        UNIQUE (channel, conversation_id, message_id, kind, revision)
      );
      CREATE INDEX IF NOT EXISTS channel_inbox_pending ON channel_inbox (sequence) WHERE acknowledged = 0;
      CREATE TABLE IF NOT EXISTS channel_control_lookup (
        sequence INTEGER PRIMARY KEY,
        intent TEXT NOT NULL,
        result TEXT,
        retry_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS channel_correction (
        sequence INTEGER PRIMARY KEY,
        body TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channel_intake_pause (
        channel TEXT PRIMARY KEY, after_sequence INTEGER NOT NULL, paused_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channel_receipt (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS channel_receipt_message ON channel_receipt
        (json_extract(body, '$.channel'), json_extract(body, '$.conversationId'), json_extract(body, '$.messageId'));
      CREATE INDEX IF NOT EXISTS channel_receipt_pending ON channel_receipt(id)
        WHERE json_extract(body, '$.state') IN ('pending', 'unknown') AND json_extract(body, '$.providerId') IS NOT NULL;
      CREATE TABLE IF NOT EXISTS channel_material (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS channel_cursor (
        channel TEXT NOT NULL, conversation_id TEXT NOT NULL, recovered_through INTEGER NOT NULL,
        PRIMARY KEY (channel, conversation_id)
      );
    `);
  }

  close(): void { this.#db.close(); }

  receive(message: InboundMessage, receivedAt = Date.now()): boolean {
    const own = message.own === true || (message.kind === "message" && this.#ownMessage(message));
    const { channel, conversationId, messageId, kind, revision } = message;
    const stored = own ? { ...message, own: true } : message;
    const inserted = this.#db.prepare(`INSERT INTO channel_inbox
      (channel, conversation_id, message_id, kind, revision, body, received_at, stored_at, acknowledged)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (channel, conversation_id, message_id, kind, revision) DO UPDATE
        SET body = json_set(channel_inbox.body, '$.own', json('true')), acknowledged = 1
      WHERE excluded.acknowledged = 1 AND channel_inbox.acknowledged = 0`)
      .run(channel, conversationId, messageId, kind, revision, JSON.stringify(stored), receivedAt, Date.now(), Number(own));
    if (kind === "recall") this.#db.prepare("UPDATE channel_receipt SET body = json_set(body, '$.state', 'recalled') " +
      "WHERE json_extract(body, '$.channel') = ? AND json_extract(body, '$.conversationId') = ? " +
      "AND json_extract(body, '$.messageId') = ? AND json_extract(body, '$.state') IN ('sent', 'recall-unknown')")
      .run(channel, conversationId, messageId);
    if (inserted.changes !== 1 || own) return false;
    if (kind === "reaction") return true;
    const archived = this.#db.prepare(`UPDATE channel_inbox AS inbox SET acknowledged = 1
      WHERE channel = ? AND conversation_id = ? AND message_id = ? AND acknowledged = 0 AND handed_off_at IS NULL
        AND (${superseded("inbox")}) RETURNING sequence`).all(channel, conversationId, messageId);
    return !archived.some(row => row.sequence === Number(inserted.lastInsertRowid));
  }

  #ownMessage({ channel, conversationId, messageId }: Pick<InboundMessage, "channel" | "conversationId" | "messageId">): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM channel_receipt
      WHERE json_extract(body, '$.channel') = ?
        AND json_extract(body, '$.conversationId') = ?
        AND json_extract(body, '$.messageId') = ? LIMIT 1`).get(channel, conversationId, messageId);
  }

  #transaction<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.#db.exec("COMMIT");
      return result;
    } catch (e) {
      this.#db.exec("ROLLBACK");
      throw e;
    }
  }

  intake(channel: string): { channel: string; paused: boolean; pausedAt?: number } {
    const pause = this.#db.prepare("SELECT paused_at FROM channel_intake_pause WHERE channel = ?")
      .get(channel) as { paused_at: number } | undefined;
    return pause ? { channel, paused: true, pausedAt: pause.paused_at } : { channel, paused: false };
  }

  pauseIntake(channel: string): ReturnType<ChannelStore["intake"]> {
    this.#db.prepare(`INSERT INTO channel_intake_pause (channel, after_sequence, paused_at)
      SELECT ?, coalesce(max(sequence), 0), ? FROM channel_inbox WHERE 1
      ON CONFLICT (channel) DO NOTHING`).run(channel, Date.now());
    return this.intake(channel);
  }

  resumeIntake(channel: string, rooms: readonly string[] = []): ReturnType<ChannelStore["intake"]> {
    return this.#transaction(() => {
      const { pausedAt } = this.intake(channel);
      if (pausedAt !== undefined && rooms.length) {
        const start = this.#db.prepare('INSERT INTO channel_cursor (channel, conversation_id, recovered_through) VALUES (?, ?, ?) ON CONFLICT DO NOTHING');
        for (const room of rooms) start.run(channel, room, pausedAt);
      }
      this.#db.prepare("DELETE FROM channel_intake_pause WHERE channel = ?").run(channel);
      return this.intake(channel);
    });
  }

  pendingCount(): number {
    return (this.#db.prepare(`SELECT count(*) AS count FROM channel_inbox AS inbox
      WHERE acknowledged = 0 AND NOT (${superseded("inbox")})`).get() as { count: number }).count;
  }

  nextBatch(limit: number): InboxEntry[] {
    if (!Number.isSafeInteger(limit) || limit < 1) return [];
    return this.#transaction(() => {
      const rows = this.#db.prepare(`WITH echo_checks AS MATERIALIZED (
        SELECT waiting.sequence, waiting.channel, waiting.conversation_id
        FROM channel_inbox AS waiting JOIN channel_receipt AS receipt
          ON json_extract(receipt.body, '$.channel') = waiting.channel
            AND json_extract(receipt.body, '$.conversationId') = waiting.conversation_id
        WHERE waiting.acknowledged = 0 AND waiting.kind = 'message' AND NOT (${superseded("waiting")})
          AND json_extract(waiting.body, '$.fromChannelAccount') = 1
          AND json_extract(receipt.body, '$.state') IN ('pending', 'unknown')
          AND json_extract(receipt.body, '$.echoCheckUntil') > ?
          AND waiting.received_at >= json_extract(receipt.body, '$.echoCheckUntil') - ${echoReceiptWindowMs}
          AND trim(json_extract(receipt.body, '$.sentText')) = trim(json_extract(waiting.body, '$.text'))
      ) SELECT sequence, body, received_at, stored_at, handed_off_at
        FROM channel_inbox AS inbox
        WHERE acknowledged = 0 AND NOT (${superseded("inbox")})
        AND NOT EXISTS (SELECT 1 FROM channel_control_lookup WHERE sequence = inbox.sequence)
        AND NOT EXISTS (
          SELECT 1 FROM channel_control_lookup AS lookup CROSS JOIN channel_inbox AS older USING(sequence)
          WHERE older.acknowledged = 0 AND older.sequence < inbox.sequence AND NOT (${superseded("older")})
            AND older.channel = inbox.channel AND older.conversation_id = inbox.conversation_id
            AND (older.message_id <> inbox.message_id OR older.kind <> 'message' OR inbox.kind NOT IN ('message', 'recall'))
        )
        AND NOT EXISTS (
          SELECT 1 FROM channel_intake_pause AS paused
          WHERE paused.channel = inbox.channel AND inbox.sequence > paused.after_sequence
        )
        AND NOT EXISTS (
          SELECT 1 FROM echo_checks AS pending
          WHERE pending.channel = inbox.channel AND pending.conversation_id = inbox.conversation_id
            AND pending.sequence <= inbox.sequence
        )
        ORDER BY sequence LIMIT ?`).all(Date.now(), limit) as Row[];
      if (!rows.length) return [];
      const head = entry(rows[0]!).message;
      const stamp = Date.now();
      const mark = this.#db.prepare(`UPDATE channel_inbox SET handed_off_at = coalesce(handed_off_at, ?) WHERE sequence = ?`);
      const batch: InboxEntry[] = [];
      for (const row of rows) {
        const value = entry(row);
        if (value.message.channel !== head.channel || value.message.conversationId !== head.conversationId) break;
        mark.run(stamp, row.sequence);
        batch.push({ ...value, handedOffAt: value.handedOffAt ?? stamp, admittedAt: stamp });
      }
      return batch;
    });
  }

  acknowledge(sequences: readonly number[], keepCorrection = false): void {
    this.#transaction(() => {
      const accept = this.#db.prepare(`UPDATE channel_inbox SET acknowledged = 1 WHERE sequence = ? AND handed_off_at IS NOT NULL AND acknowledged = 0`);
      const remove = this.#db.prepare("DELETE FROM channel_control_lookup WHERE sequence = ?");
      const removeCorrection = this.#db.prepare("DELETE FROM channel_correction WHERE sequence = ?");
      for (const sequence of sequences) {
        if (accept.run(sequence).changes) {
          remove.run(sequence);
          if (!keepCorrection) removeCorrection.run(sequence);
        }
      }
    });
  }

  correction(sequence: number): MessageCorrection | undefined {
    const row = this.#db.prepare("SELECT body FROM channel_correction WHERE sequence = ?").get(sequence) as { body: string } | undefined;
    return row && JSON.parse(row.body) as MessageCorrection;
  }

  saveCorrection(sequence: number, correction: MessageCorrection): void {
    this.#db.prepare("INSERT INTO channel_correction (sequence, body) VALUES (?, ?) ON CONFLICT DO NOTHING")
      .run(sequence, JSON.stringify(correction));
  }

  confirmedCorrections(limit: number) {
    const rows = this.#db.prepare(`SELECT inbox.sequence, inbox.body, received_at, stored_at, handed_off_at,
        correction.body AS intent
      FROM channel_correction AS correction JOIN channel_inbox AS inbox USING (sequence)
      JOIN channel_receipt AS receipt ON receipt.id = json_extract(correction.body, '$.receiptId')
      WHERE inbox.acknowledged = 1 AND json_extract(receipt.body, '$.state') IN ('sent', 'recalled', 'failed')
      ORDER BY inbox.sequence LIMIT ?`).all(limit) as (Row & { intent: string })[];
    return rows.map(row => ({ entry: entry(row), correction: JSON.parse(row.intent) as MessageCorrection }));
  }

  finishCorrection(sequence: number): void {
    this.#db.prepare("DELETE FROM channel_correction WHERE sequence = ?").run(sequence);
  }

  recordFailure(sequences: readonly number[], disposition: NonNullable<InboxEntry["disposition"]>): void {
    this.#transaction(() => {
      const mark = this.#db.prepare("UPDATE channel_inbox SET acknowledged = ? WHERE sequence = ? AND handed_off_at IS NOT NULL AND acknowledged = 0");
      for (const sequence of sequences) mark.run(disposition === "refused" ? refused : failed, sequence);
    });
  }

  deferControl(sequence: number, intent: ControlLookup): void {
    this.#db.prepare(`INSERT INTO channel_control_lookup (sequence, intent)
      SELECT sequence, ? FROM channel_inbox WHERE sequence = ? AND acknowledged = 0 AND handed_off_at IS NOT NULL
      ON CONFLICT (sequence) DO NOTHING`).run(JSON.stringify(intent), sequence);
  }

  pendingControl(limit: number, active: readonly number[]) {
    const rows = this.#db.prepare(`SELECT inbox.sequence, body, received_at, stored_at, handed_off_at, intent, result
      FROM channel_control_lookup AS lookup JOIN channel_inbox AS inbox USING(sequence)
      WHERE acknowledged = 0 AND retry_at <= ?
        AND inbox.sequence NOT IN (SELECT value FROM json_each(?))
      ORDER BY inbox.sequence LIMIT ?`).all(Date.now(), JSON.stringify(active), limit) as (Row & { intent: string; result: string | null })[];
    return rows.map(row => ({ entry: entry(row), intent: JSON.parse(row.intent) as ControlLookup,
      result: row.result === null ? undefined : JSON.parse(row.result) as ControlLookupResult }));
  }

  saveControlResult(sequence: number, result: ControlLookupResult): void {
    this.#db.prepare("UPDATE channel_control_lookup SET result = ? WHERE sequence = ? AND result IS NULL")
      .run(JSON.stringify(result), sequence);
  }

  delayControl(sequence: number, retryAt: number): void {
    this.#db.prepare("UPDATE channel_control_lookup SET retry_at = ? WHERE sequence = ?").run(retryAt, sequence);
  }

  currentControlSource(sequence: number): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM channel_inbox AS original WHERE sequence = ? AND acknowledged = 0
      AND (original.kind <> 'message' OR original.sequence = (${currentMessageSequence("original")}))`).get(sequence);
  }

  message(channel: string, conversationId: string, messageId: string, current = false): InboxEntry | undefined {
    const row = this.#db.prepare(`SELECT sequence, body, received_at, stored_at, handed_off_at, acknowledged
      FROM channel_inbox AS version WHERE channel = ? AND conversation_id = ? AND message_id = ?
      AND kind = 'message' AND NOT (${superseded("version", current)})
      ORDER BY sequence DESC LIMIT 1`).get(channel, conversationId, messageId) as Row | undefined;
    return row && entry(row);
  }

  saveMessageAttachments(sequence: number, attachments: NonNullable<InboundMessage["attachments"]>): void {
    this.#db.prepare(`UPDATE channel_inbox AS current SET body = json_set(body, '$.attachments', json(?))
      WHERE current.sequence = ? AND current.kind = 'message' AND current.acknowledged NOT IN (?, ?)
        AND coalesce(json_array_length(json_extract(current.body, '$.attachments')), 0) = 0
        AND current.sequence = (${currentMessageSequence("current")})`).run(JSON.stringify(attachments), sequence, refused, failed);
  }

  receipt(id: string): DeliveryReceipt | undefined {
    const row = this.#db.prepare("SELECT body FROM channel_receipt WHERE id = ?").get(id) as { body: string } | undefined;
    return row && (JSON.parse(row.body) as DeliveryReceipt);
  }

  outbound(channel: string, conversationId: string, match: { messageId: string } | { text: string }): DeliveryReceipt[] {
    const byId = "messageId" in match;
    const criterion = byId ? "json_extract(body, '$.messageId') = ?"
      : "instr(lower(coalesce(json_extract(body, '$.sentText'), '')), lower(?)) > 0";
    const rows = this.#db.prepare("SELECT body FROM channel_receipt WHERE json_extract(body, '$.channel') = ? " +
      "AND json_extract(body, '$.conversationId') = ? AND json_extract(body, '$.messageId') IS NOT NULL " +
      "AND " + criterion + " ORDER BY rowid DESC LIMIT 5")
      .all(channel, conversationId, byId ? match.messageId : match.text) as { body: string }[];
    return rows.map(row => JSON.parse(row.body) as DeliveryReceipt);
  }

  pendingProviderReceipts(after: string, limit: number): string[] {
    const rows = this.#db.prepare(`SELECT id FROM channel_receipt
      WHERE id > ? AND json_extract(body, '$.state') IN ('pending', 'unknown')
        AND json_extract(body, '$.providerId') IS NOT NULL
      ORDER BY id LIMIT ?`).all(after, limit) as { id: string }[];
    return rows.map(row => row.id);
  }

  reserve(receipt: DeliveryReceipt): boolean {
    return this.#db.prepare("INSERT INTO channel_receipt (id, body) VALUES (?, ?) ON CONFLICT DO NOTHING")
      .run(receipt.id, JSON.stringify(receipt)).changes === 1;
  }

  record(receipt: DeliveryReceipt): void {
    this.#transaction(() => {
      this.#db.prepare("UPDATE channel_receipt SET body = ? WHERE id = ?").run(JSON.stringify(receipt), receipt.id);
      if (receipt.messageId) {
        this.#db.prepare(`UPDATE channel_inbox SET body = json_set(body, '$.own', json('true')), acknowledged = 1
          WHERE channel = ? AND conversation_id = ? AND message_id = ? AND kind = 'message' AND acknowledged = 0`)
          .run(receipt.channel, receipt.conversationId, receipt.messageId);
      }
    });
  }

  resourceReceipt(id: string): AttachmentReceipt | undefined {
    const row = this.#db.prepare("SELECT body FROM channel_material WHERE id = ?").get(id) as { body: string } | undefined;
    return row && JSON.parse(row.body) as AttachmentReceipt;
  }

  recordResource(id: string, receipt: AttachmentReceipt): void {
    this.#db.prepare("INSERT INTO channel_material (id, body) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET body = excluded.body")
      .run(id, JSON.stringify(receipt));
  }

  recoveredThrough(channel: string, conversationId: string): number | undefined {
    const row = this.#db.prepare(`SELECT recovered_through FROM channel_cursor
      WHERE channel = ? AND conversation_id = ?`).get(channel, conversationId) as { recovered_through: number } | undefined;
    return row?.recovered_through;
  }

  recovered(channel: string, conversationId: string, through: number, messages: InboundMessage[]): number {
    return this.#transaction(() => {
      const ordered = messages.toSorted((a, b) => a.occurredAt - b.occurredAt);
      let added = 0;
      for (const m of ordered) {
        if (m.channel === channel && m.conversationId === conversationId && this.receive(m)) added += 1;
      }
      this.#db.prepare(`INSERT INTO channel_cursor (channel, conversation_id, recovered_through) VALUES (?, ?, ?)
        ON CONFLICT (channel, conversation_id) DO UPDATE
        SET recovered_through = max(channel_cursor.recovered_through, excluded.recovered_through)`)
        .run(channel, conversationId, through);
      return added;
    });
  }
}
