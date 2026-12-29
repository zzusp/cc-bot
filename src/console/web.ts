
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lstat, readdir, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ChangeListener } from "./changes.ts";

export const consoleAssets = new URL("../../packages/web-console/dist/", import.meta.url);
const cookie = "cc_console";
const ttl = 8 * 60 * 60;
type BrowserSession = { csrfToken: string; expiration: number };
export type WebReply = { status?: number; value: unknown };
export type WebRequest = {
  path: string; query: URLSearchParams; method: string; base: string; sessionId: string;
  body: () => Promise<Record<string, unknown>>;
};
export type WebAPI = (request: WebRequest) => Promise<WebReply | undefined> | WebReply | undefined;

class RequestError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string) { super(code); this.status = status; this.code = code; }
}
const credentialsEqual = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));
export const digest = (v: string) => createHash("sha256").update(v).digest();
export const revisionOf = (v: string) => digest(v).toString("hex");
export const webError = (status: number, code: string): never => { throw new RequestError(status, code); };

async function jsonBody(req: IncomingMessage) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json") return webError(400, "INVALID_REQUEST");
  let count = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    count += (chunk as Buffer).length;
    if (count > 12 * 1024 * 1024) return webError(413, "PAYLOAD_TOO_LARGE");
    chunks.push(chunk as Buffer);
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString());
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return webError(400, "INVALID_REQUEST");
  return parsed as Record<string, unknown>;
}

export async function openLegacyConsole(directory: URL, { token, api, appearance, operatorName = "Operator", changes, sessionTtlSeconds = ttl }: {
  token?: string; api: WebAPI; appearance: () => Promise<unknown>; operatorName?: string;
  changes?: {subscribe(listener: ChangeListener): () => void};
  sessionTtlSeconds?: number;
}) {
  const index = await readFile(new URL("index.html", directory), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!index) return undefined;
  const assets = new Map<string, { url: URL; mime: string }>();
  const codes: Record<string, string> = { js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8",
    svg: "image/svg+xml", ico: "image/x-icon", woff2: "font/woff2", png: "image/png" };
  for (const resource of await readdir(new URL("assets/", directory), { withFileTypes: true })) {
    if (!resource.isFile()) continue;
    const mime = codes[resource.name.split(".").at(-1) ?? ""];
    if (mime) assets.set("/assets/" + resource.name, { url: new URL("assets/" + encodeURIComponent(resource.name), directory), mime });
  }
  const sessions = new Map<string, BrowserSession>();
  const cookieText = (secret: string, age: number, https: boolean) =>
    [cookie + "=" + secret, "Path=/", "HttpOnly", "SameSite=Strict", "Max-Age=" + age, ...(https ? ["Secure"] : [])].join("; ");
  const logins = new Map<string, number[]>();
  const streams = new Map<string, Set<() => void>>();
  function closeSession(id: string) {
    sessions.delete(id);
    for (const end of streams.get(id) ?? []) end();
  }
  const handler = async (req: IncomingMessage, res: ServerResponse, url: URL, base: string): Promise<boolean> => {
    const { pathname: path } = url, method = req.method ?? "GET";
    const read = method === "GET" || method === "HEAD";
    const deliver = (value: unknown, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" }).end(method === "HEAD" ? undefined : JSON.stringify(value));
      return true;
    };
    if (read && path === "/") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" }).end(method === "HEAD" ? undefined : index);
      return true;
    }
    const asset = assets.get(path);
    if (read && asset) {
      res.writeHead(200, { "Content-Type": asset.mime, "Cache-Control": "public, max-age=31536000, immutable" })
        .end(method === "HEAD" ? undefined : await readFile(asset.url));
      return true;
    }
    if (!path.startsWith("/api/") || path === "/api/snapshot" || path === "/api/events") return false;
    const now = Date.now();
    const secure = base.startsWith("https:");
    const authId = req.headers.cookie?.split(";").map(x => x.trim()).find(x => x.startsWith(cookie + "="))?.slice(cookie.length + 1);
    const session = authId === undefined ? undefined : sessions.get(authId);
    const authenticated = session && session.expiration > now ? session : undefined;
    function openSession() {
      const id = randomBytes(24).toString("base64url");
      const current = { csrfToken: randomBytes(24).toString("base64url"), expiration: now + sessionTtlSeconds * 1000 };
      for (const [key, value] of sessions) if (value.expiration <= now) closeSession(key);
      sessions.set(id, current);
      res.setHeader("Set-Cookie", cookieText(id, sessionTtlSeconds, secure));
      return current;
    }
    const claims = (s: BrowserSession) => ({ authenticated: true, csrfToken: s.csrfToken, operator: { name: operatorName }, channelId: "web" });
    try {
      if (read && path === "/api/appearance") return deliver(await appearance());
      if (!read && req.headers.origin !== base) return deliver({ error: "CSRF_INVALID" }, 403);
      if (path === "/api/login" && method === "POST") {
        const ip = req.socket.remoteAddress ?? "";
        const prior = (logins.get(ip) ?? []).filter(t => now - t < 60_000);
        if (prior.length >= 10) return deliver({ error: "RATE_LIMIT" }, 429);
        const body = await jsonBody(req);
        if (typeof body.token !== "string" || !!token && !credentialsEqual(body.token, token)) {
          for (const [key, stamps] of logins) if (now - stamps.at(-1)! >= 60_000) logins.delete(key);
          logins.set(ip, [...prior, now]); return deliver({ error: "AUTH_REQUIRED" }, 401);
        }
        logins.delete(ip);
        if (authId) closeSession(authId);
        return deliver(claims(openSession()));
      }
      if (read && path === "/api/session") return authenticated ? deliver(claims(authenticated))
        : deliver({ error: "AUTH_REQUIRED" }, 401);
      if (!authenticated) return deliver({ error: "AUTH_REQUIRED" }, 401);
      if (path === "/api/changes" && method === "GET" && changes) {
        const id = authId!;
        const subscribers = streams.get(id) ?? new Set<() => void>();
        streams.set(id, subscribers);
        let ended = false, unsubscribe: (() => void) | undefined;
        let heartbeat: ReturnType<typeof setInterval> | undefined, expiry: ReturnType<typeof setTimeout> | undefined;
        const end = () => {
          if (ended) return;
          ended = true; clearInterval(heartbeat); clearTimeout(expiry); unsubscribe?.();
          subscribers.delete(end); if (!subscribers.size) streams.delete(id);
          if (!res.writableEnded) res.end();
        };
        const send = (event: string, data: unknown) => {
          if (ended) return;
          // A slow/disconnected client reconnects and rereads the current
          // resource rather than buffering an unbounded notification queue.
          if (!res.write("event: "+event+"\ndata: "+JSON.stringify(data)+"\n\n")) end();
        };
        unsubscribe = changes.subscribe(scopes => send("change", {scopes}));
        subscribers.add(end);
        res.once("close", end);
        res.writeHead(200, {"Content-Type":"text/event-stream; charset=utf-8","Cache-Control":"private, no-cache, no-store","X-Accel-Buffering":"no","Connection":"keep-alive"});
        send("ready", {});
        if (!ended) {
          heartbeat = setInterval(()=>send("heartbeat", {}),5000);
          expiry = setTimeout(()=>closeSession(id),authenticated.expiration-now);
        }
        return true;
      }
      if (!read && !credentialsEqual(req.headers["x-csrf-token"] as string ?? "", authenticated.csrfToken))
        return deliver({ error: "CSRF_INVALID" }, 403);
      if (path === "/api/logout" && method === "POST") {
        closeSession(authId!);
        res.setHeader("Set-Cookie", cookieText("", 0, secure));
        return deliver({ ok: true });
      }
      const answer = await api({ path: path.slice(4), query: url.searchParams, method, base, sessionId: authId!, body: () => jsonBody(req) });
      return answer ? deliver(answer.value, answer.status) : deliver({ error: "CC_CONSOLE_CAPABILITY_UNAVAILABLE" }, 501);
    } catch (error) {
      if (error instanceof RequestError) return deliver({ error: error.code }, error.status);
      if (error instanceof SyntaxError || error instanceof URIError) return deliver({ error: "INVALID_REQUEST" }, 400);
      return deliver({ error: "CC_CONSOLE_READ_FAILED" }, 503);
    }
  };
  return Object.assign(handler,{close(){ for (const id of [...streams.keys()]) closeSession(id); }});
}


