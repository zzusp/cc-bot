import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

// Codex public OAuth client protocol (distinct from Sign in with ChatGPT).
// The originator identifies this app, not the Codex CLI or Pi.
const issuer="https://auth.openai.com";
export const codexEndpoint="https://chatgpt.com/backend-api/codex";
const clientId="app_EMoamEEZ73f0CkXaXp7hrann";
const redirect="http://localhost:1455/auth/callback";
const originator="cc_bot";
// The model-list API takes the Codex API compatibility version.
const catalogProtocolVersion="0.180.0";
export type CodexCredential={type:"oauth";access:string;refresh:string;expires:number;accountId:string};
export type CodexMethod="browser"|"device_code";
export type CodexAuthorization={url:string;deviceCode?:string};
export type CodexCatalogModel={id:string;name:string;contextWindow?:number;input?:("text"|"image")[];efforts?:Record<string,string>};
export type CodexLogin={authorization:Promise<CodexAuthorization>;credential:Promise<CodexCredential>;cancel:()=>void};
export type CodexBackend={
  login(method:CodexMethod,proxyUrl?:string):CodexLogin;
  refresh(credential:CodexCredential,proxyUrl?:string):Promise<CodexCredential>;
  catalog(access:string):CodexCatalogModel[]|Promise<CodexCatalogModel[]>;
};
type Json=Record<string,any>;
const string=(x:unknown)=>typeof x==="string"?x:"";
export function codexAccountId(token:string){
  try{const c=JSON.parse(Buffer.from(token.split(".")[1]??"","base64url").toString("utf8"));return string(c["https://api.openai.com/auth"]?.chatgpt_account_id);}
  catch{return "";}
}
export function codexHeaders(token:string){
  const accountId=codexAccountId(token);
  if(!accountId)throw new Error("CODEX_REAUTHORIZATION_REQUIRED");
  return {Authorization:"Bearer "+token,"chatgpt-account-id":accountId,originator,"User-Agent":"CC Bot"};
}
export function codexAuthorizationUrl(verifier:string,state:string){
  const url=new URL(issuer+"/oauth/authorize");
  url.search=new URLSearchParams({client_id:clientId,response_type:"code",redirect_uri:redirect,scope:"openid profile email offline_access",
    state,code_challenge:createHash("sha256").update(verifier).digest("base64url"),code_challenge_method:"S256",
    id_token_add_organizations:"true",codex_cli_simplified_flow:"true",originator}).toString();
  return url.href;
}
const errorCode=(body:Json)=>string(typeof body.error==="string"?body.error:body.error?.code) || string(body.code);
function authError(body:Json){
  const code=errorCode(body);
  return new Error(code==="invalid_grant"||code==="refresh_token_expired"||code==="refresh_token_revoked"?"CODEX_REAUTHORIZATION_REQUIRED":
    code==="unsupported_country_region_territory"?code:"CODEX_AUTH_FAILED");
}
function readCredential(body:Json,previous?:CodexCredential):CodexCredential{
  const access=string(body.access_token),refresh=string(body.refresh_token)||previous?.refresh||"",seconds=Number(body.expires_in);
  const accountId=codexAccountId(access);
  if(!access||!refresh||!accountId||!Number.isFinite(seconds)||seconds<=0)throw new Error("CODEX_AUTH_FAILED");
  return {type:"oauth",access,refresh,expires:Date.now()+seconds*1000,accountId};
}
export function createCodexBackend(request:typeof fetch=fetch):CodexBackend{
  const token=async(params:Record<string,string>,signal?:AbortSignal,previous?:CodexCredential)=>{
    const response=await request(issuer+"/oauth/token",{method:"POST",redirect:"error",signal,headers:{"Content-Type":"application/x-www-form-urlencoded"},
      body:new URLSearchParams({client_id:clientId,...params})});
    const body=await response.json().catch(()=>({})) as Json;
    if(!response.ok)throw authError(body);
    return readCredential(body,previous);
  };
  const exchange=(code:string,verifier:string,uri:string,signal:AbortSignal)=>token({grant_type:"authorization_code",code,code_verifier:verifier,redirect_uri:uri},signal);
  const postDevice=(path:string,body:Json,signal:AbortSignal)=>request(issuer+"/api/accounts/deviceauth/"+path,{method:"POST",redirect:"error",signal,
    headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  return {
    login(method){
      const controller=new AbortController(),authorization=Promise.withResolvers<CodexAuthorization>();
      let server:ReturnType<typeof createServer>|undefined;
      const credential=(async()=>{
        if(method==="device_code"){
          const initial=await postDevice("usercode",{client_id:clientId},controller.signal);
          const device=await initial.json().catch(()=>({})) as Json;
          if(!initial.ok)throw authError(device);
          const deviceAuthId=string(device.device_auth_id),deviceCode=string(device.user_code);
          let interval=Number(device.interval)||5;
          if(!deviceAuthId||!deviceCode)throw new Error("CODEX_AUTH_FAILED");
          authorization.resolve({url:issuer+"/codex/device",deviceCode});
          for(;;){
            await delay(Math.max(1,interval)*1000,undefined,{signal:controller.signal});
            const response=await postDevice("token",{device_auth_id:deviceAuthId,user_code:deviceCode},controller.signal);
            const body=await response.json().catch(()=>({})) as Json;
            if(response.ok){
              const code=string(body.authorization_code),verifier=string(body.code_verifier);
              if(!code||!verifier)throw new Error("CODEX_AUTH_FAILED");
              return exchange(code,verifier,issuer+"/deviceauth/callback",controller.signal);
            }
            if(errorCode(body)==="unsupported_country_region_territory")throw authError(body);
            if(errorCode(body)==="slow_down"){interval+=5;continue;}
            if(response.status===403||response.status===404||errorCode(body)==="deviceauth_authorization_pending")continue;
            throw authError(body);
          }
        }
        const verifier=randomBytes(32).toString("base64url"),state=randomBytes(32).toString("base64url");
        const result=Promise.withResolvers<CodexCredential>();
        let consuming=false;
        server=createServer(async(req,res)=>{
          const url=new URL(req.url??"/",redirect);
          if(req.method!=="GET"||url.pathname!=="/auth/callback"||url.searchParams.get("state")!==state||consuming){
            res.writeHead(400).end("Invalid OAuth callback.");return;
          }
          consuming=true;
          try{
            const code=url.searchParams.get("code");
            if(!code||url.searchParams.has("error"))throw new Error("CODEX_AUTH_FAILED");
            const value=await exchange(code,verifier,redirect,controller.signal);
            res.writeHead(200,{"Content-Type":"text/plain","Cache-Control":"no-store"}).end("Codex sign-in completed. Return to CC Bot.");
            result.resolve(value);
          }catch(e){res.writeHead(400,{"Cache-Control":"no-store"}).end("Codex sign-in did not complete.");result.reject(e);}
        });
        await new Promise<void>((resolve,reject)=>{server!.once("error",reject);server!.listen(1455,"127.0.0.1",()=>resolve());});
        controller.signal.addEventListener("abort",()=>result.reject(new Error("CODEX_SIGN_IN_EXPIRED")),{once:true});
        authorization.resolve({url:codexAuthorizationUrl(verifier,state)});
        return await result.promise;
      })().catch(error=>{authorization.reject(error);throw error;}).finally(()=>server?.close());
      void credential.catch(()=>{});void authorization.promise.catch(()=>{});
      return {authorization:authorization.promise,credential,cancel:()=>controller.abort()};
    },
    refresh:(credential)=>token({grant_type:"refresh_token",refresh_token:credential.refresh},undefined,credential),
    async catalog(access){
      const response=await request(codexEndpoint+"/models?client_version="+catalogProtocolVersion,{headers:codexHeaders(access),redirect:"error"});
      const payload=await response.json().catch(()=>({})) as Json;
      if(!response.ok||!Array.isArray(payload.models))throw authError(payload);
      return payload.models.filter((m:Json)=>m.visibility==="list"&&string(m.slug)).map((m:Json)=>({
        id:m.slug,name:string(m.display_name)||m.slug,
        ...(Number.isSafeInteger(m.context_window)&&m.context_window>0&&{contextWindow:m.context_window}),
        ...(Array.isArray(m.input_modalities)&&{input:m.input_modalities.filter((v:unknown)=>v==="text"||v==="image")}),
        ...(Array.isArray(m.supported_reasoning_levels)&&{efforts:Object.fromEntries(m.supported_reasoning_levels
          .map((e:Json)=>string(e.effort)).filter((v:string)=>["low","medium","high","xhigh","max"].includes(v)).map((e:string)=>[e,e]))})
      }));
    }
  };
}
