import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Role, SessionOptions } from "../runtime.ts";
import { revisionOf, webError } from "./web.ts";
import type { ChatGPTAuth } from "../models/chatgpt-auth.ts";
export type ChatGPTSettings = { auth: ChatGPTAuth; baseURL: string; token: string };

const roles = { router: "router", review: "review", task: "lead" } as const;
type RoleName = keyof typeof roles;
const supported = ["low", "medium", "high", "xhigh", "max"] as const;
type Effort = typeof supported[number];
type Selection = { provider: string; model: string; reasoningEffort?: Effort };
type TeamModel = Selection & { id: string; description?: string };
type Model = { id: string; name: string | null; input: ("text" | "image")[] | null; contextWindow?: number | null; efforts: false | Record<string,string | null> | null };
type Provider = { id: string; api?: "openai-completions" | "openai-responses"; useDefaultApi?: boolean; endpoint: string; secret?: string | null; models: Model[] };
// Legacy Control and Goal Review selections are retained only for rollback; active routing and references use the three model families.
type Config = { version: string; providers: Provider[]; roles: Partial<Record<RoleName | "control" | "goalReview", Selection>>; teamModels?: TeamModel[] };

const invalid = () => webError(400, "SETTINGS_INPUT_INVALID");
const effortSet = new Set<string>(supported);
// The ChatGPT account catalog lists model slugs and names, not effort capabilities.
// The standard fixed reasoning levels are shared by the currently listed GPT-6/5.6 models.
// Operators can still override the model metadata through the existing catalog editor.
const subscriptionEfforts = Object.fromEntries(supported.map(e=>[e,e]));
const effectiveEfforts = (p: Provider,m: Model) => m.efforts ?? (p.api==="openai-responses"?subscriptionEfforts:null);
const comparable = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const modelName = (name: unknown): string => typeof name === "string" && name.length > 0 && name.length <= 256 && name.trim() === name && !/[\x00-\x1f\x7f]/.test(name) ? name : invalid();

function endpoint(value: unknown, editing: boolean): string {
  if (value === "") return "";
  if (typeof value !== "string" || value.length > 1024) return invalid();
  try {
    const u = new URL(value);
    if (u.username || u.password || u.search || u.hash || (u.protocol !== "https:" && (u.protocol !== "http:" ||
      (editing && !["127.0.0.1","localhost","[::1]"].includes(u.hostname))))) return invalid();
    return u.href.replace(/\/$/, "");
  } catch { return invalid(); }
}
const origin = (value: string) => new URL(value || "https://api.anthropic.com").origin;

