import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export type FeishuRoom = {
  channelId: string;
  conversationId: string;
  conversationType: "chat" | "chat-room";
  targetKind: "id" | "name";
  target: string;
  name: string;
  writesAuthorized: boolean;
  subscribedAt?: number;
  resolvedName?: string;
  // First-contact addresses retain the verified platform mapping across restarts.
  chatId?: string;
  peerId?: string;
  removed?: true;
};

export function validRoom(row: FeishuRoom) {
  return row && typeof row.channelId === "string" && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(row.channelId)
    && !["web", "dingtalk", "feishu"].includes(row.channelId.toLowerCase())
    && typeof row.conversationId === "string" && (/^oc_[\w-]+$/.test(row.conversationId)
      || row.peerId === row.conversationId && !!row.peerId)
    && (row.peerId === undefined || row.conversationType === "chat" && typeof row.peerId === "string" && /^ou_[\w-]+$/.test(row.peerId))
    && (row.chatId === undefined || !!row.peerId && (row.peerId === row.conversationId || row.chatId === row.conversationId) && typeof row.chatId === "string" && /^oc_[\w-]+$/.test(row.chatId))
    && ["chat", "chat-room"].includes(row.conversationType) && ["id", "name"].includes(row.targetKind)
    && typeof row.target === "string" && !!row.target.trim() && row.target.length <= 512
    && typeof row.name === "string" && row.name.length <= 80 && !(row.target + row.name).includes("\0")
    && (row.subscribedAt === undefined || Number.isSafeInteger(row.subscribedAt) && row.subscribedAt > 0)
    && (row.resolvedName === undefined || typeof row.resolvedName === "string")
    && (row.removed === undefined || row.removed === true && !row.writesAuthorized)
    && typeof row.writesAuthorized === "boolean";
}

// One application owns the transport. A web configuration binds only one verified chat.
export function feishuRooms(directory: string, account: string) {
  const path = join(directory, "feishu-web-subscriptions.json");
  let rows: FeishuRoom[] = [];
  if (existsSync(path)) {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    if (saved.account !== account || !Array.isArray(saved.rows) || !saved.rows.every(validRoom) ||
        new Set(saved.rows.map((r: FeishuRoom) => r.chatId ?? r.conversationId)).size !== saved.rows.length ||
        new Set(saved.rows.map((r: FeishuRoom) => r.peerId ?? r.conversationId)).size !== saved.rows.length ||
        new Set(saved.rows.map((r: FeishuRoom) => r.channelId)).size !== saved.rows.length)
      throw Error("Invalid Feishu subscriptions or changed application");
    rows = saved.rows.map((row: FeishuRoom) => row.chatId ? {...row,conversationId:row.chatId} : row);
  }
  return {
    rows: (): readonly FeishuRoom[] => rows.filter(r => !r.removed),
    // Keep the address reserved for history and future re-enrollment, never its grant.
    bindings: (): readonly FeishuRoom[] => rows,
    save(row: FeishuRoom) {
      if (!validRoom(row) || rows.some(r => r.channelId !== row.channelId &&
          ((row.chatId ?? row.conversationId) === (r.chatId ?? r.conversationId) || row.peerId && r.peerId === row.peerId)))
        throw Error("Conflicting Feishu conversation");
      const next = rows.slice();
      const index = next.findIndex(r => r.channelId === row.channelId);
      if (index === -1) next.push(row);
      else next[index] = row;
      mkdirSync(directory, {recursive:true});
      const temp = path + "." + randomUUID();
      try {
        writeFileSync(temp, JSON.stringify({account, rows:next}), {mode:0o600, flag:"wx"});
        renameSync(temp, path);
      } catch (error) {
        try { unlinkSync(temp); } catch {}
        throw error;
      }
      rows = next;
    }
  };
}