const indexLinks = (text: string) => text.split(/\r?\n/).flatMap(line => {
  const match = /^- \[((?:\\.|[^\]\\])+)\]\(<([^<>]+)>\)(?:\s+[—–-]\s+(.+))?\s*$/.exec(line);
  if (!match) return [];
  const unescape = (value: string) => value.replace(/\\([\\\[\]])/g, "$1");
  try { return [{ label: unescape(match[1]!), path: decodeURIComponent(match[2]!), description: match[3] && unescape(match[3].trim()) }]; }
  catch { return []; }
});

export async function inventory(memoryIndex: string, skillsDir: string, contactsIndex?: string) {
  const memoryRoot = dirname(memoryIndex);
  const read = async (file: string) => {
    const stat = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    if (!stat?.isFile()) return undefined;
    return { text: await readFile(file, "utf8"), updatedAt: stat.mtime.toISOString() };
  };
  const root = await realpath(memoryRoot);
  const readMemory = async (file: string) => {
    const expected = resolve(root, relative(memoryRoot, file));
    const actual = await realpath(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    // Do not use a Markdown link to follow a symlink out of the indexed library.
    return actual === expected ? read(actual) : undefined;
  };
  const row = (kind: "memory" | "skill" | "contact", key: string, fallback: string, content: NonNullable<Awaited<ReturnType<typeof read>>>, categories: string[] = [], index?: {label: string; description?: string}) => {
    const {text, updatedAt} = content;
    const lines = text.split(/\r?\n/);
    return { text, data: {
      id: revisionOf(JSON.stringify([kind, key])), kind, name: index?.label ?? lines.find(s => s.startsWith("# "))?.slice(2) ?? fallback,
      summary: index ? index.description ?? (lines[0]?.startsWith("> ") ? index.label : undefined) : lines.find(s => s.startsWith("> "))?.slice(2), scope: "bot", status: "applied", revision: revisionOf(text), updatedAt,
      categories, ...(kind === "skill" && { origin: "installed" })
    } };
  };
  const flat = new Map<string, ReturnType<typeof row>>();
  const categories: {id: string; name: string}[] = [];
  const [index, skills] = await Promise.all([readMemory(memoryIndex), readdir(skillsDir, { withFileTypes: true })]);
  const relativeMemory = (file: string) => relative(memoryRoot, file).split(sep).join("/");
  const roots = indexLinks(index?.text ?? "").flatMap(link => {
    const file = resolve(memoryRoot, link.path);
    return /^entries\/[^/]+\.md$/.test(relativeMemory(file)) ? [{...link, file}] : [];
  });
  for (const entry of await Promise.all(roots.map(async link => ({...link, content: await readMemory(link.file)})))) {
    if (!entry.content) continue;
    const children = indexLinks(entry.content.text).flatMap(link => {
      const file = resolve(dirname(entry.file), link.path);
      return /^categories\/[^/]+\/entries\/[^/]+\.md$/.test(relativeMemory(file)) ? [{...link, file}] : [];
    });
    const key = basename(entry.file, ".md");
    if (!children.length) {
      flat.set(entry.file, row("memory", key, entry.label, entry.content, [], entry));
      continue;
    }
    const id = revisionOf(relativeMemory(entry.file));
    if (!categories.some(category => category.id === id)) categories.push({id, name: entry.label});
    const newChildren = [...new Map(children.map(child => [child.file, child])).values()];
    for (const child of await Promise.all(newChildren.map(async link => ({...link, content: await readMemory(link.file)})))) {
      const current = flat.get(child.file);
      if (current) {
        if (!current.data.categories.includes(id)) current.data.categories.push(id);
      } else if (child.content) {
        flat.set(child.file, row("memory", relativeMemory(child.file), child.label, child.content, [id], child));
      }
    }
  }
  const installed = await Promise.all(skills.filter(x => x.isDirectory()).map(async ({name}) => {
    const content = await read(join(skillsDir, name, "SKILL.md"));
    return content ? {...row("skill", name, name, content), skillKey:name} : undefined;
  }));
  const contacts = new Map<string, ReturnType<typeof row>>();
  if (contactsIndex) {
    const contactsRoot = await realpath(dirname(contactsIndex));
    const indexFile = join(contactsRoot, "index.md");
    const contactsList = await read(indexFile);
    for (const link of indexLinks(contactsList?.text ?? "")) {
      if (!/^people\/[^/\\]+\.md$/.test(link.path)) continue;
      const file = join(contactsRoot, link.path);
      const actual = await realpath(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
        throw error;
      });
      if (actual !== file || contacts.has(file)) continue;
      const content = await read(file);
      if (!content) continue;
      // The generated channel identity is for internal matching, not part of the human-readable profile.
      if (/^observed-[a-f0-9]{64}\.md$/.test(basename(file))) {
        content.text = content.text.replace(/(?:^|\r?\n)Channel identity \(provider metadata\):\r?\n\r?\n {4}\{"channel":[^\r\n]+\}\r?\n?/, "\n").trimEnd();
      }
      contacts.set(file, row("contact", link.path, link.label, content, [], link));
    }
  }
  return { categories, files: [...[...flat].map(([file,row])=>({...row,memoryPath:relativeMemory(file),skillKey:undefined})), ...installed.filter(x => x !== undefined).map(row=>({...row,memoryPath:undefined})), ...[...contacts.values()].map(row=>({...row,memoryPath:undefined,skillKey:undefined}))] };
}


