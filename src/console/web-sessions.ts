import { workCompletion } from "../work-result.ts";
import { nativePeerBodies } from "../native-peer.ts";
import { createHash } from "node:crypto";
import { open, readdir, lstat, readFile, watch } from "node:fs/promises";
import { join } from "node:path";
import { committedNativeUsage, latestCommittedInput } from "./native-usage.ts";
import { routerPublicationPrefix } from "../turn.ts";
import { channelOrigin, noticeOrigin, type RouterOrigin } from "./router-origin.ts";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const readBytes = 2 * 1024 * 1024;
const toolCallLookback = 64 * 1024;
type Detail = {
  id: string; role: "user" | "assistant" | "tool"; text: string; createdAt?: string;
  kind?: string; toolName?: string; callId?: string; isError?: boolean; originAt?: string; originTimeMissing?: true;
  requestId?: string; nativeTool?: true; originLabel?: string; nativeSessionId?: string; status?: "stop";
  source?: { sessionId: string; entryId: string; callId: string };
  detailState?: "not-recorded" | "empty" | "withheld";
};
type NativeRow = {
  uuid?: string; type?: string; sessionId?: string; timestamp?: string; isSidechain?: boolean;
  operation?:string; reason?:string; content?:string; deliveryId?:string;
  origin?: {kind?:string; body?:string; members?:readonly {body?:string;name?:string;from?:string}[]; verifiedLocal?:boolean};
  message?: { stop_reason?: string; content?: string | {type: string; text?: string; id?: string; name?: string; tool_use_id?: string; is_error?: boolean; input?: unknown; content?: unknown}[] };
};
const entity = (s: string) => s.replace(/&(amp|lt|gt);/g, (_, key: "amp"|"lt"|"gt") => ({ amp: "&", lt: "<", gt: ">" })[key]);
const safeText = (s: string) => s
  .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
  .replace(/\b(?:sk-ant-|sk-|gh[pousr]_)[A-Za-z0-9_-]{12,}\b/g, "[redacted]")
  .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}/gi, "Bearer [redacted]")
  .trim().slice(0, 12000);
