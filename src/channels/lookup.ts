import { createHash } from "node:crypto";
import { createServer, request } from "node:http";
import { createConnection } from "node:net";
import { chmod, lstat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChannelGateway } from "./gateway.ts";

// The operator reaches the live instance, not a second adapter with stale subscriptions.
function socketPath(dataDir: string) {
  const key = createHash("sha256").update(resolve(dataDir)).digest("hex").slice(0, 24);
  return process.platform === "win32" ? "\\\\.\\pipe\\cc-bot-channels-" + key
    : join(tmpdir(), "cc-bot-channels-" + key + ".sock");
}

type ChannelLookup = { channel: string; name: string; recipientId?: string };

export async function startChannelLookup(dataDir: string, channels: ChannelGateway) {
  const path = socketPath(dataDir);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (value: unknown, code = 200) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.method !== "GET") return send({ error: "unsupported method" }, 405);
    if (url.pathname === "/channels") return send({ channels: channels.directAssistanceChannels() });
    const channel = url.searchParams.get("channel"), name = url.searchParams.get("name");
    if (url.pathname !== "/lookup" || !channel || !name) return send({ error: "channel and name required" }, 400);
    try {
      const address = await channels.resolveDirectAssistanceRecipient(channel, name, url.searchParams.get("recipientId") ?? undefined);
      return send(address ? { status: "resolved", name, ...address }
        : { status: "unavailable", channel, name, reason: "no usable address returned" });
    } catch (error) {
      const status = (error as {status?: number} | undefined)?.status;
      return send({ status: status === 409 ? "ambiguous" : "unavailable", channel, name,
        reason: status === 409 ? "multiple provider matches" : status === 404 ? "no provider match" : "channel lookup failed" });
    }
  });
  // A crashed Unix instance can leave a socket file; never replace a live listener.
  if (process.platform !== "win32" && await lstat(path).then(info => info.isSocket(), () => false)) {
    const stale = await new Promise<boolean>((done, reject) => {
      const socket = createConnection(path);
      socket.once("connect", () => { socket.destroy(); done(false); });
      socket.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ECONNREFUSED") done(true);
        else reject(error);
      });
    });
    if (stale) await unlink(path);
  }
  await new Promise<void>((done, reject) => {
    server.once("error", reject);
    server.listen(path, () => { server.off("error", reject); done(); });
  });
  if (process.platform !== "win32") await chmod(path, 0o600);
  return { close: () => new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())) };
}

export function queryChannelLookup(dataDir: string, lookup?: ChannelLookup): Promise<unknown> {
  const path = lookup
    ? "/lookup?" + new URLSearchParams({ channel: lookup.channel, name: lookup.name, ...(lookup.recipientId && { recipientId: lookup.recipientId }) })
    : "/channels";
  return new Promise((done, reject) => {
    const req = request({ socketPath: socketPath(dataDir), path }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.once("error", reject);
      res.once("end", () => {
        try { done(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch (error) { reject(error); }
      });
    });
    req.once("error", reject);
    req.end();
  });
}