export function openModelSettings(dataDir: string, env: NodeJS.ProcessEnv = process.env, model?: string, chatgpt?: ChatGPTSettings) {
  const file = join(dataDir, "credentials.model-settings.json");
  const defaultModel = model || env.CC_BOT_MODEL || env.ANTHROPIC_MODEL || "";
  let defaultEndpoint = "";
  try { defaultEndpoint = endpoint(env.ANTHROPIC_BASE_URL || "", false); } catch {}
  const entry = (id: string): Model => ({ id, name: null, input: null, efforts: null });
  const defaults: Config = {version: "deployment", providers: [{id:"claude", endpoint:defaultEndpoint,
    models: defaultModel ? [entry(defaultModel)] : []}], roles:{}};
  const load = (): Config => {
    try { return JSON.parse(readFileSync(file, "utf8")) as Config; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; return structuredClone(defaults); }
  };
  // A deployment-managed translator speaks Messages to the SDK and Chat Completions upstream.
  // Never let a console edit redirect its credentials or change its upstream.
  const bridgeModel = env.CC_BOT_OPENAI_MODEL;
  const bridgeURL = env.CC_BOT_OPENAI_BRIDGE_URL;
  const bridgeToken = env.CC_BOT_OPENAI_BRIDGE_TOKEN;
  let saved = load();
  const bridgeId = "openai-chat";
  const existing = saved.providers.find(p => p.id === bridgeId);
  if (bridgeModel) {
    if (!defaultEndpoint || !bridgeURL || !bridgeToken || (existing && !existing.api))
      throw new Error("OpenAI bridge requires a gateway base, bridge URL, token and an available openai-chat route");
    endpoint(bridgeURL, false);
    const route: Provider = existing ?? {id:bridgeId, api:"openai-completions", endpoint:defaultEndpoint, models:[]};
    route.endpoint = defaultEndpoint;
    if (!route.models.some(m => m.id === bridgeModel)) route.models.push(entry(modelName(bridgeModel)));
    if (!existing) saved.providers.push(route);
  } else if (existing?.api) {
    if ((Object.keys(roles) as RoleName[]).some(role => saved.roles[role]?.provider === bridgeId) || saved.teamModels?.some(s=>s.provider===bridgeId))
      throw new Error("A saved role still requires the OpenAI bridge");
    saved.providers = saved.providers.filter(p => p !== existing);
  }
  const profileId = (p: Provider) => p.api === "openai-responses" ? p.id.replace(/^(chatgpt|codex)-/,"") : undefined;
  function syncChatGPT(config: Config) {
    if (!chatgpt) return;
    for (const account of chatgpt.auth.profiles()) {
      const id = (account.kind==="codex"?"codex-":"chatgpt-") + account.id;
      let p = config.providers.find(p=>p.id===id);
      if (!p) { p={id,api:"openai-responses",endpoint:account.kind==="codex"?"https://chatgpt.com/backend-api":"https://api.openai.com/v1",models:[]};config.providers.push(p); }
      // Preserve operator model metadata while using the account-specific catalog.
      const selectedIds = [...(Object.keys(roles) as RoleName[]).map(role=>config.roles[role]),...(config.teamModels??[])].filter(s=>s?.provider===id).map(s=>s!.model);
      const prior=p.models;
      p.models=account.models.map(m=>prior.find(x=>x.id===m.id)??{...entry(m.id),name:m.name,
        ...(m.contextWindow&&{contextWindow:m.contextWindow}),...(m.input&&{input:m.input}),...(m.efforts&&{efforts:m.efforts})});
      // Keep previously selected models visible until the operator chooses a different one.
      p.models.push(...prior.filter(m=>selectedIds.includes(m.id)&&!p!.models.some(x=>x.id===m.id)));
    }
  }
  syncChatGPT(saved);
  // The file revision covers console edits. Include deployment inputs that can change
  // the effective catalog or routing without rewriting that file. Never hash credentials.
  const version = () => revisionOf(JSON.stringify([
    saved.version, defaultEndpoint, defaultModel, bridgeModel, bridgeModel ? bridgeURL : undefined, chatgpt?.auth.profiles()
  ]));
  // New sessions read the current runtime selections. Existing SDK sessions
  // keep the environment they started with.
  let running = structuredClone(saved);
  let queue = Promise.resolve();
  const auth = (p: Provider): {name: "ANTHROPIC_API_KEY" | "ANTHROPIC_AUTH_TOKEN"; value: string; source: string} | undefined => {
    if (p.api==="openai-responses") return chatgpt && {name:"ANTHROPIC_AUTH_TOKEN",value:chatgpt.token,source:p.id.startsWith("codex-")?"codex-oauth":"chatgpt-oauth"};
    if (p.api==="openai-completions") return {name:"ANTHROPIC_AUTH_TOKEN",value:bridgeToken!,source:"environment"};
    if (p.secret === null) return;
    if (p.secret) return {name: p.id === "claude" && env.ANTHROPIC_AUTH_TOKEN ? "ANTHROPIC_AUTH_TOKEN" : "ANTHROPIC_API_KEY", value:p.secret, source:"console"};
    if (p.id !== "claude" || origin(p.endpoint) !== origin(defaultEndpoint)) return;
    if (env.ANTHROPIC_AUTH_TOKEN) return {name:"ANTHROPIC_AUTH_TOKEN", value:env.ANTHROPIC_AUTH_TOKEN, source:"environment"};
    if (env.ANTHROPIC_API_KEY) return {name:"ANTHROPIC_API_KEY", value:env.ANTHROPIC_API_KEY, source:"environment"};
  };
  const getProvider = (config: Config, id: unknown) => config.providers.find(p=>p.id===id);
  const selection = (config: Config, role: RoleName): Selection =>
    config.roles[role] ?? (bridgeModel ? {provider:bridgeId, model:bridgeModel} : {provider: "claude", model: defaultModel});
  const runtimeSelection = (config: Config, s: Selection): Pick<SessionOptions,"env" | "model" | "effort"> => {
    const p = getProvider(config,s.provider)!;
    const modelWindow = p.models.find(m=>m.id===s.model)?.contextWindow;
    const runtimeEnv = modelWindow == null ? env : {...env, CLAUDE_CODE_AUTO_COMPACT_WINDOW:String(modelWindow)};
    if (p.id==="claude" && p.endpoint===defaultEndpoint && p.secret===undefined) return {env:runtimeEnv,model:s.model || undefined,effort:s.reasoningEffort};
    const e = {...runtimeEnv};
    for (const key of ["ANTHROPIC_API_KEY","ANTHROPIC_AUTH_TOKEN","ANTHROPIC_BASE_URL","ANTHROPIC_CUSTOM_HEADERS","ANTHROPIC_MODEL",
      "ANTHROPIC_DEFAULT_HAIKU_MODEL","ANTHROPIC_DEFAULT_SONNET_MODEL","ANTHROPIC_DEFAULT_OPUS_MODEL","ANTHROPIC_SMALL_FAST_MODEL"]) delete e[key];
    // Preserve the existing route's deployment headers only on its original origin.
    if (p.id==="claude" && origin(p.endpoint)===origin(defaultEndpoint) && env.ANTHROPIC_CUSTOM_HEADERS)
      e.ANTHROPIC_CUSTOM_HEADERS=env.ANTHROPIC_CUSTOM_HEADERS;
    if (p.api==="openai-responses") {
      if (!chatgpt) throw new Error("ChatGPT subscription bridge is not running");
      e.ANTHROPIC_BASE_URL=chatgpt.baseURL+"/profiles/"+profileId(p)+(s.reasoningEffort?"/effort/"+s.reasoningEffort:"");
      // This Responses route does not provide hosted tool search; all local SDK tool schemas load normally.
      e.ENABLE_TOOL_SEARCH="false";
      for (const key of ["ANTHROPIC_DEFAULT_HAIKU_MODEL","ANTHROPIC_DEFAULT_SONNET_MODEL","ANTHROPIC_DEFAULT_OPUS_MODEL","ANTHROPIC_SMALL_FAST_MODEL"]) e[key]=s.model;
    } else if (p.api) e.ANTHROPIC_BASE_URL=bridgeURL;
    else if (p.endpoint) e.ANTHROPIC_BASE_URL=p.endpoint;
    const a=auth(p);
    if (a) e[a.name]=a.value;
    return {env:e, model:s.model || undefined, effort:s.reasoningEffort};
  };
  const runtime = (config: Config, role: RoleName) => runtimeSelection(config,selection(config,role));
  const teamRuntime = (config: Config) => (config.teamModels??[]).map(s=>{
    const p=getProvider(config,s.provider)!, m=p.models.find(m=>m.id===s.model);
    return { id:s.id, provider:s.provider, label:m?.name??s.model, description:s.description, input:m?.input??null, contextWindow:m?.contextWindow??null, reasoningEfforts:m?.efforts==null?null:Object.keys(m.efforts||{}).filter(k=>effortSet.has(k)), ...runtimeSelection(config,s) };
  });
  const teamChanged = () => !comparable(teamRuntime(saved),teamRuntime(running));
  const affects = (r: RoleName) => !comparable(runtime(saved,r),runtime(running,r));
  const restart = () => (Object.keys(roles) as RoleName[]).some(affects) || teamChanged();
  const secretState = (p: Provider) => ({configured:p.api==="openai-responses"?!!chatgpt?.auth.profiles().find(a=>a.id===profileId(p))?.connected:!!auth(p),writable:!p.api,source:auth(p)?.source ?? "not-configured"});
  const references = (config: Config, provider: string, id: string) => [
    ...(provider==="claude"&&id===defaultModel || provider===bridgeId&&id===bridgeModel ? ["default"] : []),
    ...(Object.keys(roles) as RoleName[]).filter(role=>selection(config,role).provider===provider&&selection(config,role).model===id).map(role=>"role:"+role),
    ...(config.teamModels??[]).filter(s=>s.provider===provider&&s.model===id).map(s=>"team:"+s.id)
  ];
  const entries = (config: Config) => config.providers.map(p=>({provider:p.id,name:p.api==="openai-responses"?(p.id.startsWith("codex-")?"Codex OAuth · ":"ChatGPT 订阅 · ")+(chatgpt?.auth.profiles().find(a=>a.id===profileId(p))?.email||(p.id.startsWith("codex-")?"Codex 账号":p.id)):p.api?"OpenAI Chat Completions":p.id==="claude"?"Claude Agent SDK":p.id,
    api:p.api??"anthropic-messages",useDefaultApi:p.useDefaultApi===true,baseURL:p.endpoint,baseURLConfigured:!!p.endpoint,secret:secretState(p),
    models:p.models.map(m=>({id:m.id,name:m.name??m.id,configuredName:m.name,configuredInput:m.input,input:m.input??[],
      configuredContextWindow:m.contextWindow??null,configuredReasoningEfforts:m.efforts,reasoningEfforts:Object.keys(effectiveEfforts(p,m)||{}).filter(x=>effortSet.has(x)),
      references:references(config,p.id,m.id)}))}));
  const role = (r: RoleName) => ({role:r,editable:true,saved:selection(saved,r),savedExplicit:!!saved.roles[r],
    running:selection(running,r),nextStart:selection(saved,r),environmentOverrides:[],restartRequired:affects(r)});
  const catalog = () => { syncChatGPT(saved);return {version:version(),editable:true,providers:entries(saved)}; };
  function project() {
    syncChatGPT(saved);
    const route=selection(running,"router"), provider=getProvider(running,route.provider)!;
    const limit=Number(runtime(running,"router").env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW);
    return { modelVersion:version(), model:{...route,api:provider.api??"anthropic-messages",baseURL:provider.endpoint,
      contextWindow:Number.isSafeInteger(limit)&&limit>0?limit:null},
      roleModels:{catalog:entries(saved),roles:(Object.keys(roles) as RoleName[]).map(role),teamModels:{saved:saved.teamModels??[],running:running.teamModels??[],restartRequired:teamChanged()}},
      secrets:{model:secretState(getProvider(saved,"claude")!),github:{configured:false,writable:false,source:"not-configured"}},
      restartRequired:restart() };
  }
  async function change(input: Record<string,unknown>, update: (draft: Config) => void) {
    const next = queue.then(async () => {
      if (input.expectedVersion!==version()) webError(409,"SETTINGS_VERSION_CONFLICT");
      syncChatGPT(saved);
      const draft=structuredClone(saved);
      update(draft);
      if (comparable(draft,saved)) return false;
      draft.version=randomUUID();
      const tmp=file+"."+draft.version+".tmp";
      try { await writeFile(tmp,JSON.stringify(draft),{encoding:"utf8",mode:0o600,flag:"wx"}); await rename(tmp,file); }
      finally { await unlink(tmp).catch(()=>{}); }
      saved=draft;
      running=structuredClone(draft);
      return true;
    });
    queue=next.then(()=>{},()=>{});
    return next;
  }
  const savedReceipt = (changed: boolean) => ({ok:true,changed,checkOnly:false,version:version(),restartRequired:restart(),liveApplied:true});
  async function saveProvider(b: Record<string,unknown>) {
    return savedReceipt(await change(b,c=>{
      if (typeof b.provider!=="string"||!(/^[a-z][a-z0-9-]{0,63}$/).test(b.provider)) return invalid();
      const p=getProvider(c,b.provider);
      const protocol=p?.api??"anthropic-messages";
      if (b.api!==undefined && b.api!=="" && b.api!==protocol) return invalid();
      if (p?.api) {
        if (b.action==="create") return webError(409,"SETTINGS_MODEL_EXISTS");
        if (b.baseURL!==undefined && endpoint(b.baseURL,true)!==p.endpoint)
          return webError(400,"SETTINGS_ENDPOINT_MANAGED");
      }
      if (p && b.api!==undefined) {
        if (b.api==="") p.useDefaultApi=true;
        else delete p.useDefaultApi;
      }
      if (p?.api) return;
      if (b.action==="create") {
        if (p) return webError(409,"SETTINGS_MODEL_EXISTS");
        if (!b.baseURL) return invalid();
        c.providers.push({id:b.provider, endpoint:endpoint(b.baseURL,true),models:[entry(modelName(b.model))]});
      } else {
        if (!p) return invalid();
        if (b.baseURL!==undefined) {
          const next=endpoint(b.baseURL,true);
          // A stored key is specific to its original API origin.
          if (p.secret && origin(p.endpoint)!==origin(next)) p.secret=null;
          p.endpoint=next;
        }
      }
    }));
  }
  async function saveCatalog(b: Record<string,unknown>) {
    return savedReceipt(await change(b,c=>{
      const p=getProvider(c,b.provider);
      if(!p) return invalid();
      const prior=p.models.find(m=>m.id===b.id);
      if(p.api==="openai-responses"&&(b.action!=="edit"||b.model!==b.id))return invalid();
      if(b.action==="remove"){
        if(!prior || b.confirm!==true || references(c,p.id,prior.id).length) return invalid();
        p.models=p.models.filter(m=>m!==prior); return;
      }
      if (b.action!=="add"&&b.action!=="edit" || b.action==="edit"&&!prior) return invalid();
      const id=modelName(b.model);
      if(prior&&id!==prior.id&&references(c,p.id,prior.id).length) return invalid();
      if(p.models.some(m=>m.id===id&&m!==prior)) return webError(409,"SETTINGS_MODEL_EXISTS");
      const m:Model=prior??entry(id);
      m.id=id;
      if(b.name!==undefined) m.name=typeof b.name==="string"&&b.name.trim() ? modelName(b.name.trim()) : null;
      if(b.input!==undefined) {
        if(b.input!==null&&(!Array.isArray(b.input)||!b.input.every(x=>x==="text"||x==="image"))) return invalid();
        m.input=b.input as Model["input"];
      }
      if(b.contextWindow!==undefined) {
        const value=b.contextWindow;
        if(value!==null&&(typeof value!=="number"||!Number.isSafeInteger(value)||value<=0))return invalid();
        m.contextWindow=value as number|null;
      }
      if(b.reasoningEfforts!==undefined) {
        const e=b.reasoningEfforts;
        if(e!==false&&e!==null&&(typeof e!=="object"||Array.isArray(e)||!Object.entries(e as object).every(([k,v])=>
          k==="off" ? v===null : effortSet.has(k)&&(v===null||v===k)))) return invalid();
        m.efforts=e as Model["efforts"];
      }
      if(!prior)p.models.push(m);
    }));
  }
  function checkedSelection(c:Config,b:Record<string,unknown>): Selection {
    const p=getProvider(c,b.provider), m=p?.models.find(m=>m.id===b.model);
    if(!p||!m) return invalid();
    const selected:Selection={provider:p.id,model:m.id};
    if(b.reasoningEffort&&b.reasoningEffort!=="model-default"){
      if(typeof b.reasoningEffort!=="string"||!effortSet.has(b.reasoningEffort)||!Object.hasOwn(effectiveEfforts(p,m)||{},b.reasoningEffort)) return invalid();
      selected.reasoningEffort=b.reasoningEffort as Effort;
    }
    return selected;
  }
  async function saveRole(b: Record<string,unknown>) {
    if(typeof b.role!=="string"||!Object.hasOwn(roles,b.role)) return invalid();
    const r=b.role as RoleName;
    const changed=await change(b,c=>{
      c.roles[r]=checkedSelection(c,b);
    });
    return {...savedReceipt(changed),role:role(r)};
  }
  async function saveTeamModels(b:Record<string,unknown>) {
    const changed=await change(b,c=>{
      if(!Array.isArray(b.models)) return invalid();
      const ids=new Set<string>();
      const models:TeamModel[]=b.models.map(value=>{
        if(!value||typeof value!=="object"||typeof value.id!=="string"||!/^[a-z][a-z0-9-]{0,15}$/.test(value.id)||value.id.includes("--")||ids.has(value.id)) return invalid();
        ids.add(value.id);
        if(value.description!==undefined&&typeof value.description!=="string") return invalid();
        return {id:value.id,...checkedSelection(c,value),...(value.description?.trim()&&{description:value.description.trim()})};
      });
      if(models.length||(c.teamModels??[]).length)c.teamModels=models;
    });
    return {...savedReceipt(changed),teamModels:{saved:saved.teamModels??[],running:running.teamModels??[],restartRequired:teamChanged()}};
  }
  async function saveSecret(b: Record<string,unknown>) {
    const id=b.provider??"claude";
    await change(b,c=>{
      const p=getProvider(c,id);
      if(!p||p.api||b.confirm!==true) return invalid();
      if(b.action==="clear")p.secret=null;
      else if(b.action==="replace"&&typeof b.value==="string"&&b.value.trim()===b.value&&b.value.length>0&&b.value.length<=8192&&!/[\x00-\x1f\x7f]/.test(b.value))p.secret=b.value;
      else return invalid();
    });
    return {ok:true,state:secretState(getProvider(saved,id)!)};
  }
  const knownSecrets = () => [...new Set([...([saved,running].flatMap(c=>c.providers.flatMap(p=>auth(p)?.value??[]))),...(chatgpt?.auth.knownSecrets()??[])])];
  return { project,catalog,saveCatalog,saveProvider,saveRole,saveTeamModels,saveSecret,knownSecrets,chatgpt:chatgpt?.auth,forRole: (r: Role) => runtime(running,r==="lead"||r==="work"?"task":r==="goal-review"?"review":r==="control"||r==="watch"||r==="contact"?"router":r), forTeam:()=>teamRuntime(running) };
}