const names = (key: string) => key.slice(0, 80).replace(/[^A-Za-z0-9_:. -]/g, "");
const toolLimit = 96 * 1024;
export function visibleToolBody(value: string, secrets: readonly string[]) {
  let text = value.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )?PRIVATE KEY-----/g, "[已隐藏密钥]")
    .replace(/\b(?:sk-ant-|sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{12,}\b/g, "[已隐藏密钥]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{8,}={0,2}/gi, "Bearer [已隐藏密钥]")
    .replace(/(\b(?:https?|postgres(?:ql)?|redis):\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[已隐藏凭据]@")
    .replace(/((?:["']?[\w-]*(?:token|password|api[_-]?key|secret|authorization)[\w-]*["']?)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^'\r\n]*'|[^\s,}]+)/gi, "$1[已隐藏凭据]");
  for (const secret of secrets) if (secret.length >= 8) text = text.replaceAll(secret, "[已隐藏凭据]");
  return text.length > toolLimit ? text.slice(0, toolLimit) + "\n… [输出过长，后续未在此处展示]" : text;
}
function toolResultBody(content: unknown): { text: string; detailState?: Detail["detailState"] } {
  if (typeof content === "string") return { text: content, ...(!content.trim() && { detailState: "empty" as const }) };
  if (!Array.isArray(content)) return { text: "", detailState: "not-recorded" };
  const parts = content.flatMap(block => {
    if (block?.type === "text" && typeof block.text === "string") return [block.text];
    if (block?.type === "image") return ["[图片输出]"];
    if (block?.type === "document") return ["[文档输出]"];
    return [];
  });
  return { text: parts.join("\n"), ...(!parts.length && { detailState: content.length ? "not-recorded" as const : "empty" as const }) };
}
export function protectedToolPath(input: unknown): boolean {
  if (!input || typeof input !== "object") return false;
  const path = (input as { file_path?: unknown }).file_path;
  return typeof path === "string" && /(?:^|[/\\])(?:\.env(?:[./\\]|$)|\.ssh(?:[/\\]|$)|\.credentials[^/\\]*|(?:credentials|auth|kubeconfig)(?:[.-][^/\\]*)?(?:[/\\]|$))/i.test(path);
}

const marker = (session: string, position: number) => session + "." + position;
const point = (session: string, raw: string | null) => {
  const match = raw && /^(.*)\.(\d+)$/.exec(raw);
  return match && match[1] === session && Number.isSafeInteger(Number(match[2])) ? Number(match[2]) : undefined;
};

export async function nativeTranscriptPath(dataDir: string, sessionId: string) {
  if (!uuid.test(sessionId)) return;
  const root = join(dataDir, "claude", "projects");
  const dirs = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const dir of dirs) if (dir.isDirectory()) {
    const path = join(root, dir.name, sessionId + ".jsonl");
    const f = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return;
      throw error;
    });
    if (f?.isFile()) return path;
  }
}

// No-query SDK inputs are queued asynchronously and do not emit a replay receipt.
// The committed native user row, not the host input write, is their receipt.
export async function waitNativeTranscriptMessage(dataDir: string, sessionId: string, messageId: string, sessionDone: Promise<unknown>) {
  const path = await nativeTranscriptPath(dataDir, sessionId);
  if (!path) return false;
  const controller = new AbortController();
  void sessionDone.then(() => controller.abort(), () => controller.abort());
  const recorded = async () => (await readFile(path, "utf8")).split("\n").slice(0, -1).some(line => {
    if (!line.includes(messageId)) return false;
    try {
      const row = JSON.parse(line) as NativeRow;
      return row.type === "user" && row.uuid === messageId && row.sessionId === sessionId;
    } catch { return false; }
  });
  try {
    const changes = watch(path, { signal: controller.signal, persistent: false });
    // Subscribe before reading, so a write between subscription and the check is not lost.
    const next = changes.next();
    if (await recorded()) { controller.abort(); await next.catch(() => {}); return true; }
    for (let change = await next; !change.done; change = await changes.next()) {
      if (await recorded()) return true;
    }
    return false;
  } catch (error) {
    if (controller.signal.aborted) return false;
    throw error;
  } finally { controller.abort(); }
}

export async function nativeSessionLastInput(dataDir: string, sessionId: string) {
  const path = await nativeTranscriptPath(dataDir, sessionId);
  if (!path) return;
  const handle = await open(path, "r");
  try {
    const stat = await handle.stat();
    if (stat.isFile()) return await latestCommittedInput(handle, stat.size, sessionId);
  } finally { await handle.close(); }
}

/** Recover a lost result only from a native Lead draft also recorded by its Review receiver. */
export async function nativeSavedReviewDraft(dataDir:string, leadId:string, reviewId:string, workId:string, completedAt:string) {
  const until=Date.parse(completedAt);
  if(!uuid.test(workId)||!Number.isFinite(until)) return;
  const reference="review-request:"+workId+"\n", receiver="cc-review-"+workId.replaceAll("-","");
  const rows=async (sessionId:string)=>{
    const p=await nativeTranscriptPath(dataDir,sessionId);
    if(!p) return [];
    const file=await open(p,"r");
    try {
      const size=(await file.stat()).size, length=Math.min(size,4*1024*1024), buf=Buffer.alloc(length);
      const {bytesRead}=await file.read(buf,0,length,size-length);
      return buf.subarray(0,bytesRead).toString("utf8").split("\n").flatMap(line=>{
        if(!line.includes(workId))return [];
        try {
          const row=JSON.parse(line) as NativeRow, ts=Date.parse(row.timestamp??"");
          return row.sessionId===sessionId && !row.isSidechain && ts<=until && ts>=until-60*60_000 ? [row] : [];
        } catch {return [];}
      });
    } finally {await file.close();}
  };
  const [lead,review]=await Promise.all([rows(leadId),rows(reviewId)]);
  const sent=new Set<string>();
  for(const row of lead) if(row.type==="assistant" && Array.isArray(row.message?.content))
    for(const part of row.message.content) {
      const input=part.input as {to?:string;message?:string}|undefined;
      if(part.type==="tool_use" && part.name==="SendMessage" && input?.to===receiver && input.message?.startsWith(reference))
        sent.add(input.message);
    }
  for(const row of review.reverse()){
    if(row.type!=="user" || row.origin?.kind!=="peer")continue;
    for(const body of nativePeerBodies(row.origin).slice().reverse()) {
      if(!body?.startsWith(reference) || !sent.has(body)) continue;
      try {
        const packet=JSON.parse(body.slice(reference.length)) as {candidate?:string;evidence?:string};
        if(typeof packet.candidate==="string"&&packet.candidate.trim()) return {
          candidate:packet.candidate, receiptEntry:row.uuid, ...(typeof packet.evidence==="string"&&{evidence:packet.evidence})
        };
      } catch {}
    }
  }
}

/** Read only the exact recorded Router decision linked to an outbound attempt. Never expose its raw body to the console. */
export async function nativeReplyText(dataDir: string, sessionId: string, callId: string, callAt: number): Promise<string | undefined> {
  if (!uuid.test(sessionId) || !/^[A-Za-z0-9_-]+$/.test(callId) || !Number.isFinite(callAt)) return;
  const path = await nativeTranscriptPath(dataDir, sessionId);
  if (!path) return;
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const length = Math.min(size, 4 * 1024 * 1024);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, size - length);
    const matches = new Set<string>();
    for (const line of buffer.subarray(0, bytesRead).toString("utf8").split("\n")) {
      if (!line.includes(callId)) continue;
      let row: NativeRow;
      try { row = JSON.parse(line) as NativeRow; } catch { continue; }
      if (!row || row.type !== "assistant" || row.sessionId !== sessionId || row.isSidechain ||
          !row.timestamp || !(Math.abs(Date.parse(row.timestamp) - callAt) <= 1000) || !Array.isArray(row.message?.content)) continue;
      for (const block of row.message.content) {
        if (block?.type !== "tool_use" || block.id !== callId || block.name !== "StructuredOutput") continue;
        const input = block.input as { action?: string; text?: string } | undefined;
        if (input?.action === "reply" && typeof input.text === "string" && input.text.trim()) matches.add(input.text);
      }
    }
    return matches.size === 1 ? [...matches][0] : undefined;
  } finally { await file.close(); }
}

/** Use the original delivery envelope when the short console event history has rotated. */
export async function historicalFinalReply(dataDir: string, sessionId: string, operation: string,
  source: { channel: string; conversationId: string; messageId: string }, recordedAt: number): Promise<{text: string; at: number} | undefined> {
  if (!uuid.test(sessionId) || !Number.isFinite(recordedAt)) return;
  const path = await nativeTranscriptPath(dataDir, sessionId);
  if (!path) return;
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const read = async (where: number, length: number) => {
      const buffer = Buffer.alloc(Math.min(length, size - where));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, where);
      const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
      return lines.slice(where === 0 ? 0 : 1, -1);
    };
    const parsed = (line: string): NativeRow | undefined => { try { return JSON.parse(line) as NativeRow; } catch { return; } };
    // Locate the exact operation by bytes, then parse only its immediate envelope window.
    // Native JSONL can contain very large lines and out-of-order telemetry timestamps.
    const marker = Buffer.from(operation);
    const chunk = 512 * 1024, limit = Math.max(0, size - 24 * 1024 * 1024);
    let lines: string[] = [];
    for (let end = size; end > limit && !lines.length; end -= chunk) {
      const begin = Math.max(limit, end - chunk);
      const probe = Buffer.alloc(Math.min(size - begin, end - begin + marker.length - 1));
      const { bytesRead } = await file.read(probe, 0, probe.length, begin);
      const bytes = probe.subarray(0, bytesRead);
      for (let offset = bytes.indexOf(marker); offset >= 0; offset = bytes.indexOf(marker, offset + marker.length)) {
        const start = Math.max(0, begin + offset - chunk);
        const window = await read(start, Math.min(2 * chunk, size - start));
        const anchored = window.some(line => {
          if (!line.includes(operation)) return false;
          const row = parsed(line), stamp = row?.timestamp ? Date.parse(row.timestamp) : NaN;
          return row?.type === "user" && row.sessionId === sessionId && !row.isSidechain &&
            stamp >= recordedAt - 120_000 && stamp <= recordedAt &&
            typeof row.message?.content === "string" && reviewedResultInput(row.message.content);
        });
        if (anchored) { lines = window; break; }
      }
    }
    let matchingTurn = false;
    const matches = new Map<string, { text: string; at: number }>();
    for (const line of lines) {
      const row = parsed(line);
      if (!row || row.sessionId !== sessionId || row.isSidechain || !row.timestamp) continue;
      const at = Date.parse(row.timestamp);
      if (!(at >= recordedAt - 120_000 && at <= recordedAt)) continue;
      const blocks = row.message?.content;
      if (row.type === "user" && typeof blocks === "string") {
        matchingTurn = false;
        if (!reviewedResultInput(blocks)) continue;
        let bound = false, recorded = false;
        for (const field of blocks.matchAll(/<reference>([^<]*)<\/reference>/g)) {
          const value = entity(field[1]!);
          const binding = ["Original message delivery reference: ", "Original delivery binding (reply to this message): "].find(prefix => value.startsWith(prefix));
          const attempt = "Recorded final delivery operation: ";
          try {
            if (binding) {
              const v = JSON.parse(value.slice(binding.length));
              bound ||= v?.channel === source.channel && v?.conversationId === source.conversationId && v?.messageId === source.messageId;
            } else if (value.startsWith(attempt)) {
              const v = JSON.parse(value.slice(attempt.length));
              recorded ||= v?.id === operation && v?.state === "not-started";
            }
          } catch {}
        }
        matchingTurn = bound && recorded;
      } else if (matchingTurn && row.type === "assistant" && Array.isArray(blocks) && at >= recordedAt - 15_000) {
        for (const block of blocks) {
          if (block?.type !== "tool_use" || block.name !== "StructuredOutput" || !block.id) continue;
          const input = block.input as { action?: string; text?: string } | undefined;
          if (input?.action === "reply" && typeof input.text === "string" && input.text.trim()) matches.set(block.id, { text: input.text, at });
        }
      }
    }
    return matches.size === 1 ? [...matches.values()][0] : undefined;
  } finally { await file.close(); }
}

