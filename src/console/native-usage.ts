import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { createInterface } from "node:readline";

export const nativeUsageFields = {
  input: "input_tokens",
  output: "output_tokens",
  cacheWrite: "cache_creation_input_tokens",
  cacheRead: "cache_read_input_tokens"
} as const;
const fields = nativeUsageFields;
type Field = keyof typeof fields;
const keys = Object.keys(fields) as Field[];
type Counts<T> = Record<Field, T>;
export type NativeTokenUsage = Counts<number | null> & { total: number | null; basis: "committed-native-entries" };
type Sample = Partial<Counts<number>>;
type State = {
  device: number; inode: number; size: number; modifiedAt: number; offset: number; gap: boolean;
  responses: Map<string, Sample>;
  usage?: NativeTokenUsage;
};
type Slot = { state?: State; pending: Promise<unknown> };
const sessionLimit = 24;
const cache = new Map<string, Slot>();
const knownCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function account(line: string, sessionId: string, state: State) {
  if (!line.trim()) return;
  let row: { type?: string; sessionId?: string; isSidechain?: boolean;
    message?: { id?: unknown; model?: unknown; usage?: Record<string, unknown> } } | null;
  try { row = JSON.parse(line); } catch {
    // This is a complete line in the transcript, but its usage cannot be verified.
    state.gap = true; return;
  }
  if (row?.type !== "assistant" || row.sessionId !== sessionId || row.isSidechain ||
      row.message?.model === "<synthetic>") return;
  const message = row.message;
  const id = message?.id;
  if (typeof id !== "string" || !id.trim()) {
    // Older/internal envelopes without provider accounting do not identify a response.
    if (message?.usage || message?.model) state.gap = true;
    return;
  }
  // Claude persists distinct content blocks with the same provider message ID.
  // They are snapshots of a single request's cumulative usage, not new charges.
  const merged = state.responses.get(id) ?? {};
  for (const key of keys) {
    const amount = message?.usage?.[fields[key]];
    if (knownCount(amount)) merged[key] = amount;
  }
  state.responses.set(id, merged);
}

function readback(state: State): NativeTokenUsage {
  const counts: Counts<number | null> = { input: null, output: null, cacheWrite: null, cacheRead: null };
  if (!state.gap && state.responses.size) for (const key of keys) {
    let total = 0;
    for (const response of state.responses.values()) {
      const value = response[key];
      if (value === undefined) { total = NaN; break; }
      total += value;
    }
    if (Number.isSafeInteger(total)) counts[key] = total;
  }
  const total = keys.reduce<number>((sum, key) => sum + (counts[key] ?? NaN), 0);
  return { ...counts, total: Number.isSafeInteger(total) ? total : null, basis: "committed-native-entries" };
}

export async function committedEnd(file: FileHandle, start: number, end: number) {
  // Don't include a tail record that the SDK is still appending.
  while (end > start) {
    const begin = Math.max(start, end - 64 * 1024);
    const buffer = Buffer.allocUnsafe(end - begin);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, begin);
    if (bytesRead !== buffer.length) throw new Error("Native usage snapshot changed");
    const delimiter = buffer.lastIndexOf(10);
    if (delimiter !== -1) return begin + delimiter + 1;
    end = begin;
  }
  return start;
}

// This is one recorded request, not the session aggregate. Keep the read
// bounded to the size of a transcript page and ignore uncommitted tail data.
export async function latestCommittedInput(file: FileHandle, size: number, sessionId: string) {
  const start = Math.max(0, size - 2 * 1024 * 1024);
  if (start >= size) return;
  const buffer = Buffer.allocUnsafe(size - start);
  const {bytesRead} = await file.read(buffer, 0, buffer.length, start);
  if (bytesRead !== buffer.length) return;
  const begin = start === 0 ? 0 : buffer.indexOf(10) + 1;
  const end = buffer.lastIndexOf(10);
  if ((start > 0 && begin === 0) || end < begin) return;
  const lines = buffer.toString("utf8", begin, end).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    let row: { type?: string; sessionId?: string; isSidechain?: boolean; timestamp?: string;
      message?: { id?: unknown; model?: unknown; usage?: Record<string, unknown> } } | null;
    try { row = JSON.parse(lines[i]!); } catch { continue; }
    if (row?.type !== "assistant" || row.sessionId !== sessionId || row.isSidechain ||
        typeof row.message?.id !== "string" || !row.message.id.trim() || row.message.model === "<synthetic>" ||
        typeof row.timestamp !== "string" || !Number.isFinite(Date.parse(row.timestamp))) continue;
    const {usage} = row.message;
    const values = [usage?.[fields.input], usage?.[fields.cacheRead], usage?.[fields.cacheWrite]];
    if (!values.every(knownCount)) continue;
    const tokens = values.reduce((total, value) => total + value, 0);
    if (Number.isSafeInteger(tokens) && tokens > 0) return {tokens, requestAt: row.timestamp};
  }
}

/** Usage belongs to one persisted Lead session, independent of the displayed history page. */
export function committedNativeUsage(path: string, file: FileHandle, stat: Stats, sessionId: string):
  Promise<NativeTokenUsage | undefined> {
  const slot = cache.get(path) ?? { pending: Promise.resolve() };
  cache.delete(path);
  cache.set(path, slot);
  if (cache.size > sessionLimit) cache.delete(cache.keys().next().value!);
  const next = slot.pending.then(async () => {
    const previous = slot.state;
    if (previous?.device === stat.dev && previous.inode === stat.ino && previous.size === stat.size &&
        previous.modifiedAt === stat.mtimeMs) return previous.usage;
    const canAppend = previous?.device === stat.dev && previous.inode === stat.ino && previous.size < stat.size;
    const state = canAppend ? previous : {
      device: stat.dev, inode: stat.ino, size: 0, modifiedAt: 0, offset: 0, gap: false, responses: new Map<string, Sample>()
    };
    const end = await committedEnd(file, state.offset, stat.size);
    if (end > state.offset) {
      const input = file.createReadStream({ start: state.offset, end: end - 1, autoClose: false, encoding: "utf8" });
      const rows = createInterface({ input, crlfDelay: Infinity });
      try { for await (const line of rows) account(line, sessionId, state); }
      finally { rows.close(); }
    }
    state.offset = end;
    state.size = stat.size;
    state.modifiedAt = stat.mtimeMs;
    state.usage = readback(state);
    slot.state = state;
    return state.usage;
  }).catch(() => { slot.state = undefined; return undefined; });
  slot.pending = next;
  return next;
}
