import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, writeFile } from "node:fs/promises";
import { basename, join, relative } from "node:path";

export const taskRecordName = "TASK.md";
const taskRecordMaxBytes = 96 * 1024;

export function taskWorkspacePath(workspace: string, taskId: string): string {
  const key = createHash("sha256").update(JSON.stringify([taskId])).digest("hex").slice(0, 24);
  return join(workspace, "tasks", key);
}

/**
 * Create the per-task continuity record before any role can read it.
 * `wx` makes concurrent first turns race-safe and never overwrites an existing record.
 */
export async function ensureTaskRecord(workspace: string, taskId: string, initialText: string): Promise<string> {
  const canonical = await realpath(workspace);
  const directory = taskWorkspacePath(canonical, taskId);
  await mkdir(directory, { recursive: true });
  const file = join(directory, taskRecordName);
  try {
    await writeFile(file, initialText, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  return file;
}

export type TaskRecord = { status: "ready"; text: string } | { status: "missing" | "unavailable" | "too-large" };

export async function readTaskRecord(workspace: string, taskId: string): Promise<TaskRecord> {
  try {
    const canonical = await realpath(workspace);
    const root = join(canonical, "tasks");
    const directory = taskWorkspacePath(canonical, taskId);
    const file = join(directory, taskRecordName);
    if (!(await lstat(root)).isDirectory() || !(await lstat(directory)).isDirectory())
      return { status: "unavailable" };
    const entry = await lstat(file);
    if (!entry.isFile()) return { status: "unavailable" };
    if (relative(root, await realpath(file)) !== join(basename(directory), taskRecordName)) return { status: "unavailable" };
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.dev !== entry.dev || stat.ino !== entry.ino) return { status: "unavailable" };
      if (stat.size > taskRecordMaxBytes) return { status: "too-large" };
      const buffer = Buffer.alloc(taskRecordMaxBytes + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const {bytesRead} = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return offset > taskRecordMaxBytes ? { status: "too-large" } : { status: "ready", text: buffer.toString("utf8", 0, offset) };
    } finally { await handle.close(); }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "missing" };
    if (["ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(code ?? "")) return { status: "unavailable" };
    throw error;
  }
}