const reviewedResultInput = (value: string) =>
  value.startsWith("<turn>\n<role>router</role>\n<event>reviewed-result</event>") ||
  value.startsWith("<turn>\n<role>router</role>\n<objective>The attached work passed temporary review");

/** Native mid-turn steer is persisted as a consumed queue command, not a
 * user row. Project the original channel message at actual receipt time. */
function nativeLeadInputs(row:NativeRow,secrets:readonly string[]):Detail[] {
  const bodies=row.type==="queue-operation" && row.operation==="remove" && row.reason==="absorbed_mid_turn" && row.content
    ? [row.content] : row.type==="user" && row.origin?.kind==="peer" ? nativePeerBodies(row.origin) : [];
  return bodies.flatMap(body=>{
    if(!body)return [];
    const text=body.replace(/^<cross-session-message[^>]*>\r?\n/,"").split("\n</cross-session-message>",1)[0]!;
    const first=text.indexOf("\n");
    if(first<0||!text.startsWith("router-inquiry:"))return [];
    try{
      const value=JSON.parse(text.slice(first+1));
      const source=value?.source;
      if(typeof value?.question!=="string"||typeof source?.channel!=="string"||typeof source?.conversationId!=="string"||typeof source?.messageId!=="string")return [];
      let requested=safeText(value.question);
      for(const secret of secrets)if(secret.length>=8)requested=requested.replaceAll(secret,"[redacted]");
      const id="lead-source:"+createHash("sha256").update(JSON.stringify([row.sessionId,source.channel,source.conversationId,source.messageId])).digest("hex");
      return requested?[{id,role:"user" as const,text:requested,createdAt:row.timestamp,nativeSessionId:row.sessionId}]:[];
    }catch{return [];}
  });
}

