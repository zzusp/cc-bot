import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { join } from "node:path";
import { Agent, ProxyAgent, fetch as undiciFetch } from "undici";

const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const tokenUrl = issuer + "/api/accounts/oauth/token";
const permission = "chatgpt.tokens.use.direct";
const scopes = "openid profile email offline_access resource.invoke " + permission;
export const profileFile = "credentials.chatgpt.json";
export const hostFile = "chatgpt-host.json";
const random = () => randomBytes(32).toString("base64url");

type Json = Record<string, unknown>;
type Tokens = { accessToken: string; refreshToken: string; idToken?: string; expiresAt: number; scopes: string[] };
export type CatalogModel = { id: string; name: string };
type Profile = { id: string; clientId: string; subject: string; email: string; tokens?: Tokens; needsLogin?: boolean; models: CatalogModel[] };
type Storage = { profiles: Profile[]; pendingRegistration?: string; proxyUrl?: string };
type Pending = { url: string; server: Server; timer: ReturnType<typeof setTimeout> };
export class ChatGPTAuthError extends Error {
  readonly code:string; readonly status:number;
  constructor(code: string, status = 400) { super(code);this.code=code;this.status=status; }
}
function read<T>(path: string, fallback: T): T {
  try { return JSON.parse(readFileSync(path, "utf8")) as T; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return fallback; throw e; }
}
async function atomic(path: string, value: unknown) {
  const tmp = path + "." + randomUUID() + ".tmp";
  try { await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" }); await rename(tmp, path); }
  finally { await unlink(tmp).catch(() => {}); }
}
function str(value: unknown) { return typeof value === "string" ? value : ""; }
export function authorizationUrl(host: string, redirect: string, verifier: string, state: string, nonce: string, clientId?: string, email?: string) {
  const url = new URL(issuer + "/api/accounts/authorize");
  url.search = new URLSearchParams({
    client_id: clientId ?? "dynamic_agent_client", ...(clientId ? (email ? { login_hint: email } : {}) : { agent_name_hint: "CC Bot" }),
    ext_agent_host_id: host, redirect_uri: redirect, response_type: "code", scope: scopes, resource,
    state, nonce, code_challenge_method: "S256", code_challenge: createHash("sha256").update(verifier).digest("base64url")
  }).toString();
  return url.href;
}
export class ChatGPTAuth {
  private pending?: Pending;
  private attemptError?: string;
  private refreshes = new Map<string, Promise<string>>();
  private mutations: Promise<unknown> = Promise.resolve();
  readonly dir:string; private readonly request:typeof fetch;
  private proxy?: {url:string; agent:ProxyAgent};
  private direct?: Agent;
  constructor(dir: string, request: typeof fetch = undiciFetch as unknown as typeof fetch) {this.dir=dir;this.request=request;}
  private get path() { return join(this.dir, profileFile); }
  private data() { return read<Storage>(this.path, { profiles: [] }); }
  private mutate(change: (data: Storage) => void) {
    const next = this.mutations.then(async () => {
      const data = this.data(); change(data);
      await mkdir(this.dir, { recursive: true });
      await atomic(this.path, data);
    });
    this.mutations = next.catch(() => {});
    return next;
  }
  profiles() {
    return this.data().profiles.map(p => ({
      id: p.id, email: p.email, connected: !p.needsLogin && !!p.tokens?.scopes.includes(permission) && !!p.tokens.refreshToken,
      models: p.models.map(m => ({ ...m }))
    }));
  }
  status() { return { profiles: this.profiles(), proxyUrl:this.data().proxyUrl??"", pending: !!this.pending, authorizationUrl: this.pending?.url??null, error: this.attemptError ?? null }; }
  async saveProxy(input: unknown) {
    if(typeof input!=="string")throw new ChatGPTAuthError("CHATGPT_PROXY_INVALID");
    let url="";
    if(input.trim()){
      try{
        const p=new URL(input.trim());
        if(!["http:","https:","socks5:"].includes(p.protocol)||!p.hostname||p.username||p.password||p.search||p.hash||p.pathname!=="/"&&p.pathname!=="")
          throw new Error();
        url=p.toString().replace(/\/$/,"");
      }catch{throw new ChatGPTAuthError("CHATGPT_PROXY_INVALID");}
    }
    await this.mutate(data=>{if(url)data.proxyUrl=url;else delete data.proxyUrl;});
    this.attemptError=undefined;
    return this.status();
  }
  // Per-subscription request transport only: browser OAuth uses the browser's own network.
  // No global dispatcher, no TLS overrides, no automatic alternate route.
  readonly requestAPI:typeof fetch=async(input,init)=>{
    const url=this.data().proxyUrl??"";
    if(this.proxy?.url!==url){
      if(this.proxy){void this.proxy.agent.close().catch(()=>{});this.proxy=undefined;}
      if(url)this.proxy={url,agent:new ProxyAgent(url)};
    }
    const options={...init,dispatcher:this.proxy?.agent??(this.direct??=new Agent())};
    try{return await this.request(input,options);}
    catch(e){if(init?.signal?.aborted)throw e;throw new ChatGPTAuthError(url?"CHATGPT_PROXY_CONNECTION_FAILED":"CHATGPT_NETWORK_ERROR",502);}
  };
  knownSecrets(){return this.data().profiles.flatMap(p=>p.tokens?[p.tokens.accessToken,p.tokens.refreshToken,p.tokens.idToken].filter((v):v is string=>!!v):[]);}
  private profile(id: string) {
    const p = this.data().profiles.find(p => p.id === id);
    if (!p) throw new ChatGPTAuthError("CHATGPT_ACCOUNT_NOT_FOUND", 404);
    return p;
  }
  async hostId() {
    const path = join(this.dir, hostFile), present = read<{ id: string } | null>(path, null);
    if (present) return present.id;
    const id = "urn:uuid:" + randomUUID();
    await mkdir(this.dir, { recursive: true });
    await atomic(path, { id });
    return id;
  }
  private async json(url: string, init?: RequestInit): Promise<Json> {
    const r = await this.requestAPI(url, { ...init, redirect: "error" });
    const body = await r.json().catch(() => ({})) as Json;
    if (!r.ok) {
      const code = typeof body.error === "string" ? body.error : str((body.error as Json | undefined)?.code);
      throw new ChatGPTAuthError(code || "CHATGPT_REQUEST_FAILED", r.status);
    }
    return body;
  }
  private grant(params: Record<string, string>) {
    return this.json(tokenUrl, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ ...params, resource }) });
  }
  private tokens(data: Json, previous?: Tokens): Tokens {
    const accessToken = str(data.access_token), refreshToken = str(data.refresh_token) || previous?.refreshToken || "";
    const seconds = Number(data.expires_in);
    const granted = typeof data.scope === "string" ? data.scope.split(/\s+/).filter(Boolean) : previous?.scopes ?? [];
    if (!accessToken || !refreshToken || !Number.isFinite(seconds) || seconds <= 0) throw new ChatGPTAuthError("CHATGPT_TOKEN_RESPONSE_INVALID");
    return { accessToken, refreshToken, idToken: str(data.id_token) || previous?.idToken, expiresAt: Date.now() + seconds * 1000, scopes: granted };
  }
  private async identity(token: string, clientId: string, nonce: string) {
    const [h, b, sig, extra] = token.split(".");
    if (!h || !b || !sig || extra) throw new ChatGPTAuthError("CHATGPT_ID_TOKEN_INVALID");
    const header = JSON.parse(Buffer.from(h, "base64url").toString()) as Json;
    const claims = JSON.parse(Buffer.from(b, "base64url").toString()) as Json;
    const config = await this.json(issuer + "/.well-known/openid-configuration");
    const jwksUrl = new URL(str(config.jwks_uri));
    if (jwksUrl.origin !== issuer || header.alg !== "RS256") throw new ChatGPTAuthError("CHATGPT_ID_TOKEN_INVALID");
    const jwks = await this.json(jwksUrl.href);
    const jwk = (jwks.keys as (Json & { kty: string })[] | undefined)?.find(k => k.kid === header.kid && k.kty === "RSA");
    const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!jwk || !verify("RSA-SHA256", Buffer.from(h + "." + b), createPublicKey({key:jwk as import("node:crypto").JsonWebKey,format:"jwk"}), Buffer.from(sig,"base64url")) ||
      claims.iss !== issuer || !audience.includes(clientId) || (audience.length > 1 && claims.azp !== clientId) ||
      claims.nonce !== nonce || typeof claims.exp !== "number" || claims.exp <= Date.now()/1000 || !str(claims.sub))
      throw new ChatGPTAuthError("CHATGPT_ID_TOKEN_INVALID");
    return { subject: str(claims.sub), email: str(claims.email) };
  }
  async begin(profileId?: string, port = 1455) {
    if (this.pending) return { url: this.pending.url };
    const prior = profileId ? this.profile(profileId) : undefined;
    const retryId = !profileId ? this.data().pendingRegistration : undefined;
    const registered = prior?.clientId ?? retryId;
    const host = await this.hostId(), verifier = random(), state = random(), nonce = random();
    this.attemptError = undefined;
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject); server.listen(port, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
    const redirect = "http://127.0.0.1:" + (server.address() as {port:number}).port + "/auth/callback";
    const url = authorizationUrl(host, redirect, verifier, state, nonce, registered, prior?.email);
    const finish = () => { if (this.pending?.server === server) { clearTimeout(this.pending.timer); this.pending = undefined; } server.close(); };
    let consuming = false;
    server.on("request", async (req, res) => {
      const callback = new URL(req.url ?? "/", redirect);
      if (req.method !== "GET" || callback.pathname !== "/auth/callback" || callback.searchParams.get("state") !== state || consuming) {
        res.writeHead(400).end("Invalid OAuth callback."); return;
      }
      consuming = true;
      try {
        if (callback.searchParams.has("error")) {const code=callback.searchParams.get("error");throw new ChatGPTAuthError(code==="access_denied"?"CHATGPT_AUTHORIZATION_DECLINED":code??"CHATGPT_SIGN_IN_FAILED");}
        const code = callback.searchParams.get("code"), returned = callback.searchParams.get("client_id");
        const clientId = registered ?? returned;
        if (!code || !clientId || clientId === "dynamic_agent_client" || (returned && returned !== clientId)) throw new ChatGPTAuthError("CHATGPT_REGISTRATION_INVALID");
        if(!prior)await this.mutate(data=>{data.pendingRegistration=clientId});
        const result = await this.grant({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirect });
        const tokens = this.tokens(result);
        const identity = await this.identity(tokens.idToken ?? "", clientId, nonce);
        if (prior && prior.subject !== identity.subject) throw new ChatGPTAuthError("CHATGPT_ACCOUNT_CHANGED");
        const profile = { id: prior?.id ?? randomUUID(), clientId, ...identity, tokens, models: prior?.models ?? [] };
        await this.mutate(data => { data.profiles = [...data.profiles.filter(p => p.id !== profile.id), profile];if(data.pendingRegistration===clientId)delete data.pendingRegistration; });
        if (tokens.scopes.includes(permission)) {
          try { await this.discover(profile.id); } catch(e) { this.attemptError = e instanceof ChatGPTAuthError ? e.code : "CHATGPT_MODEL_DISCOVERY_FAILED"; }
        } else this.attemptError = "CHATGPT_PLAN_NOT_AUTHORIZED";
        res.writeHead(200, {"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store"}).end("ChatGPT sign-in completed. Return to CC Bot.");
      } catch (e) {
        this.attemptError = e instanceof ChatGPTAuthError ? e.code : "CHATGPT_SIGN_IN_FAILED";
        res.writeHead(400, {"Content-Type":"text/plain; charset=utf-8","Cache-Control":"no-store"}).end("Sign-in did not complete. Return to CC Bot.");
      } finally { finish(); }
    });
    const timer = setTimeout(() => { this.attemptError = "CHATGPT_SIGN_IN_EXPIRED"; finish(); }, 10 * 60_000);
    this.pending = { url, server, timer };
    return { url };
  }
  async access(id: string): Promise<string> {
    const p = this.profile(id);
    if (p.needsLogin || !p.tokens || !p.tokens.scopes.includes(permission)) throw new ChatGPTAuthError("CHATGPT_PLAN_NOT_AUTHORIZED", 401);
    if (p.tokens.expiresAt > Date.now() + 60_000) return p.tokens.accessToken;
    const running = this.refreshes.get(id);
    if (running) return running;
    const refresh = (async () => {
      let result:Json;
      try {result=await this.grant({grant_type:"refresh_token",client_id:p.clientId,refresh_token:p.tokens!.refreshToken});}
      catch(e){
        if(e instanceof ChatGPTAuthError && e.code==="invalid_grant"){
          await this.mutate(data=>{const current=data.profiles.find(x=>x.id===id);if(current?.tokens?.refreshToken===p.tokens!.refreshToken)current.needsLogin=true;});
          throw new ChatGPTAuthError("CHATGPT_REAUTHORIZATION_REQUIRED",401);
        }
        throw e;
      }
      const tokens = this.tokens(result, p.tokens);
      await this.mutate(data => { const current = data.profiles.find(x=>x.id===id); if (current?.tokens?.refreshToken === p.tokens!.refreshToken) current.tokens = tokens; });
      if (!tokens.scopes.includes(permission)) throw new ChatGPTAuthError("CHATGPT_PLAN_NOT_AUTHORIZED", 401);
      return tokens.accessToken;
    })().finally(() => { this.refreshes.delete(id); });
    this.refreshes.set(id, refresh);
    return refresh;
  }
  async discover(id: string) {
    const token = await this.access(id);
    const data = await this.json(resource + "/models", { headers: { Authorization: "Bearer " + token } });
    const models = (data.models as Json[]).filter(m=>m.visibility === "list" && str(m.slug)).map(m=>({id:str(m.slug),name:str(m.display_name) || str(m.slug)}));
    await this.mutate(data=>{const p=data.profiles.find(p=>p.id===id); if(p)p.models=models;});
    return models;
  }
  async signOut(id: string) {
    await this.refreshes.get(id)?.catch(()=>{});
    const p = this.profile(id);
    let revoked = !p.tokens;
    if (p.tokens) {
      try {
        const config = await this.json(issuer + "/.well-known/openid-configuration");
        const url = new URL(str(config.revocation_endpoint));
        if (url.origin !== issuer) throw new Error("Invalid revocation endpoint");
        const r = await this.requestAPI(url.href, { method:"POST",redirect:"error",headers:{"Content-Type":"application/x-www-form-urlencoded"},
          body:new URLSearchParams({token:p.tokens.refreshToken,token_type_hint:"refresh_token",client_id:p.clientId}) });
        revoked = r.ok;
      } catch { /* Local sign-out remains possible if revocation is unavailable. */ }
    }
    await this.mutate(data=>{const current=data.profiles.find(x=>x.id===id);if(current)delete current.tokens;});
    return { revoked };
  }
  close() { if(this.direct){void this.direct.close().catch(()=>{});this.direct=undefined;} if(this.proxy){void this.proxy.agent.close().catch(()=>{});this.proxy=undefined;} if (this.pending) { clearTimeout(this.pending.timer); this.pending.server.close(); this.pending=undefined; } }
}
