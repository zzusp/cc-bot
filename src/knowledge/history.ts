import { Worker, workerData, parentPort, isMainThread } from "node:worker_threads";
import { join } from "node:path";
import { getSessionMessages, getSubagentMessages, listSubagents } from "@anthropic-ai/claude-agent-sdk";

export const sensitive =
  /(?:-----BEGIN [\w ]*PRIVATE KEY|(?:authorization|api[-_]?key|cookie|password|密[码钥]|token|secret)\s*["']?\s*[:=]\s*["']?[^\s,]{4,}|(?:sk-ant-|gh[pousr]_|Bearer\s+)[\w.-]{8,}|https?:\/\/[^/\s]+:[^/\s]+@)/i;
export type Observation = { id: string; kind: string; text: string };
type Range = { session: string; after?: string; until?: string };
export type History = { observations: Observation[]; last?: string; agents: number };

// SDK 历史接口依赖进程级配置目录。仅在独立读取线程中设置，避免并行实例读到对方的会话。
function readSdkHistory<T>(dataDir: string, request: Range & { latestEntry?: true }) {
  return new Promise<T>((resolve, reject) => {
    const reader = new Worker(new URL(import.meta.url), {
      workerData: request,
      env: { ...process.env, CLAUDE_CONFIG_DIR: join(dataDir, "claude") },
      execArgv: process.execArgv.filter((arg) => arg.startsWith("--disable-warning")),
    });
    reader.once("message", resolve);
    reader.once("error", reject);
    reader.once("exit", () => reject(Error("history unavailable")));
  });
}

export function history(dataDir: string, range: Range) {
  return readSdkHistory<History>(dataDir, range);
}

export function latestTranscriptEntry(dataDir: string, session: string) {
  return readSdkHistory<string | undefined>(dataDir, { session, latestEntry: true });
}

async function load({ session, after, until }: Range): Promise<History> {
  const rows = await getSessionMessages(session);
  if (!rows.length) throw Error("history unavailable");
  const start = after ? rows.findIndex((x) => x.uuid === after) + 1 : 0;
  const end = until ? rows.findIndex((x) => x.uuid === until) + 1 : rows.length;
  if ((after && !start) || !end || end < start) throw Error("history boundary unavailable");
  const observations: Observation[] = [];
  const privateCalls = new Set<string>();
  function inspect(row: (typeof rows)[number]) {
    const content = (row.message as { content?: unknown }).content;
    const blocks = Array.isArray(content) ? content : [{ type: "text", text: content }];
    for (const [i, b] of blocks.entries()) {
      if (!b) continue;
      let text = "",
        kind = row.type as string;
      if (b.type === "text" && typeof b.text === "string") text = b.text;
      if (b.type === "tool_use") {
        if (
          ["SendMessage", "StructuredOutput"].includes(b.name) ||
          /contacts[\\/]people|credentials?\.model-settings|[\\/]\.env\b|authorization|token|private/i.test(
            JSON.stringify(b.input),
          )
        ) {
          privateCalls.add(b.id);
          continue;
        }
        kind = "call:" + b.name;
        text = b.id + " " + String(b.input?.description ?? b.input?.file_path ?? b.input?.command ?? "");
      }
      if (b.type === "tool_result") {
        if (privateCalls.has(b.tool_use_id)) continue;
        kind = b.is_error ? "failure" : "returned";
        text =
          b.tool_use_id +
          " " +
          (typeof b.content === "string"
            ? b.content
            : Array.isArray(b.content)
              ? b.content
                  .filter((x: any) => x?.type === "text")
                  .map((x: any) => x.text)
                  .join("\n")
              : "");
      }
      text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "").trim();
      if (
        !text ||
        sensitive.test(text) ||
        /credential[s]?.model-settings|contacts[\\/]people|<private|<system-reminder>/i.test(text)
      )
        continue;
      observations.push({ id: row.uuid + "/" + i, kind, text: text.slice(0, 800) });
    }
  }
  const range = rows.slice(start, end);
  for (const row of range) inspect(row);
  const children = range.some(
    (row) =>
      Array.isArray((row.message as any).content) &&
      (row.message as any).content.some((x: any) => x.type === "tool_use" && ["Agent", "Task"].includes(x.name)),
  )
    ? await listSubagents(session)
    : [];
  for (const id of children.slice(-6)) {
    const child = await getSubagentMessages(session, id);
    for (const row of child.slice(-6)) inspect(row);
  }
  return {
    observations: [...observations.slice(0, 6), ...observations.slice(6).slice(-42)],
    last: rows[end - 1]?.uuid,
    agents: children.length,
  };
}
if (!isMainThread && workerData?.session) {
  parentPort!.postMessage(workerData.latestEntry
    ? (await getSessionMessages(workerData.session, { includeSystemMessages: true })).at(-1)?.uuid
    : await load(workerData));
}