/** Project a consumed Router queue message so the Router transcript reflects
 * what it actually received and processed. Enqueued commands are intentionally
 * omitted because the consumed remove record is the authoritative timestamp. */
function nativeRouterInputs(row:NativeRow,secrets:readonly string[], resolveOrigin?: (value: RouterOrigin) => string):Detail[] {
  if (row.type !== "queue-operation" || row.operation !== "remove" || row.reason === "cancelled" || !row.content) return [];
  const message = /<message>([\s\S]*?)<\/message>/.exec(row.content)?.[1];
  if (!message) return [];
  let text = safeText(entity(message));
  for (const secret of secrets) if (secret.length >= 8) text = text.replaceAll(secret, "[redacted]");
  if (!text) return [];
  let originAt: string | undefined;
  let hasChannelSource = false;
  let originLabel: string | undefined;
  const reference = /<reference>Original channel request: ([\s\S]*?)<\/reference>/.exec(row.content)?.[1];
  if (reference) {
    try {
      const value = JSON.parse(entity(reference)) as { source?: unknown; occurredAt?: unknown };
      const origin = channelOrigin(value.source);
      hasChannelSource = !!origin;
      if (origin && resolveOrigin) originLabel = resolveOrigin(origin);
      if (typeof value.occurredAt === "number" && Number.isFinite(value.occurredAt)) originAt = new Date(value.occurredAt).toISOString();
    } catch {}
  }
  const id = "router-input:" + createHash("sha256").update(JSON.stringify([row.sessionId, row.content])).digest("hex");
  return [{ id, role: "user", kind: "router-input", text, createdAt: row.timestamp, nativeSessionId: row.sessionId,
    ...(originLabel && { originLabel }),
    ...(hasChannelSource && (originAt ? { originAt } : { originTimeMissing: true })) }];
}

