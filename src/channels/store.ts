import type { Decision } from "../application.ts";
import type { FeishuChannel } from "./feishu.ts";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { AttachmentReceipt, ControlLookup, ControlLookupResult, DeliveryReceipt, InboxEntry, InboundMessage, MessageCorrection } from "./types.ts";

export type RouterReplyRecovery = { draft: string; finding: string; taskId?: string };

type Row = { sequence: number; body: string; received_at: number; stored_at: number; handed_off_at: number | null; acknowledged?: number };
export const echoReceiptWindowMs = 15_000;

const flattenDingTalkLineBreaks = (text: string) => text.trim().replace(/[\t ]*(?:\r?\n[\t ]*)+/gu, " ");

function matchesDingTalkReply(expected: string, observed: string): boolean {
  if (flattenDingTalkLineBreaks(observed) === flattenDingTalkLineBreaks(expected)) return true;
  // DWS renders some Markdown block breaks as zero or multiple spaces.
  // Compare only at the sent line boundaries; whitespace inside a line is content.
  const lines = expected.trim().split(/[\t ]*(?:\r?\n[\t ]*)+/u);
  const rendered = observed.trim();
  if (lines.length > 1) {
    let at = 0;
    const matches = lines.every((line, i) => {
      const before = at;
      if (i) while (rendered[at] === " " || rendered[at] === "\t" || rendered[at] === "\r" || rendered[at] === "\n") at++;
      // A vanished break between ASCII word characters would change the word.
      if (i && at === before && /[a-z0-9]/i.test(lines[i-1]!.at(-1) ?? "") && /^[a-z0-9]/i.test(line)) return false;
      if (!rendered.startsWith(line, at)) return false;
      at += line.length;
      return true;
    });
    if (matches && at === rendered.length) return true;
  }
  // DingTalk can return flattened whitespace and bold in place of inline code in its own quoted echo.
  // Apply only to provider-verified own messages that pass the same-room, exact-quote and time checks.
  if (!/\x60[^\x60\r\n]+\x60/u.test(expected) || !/\*\*[^*\r\n]+\*\*/u.test(observed)) return false;
  const content = (value: string) => value.replace(/[\x60*\s]/gu, "");
  const text = content(expected);
  return !!text && content(observed) === text;
}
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

function unverified(row: string): string {
  return `${row}.kind = 'message' AND (
    coalesce(json_extract(${row}.body, '$.fromChannelAccount'),0) = 1
    OR coalesce(json_extract(${row}.body, '$.sharedDws'),0) = 1
    OR (${row}.channel='dingtalk' AND coalesce(json_extract(${row}.body,'$.senderId'),'')='')
  ) AND json_extract(${row}.body, '$.verifiedInbound') IS NULL
    AND json_extract(${row}.body, '$.own') IS NULL`;
}

