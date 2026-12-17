
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type OperatorPrincipleRole = "router" | "bot";
const limit = 65_536;

export class OperatorPrinciplesError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) { super(code); this.status = status; this.code = code; }
}

const valid = (text: unknown): text is string => typeof text === "string" &&
  text.isWellFormed() && !text.includes("\0") && Buffer.byteLength(text) <= limit;
const version = (text: string, role: OperatorPrincipleRole) => createHash("sha256").update(role).update("\0").update(text).digest("hex");

export function openOperatorPrinciples(dataDir: string) {
  const root = join(dataDir, "config");
  const pending = new Map<OperatorPrincipleRole, Promise<unknown>>();
  const file = (role: OperatorPrincipleRole) => join(root, role, "AGENTS.md");
  const missing = (e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return undefined;
    throw e;
  };
  const unsafe = () => { throw new OperatorPrinciplesError(503, "SETTINGS_PRINCIPLES_UNAVAILABLE"); };

  async function safeDirectories(role: OperatorPrincipleRole) {
    for (const path of [root, join(root, role)]) {
      const info = await lstat(path).catch(missing);
      if (info && !info.isDirectory()) unsafe();
    }
  }
  async function read(role: OperatorPrincipleRole) {
    await safeDirectories(role);
    const path = file(role);
    const info = await lstat(path).catch(missing);
    let text = "";
    if (info) {
      if (!info.isFile() || info.nlink !== 1 || info.size > limit) unsafe();
      const handle = await open(path, "r");
      try {
        const current = await handle.stat();
        if (current.dev !== info.dev || current.ino !== info.ino || current.nlink !== 1) unsafe();
        const bytes = Buffer.alloc(limit + 1);
        let count = 0;
        while (count < bytes.length) {
          const result = await handle.read(bytes, count, bytes.length - count, count);
          if (!result.bytesRead) break;
          count += result.bytesRead;
        }
        if (count > limit) unsafe();
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count));
        if (!valid(text)) unsafe();
      } finally { await handle.close(); }
    }
    return { text, version: version(text, role) };
  }

  return {
    async read(role: OperatorPrincipleRole) {
      await pending.get(role);
      return read(role);
    },
    save(role: OperatorPrincipleRole, body: {text?: unknown; expectedVersion?: unknown}) {
      const action = (pending.get(role) ?? Promise.resolve()).then(async () => {
        const { text, expectedVersion } = body;
        if (!valid(text) || typeof expectedVersion !== "string" || !/^[a-f0-9]{64}$/.test(expectedVersion))
          throw new OperatorPrinciplesError(400, "SETTINGS_INPUT_INVALID");
        const prior = await read(role);
        if (expectedVersion !== prior.version) throw new OperatorPrinciplesError(409, "SETTINGS_VERSION_CONFLICT");
        if (prior.text === text) return prior;
        await mkdir(join(root, role), { recursive: true });
        await safeDirectories(role);
        const path = file(role);
        const temp = path + "." + randomUUID() + ".tmp";
        try {
          await writeFile(temp, text, { mode: 0o600, flag: "wx" });
          await rename(temp, path);
        } finally { await unlink(temp).catch(missing); }
        return { text, version: version(text, role) };
      });
      pending.set(role, action.catch(() => {}));
      return action;
    }
  };
}