function project(row: NativeRow, role: "router" | "lead" | "work" | undefined, toolCalls: Map<string, {name: string; protected: boolean}>, secrets: readonly string[], resolveOrigin?: (value: RouterOrigin) => string): Detail[] {
  const createdAt = row.timestamp;
  if(role==="lead"){const inputs=nativeLeadInputs(row,secrets);if(inputs.length)return inputs;}
  if(role==="router"){const inputs=nativeRouterInputs(row,secrets,resolveOrigin);if(inputs.length)return inputs;}
  const originLabel = (value?: RouterOrigin) => role === "router" && resolveOrigin
    ? { originLabel: value ? resolveOrigin(value) : "来源未记录" } : {};
  if (!row.uuid || row.isSidechain || !row.message) return [];
  const content = row.message.content;
  const nativeTurn = { nativeSessionId: row.sessionId };
  if (row.type === "user" && typeof content === "string") {
    const payload = /^<turn>\s*[\s\S]*?<message>([\s\S]*?)<\/message>/.exec(content)?.[1];
    const objective = /^<turn>\s*(?:<role>[^<]+<\/role>\s*)?<objective>([^<]*)<\/objective>/.exec(content)?.[1] ?? "";
    const event = /^<turn>\s*(?:<role>[^<]+<\/role>\s*)?<event>([^<]*)<\/event>/.exec(content)?.[1];
    if (payload !== undefined && (event === "channel-batch" || objective.startsWith("Process this numbered batch of messages from one conversation"))) {
      try {
        const batch: unknown = JSON.parse(entity(payload));
        if (Array.isArray(batch)) return batch.flatMap((entry, index) => {
          if (entry?.position !== index + 1 || typeof entry.text !== "string" || typeof entry.source?.messageId !== "string") return [];
          const text = safeText(entry.text);
          const requestId = entry.source.channel === "web" && uuid.test(entry.source.messageId) ? entry.source.messageId : undefined;
          return text ? [{ id: row.uuid + ":" + index, role: "user", text, createdAt, ...nativeTurn, ...originLabel(channelOrigin(entry.source)), ...(requestId && { requestId }) }] : [];
        });
      } catch {}
      return [];
    }
    if (role === "router" && event === "reply-revision") {
      const finding = /<fact>Independent finding: ([\s\S]*?)<\/fact>/.exec(content)?.[1];
      const reason = finding && visibleToolBody(safeText(entity(finding)), secrets);
      return [{id:row.uuid, role:"assistant", kind:event, createdAt, ...nativeTurn,
        text:reason || "草稿未通过审核，原 Router 已收到反馈。"}];
    }
    // The publication turn is a host-prepared argument envelope, not another
    // inbound message. Its actual SendMessage call/result stay in tool history.
    if (role === "router" && (event === "assignment-publication" || event === "reply-review-publication" || objective.startsWith(routerPublicationPrefix)))
      return [{id:row.uuid,role:"user",kind:"router-packet-boundary",text:"",createdAt,...nativeTurn}];
    if (role === "router" && (event === "control-result" || event === "reviewed-result" || /^(Communicate the recorded Control operation result|Use the completed Control lookup|The attached work passed temporary review|Deliver the already decided supplement)/.test(objective))) return [];
    const text = payload ? safeText(entity(payload)) : /^<turn>/.test(content) ? "" : safeText(content);
    const citation = /<(citation|reference)>Original channel request: ([\s\S]*?)<\/\1>/.exec(content)?.[2];
    const source = (() => {
      try { return citation ? channelOrigin(JSON.parse(entity(citation)).source) : undefined; }
      catch { return undefined; }
    })();
    const ref = source?.kind === "channel" ? source.source : undefined;
    const requestId = ref?.channel === "web" && uuid.test(ref.messageId) ? ref.messageId : undefined;
    const origin = source ?? (payload ? noticeOrigin(objective, entity(payload), event === "ledger-notice") : undefined);
    const id = role === "router" && origin && origin.kind !== "channel"
      ? "notice:" + createHash("sha256").update(row.sessionId + ":" + origin.kind + ":" + origin.noticeId).digest("hex")
      : row.uuid;
    return text ? [{ id, role: "user", text, createdAt, ...nativeTurn, ...originLabel(origin), ...(requestId && { requestId }) }] : [];
  }
  if (!Array.isArray(content)) return [];
  return content.flatMap((block, number): Detail[] => {
    const id = row.uuid + ":" + number;
    if (row.type === "assistant" && block.type === "text" && typeof block.text === "string") {
      const text = safeText(role === "lead" ? workCompletion(block.text, false).result : block.text);
      return text ? [{ id, role: "assistant", text, createdAt, ...nativeTurn,
        ...(row.message?.stop_reason === "end_turn" && { status: "stop" as const }) }] : [];
    }
    if (row.type === "assistant" && block.type === "tool_use" && block.name && block.id) {
      const name = names(block.name);
      const restricted = protectedToolPath(block.input);
      toolCalls.set(block.id, { name, protected: restricted });
      const source = { sessionId: row.sessionId!, entryId: id, callId: block.id };
      return [{ id, role: "tool", kind: "tool-call", nativeTool: true, toolName: name, callId: block.id, source, createdAt,
        text: restricted || block.input === undefined ? "" : visibleToolBody(JSON.stringify(block.input, null, 2), secrets),
        ...(restricted ? { detailState: "withheld" } : block.input === undefined ? { detailState: "not-recorded" } : {}) }];
    }
    if (row.type === "user" && block.type === "tool_result" && block.tool_use_id) {
      const call = toolCalls.get(block.tool_use_id);
      const source = { sessionId: row.sessionId!, entryId: id, callId: block.tool_use_id };
      const result = toolResultBody(block.content);
      return [{ id, role: "tool", kind: "tool-result", nativeTool: true, callId: block.tool_use_id, toolName: call?.name, source,
        text: !call || call.protected ? "" : visibleToolBody(result.text, secrets),
        detailState: !call || call.protected ? "withheld" : result.detailState,
        isError: block.is_error === true, createdAt }];
    }
    return [];
  });
}