function uncheckedEcho(row: string): string {
  return `${row}.acknowledged = 0 AND ${unverified(row)} AND NOT (${superseded(row)})`;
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
  feishu?: FeishuChannel;

  // Include pre-enrollment and pre-upgrade records without rewriting immutable task references.
  #scope(channel: string, id: string) {
    const transport = this.feishu;
    if (!transport || !transport.matches(channel,id)) return {where:"channel = ? AND conversation_id = ?",args:[channel,id]};
    const address = transport.address(id);
    const peer = transport.originalId(address.conversationId);
    return {where:"channel IN (?,?) AND conversation_id IN (?,?)",
      args:[transport.id,address.channel,address.conversationId,peer]};
  }

  assistanceFallbackOverride(): string | null | undefined {
    return (this.#db.prepare("SELECT channel_id FROM channel_assistance_setting WHERE singleton = 1").get() as
      { channel_id: string | null } | undefined)?.channel_id;
  }

  saveAssistanceFallback(channelId: string | null): void {
    this.#db.prepare("INSERT INTO channel_assistance_setting VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET channel_id=excluded.channel_id").run(channelId);
  }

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
      CREATE INDEX IF NOT EXISTS channel_inbox_recent ON channel_inbox (channel, conversation_id, received_at);
      CREATE INDEX IF NOT EXISTS channel_inbox_timeline ON channel_inbox (channel, conversation_id, sequence);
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
      CREATE TABLE IF NOT EXISTS channel_task_failure (
        sequence INTEGER PRIMARY KEY, task_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channel_intake_pause (
        channel TEXT PRIMARY KEY, after_sequence INTEGER NOT NULL, paused_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS channel_assistance_setting (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1), channel_id TEXT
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
    if (!(this.#db.prepare("PRAGMA table_info(channel_inbox)").all() as {name:string}[]).some(column => column.name === "reply_recovery"))
      this.#db.exec("ALTER TABLE channel_inbox ADD COLUMN reply_recovery TEXT");
    if (!(this.#db.prepare("PRAGMA table_info(channel_inbox)").all() as {name:string}[]).some(column => column.name === "router_decision"))
      this.#db.exec("ALTER TABLE channel_inbox ADD COLUMN router_decision TEXT");
    // Older versions only retired queued copies when a late receipt arrived.
    this.#db.exec(`UPDATE channel_inbox AS i SET acknowledged=1, body=json_set(body,'$.own',json('true'))
      WHERE i.kind IN ('message','recall') AND (i.acknowledged<>1 OR json_extract(i.body,'$.own') IS NULL)
        AND (EXISTS (SELECT 1 FROM channel_receipt r WHERE json_extract(r.body,'$.channel')=i.channel
          AND json_extract(r.body,'$.conversationId')=i.conversation_id AND json_extract(r.body,'$.messageId')=i.message_id)
        OR EXISTS (SELECT 1 FROM channel_inbox b WHERE ${sameMessage("i","b")} AND b.kind='message' AND json_extract(b.body,'$.own')=1))`);
  }

  close(): void { this.#db.close(); }

  receive(message: InboundMessage, receivedAt = Date.now(), archiveOnly = false): boolean {
    const own = message.own === true || (message.kind !== "reaction" && this.ownMessage(message));
    const { channel, conversationId, messageId, kind } = message;
    // Feishu can mark an unchanged mention as updated in history. Reuse the current
    // revision so normal deduplication keeps the original queue position and handoff.
    if (kind === "message" && message.revision !== "original" && this.feishu?.matches(channel,conversationId)) {
      const prior = this.message(channel,conversationId,messageId)?.message;
      if (prior && prior.revision !== message.revision && prior.senderId === message.senderId &&
          prior.text === message.text && prior.replyTo === message.replyTo &&
          isDeepStrictEqual(prior.mentions,message.mentions) && isDeepStrictEqual(prior.attachments,message.attachments))
        message = {...message,revision:prior.revision};
    }
    const {revision} = message;
    if (this.feishu?.binding(channel) === conversationId) {
      const peer = this.feishu.originalId(conversationId);
      if (this.#db.prepare(`SELECT 1 FROM channel_inbox WHERE channel='feishu' AND conversation_id IN (?,?)
        AND message_id=? AND kind=? AND revision=?`).get(conversationId,peer,messageId,kind,revision)) return false;
    }
    const stored = own ? { ...message, own: true } : message;
    const inserted = this.#db.prepare(`INSERT INTO channel_inbox
      (channel, conversation_id, message_id, kind, revision, body, received_at, stored_at, acknowledged)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (channel, conversation_id, message_id, kind, revision) DO UPDATE
        SET body = json_set(channel_inbox.body, '$.own', json('true')), acknowledged = 1
      WHERE json_extract(excluded.body, '$.own') = 1 AND channel_inbox.acknowledged = 0`)
      .run(channel, conversationId, messageId, kind, revision, JSON.stringify(stored), receivedAt, Date.now(), Number(own || archiveOnly));
    if ((channel === "feishu" || this.feishu?.binding(channel)) && !inserted.changes && message.forwardedChat) this.enrichForwardedChat(message);
    // History can arrive without a type before the live event. Enrich without redelivering.
    if (message.conversationType && (inserted.changes === 0 || own)) {
      this.#db.prepare(`UPDATE channel_inbox SET body = json_set(body, '$.conversationType', ?)
        WHERE channel=? AND conversation_id=? AND message_id=? AND kind=? AND revision=?
          AND (json_extract(body, '$.conversationType') IS NULL
            OR (json_extract(body, '$.conversationType') = 'chat' AND ? = 'chat-room'))`)
        .run(message.conversationType, channel, conversationId, messageId, kind, revision, message.conversationType);
    }
    if (kind === "recall") this.#db.prepare("UPDATE channel_receipt SET body = json_set(json_remove(body, '$.recallFailure'), '$.state', 'recalled') " +
      "WHERE json_extract(body, '$.channel') = ? AND json_extract(body, '$.conversationId') = ? " +
      "AND json_extract(body, '$.messageId') = ? AND json_extract(body, '$.state') IN ('sent', 'recall-unknown')")
      .run(channel, conversationId, messageId);
    if (own && kind === "message") this.markOwn(message);
    if (inserted.changes === 1 && message.own && kind === "message") this.#bindObservedSend(message, receivedAt);
    if (inserted.changes !== 1 || own || archiveOnly) return false;
    if (kind === "reaction") return true;
    const archived = this.#db.prepare(`UPDATE channel_inbox AS inbox SET acknowledged = 1
      WHERE channel = ? AND conversation_id = ? AND message_id = ? AND acknowledged = 0 AND handed_off_at IS NULL
        AND (${superseded("inbox")}) RETURNING sequence`).all(channel, conversationId, messageId);
    return !archived.some(row => row.sequence === Number(inserted.lastInsertRowid));
  }

  markOwn({ channel, conversationId, messageId }: Pick<InboundMessage, "channel" | "conversationId" | "messageId">): void {
    this.#db.prepare(`UPDATE channel_inbox SET body = json_set(body, '$.own', json('true')), acknowledged = 1
      WHERE channel = ? AND conversation_id = ? AND message_id = ? AND kind IN ('message','recall')`)
      .run(channel, conversationId, messageId);
  }

  #hasReceipt({ channel, conversationId, messageId }: Pick<InboundMessage, "channel" | "conversationId" | "messageId">): boolean {
    return !!this.#db.prepare(`SELECT 1 FROM channel_receipt
      WHERE json_extract(body, '$.channel') = ?
        AND json_extract(body, '$.conversationId') = ?
        AND json_extract(body, '$.messageId') = ?
      LIMIT 1`).get(channel, conversationId, messageId);
  }

  ownMessage(ref: Pick<InboundMessage, "channel" | "conversationId" | "messageId">): boolean {
    if (this.feishu?.binding(ref.channel) === ref.conversationId) {
      const peer = this.feishu.originalId(ref.conversationId);
      if (this.#hasReceipt({...ref,channel:"feishu"}) || peer !== ref.conversationId && this.#hasReceipt({...ref,channel:"feishu",conversationId:peer})) return true;
    }
    return this.#hasReceipt(ref) || !!this.#db.prepare(`SELECT 1 FROM channel_inbox WHERE channel=? AND conversation_id=? AND message_id=?
        AND kind='message' AND json_extract(body,'$.own')=1 LIMIT 1`)
      .get(ref.channel, ref.conversationId, ref.messageId);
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

  archiveFeishuBinding(channel: string, conversationId:string) {
    const scope = this.#scope(channel,conversationId);
    this.#transaction(() => {
      this.#db.prepare(`UPDATE channel_inbox SET acknowledged=1 WHERE ${scope.where} AND acknowledged=0 AND handed_off_at IS NULL`).run(...scope.args);
      this.#db.prepare("DELETE FROM channel_intake_pause WHERE channel=?").run(channel);
    });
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


  // Read sender metadata only, without replaying or moving the inbox cursor.
  observedContactSenders(after: number, limit = 200): { sequence: number; channel: string; id: string; name: string }[] {
    return this.#db.prepare(`SELECT sequence, channel, json_extract(body, '$.senderId') id, json_extract(body, '$.senderName') name
      FROM channel_inbox WHERE sequence > ? AND kind = 'message' AND channel <> 'web'
        AND coalesce(json_extract(body, '$.own'), 0) = 0 AND coalesce(json_extract(body, '$.fromChannelAccount'), 0) = 0 AND coalesce(json_extract(body,'$.sharedDws'),0)=0
        AND json_type(body, '$.senderId') = 'text' AND json_type(body, '$.senderName') = 'text'
      ORDER BY sequence LIMIT ?`).all(after, limit) as
      { sequence: number; channel: string; id: string; name: string }[];
  }

  conversationType(channel: string, conversationId: string) {
    // Conflicting evidence must not make a group eligible for private delivery.
    const scope = this.#scope(channel,conversationId);
    const row = this.#db.prepare(`SELECT json_extract(body, '$.conversationType') AS type
      FROM channel_inbox WHERE ${scope.where} AND type IN ('chat', 'chat-room')
      ORDER BY type = 'chat-room' DESC LIMIT 1`).get(...scope.args) as
      { type: "chat" | "chat-room" } | undefined;
    return row?.type;
  }

  conversationSummaries() {
    const rows = this.#db.prepare(`SELECT channel, conversation_id, max(received_at) updated_at
      FROM channel_inbox GROUP BY channel, conversation_id ORDER BY updated_at DESC`).all() as
      { channel: string; conversation_id: string; updated_at: number }[];
    return rows.map(row => ({ channel: row.channel, conversationId: row.conversation_id, updatedAt: row.updated_at }));
  }

  conversationUpdatedAt(channel: string, conversationId?: string): number | undefined {
    const {where,args} = conversationId === undefined ? {where:"channel = ?",args:[channel]} : this.#scope(channel,conversationId);
    const row = this.#db.prepare("SELECT max(received_at) AS updated_at FROM channel_inbox WHERE "+where).get(...args) as {updated_at:number|null};
    return row.updated_at ?? undefined;
  }

  conversationAnchor(channel: string, conversationId: string): { messageId: string; sequence: number } | undefined {
    const scope = this.#scope(channel,conversationId);
    return this.#db.prepare(`SELECT sequence, message_id AS messageId FROM channel_inbox AS inbox
      WHERE ${scope.where} AND kind='message' AND NOT (${superseded("inbox")})
      ORDER BY sequence DESC LIMIT 1`).get(...scope.args) as { messageId: string; sequence: number } | undefined;
  }

  conversationMessages(channel: string, conversationId: string | undefined, offset: number, limit: number, at?: number) {
    const {where,args:scope} = conversationId === undefined ? {where:"channel = ?",args:[channel]} : this.#scope(channel,conversationId);
    const params = [...scope, at ?? Number.MAX_SAFE_INTEGER];
    const filter = `${where} AND sequence <= ? AND kind = 'message'
      AND NOT (${superseded("inbox")})`;
    const { total } = this.#db.prepare(`SELECT count(*) AS total FROM channel_inbox AS inbox WHERE ${filter}`).get(...params) as {total:number};
    const { revision } = this.#db.prepare(`SELECT coalesce(max(sequence), 0) AS revision FROM channel_inbox WHERE ${where}`)
      .get(...scope) as {revision:number};
    const rows = this.#db.prepare(`SELECT sequence, body, received_at, stored_at, handed_off_at, acknowledged
      FROM channel_inbox AS inbox WHERE ${filter} ORDER BY sequence DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Row[];
    return { items: rows.map(entry), total, revision };
  }

  isRecalled(channel: string, conversationId: string, messageId: string): boolean {
    const scope = this.#scope(channel,conversationId);
    return !!this.#db.prepare(`SELECT 1 FROM channel_inbox
      WHERE ${scope.where} AND message_id=? AND kind='recall' LIMIT 1`)
      .get(...scope.args, messageId);
  }

  assistanceCandidates(channel: string, conversationId: string, senderId: string | undefined, from: number, through: number, requestMessageId: string) {
    const rows = this.#db.prepare(`SELECT sequence, body, received_at, stored_at, handed_off_at, acknowledged
      FROM channel_inbox AS inbox
      WHERE channel = ? AND conversation_id = ? AND kind = 'message' AND acknowledged IN (0, 1)
      AND ${senderId ? "json_extract(body,'$.senderId') = ?" : "json_extract(body,'$.replyTo') = ? AND coalesce(json_extract(body,'$.fromChannelAccount'),0) = 0"} AND coalesce(json_extract(body,'$.own'),0) = 0
      AND NOT (${unverified("inbox")}) AND json_extract(body,'$.occurredAt') BETWEEN ? AND ? AND NOT (${superseded("inbox")})
      ORDER BY CASE WHEN json_extract(body,'$.replyTo') = ? THEN 0 ELSE 1 END, sequence DESC LIMIT 24`)
      .all(channel, conversationId, senderId ?? requestMessageId, from, through, requestMessageId) as Row[];
    return rows.map(row => entry(row).message);
  }

  recentBefore(current: InboxEntry, limit: number, windowMs: number, scope: "sender" | "conversation" = "sender"): InboxEntry[] {
    const { channel, conversationId, senderId } = current.message;
    if (scope === "sender" && !senderId) return [];
    const senderFilter = scope === "sender" ? "AND json_extract(body, '$.senderId') = ? AND coalesce(json_extract(body, '$.own'), 0) = 0" : "";
    const rows = this.#db.prepare(`SELECT sequence, body, received_at, stored_at, handed_off_at, acknowledged
      FROM channel_inbox AS inbox WHERE channel = ? AND conversation_id = ? AND sequence < ?
      AND received_at >= ? AND kind = 'message' AND acknowledged IN (0, 1)
      ${senderFilter} AND NOT (${unverified("inbox")})
      AND NOT (${superseded("inbox")}) ORDER BY sequence DESC LIMIT ?`)
      .all(channel, conversationId, current.sequence, current.receivedAt - windowMs, ...(scope === "sender" ? [senderId] : []), limit) as Row[];
    return rows.map(entry).reverse();
  }

  consoleInbox(offset: number, limit: number, status: string | null) {
    const filter = `acknowledged = 0 AND NOT (${superseded("inbox")})`;
    const counts = this.#db.prepare(`SELECT count(handed_off_at) processing,
      count(*) - count(handed_off_at) waiting FROM channel_inbox AS inbox WHERE ${filter}`).get() as
      {processing:number; waiting:number};
    const state = status === "processing" ? " AND handed_off_at IS NOT NULL"
      : status === "waiting" ? " AND handed_off_at IS NULL" : "";
    const rows = this.#db.prepare(`SELECT sequence, body, received_at, stored_at, handed_off_at, acknowledged
      FROM channel_inbox AS inbox WHERE ${filter}${state} ORDER BY sequence LIMIT ? OFFSET ?`)
      .all(limit, offset) as Row[];
    return { items: rows.map(entry), counts, total: status === "processing" ? counts.processing
      : status === "waiting" ? counts.waiting : counts.processing + counts.waiting };
  }

  pendingCount(): number {
    return (this.#db.prepare(`SELECT count(*) AS count FROM channel_inbox AS inbox
      WHERE acknowledged = 0 AND NOT (${superseded("inbox")})`).get() as { count: number }).count;
  }

  pendingEchoChecks(channels: readonly string[], active: readonly number[], limit: number): InboxEntry[] {
    return (this.#db.prepare(`SELECT sequence, body, received_at, stored_at, handed_off_at, acknowledged
      FROM channel_inbox AS inbox WHERE ${uncheckedEcho("inbox")} AND coalesce(json_extract(inbox.body, '$.echoRetryAt'),0) <= ?
        AND channel IN (SELECT value FROM json_each(?)) AND sequence NOT IN (SELECT value FROM json_each(?))
      ORDER BY sequence LIMIT ?`).all(Date.now(), JSON.stringify(channels), JSON.stringify(active), limit) as Row[]).map(entry);
  }

  // DWS identifies a client, not an agent. Only this installation's outbound
  // ledger can establish ownership. Use provider creation time for late history.
  resolveSharedSend(message: InboundMessage, receivedAt?: number): InboundMessage | undefined {
    if (!message.sharedDws) return message;
    if (this.ownMessage(message)) return { ...message, own: true };
    const rows = this.#db.prepare(`SELECT body FROM channel_receipt WHERE
      json_extract(body,'$.channel')=? AND json_extract(body,'$.conversationId')=?
      AND json_extract(body,'$.state') IN ('pending','unknown') AND json_extract(body,'$.messageId') IS NULL`)
      .all(message.channel, message.conversationId) as Pick<Row, "body">[];
    const candidates = rows.map(row => JSON.parse(row.body) as DeliveryReceipt).filter(r => {
      const start = r.submittedAt ?? (r.echoCheckUntil && r.echoCheckUntil - echoReceiptWindowMs);
      if (!start) return !!r.originalReplyTo && r.originalReplyTo === message.replyTo;
      if (r.submittedAt && !r.returnedAt && message.occurredAt >= start - 999) return true;
      const near = (at: number) => at >= start - 999 && (r.state === "pending" || at <= Math.max(start + echoReceiptWindowMs, r.returnedAt ?? 0));
      if (r.originalReplyTo && message.replyTo && r.originalReplyTo !== message.replyTo) return false;
      if (message.occurredAt >= start - 999 && r.sentText && matchesDingTalkReply(r.sentText, message.text) &&
          r.originalReplyTo && r.originalReplyTo === message.replyTo) return true;
      return near(message.occurredAt) || (message.origin === "live" && receivedAt && near(receivedAt));
    });
    if (!candidates.length) return message;
    const [one] = candidates;
    if (candidates.length === 1 && one && !one.providerId && (!one.submittedAt || one.returnedAt) && one.sentText && one.originalReplyTo &&
        one.originalReplyTo === message.replyTo && (!message.replyToConversationId || message.replyToConversationId === message.conversationId)
        && one.echoCheckUntil && (message.occurredAt <= one.echoCheckUntil || (message.origin === "live" && receivedAt && receivedAt <= one.echoCheckUntil))
        && matchesDingTalkReply(one.sentText, message.text))
      return { ...message, own: true };
    // A conflicting send may still produce a different ID. Never infer ownership
    // from text, or release an ambiguous DWS event merely because time passed.
    return;
  }

  finishEchoCheck(sequence: number, checked?: InboundMessage): void {
    const source = this.#db.prepare(`SELECT body, received_at FROM channel_inbox WHERE sequence=? AND acknowledged=0`)
      .get(sequence) as Pick<Row, "body" | "received_at"> | undefined;
    if (!source) return;
    const original = JSON.parse(source.body) as InboundMessage;
    if (checked && (checked.channel !== original.channel || checked.conversationId !== original.conversationId ||
        checked.messageId !== original.messageId)) return;
    const verified = checked && this.resolveSharedSend({...checked, origin: original.origin}, source.received_at);
    if (!verified || (!verified.own && !verified.senderId)) {
      this.#db.prepare(`UPDATE channel_inbox SET body=json_set(body,'$.echoRetryAt',?)
        WHERE sequence=? AND acknowledged=0`).run(Date.now()+10_000, sequence);
      return;
    }
    if (verified.own) {
      this.markOwn(verified);
      this.#bindObservedSend(original, source.received_at);
      return;
    }
    this.#db.prepare(`UPDATE channel_inbox SET body=json_patch(body,?)
      WHERE sequence=? AND acknowledged=0 AND channel=? AND conversation_id=? AND message_id=?`)
      .run(JSON.stringify({ verifiedInbound: true, senderId: verified.senderId, echoRetryAt: null,
        fromChannelAccount: verified.fromChannelAccount ?? null, sharedDws: verified.sharedDws ?? null }), sequence,
        verified.channel, verified.conversationId, verified.messageId);
  }

  #bindObservedSend(message: InboundMessage, receivedAt: number): void {
    // Only provider-verified Bot messages reach here. Text alone never proves ownership.
    if (message.channel !== "dingtalk" || message.origin !== "live" || !message.text.trim() || this.#hasReceipt(message) ||
        (message.replyToConversationId && message.replyToConversationId !== message.conversationId)) return;
    const candidates = this.#db.prepare(`SELECT body FROM channel_receipt
      WHERE json_extract(body, '$.channel') = ? AND json_extract(body, '$.conversationId') = ?
      AND json_extract(body, '$.state') IN ('pending', 'unknown') AND json_extract(body, '$.messageId') IS NULL
      AND json_extract(body, '$.providerId') IS NULL
      AND json_extract(body, '$.echoCheckUntil') > ? AND json_extract(body, '$.echoCheckUntil') <= ?
      AND json_extract(body, '$.originalReplyTo') IS ? LIMIT 201`)
      .all(message.channel, message.conversationId, receivedAt, receivedAt + echoReceiptWindowMs,
        message.replyTo ?? null) as Pick<Row, "body">[];
    if (candidates.length > 200) return;
    const matching = candidates.map(row => JSON.parse(row.body) as DeliveryReceipt).filter(receipt =>
      receipt.sentText && matchesDingTalkReply(receipt.sentText, message.text));
    if (matching.length !== 1) return;
    const { echoCheckUntil: _expires, ...receipt } = matching[0]!;
    this.record({ ...receipt, state: "sent", messageId: message.messageId });
  }

  nextBatch(limit: number, _echoChannels: readonly string[] = [], active: readonly number[] = []): InboxEntry[] {
    if (!Number.isSafeInteger(limit) || limit < 1) return [];
    return this.#transaction(() => {
      const rows = this.#db.prepare(`WITH echo_checks AS MATERIALIZED (
        SELECT waiting.sequence, waiting.channel, waiting.conversation_id, 0 checking
        FROM channel_inbox AS waiting JOIN channel_receipt AS receipt
          ON json_extract(receipt.body, '$.channel') = waiting.channel
            AND json_extract(receipt.body, '$.conversationId') = waiting.conversation_id
        WHERE waiting.acknowledged = 0 AND waiting.kind = 'message' AND NOT (${superseded("waiting")})
          AND json_extract(waiting.body, '$.fromChannelAccount') = 1
          AND json_extract(receipt.body, '$.state') IN ('pending', 'unknown')
          AND json_extract(receipt.body, '$.echoCheckUntil') > ?
          AND waiting.received_at >= json_extract(receipt.body, '$.echoCheckUntil') - ${echoReceiptWindowMs}
          AND trim(json_extract(receipt.body, '$.sentText')) = trim(json_extract(waiting.body, '$.text'))
        UNION ALL
        SELECT waiting.sequence, waiting.channel, waiting.conversation_id, json_extract(waiting.body,'$.echoRetryAt') IS NULL FROM channel_inbox AS waiting
        WHERE ${uncheckedEcho("waiting")}
      ) SELECT sequence, body, received_at, stored_at, handed_off_at
        FROM channel_inbox AS inbox
        WHERE acknowledged = 0 AND NOT (${superseded("inbox")})
        AND (inbox.handed_off_at IS NULL OR inbox.router_decision IS NOT NULL)
        AND inbox.sequence NOT IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM channel_control_lookup WHERE sequence = inbox.sequence)
        AND NOT EXISTS (
          SELECT 1 FROM channel_control_lookup AS lookup CROSS JOIN channel_inbox AS older USING(sequence)
          WHERE older.acknowledged = 0 AND older.sequence < inbox.sequence AND NOT (${superseded("older")})
            AND older.channel = inbox.channel AND older.conversation_id = inbox.conversation_id
            AND (older.message_id <> inbox.message_id OR older.kind <> 'message' OR inbox.kind NOT IN ('message', 'recall'))
        )
        AND NOT EXISTS (
          SELECT 1 FROM channel_intake_pause AS paused
          WHERE (paused.channel = inbox.channel OR (paused.channel='feishu' AND inbox.channel IN (SELECT value FROM json_each(?))))
            AND inbox.sequence > paused.after_sequence
        )
        AND NOT EXISTS (
          SELECT 1 FROM echo_checks AS pending
          WHERE pending.channel = inbox.channel AND pending.conversation_id = inbox.conversation_id
            AND (pending.sequence = inbox.sequence OR (pending.sequence < inbox.sequence AND pending.checking))
        )
        ORDER BY sequence LIMIT ?`).all(Date.now(), JSON.stringify(active), JSON.stringify(this.feishu?.channelIds ?? []), limit) as Row[];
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
      const accept = this.#db.prepare(`UPDATE channel_inbox AS inbox SET acknowledged = 1, reply_recovery = NULL, router_decision = NULL
        WHERE sequence = ? AND acknowledged = 0 AND (handed_off_at IS NOT NULL OR EXISTS (SELECT 1 FROM channel_control_lookup WHERE sequence = inbox.sequence))`);
      const remove = this.#db.prepare("DELETE FROM channel_control_lookup WHERE sequence = ?");
      const removeCorrection = this.#db.prepare("DELETE FROM channel_correction WHERE sequence = ?");
      const removeTaskFailure = this.#db.prepare("DELETE FROM channel_task_failure WHERE sequence = ?");
      for (const sequence of sequences) {
        if (accept.run(sequence).changes) {
          remove.run(sequence);
          removeTaskFailure.run(sequence);
          if (!keepCorrection) removeCorrection.run(sequence);
        }
      }
    });
  }

  recoverUnfinishedHandoffs(sequences?: readonly number[]): number {
    if (sequences?.length === 0) return 0;
    return Number(this.#db.prepare(`UPDATE channel_inbox AS inbox SET handed_off_at = NULL
      WHERE acknowledged = 0 AND handed_off_at IS NOT NULL AND router_decision IS NULL
        AND NOT EXISTS (SELECT 1 FROM channel_control_lookup WHERE sequence = inbox.sequence)
        ${sequences ? "AND sequence IN (SELECT value FROM json_each(?))" : ""}`).run(...(sequences ? [JSON.stringify(sequences)] : [])).changes);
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
      WHERE inbox.acknowledged = 1 AND json_extract(inbox.body,'$.own') IS NULL AND NOT (${unverified("inbox")}) AND json_extract(receipt.body, '$.state') IN ('sent', 'recalled', 'failed')
      ORDER BY inbox.sequence LIMIT ?`).all(limit) as (Row & { intent: string })[];
    return rows.map(row => ({ entry: entry(row), correction: JSON.parse(row.intent) as MessageCorrection }));
  }

  finishCorrection(sequence: number): void {
    this.#db.prepare("DELETE FROM channel_correction WHERE sequence = ?").run(sequence);
  }

  recordFailure(sequences: readonly number[], disposition: NonNullable<InboxEntry["disposition"]>, replyRecovery?: RouterReplyRecovery, taskId?: string): void {
    this.#transaction(() => {
      const mark = this.#db.prepare(`UPDATE channel_inbox AS inbox SET acknowledged = ?, reply_recovery = ?
        WHERE sequence = ? AND acknowledged = 0 AND (handed_off_at IS NOT NULL OR EXISTS (SELECT 1 FROM channel_control_lookup WHERE sequence = inbox.sequence))`);
      const removeTaskFailure = this.#db.prepare("DELETE FROM channel_task_failure WHERE sequence = ?");
      const saveTaskFailure = this.#db.prepare("INSERT INTO channel_task_failure(sequence, task_id) VALUES (?, ?) ON CONFLICT(sequence) DO UPDATE SET task_id=excluded.task_id");
      for (const sequence of sequences) {
        mark.run(disposition === "refused" ? refused : failed, replyRecovery ? JSON.stringify(replyRecovery) : null, sequence);
        removeTaskFailure.run(sequence);
        if (disposition === "failed" && taskId) saveTaskFailure.run(sequence, taskId);
      }
    });
  }

  /** Requeue failed inbound messages when their original task is resumed. */
  requeueFailedForTask(taskId: string): number {
    return Number(this.#db.prepare(`UPDATE channel_inbox AS inbox SET acknowledged = 0, reply_recovery = NULL,
      handed_off_at = CASE WHEN EXISTS (SELECT 1 FROM channel_control_lookup WHERE sequence = inbox.sequence) THEN handed_off_at ELSE NULL END
      WHERE inbox.acknowledged = ? AND EXISTS (SELECT 1 FROM channel_task_failure f
        WHERE f.sequence = inbox.sequence AND f.task_id = ?)` ).run(failed, taskId).changes);
  }

  failedTaskIds(): string[] {
    const rows = this.#db.prepare(`SELECT DISTINCT f.task_id FROM channel_task_failure f
      JOIN channel_inbox inbox ON inbox.sequence=f.sequence WHERE inbox.acknowledged=?`).all(failed) as {task_id:string}[];
    return rows.map(row => row.task_id).filter(Boolean);
  }

  queueRejectedRouterReplies(): void {
    this.#db.prepare(`UPDATE channel_inbox AS inbox SET acknowledged = 0,
      handed_off_at = CASE WHEN EXISTS (SELECT 1 FROM channel_control_lookup WHERE sequence = inbox.sequence) THEN handed_off_at ELSE NULL END
      WHERE acknowledged = ? AND reply_recovery IS NOT NULL AND NOT (` +
      superseded("inbox") + ")").run(failed);
  }

  rejectedRouterReply(sequence: number): RouterReplyRecovery | undefined {
    const row = this.#db.prepare("SELECT reply_recovery FROM channel_inbox WHERE sequence = ?").get(sequence) as {reply_recovery:string|null} | undefined;
    return row?.reply_recovery ? JSON.parse(row.reply_recovery) as RouterReplyRecovery : undefined;
  }

  // Routing is a completed model decision even while the original Lead is still
  // receiving its preceding assignment. Retain it on the existing inbox entry.
  saveRouterDecision(sequence: number, decision: Decision): void {
    this.#db.prepare("UPDATE channel_inbox SET router_decision = ? WHERE sequence = ? AND acknowledged = 0 AND router_decision IS NULL")
      .run(JSON.stringify(decision), sequence);
  }

  pendingRouterDecisions(): Map<number, Decision> {
    const rows = this.#db.prepare("SELECT sequence, router_decision FROM channel_inbox WHERE acknowledged = 0 AND router_decision IS NOT NULL")
      .all() as {sequence:number;router_decision:string}[];
    return new Map(rows.map(row => [row.sequence, JSON.parse(row.router_decision) as Decision]));
  }

  deferControl(sequence: number, intent: ControlLookup): void {
    this.#db.prepare(`INSERT INTO channel_control_lookup (sequence, intent)
      SELECT sequence, ? FROM channel_inbox WHERE sequence = ? AND acknowledged = 0 AND handed_off_at IS NOT NULL
      ON CONFLICT (sequence) DO NOTHING`).run(JSON.stringify(intent), sequence);
  }

  pendingControl(limit: number, active: readonly number[]) {
    const rows = this.#db.prepare(`SELECT inbox.sequence, body, received_at, stored_at, handed_off_at, intent, result
      FROM channel_control_lookup AS lookup JOIN channel_inbox AS inbox USING(sequence)
      WHERE acknowledged = 0 AND NOT (${unverified("inbox")}) AND retry_at <= ?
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
      AND NOT (${unverified("original")}) AND (original.kind <> 'message' OR original.sequence = (${currentMessageSequence("original")}))`).get(sequence);
  }

  message(channel: string, conversationId: string, messageId: string, current = false): InboxEntry | undefined {
    const scope = this.#scope(channel,conversationId);
    const row = this.#db.prepare(`SELECT sequence, body, received_at, stored_at, handed_off_at, acknowledged
      FROM channel_inbox AS version WHERE ${scope.where} AND message_id = ?
      AND kind = 'message' AND NOT (${superseded("version", current)})
      ORDER BY sequence DESC LIMIT 1`).get(...scope.args, messageId) as Row | undefined;
    return row && entry(row);
  }

  saveMessageAttachments(sequence: number, attachments: NonNullable<InboundMessage["attachments"]>): void {
    this.#db.prepare(`UPDATE channel_inbox AS current SET body = json_set(body, '$.attachments', json(?))
      WHERE current.sequence = ? AND current.kind = 'message' AND current.acknowledged NOT IN (?, ?)
        AND coalesce(json_array_length(json_extract(current.body, '$.attachments')), 0) = 0
        AND current.sequence = (${currentMessageSequence("current")})`).run(JSON.stringify(attachments), sequence, refused, failed);
  }

  feishuPeers() {
    return this.#db.prepare(`SELECT DISTINCT conversation_id AS chatId, json_extract(body,'$.senderId') AS peerId
      FROM channel_inbox WHERE channel='feishu' AND kind='message' AND conversation_id GLOB 'oc_*'
        AND json_extract(body,'$.conversationType')='chat' AND json_extract(body,'$.senderId') GLOB 'ou_*'
        AND (json_extract(body,'$.privateConversation') IS NULL OR json_extract(body,'$.peerId')=json_extract(body,'$.senderId'))
        AND coalesce(json_extract(body,'$.own'),0)=0`).all() as {chatId:string; peerId:string}[];
  }

  recentFeishuReceipts(conversationId: string): DeliveryReceipt[] {
    const address = this.feishu?.address(conversationId);
    const rows = this.#db.prepare(`SELECT body FROM channel_receipt WHERE json_extract(body, '$.channel') IN ('feishu',?)
      AND json_extract(body, '$.conversationId') IN (?,?) ORDER BY rowid DESC LIMIT 20`)
      .all(address?.channel ?? "feishu",conversationId,this.feishu?.originalId(conversationId) ?? conversationId) as {body:string}[];
    return rows.map(row => JSON.parse(row.body) as DeliveryReceipt);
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

  replyReceipt(match: { channel: string; conversationId: string; replySourceId: string; originalReplyTo?: string; sentText: string }): DeliveryReceipt | undefined {
    const row = this.#db.prepare(`SELECT body FROM channel_receipt
      WHERE json_extract(body, '$.channel') = ?
        AND json_extract(body, '$.conversationId') = ?
        AND json_extract(body, '$.replySourceId') = ?
        AND coalesce(json_extract(body, '$.originalReplyTo'), '') = ?
        AND json_extract(body, '$.sentText') = ?
        AND json_extract(body, '$.state') IN ('pending', 'unknown', 'sent')
      ORDER BY rowid DESC LIMIT 1`).get(
      match.channel, match.conversationId, match.replySourceId, match.originalReplyTo ?? '', match.sentText
    ) as { body: string } | undefined;
    return row && (JSON.parse(row.body) as DeliveryReceipt);
  }

  confirmObservedReply(id: string, text: string, sentAt: number): DeliveryReceipt | undefined {
    const prior = this.receipt(id);
    if (!prior || prior.channel !== "dingtalk" || prior.state !== "unknown" || prior.messageId || prior.providerId ||
        !prior.originalReplyTo || !text.trim() || !Number.isSafeInteger(sentAt)) return;
    const candidates = this.#db.prepare(`SELECT inbox.message_id, json_extract(inbox.body, '$.text') text FROM channel_inbox AS inbox
      WHERE channel = ? AND conversation_id = ? AND kind = 'message' AND NOT (${superseded("inbox")})
        AND received_at >= ? AND received_at <= ? AND json_extract(body, '$.own') = 1
        AND json_extract(body, '$.replyTo') = ?
        AND coalesce(json_extract(body, '$.replyToConversationId'), conversation_id) = conversation_id
        LIMIT 201`).all(
      prior.channel, prior.conversationId, sentAt, sentAt + echoReceiptWindowMs, prior.originalReplyTo
    ) as { message_id: string; text: string | null }[];
    if (candidates.length > 200) return;
    const matching = candidates.filter(candidate => candidate.text && matchesDingTalkReply(text, candidate.text));
    const messageId = this.#uniqueHistoricalOwnReply(prior, sentAt)
      ?? (matching.length === 1 ? matching[0]?.message_id : undefined);
    if (!messageId || this.#hasReceipt({ channel: prior.channel, conversationId: prior.conversationId, messageId })) return;
    const { echoCheckUntil: _expires, ...retained } = prior;
    const confirmed: DeliveryReceipt = { ...retained, state: "sent", messageId, sentText: text };
    this.record(confirmed);
    return confirmed;
  }

  #uniqueHistoricalOwnReply(prior: DeliveryReceipt, sentAt: number): string | undefined {
    // Backfill can be late and render a different body. Use the provider's own-message
    // decision, reply target and original creation time, never the backfill arrival time.
    const until = prior.echoCheckUntil;
    if (!until || !prior.sentText?.trim() || !prior.originalReplyTo) return;
    const start = sentAt - 999; // Provider timestamps can be truncated to seconds.
    const rows = this.#db.prepare(`SELECT inbox.message_id, json_extract(inbox.body, '$.origin') origin
      FROM channel_inbox AS inbox
      WHERE channel=? AND conversation_id=? AND kind='message' AND NOT (${superseded("inbox")})
        AND received_at>=? AND json_extract(body, '$.own')=1
        AND json_extract(body, '$.replyTo')=?
        AND coalesce(json_extract(body, '$.replyToConversationId'), conversation_id)=conversation_id
        AND json_extract(body, '$.occurredAt') BETWEEN ? AND ?
        AND trim(coalesce(json_extract(body, '$.text'), '')) <> ''
      LIMIT 2`).all(prior.channel, prior.conversationId, sentAt, prior.originalReplyTo, start, until) as
        {message_id: string; origin: string}[];
    if (rows.length !== 1 || rows[0]!.origin !== "history") return;
    const competing = this.#db.prepare(`SELECT 1 FROM channel_receipt WHERE id<>?
      AND json_extract(body, '$.channel')=? AND json_extract(body, '$.conversationId')=?
      AND json_extract(body, '$.originalReplyTo')=?
      AND json_extract(body, '$.state') IN ('pending','unknown')
      AND json_extract(body, '$.echoCheckUntil') BETWEEN ? AND ? LIMIT 1`)
      .get(prior.id, prior.channel, prior.conversationId, prior.originalReplyTo, start, until + echoReceiptWindowMs);
    return competing ? undefined : rows[0]!.message_id;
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
      if (receipt.messageId) this.markOwn({ ...receipt, messageId: receipt.messageId });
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

  enrichForwardedChat(message: InboundMessage): void {
    const count = message.forwardedChatCount ?? 0;
    if (!message.forwardedChat || !count) return;
    this.#db.prepare(`UPDATE channel_inbox
      SET body = json_set(body, '$.text', ?, '$.forwardedChat', json('true'), '$.forwardedChatCount', ?)
      WHERE channel = ? AND conversation_id = ? AND message_id = ? AND kind = 'message' AND revision = ?
        AND coalesce(json_extract(body, '$.forwardedChatCount'), 0) < ?`)
      .run(message.text, count, message.channel, message.conversationId, message.messageId, message.revision, count);
  }

  recoveredThrough(channel: string, conversationId: string): number | undefined {
    const scope = this.#scope(channel,conversationId);
    const row = this.#db.prepare(`SELECT recovered_through FROM channel_cursor
      WHERE ${scope.where} ORDER BY recovered_through DESC LIMIT 1`).get(...scope.args) as { recovered_through: number } | undefined;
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