export function createAppearance(path: string) {
  const defaultAppearance = { name: "CC Bot", icon: "cc-bot" };
  let pending: Promise<unknown> = Promise.resolve();
  const get = async () => {
    const state = await readFile(path, "utf8").then(body => JSON.parse(body) as typeof defaultAppearance)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return defaultAppearance;
        throw error;
      });
    return { ...state, version: revisionOf(JSON.stringify(state)) };
  };
  return {
    get,
    save(input: Record<string, unknown>) {
      const action = pending.then(async () => {
        const prior = await get();
        if (prior.version !== input.expectedVersion) return webError(409, "SETTINGS_VERSION_CONFLICT");
        if (typeof input.name !== "string" || !input.name.trim() || input.name.length > 80 || typeof input.icon !== "string" ||
          !["cc-bot", "moon", "star", "robot", "leaf"].includes(input.icon)) return webError(400, "SETTINGS_INPUT_INVALID");
        const temp = path + "." + randomUUID() + ".tmp";
        try {
          await writeFile(temp, JSON.stringify({ name: input.name.trim(), icon: input.icon }), { mode: 0o600, flag: "wx" });
          await rename(temp, path);
        } finally { await unlink(temp).catch(() => {}); }
        return get();
      });
      pending = action.catch(() => {});
      return action;
    }
  };
}