export async function nativeSessionPage({ dataDir, sessionId, query, active, role, secrets = [], resolveOrigin }: {
  dataDir: string; sessionId?: string; query: URLSearchParams; active: boolean; role?: "router" | "lead" | "work"; secrets?: readonly string[]; resolveOrigin?: (value: RouterOrigin) => string;
}) {
  if (!sessionId || !uuid.test(sessionId)) return;
  const pathname = await nativeTranscriptPath(dataDir, sessionId);
  if (!pathname) return;
  const handle = await open(pathname, "r");
  try {
    const stat = await handle.stat();
    const { size } = stat;
    const tokenUsage = role === "lead" ? await committedNativeUsage(pathname, handle, stat, sessionId) : undefined;
    const before = point(sessionId, query.get("before"));
    const checkpoint = point(sessionId, query.get("checkpoint"));
    const forward = before === undefined && checkpoint !== undefined && checkpoint <= size;
    const end = forward ? Math.min(size, checkpoint + readBytes) : Math.min(size, before ?? size);
    const start = forward ? Math.max(0, checkpoint - toolCallLookback) : Math.max(0, end - readBytes);
    if (forward && checkpoint === size) return { items: [], status: "ready", scope: "cc-native-session", sessionId, before: null,
      ...(tokenUsage && { tokenUsage }), checkpoint: marker(sessionId, checkpoint), hasNewer: false, revision: createHash("sha256").update(sessionId).digest("hex"), live: { active, items: [] } };
    const chunk = Buffer.alloc(end - start);
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, start);
    const lines = chunk.subarray(0, bytesRead);
    const first = start > 0 ? Math.max(lines.indexOf(10) + 1, 0) : 0;
    const at = lines.lastIndexOf(10);
    const readEnd = at < first ? first : at + 1;
    let consumed = first;
    const toolCalls = new Map<string, {name: string; protected: boolean}>();
    const seenNotices = new Set<string>();
    const rows: { at: number; values: Detail[] }[] = [];
    for (const line of lines.subarray(first, readEnd).toString("utf8").split("\n")) {
      const rowAt = consumed;
      consumed += Buffer.byteLength(line) + 1;
      if (!line) continue;
      try {
        const row = JSON.parse(line) as NativeRow;
        if (row.sessionId !== sessionId || (row.type !== "user" && row.type !== "assistant" && row.type !== "queue-operation")) continue;
        const values = project(row, role, toolCalls, secrets, resolveOrigin).filter(value => {
          if (!value.id.startsWith("notice:")&&!value.id.startsWith("lead-source:")) return true;
          if (seenNotices.has(value.id)) return false;
          seenNotices.add(value.id);
          return true;
        });
        if (values.length && (!forward || start + rowAt >= checkpoint)) rows.push({ at: start + rowAt, values });
      } catch {}
    }
    const limit = Math.min(80, Math.max(1, Number(query.get("limit")) || 60));
    const selected = forward ? rows.slice(0, limit) : rows.slice(-limit);
    const earliest = rows.length > limit && !forward ? selected[0]!.at : start;
    const next = forward && rows.length > limit ? rows[limit]!.at : start + readEnd;
    return { items: selected.flatMap(row => row.values), status: "ready", scope: "cc-native-session", sessionId,
      ...(tokenUsage && { tokenUsage }), before: !forward && earliest > 0 ? marker(sessionId, earliest) : null,
      checkpoint: marker(sessionId, before === undefined ? next : checkpoint ?? size),
      hasNewer: forward && next < size && next > start && (end < size || rows.length > limit),
      revision: createHash("sha256").update(sessionId).digest("hex"),
      live: { active, items: [] } };
  } finally {
    await handle.close();
  }
}
