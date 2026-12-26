import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatGPTAuth,profileFile,hostFile } from "../src/models/chatgpt-auth.ts";
import { toResponses, startChatGPTBridge, translateResponse } from "../src/models/chatgpt-responses.ts";
import { openModelSettings } from "../src/console/model-settings.ts";
import { createWebSettings } from "../src/console/web-settings.ts";
import { startSession } from "../src/runtime.ts";

const account="8e114fbc-5789-45d2-947b-0338864c65e1";
const issuer="https://auth.openai.com";
const permission="chatgpt.tokens.use.direct";
const tokens={accessToken:"access-fixture",refreshToken:"refresh-fixture",expiresAt:Date.now()+3600000,scopes:[permission]};
const profile={id:account,clientId:"oaiapp_fixture",subject:"subject-fixture",email:"fixture@example.test",tokens,models:[{id:"gpt-fixture",name:"Fixture GPT"}]};
async function dir(t:import("node:test").TestContext){
 const path=await mkdtemp(join(tmpdir(),"cc-chatgpt-"));t.after(()=>rm(path,{recursive:true,force:true,maxRetries:5,retryDelay:100}));return path;
}
function stream(events:any[]){
 return new Response(events.map(e=>"data: "+JSON.stringify(e)+"\r\n\r\n").join(""),{headers:{"Content-Type":"text/event-stream"}});
}
const textItem=(text:string)=>({type:"message",role:"assistant",content:[{type:"output_text",text}]});
const callItem=(name:string,id:string,args:object)=>({type:"function_call",namespace:"cc_bot",name,call_id:id,arguments:JSON.stringify(args)});
const ending=(output:any[])=>({type:"response.completed",response:{output,usage:{input_tokens:120,input_tokens_details:{cached_tokens:20},output_tokens:9}}});
const messages=(output:any[])=>stream([{type:"response.created"},...output.map((item,output_index)=>({type:"response.output_item.done",item,output_index})),ending(output)]);
test("OAuth uses app registration, checks callback state and signed ID token, saves and reuses the issued client",async t=>{
 const data=await dir(t);
 const {publicKey,privateKey}=generateKeyPairSync("rsa",{modulusLength:2048});
 const jwk={...publicKey.export({format:"jwk"}),kid:"fixture"};
 let nonce="",grant:URLSearchParams|undefined;
 const request=async(url:string|URL|Request,init?:RequestInit)=>{
  const path=String(url);
  if(path.endsWith("openid-configuration"))return Response.json({jwks_uri:issuer+"/jwks",revocation_endpoint:issuer+"/revoke"});
  if(path.endsWith("/jwks"))return Response.json({keys:[jwk]});
  if(path.endsWith("/oauth/token")){
   grant=new URLSearchParams(String(init?.body));
   const head=Buffer.from(JSON.stringify({alg:"RS256",kid:"fixture"})).toString("base64url");
   const body=Buffer.from(JSON.stringify({iss:issuer,aud:"oaiapp_fixture",sub:"sub-fixture",email:"fixture@example.test",nonce,exp:Math.floor(Date.now()/1000)+3600})).toString("base64url");
   const token=head+"."+body+"."+sign("RSA-SHA256",Buffer.from(head+"."+body),privateKey).toString("base64url");
   return Response.json({access_token:"secret-access",refresh_token:"secret-refresh",id_token:token,expires_in:3600,scope:permission});
  }
  if(path.endsWith("/models")){assert.equal(new Headers(init?.headers).get("authorization"),"Bearer secret-access");return Response.json({models:[{slug:"gpt-fixture",display_name:"GPT Fixture",visibility:"list"},{slug:"hidden",visibility:"hidden"}]});}
  if(path.endsWith("/revoke"))return new Response(null,{status:200});
  throw new Error("Unexpected request "+path);
 };
 const auth=new ChatGPTAuth(data,request as typeof fetch);t.after(()=>auth.close());
 const login=await auth.begin(undefined,0),url=new URL(login.url);
 assert.equal(url.origin,issuer);assert.equal(url.searchParams.get("client_id"),"dynamic_agent_client");assert.equal(url.searchParams.get("agent_name_hint"),"CC Bot");
 assert.match(url.searchParams.get("ext_agent_host_id")!,/^urn:uuid:/);nonce=url.searchParams.get("nonce")!;
 const callback=new URL(url.searchParams.get("redirect_uri")!);
 callback.search=new URLSearchParams({code:"fake-code",state:"wrong",client_id:"oaiapp_fixture"}).toString();
 assert.equal((await fetch(callback)).status,400);assert.equal(grant,undefined);
 callback.searchParams.set("state",url.searchParams.get("state")!);
 assert.equal((await fetch(callback)).status,200);
 assert.equal(grant!.get("client_id"),"oaiapp_fixture");assert.equal(grant!.get("resource"),"https://api.openai.com/v1");
 const saved=auth.profiles()[0];assert.equal(saved.connected,true);assert.deepEqual(saved.models,[{id:"gpt-fixture",name:"GPT Fixture"}]);
 assert.doesNotMatch(JSON.stringify(auth.status()),/secret-access|secret-refresh/);
 if(process.platform!=="win32")assert.equal((await stat(join(data,profileFile))).mode&0o777,0o600);
 const before=await readFile(join(data,hostFile),"utf8");
 const reconnect=await auth.begin(saved.id,0);assert.equal(new URL(reconnect.url).searchParams.get("client_id"),"oaiapp_fixture");
 assert.equal(await readFile(join(data,hostFile),"utf8"),before);auth.close();
 assert.deepEqual(await auth.signOut(saved.id),{revoked:true});assert.equal(auth.profiles()[0].connected,false);
 assert.doesNotMatch(await readFile(join(data,profileFile),"utf8"),/secret-access|secret-refresh/);
});
test("parallel model calls share one refresh and retain rotated credentials",async t=>{
 const data=await dir(t);
 await writeFile(join(data,profileFile),JSON.stringify({profiles:[{...profile,tokens:{...tokens,expiresAt:0}}]}));
 let refreshed=0;
 const auth=new ChatGPTAuth(data,(async(_url,init)=>{refreshed++;const b=new URLSearchParams(String(init?.body));assert.equal(b.get("refresh_token"),"refresh-fixture");return Response.json({access_token:"new-access",refresh_token:"new-refresh",expires_in:3600});}) as typeof fetch);
 assert.deepEqual(await Promise.all([auth.access(account),auth.access(account),auth.access(account)]),["new-access","new-access","new-access"]);
 assert.equal(refreshed,1);assert.equal(await new ChatGPTAuth(data).access(account),"new-access");
 assert.match(await readFile(join(data,profileFile),"utf8"),/new-refresh/);
});
async function expiryFixture(t:import("node:test").TestContext, request:typeof fetch) {
 const data=await dir(t);
 await writeFile(join(data,profileFile),JSON.stringify({profiles:[profile]}));
 const auth=new ChatGPTAuth(data,request);
 const bridge=await startChatGPTBridge(auth);
 t.after(async()=>{await bridge.close();auth.close();});
 const send=(path="")=>fetch(bridge.baseURL+"/profiles/"+account+"/v1/messages"+path,{
  method:"POST",headers:{Authorization:"Bearer "+bridge.token,"Content-Type":"application/json"},
  body:JSON.stringify({model:"gpt-fixture",messages:[{role:"user",content:"hello"}]})
 });
 return {auth,send};
}
const expired=()=>Response.json({error:{code:"token_expired"}},{status:401});
test("early token_expired refreshes once and retries the same Responses body",async t=>{
 const attempts:string[]=[], bodies:unknown[]=[];
 const {auth,send}=await expiryFixture(t,(async(url,init)=>{
  if(String(url).startsWith(issuer)){
   attempts.push("refresh");
   return Response.json({access_token:"fresh",refresh_token:"rotated",expires_in:3600});
  }
  attempts.push(new Headers(init?.headers).get("Authorization")!);
  bodies.push(init?.body);
  return bodies.length===1?expired():messages([textItem("success")]);
 }) as typeof fetch);
 const result=await send();
 assert.equal(result.status,200);
 assert.match(await result.text(),/success/);
 assert.deepEqual(attempts,["Bearer access-fixture","refresh","Bearer fresh"]);
 assert.equal(bodies[0],bodies[1]);
 assert.equal(await auth.access(account),"fresh");
});
test("concurrent and late token_expired responses share the rotated credentials",async t=>{
 let refreshes=0, rejected=0;
 const late=Promise.withResolvers<Response>();
 const {auth}=await expiryFixture(t,(async(url,init)=>{
  if(String(url).startsWith(issuer)){
   refreshes++;
   return Response.json({access_token:"fresh",refresh_token:"rotated",expires_in:3600});
  }
  if(new Headers(init?.headers).get("Authorization")==="Bearer access-fixture"){
   return ++rejected===1?late.promise:expired();
  }
  return Response.json({models:[]});
 }) as typeof fetch);
 const first=auth.discover(account);
 await Promise.all([auth.discover(account),auth.discover(account)]);
 late.resolve(expired());
 await first;
 assert.equal(rejected,3);
 assert.equal(refreshes,1);
 assert.equal(await auth.access(account),"fresh");
});
test("token_expired on count retries once, other failures and streamed errors never retry",async t=>{
 let refreshes=0,calls=0;
 let respond=expired;
 const {send}=await expiryFixture(t,(async(url)=>{
  if(String(url).startsWith(issuer)){
   refreshes++;
   return Response.json({access_token:"fresh",expires_in:3600});
  }
  calls++;
  return respond();
 }) as typeof fetch);
 assert.equal((await send("/count_tokens")).status,401);
 assert.deepEqual([refreshes,calls],[1,2]);
 respond=()=>Response.json({error:{code:"insufficient_scope"}},{status:401});
 assert.equal((await send()).status,401);
 respond=()=>Response.json({error:{code:"token_expired"}},{status:502});
 assert.equal((await send()).status,502);
 respond=()=>stream([{type:"response.failed",response:{error:{code:"token_expired"}}}]);
 assert.equal((await send()).status,502);
 respond=()=>{throw new Error("connection lost")};
 assert.equal((await send()).status,502);
 assert.deepEqual([refreshes,calls],[1,6]);
});
test("token_expired with invalid_grant requires login without more refresh attempts",async t=>{
 let calls=0;
 const {auth,send}=await expiryFixture(t,(async(url)=>{
  calls++;
  return String(url).startsWith(issuer)?Response.json({error:"invalid_grant"},{status:400}):expired();
 }) as typeof fetch);
 for(let i=0;i<2;i++){
  const r=await send();
  assert.equal(r.status,401);
  assert.match(await r.text(),/CHATGPT_REAUTHORIZATION_REQUIRED/);
 }
 assert.equal(auth.status().profiles[0].connected,false);
 assert.equal(calls,2);
});
test("model role selection keeps OAuth credentials outside SDK and browser",async t=>{
 const data=await dir(t);await writeFile(join(data,profileFile),JSON.stringify({profiles:[profile]}));
 const auth=new ChatGPTAuth(data),bridge=await startChatGPTBridge(auth);t.after(()=>bridge.close());
 const env={CC_BOT_MODEL:"existing",ANTHROPIC_API_KEY:"existing-api-key"};
 let settings=openModelSettings(data,env,undefined,{auth,...bridge});
 const provider="chatgpt-"+account, web=createWebSettings({dataDir:data,modelSettings:settings});
 assert.ok(settings.catalog().providers.find(p=>p.provider===provider));
 assert.doesNotMatch(JSON.stringify(web.project()),/access-fixture|refresh-fixture|existing-api-key/);
 assert.deepEqual(settings.catalog().providers.find(p=>p.provider===provider)!.models[0].reasoningEfforts,["low","medium","high","xhigh","max"]);
 // The general selectable effort list is not proof of per-model capabilities.
 const profileSelection={id:"oauth",provider,model:"gpt-fixture",reasoningEffort:"low"};
 await settings.saveTeamModels({models:[profileSelection],expectedVersion:settings.catalog().version});
 let team=openModelSettings(data,env,undefined,{auth,...bridge}).forTeam();
 assert.equal(team[0]?.reasoningEfforts,null);
 assert.equal(team[0]?.effort,"low");
 // A newly authorized account can select the effort directly, without editing individual models.
 await settings.saveRole({role:"router",provider,model:"gpt-fixture",reasoningEffort:"medium",expectedVersion:settings.catalog().version});
 await settings.saveRole({role:"router",provider:"claude",model:"existing",expectedVersion:settings.catalog().version});
 await settings.saveCatalog({action:"edit",provider,id:"gpt-fixture",model:"gpt-fixture",reasoningEfforts:{low:"low"},expectedVersion:settings.catalog().version});
 assert.deepEqual(settings.catalog().providers.find(p=>p.provider===provider)!.models[0].reasoningEfforts,["low"]);
 await settings.saveRole({role:"task",provider,model:"gpt-fixture",reasoningEffort:"low",expectedVersion:settings.catalog().version});
 assert.equal(settings.forRole("work").model,"gpt-fixture");
 settings=openModelSettings(data,env,undefined,{auth,...bridge});
 assert.equal(settings.forRole("router").env?.ANTHROPIC_API_KEY,"existing-api-key");
 team=settings.forTeam();assert.deepEqual(team[0]?.reasoningEfforts,["low"]);assert.equal(team[0]?.effort,"low");
 const work=settings.forRole("work");
 assert.equal(work.model,"gpt-fixture");
 assert.equal(work.env?.ANTHROPIC_AUTH_TOKEN,bridge.token);assert.equal(work.env?.ANTHROPIC_API_KEY,undefined);
 assert.equal(work.env?.ANTHROPIC_BASE_URL,bridge.baseURL+"/profiles/"+account+"/effort/low");
 assert.equal(work.env?.ENABLE_TOOL_SEARCH,"false");
});
test("Messages mapping retains native tool names, image, prior results and input ordering, no unsupported API fields",()=>{
 const raw={model:"gpt-fixture",max_tokens:1024,metadata:{user_id:"fixture"},system:[{type:"text",text:"Original system"}],messages:[
  {role:"user",content:[{type:"text",text:"Task"},{type:"image",source:{type:"base64",media_type:"image/png",data:"abcd"}}]},
  {role:"assistant",content:[{type:"text",text:"Working"},{type:"tool_use",id:"call_1",name:"SendMessage",input:{to:"lead",message:"facts"}}]},
  {role:"user",content:[{type:"tool_result",tool_use_id:"call_1",content:"received"},{type:"text",text:"Continue"}]}
 ],tools:[{name:"SendMessage",input_schema:{type:"object",properties:{}}}],tool_choice:{type:"tool",name:"SendMessage",disable_parallel_tool_use:true}};
 const {body,names}=toResponses(raw,"high");
 assert.equal(body.store,false);assert.equal(body.stream,true);assert.equal(body.instructions,"Original system");
 assert.equal(body.max_output_tokens,undefined);assert.equal(body.metadata,undefined);assert.equal(body.reasoning.effort,"high");
 assert.equal(body.input[0].content[1].image_url,"data:image/png;base64,abcd");assert.equal(body.input[2].name,"SendMessage");assert.equal(body.input[3].output,"received");
 assert.equal(body.input[3].call_id,"call_1");assert.equal(body.input[4].content[0].text,"Continue");
 assert.equal(body.tools[0].type,"namespace");assert.equal(names.get("SendMessage"),"SendMessage");
});
test("Responses stream preserves opaque reasoning, local calls, text deltas and actual usage",async()=>{
 const reasoning={type:"reasoning",id:"rs_1",summary:[],encrypted_content:"opaque-fixture"};
 const call=callItem("Read","call_read",{file_path:"TASK.md"});
 const events:any[]=[];
 const msg=await translateResponse(stream([{type:"response.created"},{type:"response.output_item.done",output_index:0,item:reasoning},
  {type:"response.output_text.delta",output_index:1,content_index:0,delta:"Check "},{type:"response.output_text.delta",output_index:1,content_index:0,delta:"file"},
  {type:"response.output_text.done",output_index:1,content_index:0,text:"Check file"},
  {type:"response.output_item.done",output_index:1,item:textItem("Check file")},{type:"response.output_item.done",output_index:2,item:call},
  ending([reasoning,textItem("Check file"),call])]).body!,"gpt-fixture",new Map([["Read","Read"]]),e=>events.push(e));
 assert.equal(msg.stop_reason,"tool_use");assert.deepEqual(msg.usage,{input_tokens:100,cache_read_input_tokens:20,cache_creation_input_tokens:0,output_tokens:9});
 assert.equal(msg.content[0].type,"redacted_thinking");assert.equal(msg.content[1].text,"Check file");assert.equal(msg.content[2].name,"Read");
 const replay=toResponses({model:"gpt-fixture",messages:[{role:"assistant",content:msg.content}]}).body.input;
 assert.deepEqual(replay[0],reasoning);assert.equal(replay[2].call_id,"call_read");
 assert.equal(events[0].type,"message_start");assert.equal(events.at(-1).type,"message_stop");
 const incomplete:any[]=[];
 await assert.rejects(translateResponse(stream([{type:"response.created"},{type:"response.failed",response:{error:{code:"subscription_sharing_usage_limit_exceeded"}}}]).body!,"gpt-fixture",new Map(),e=>incomplete.push(e)));
 assert.equal(incomplete.at(-1).error.type,"rate_limit_error");
 assert.ok(!incomplete.some(e=>e.type==="message_stop"));
});
test("real Claude SDK uses subscription bridge for native Bash and resumes the original session", {timeout:55000}, async t=>{
 const dataDir=await dir(t),workspace=join(dataDir,"work");await mkdir(workspace);
 const received:any[]=[];
 const reasoning={type:"reasoning",id:"rs_fixture",summary:[],encrypted_content:"opaque-fixture"};
 const fixture=async(url:string|URL|Request,init?:RequestInit)=>{
  assert.equal(new Headers(init?.headers).get("authorization"),"Bearer access-fixture");
  const body=JSON.parse(String(init?.body));
  if(String(url).endsWith("/input_tokens"))return Response.json({input_tokens:100});
  received.push(body);
  const tools=body.tools?.flatMap((x:any)=>x.tools??[x])??[];
  if(!tools.some((x:any)=>x.name==="Bash"))return messages([textItem("Fixture auxiliary")]);
  if(body.input.some((x:any)=>x.type==="function_call_output"&&x.call_id==="call_bash"))return messages([textItem("Fixture work complete.")]);
  return messages([reasoning,callItem("Bash","call_bash",{command:"printf cc-bot-oauth-tool-ok",description:"Run fixture"})]);
 };
 const bridge=await startChatGPTBridge({access:async id=>{assert.equal(id,account);return "access-fixture"}},fixture as typeof fetch);
 t.after(()=>bridge.close());
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE|CLAUDE_CONFIG_DIR|CC_BOT_|https?_proxy$|all_proxy$|no_proxy$)/i.test(k)));
 Object.assign(env,{ANTHROPIC_AUTH_TOKEN:bridge.token,ANTHROPIC_BASE_URL:bridge.baseURL+"/profiles/"+account,ENABLE_TOOL_SEARCH:"false",CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1",DISABLE_TELEMETRY:"1",NO_PROXY:"127.0.0.1"});
 let sessionId:string|undefined,result:string|undefined;
 for await(const event of startSession({workspace,dataDir,env,model:"gpt-fixture",role:"work",input:"Run the fixture command",maxTurns:4})){
  if(event.type==="system"&&event.subtype==="init")sessionId=event.session_id;
  if(event.type==="result"&&event.subtype==="success")result=event.result;
 }
 assert.equal(result,"Fixture work complete.");assert.ok(sessionId);
 const continuation=received.find(x=>x.input.some((i:any)=>i.type==="function_call_output"&&i.call_id==="call_bash"));
 assert.match(JSON.stringify(continuation),/cc-bot-oauth-tool-ok/);
 assert.ok(continuation.input.some((i:any)=>i.type==="reasoning"&&i.encrypted_content==="opaque-fixture"));
 const prior=received.length;
 for await(const event of startSession({workspace,dataDir,env,model:"gpt-fixture",role:"work",resume:sessionId,input:"Resume the original fixture",maxTurns:2})){
  if(event.type==="result"&&event.subtype==="success")assert.equal(event.result,"Fixture work complete.");
 }
 assert.ok(received.length>prior);assert.match(JSON.stringify(received.slice(prior)),/Resume the original fixture/);
});

for(const provider of ["chatgpt","codex"] as const)test("native cross-session SendMessage survives the "+provider+" Responses protocol bridge",{timeout:45000},async t=>{
 const dataDir=await dir(t),workspace=join(dataDir,"work");await mkdir(workspace);
 const {openConversation}=await import("../src/conversation.ts");
 const routerName="cc-router-"+process.pid,leadName="cc-lead-"+process.pid;
 const ping="peer-subscription-ping",pong="peer-subscription-pong";
 const received:any[]=[];
 const fixture=async(url:string|URL|Request,init?:RequestInit)=>{
  const body=JSON.parse(String(init?.body));
  if(String(url).endsWith("/input_tokens"))return Response.json({input_tokens:100});
  received.push(body);
  const system=body.instructions??body.input.filter((x:any)=>x.role==="developer").map((x:any)=>x.content.map((v:any)=>v.text).join("")).join("\n"),history=JSON.stringify(body.input);
  const tools=body.tools?.flatMap((x:any)=>x.tools??[x])??[];
  if(!tools.some((x:any)=>x.name==="SendMessage")&&!tools.some((x:any)=>x.name==="StructuredOutput"))return messages([textItem("Fixture auxiliary")]);
  if(system.includes("You are Work")){
   if(history.includes(ping)&&!history.includes("call_pong"))return messages([callItem("SendMessage","call_pong",{to:routerName,message:pong,summary:"Return evidence"})]);
   return messages([textItem(history.includes("call_pong")?"Lead sent result":"Lead ready")]);
  }
  if(history.includes(pong))return messages([textItem("Router received result")]);
  if(history.includes("call_ping"))return messages([textItem("Router sent request")]);
  return messages([callItem("SendMessage","call_ping",{to:leadName,message:ping,summary:"Request evidence"})]);
 };
 const bridge=await startChatGPTBridge({access:async()=>provider==="codex"?codexToken():tokens.accessToken,providerKind:()=>provider},fixture as typeof fetch);
 t.after(()=>bridge.close());
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE|CLAUDE_CONFIG_DIR|CC_BOT_|https?_proxy$|all_proxy$|no_proxy$)/i.test(k)));
 Object.assign(env,{ANTHROPIC_AUTH_TOKEN:bridge.token,ANTHROPIC_BASE_URL:bridge.baseURL+"/profiles/"+account,ENABLE_TOOL_SEARCH:"false",CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1",DISABLE_TELEMETRY:"1",NO_PROXY:"127.0.0.1"});
 const base={workspace,dataDir,env,model:provider==="codex"?"gpt-6.3-astra":"gpt-fixture"};
 const lead=openConversation({...base,role:"work",sessionName:leadName});
 const router=openConversation({...base,role:"router",sessionName:routerName});
 t.after(()=>{lead.close();router.close()});
 const ready=Promise.withResolvers<void>();
 try{
  async function collect(handle:ReturnType<typeof openConversation>,done:string){
   for await(const event of handle.session){if(event.type==="result"){assert.equal(event.subtype,"success");if(event.subtype!=="success")continue;if(event.result==="Lead ready")ready.resolve();if(event.result===done)return event.result;}}
   throw Error("SDK peer exchange did not finish");
  }
  lead.send("Prepare to receive native messages.");
  const c=collect(lead,"Lead sent result");
  await Promise.race([ready.promise,c]);router.send("Ask Lead for evidence.");
  assert.deepEqual(await Promise.all([c,collect(router,"Router received result")]),["Lead sent result","Router received result"]);
  assert.ok(received.some(body=>JSON.stringify(body).includes("You are Work")&&JSON.stringify(body.input).includes(ping)));
  assert.ok(received.some(body=>JSON.stringify(body).includes("You are Router")&&JSON.stringify(body.input).includes(pong)));
 }finally{lead.close();router.close();}
});

for(const provider of ["chatgpt","codex"] as const)test("real SDK StructuredOutput uses the native tool through the "+provider+" Responses bridge",{timeout:30000},async t=>{
 const dataDir=await dir(t),workspace=join(dataDir,"work");await mkdir(workspace);
 const fixture=async(url:string|URL|Request,init?:RequestInit)=>{
  const body=JSON.parse(String(init?.body));
  if(String(url).endsWith("/input_tokens"))return Response.json({input_tokens:100});
  assert.ok(body.tools?.flatMap((x:any)=>x.tools??[x]).some((x:any)=>x.name==="StructuredOutput"));
  return messages([callItem("StructuredOutput","call_structured",{answer:"ok"})]);
 };
 const bridge=await startChatGPTBridge({access:async()=>provider==="codex"?codexToken():tokens.accessToken,providerKind:()=>provider},fixture as typeof fetch);t.after(()=>bridge.close());
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE|CLAUDE_CONFIG_DIR|CC_BOT_|https?_proxy$|all_proxy$|no_proxy$)/i.test(k)));
 Object.assign(env,{ANTHROPIC_AUTH_TOKEN:bridge.token,ANTHROPIC_BASE_URL:bridge.baseURL+"/profiles/"+account,ENABLE_TOOL_SEARCH:"false",CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1",DISABLE_TELEMETRY:"1",NO_PROXY:"127.0.0.1"});
 const {runRole}=await import("../src/role-runner.ts");
 const result=await runRole({workspace,dataDir,env,model:provider==="codex"?"gpt-6.3-astra":"gpt-fixture",role:"router",outputFormat:{type:"json_schema",schema:{type:"object",properties:{answer:{type:"string"}},required:["answer"],additionalProperties:false}}},{objective:"Return fixture answer",message:"Request structured fixture"});
 assert.deepEqual(result.output,{answer:"ok"});
});


test("ChatGPT proxy applies to exchange, refresh, model discovery and both bridge requests", {timeout:18000},async t=>{
 const data=await dir(t);
 const {createServer}=await import("node:http");
 const observed:string[]=[];
 const proxy=createServer();
 proxy.on("connect",(req,socket)=>{observed.push(req.url??"");socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");});
 await new Promise<void>(resolve=>proxy.listen(0,"127.0.0.1",resolve));t.after(()=>new Promise<void>(resolve=>proxy.close(()=>resolve())));
 const proxyUrl="http://127.0.0.1:"+(proxy.address() as {port:number}).port;
 const auth=new ChatGPTAuth(data);t.after(()=>auth.close());
 const settings=openModelSettings(data,{},undefined,{auth,baseURL:"http://127.0.0.1:1",token:"internal-fixture"});
 const web=createWebSettings({dataDir:data,modelSettings:settings});
 const receipt=await web.api({path:"/settings/chatgpt",method:"PUT",query:new URLSearchParams(),base:"http://localhost",sessionId:"fixture",body:async()=>({action:"proxy",proxyUrl})});
 assert.equal((receipt?.value as any).proxyUrl,proxyUrl);
 assert.equal(new ChatGPTAuth(data).status().proxyUrl,proxyUrl);
 await assert.rejects(auth.saveProxy("file:///test"),/CHATGPT_PROXY_INVALID/);
 const login=await auth.begin(undefined,0),url=new URL(login.url),cb=new URL(url.searchParams.get("redirect_uri")!);
 cb.search=new URLSearchParams({state:url.searchParams.get("state")!,code:"fixture-authorization-code",client_id:"oaiapp_fixture"}).toString();
 assert.equal((await fetch(cb)).status,400);assert.equal(observed[0],"auth.openai.com:443");
 await writeFile(join(data,profileFile),JSON.stringify({proxyUrl,profiles:[profile]}));
 await assert.rejects(auth.discover(account));
 assert.ok(observed.includes("api.openai.com:443"));
 const bridge=await startChatGPTBridge(auth);t.after(()=>bridge.close());
 const request=async(path:string)=>fetch(bridge.baseURL+"/profiles/"+account+path,{method:"POST",headers:{Authorization:"Bearer "+bridge.token,"Content-Type":"application/json"},body:JSON.stringify({model:"gpt-fixture",messages:[{role:"user",content:"Synthetic request"}],stream:true})});
 const prior=observed.length;
 assert.equal((await request("/v1/messages")).status,502);
 assert.equal((await request("/v1/messages/count_tokens")).status,502);
 assert.deepEqual(observed.slice(prior),["api.openai.com:443","api.openai.com:443"]);
 await writeFile(join(data,profileFile),JSON.stringify({proxyUrl,profiles:[{...profile,tokens:{...tokens,expiresAt:0}}]}));
 await assert.rejects(auth.access(account));
 assert.equal(observed.at(-1),"auth.openai.com:443");
 await auth.saveProxy("");
 assert.equal(new ChatGPTAuth(data).status().proxyUrl,"");
 let dispatcher:any;
 const direct=new ChatGPTAuth(data,(async(_url,init)=>{dispatcher=(init as any).dispatcher;return Response.json({models:[]})}) as typeof fetch);
 await writeFile(join(data,profileFile),JSON.stringify({profiles:[profile]}));
 await direct.discover(account);assert.equal(dispatcher.constructor.name,"Agent");direct.close();
});

test("ChatGPT SOCKS5 proxy uses the configured local dispatcher", {timeout:10000},async t=>{
 const data=await dir(t);
 const {createServer}=await import("node:net");
 const observed:string[]=[];
 const server=createServer(socket=>{
  let stage=0,pending=Buffer.alloc(0);
  socket.on("error",()=>{});
  socket.on("data",chunk=>{
   pending=Buffer.concat([pending,chunk]);
   if(stage===0&&pending.length>=2+pending[1]){pending=pending.subarray(2+pending[1]);socket.write(Buffer.from([5,0]));stage=1;}
   if(stage===1&&pending.length>=5&&pending[3]===3&&pending.length>=7+pending[4]){
    observed.push(pending.subarray(5,5+pending[4]).toString());socket.end(Buffer.from([5,5,0,1,0,0,0,0,0,0]));stage=2;
   }
  });
 });
 await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
 t.after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
 const auth=new ChatGPTAuth(data);t.after(()=>auth.close());
 const proxyUrl="socks5://127.0.0.1:"+(server.address() as {port:number}).port;
 await writeFile(join(data,profileFile),JSON.stringify({profiles:[profile]}));
 await auth.saveProxy(proxyUrl);
 await assert.rejects(auth.discover(account));
 assert.deepEqual(observed,["api.openai.com"]);
});

// Provider-issued test credentials are synthetic and never sent to the live service.
const codexAccount="codex-fixture-account";
const codexToken=(accountId=codexAccount)=>"fixture."+Buffer.from(JSON.stringify({"https://api.openai.com/auth":{chatgpt_account_id:accountId},"https://api.openai.com/profile":{email:"codex@example.test"}})).toString("base64url")+".fixture";
test("Codex OAuth profiles remain independent of Sign in with ChatGPT, use Codex model catalog and refresh",async t=>{
 const data=await dir(t);
 await writeFile(join(data,profileFile),JSON.stringify({profiles:[profile]}));
 const logged=Promise.withResolvers<any>();let loginCount=0,refreshCount=0;
 const backend={login(method:string,proxyUrl?:string){loginCount++;assert.equal(method,"device_code");assert.equal(proxyUrl,"http://127.0.0.1:8888");
  return {authorization:Promise.resolve({url:"https://auth.openai.com/codex/device",deviceCode:"FIXTURE-CODE"}),credential:logged.promise,cancel(){}};
 },refresh:async(credential:any,proxyUrl?:string)=>{refreshCount++;assert.equal(proxyUrl,"http://127.0.0.1:8888");return {...credential,expires:Date.now()+3600000,access:codexToken()};},
 catalog:()=>[{id:"gpt-6.3-astra",name:"GPT-6.3 Astra",contextWindow:272000,input:["text","image"] as ("text"|"image")[],efforts:{low:"low",high:"high"}}]};
 const auth=new ChatGPTAuth(data,undefined,backend);t.after(()=>auth.close());await auth.saveProxy("http://127.0.0.1:8888");
 const settings=openModelSettings(data,{CC_BOT_MODEL:"claude-existing"},undefined,{auth,baseURL:"http://127.0.0.1:1",token:"bridge-fixture"});
 const web=createWebSettings({dataDir:data,modelSettings:settings});
 const login=await web.api({path:"/settings/chatgpt",method:"PUT",query:new URLSearchParams(),base:"http://localhost",sessionId:"fixture",body:async()=>({action:"login",kind:"codex",method:"device_code"})});
 assert.deepEqual(login?.value,{url:"https://auth.openai.com/codex/device",deviceCode:"FIXTURE-CODE"});
 assert.equal(auth.status().pending,true);
 logged.resolve({type:"oauth",accountId:codexAccount,access:codexToken(),refresh:"codex-refresh-fixture",expires:0});
 for(let i=0;i<100&&auth.status().pending;i++)await new Promise(r=>setTimeout(r,10));
 const codex=auth.profiles().find(p=>p.kind==="codex")!;assert.ok(codex?.connected);
 assert.equal(loginCount,1);assert.ok(!JSON.stringify(auth.status()).includes("codex-refresh-fixture"));
 assert.equal(auth.providerKind(codex.id),"codex");assert.equal(auth.providerKind(account),"chatgpt");
 assert.deepEqual(await Promise.all([auth.access(codex.id),auth.access(codex.id)]),[codexToken(),codexToken()]);assert.equal(refreshCount,1);
 const provider=settings.catalog().providers.find(p=>p.provider==="codex-"+codex.id)!;
 assert.equal(provider.baseURL,"https://chatgpt.com/backend-api");assert.equal(provider.models[0].configuredContextWindow,272000);
 assert.deepEqual(provider.models[0].reasoningEfforts,["low","high"]);
 await settings.saveRole({role:"task",provider:provider.provider,model:"gpt-6.3-astra",reasoningEffort:"high",expectedVersion:settings.catalog().version});
 const reloaded=openModelSettings(data,{CC_BOT_MODEL:"claude-existing"},undefined,{auth,baseURL:"http://127.0.0.1:1",token:"bridge-fixture"});
 assert.match(reloaded.forRole("work").env?.ANTHROPIC_BASE_URL??"",new RegExp("/profiles/"+codex.id+"/effort/high$"));
 assert.deepEqual(await auth.signOut(codex.id),{revoked:false});assert.equal(auth.profiles().find(p=>p.id===codex.id)?.connected,false);
 assert.equal(auth.profiles().find(p=>p.id===account)?.connected,true);
});

test("CC Bot Codex transport carries Claude native tools over the correct subscription endpoint",{timeout:30000},async t=>{
 const dataDir=await dir(t),workspace=join(dataDir,"work");await mkdir(workspace);
 const received:any[]=[];
 const fixture=async(url:string|URL|Request,init?:RequestInit)=>{
   assert.equal(String(url),"https://chatgpt.com/backend-api/codex/responses");
   const headers=new Headers(init?.headers);
   assert.equal(headers.get("Authorization"),"Bearer "+codexToken());assert.equal(headers.get("chatgpt-account-id"),codexAccount);
   const raw=String(init?.body);
   const body=JSON.parse(raw);received.push(body);
   assert.equal(body.store,false);assert.equal(body.stream,true);
   assert.ok(body.input.some((x:any)=>x.role==="developer"));
   assert.ok(body.include.includes("reasoning.encrypted_content"));
   assert.ok((body.tools??[]).every((x:any)=>x.type==="function"));
   const tools=body.tools??[];
   const output=tools.some((x:any)=>x.name==="Bash")&&!body.input.some((x:any)=>x.type==="function_call_output"&&x.call_id==="call_codex_bash")
       ? [{type:"function_call",id:"fc_codex_fixture",name:"Bash",call_id:"call_codex_bash",arguments:JSON.stringify({command:"printf cc-bot-codex-tool-ok",description:"Run fixture"})}]
       : [{type:"message",id:"msg_codex_fixture",role:"assistant",content:[{type:"output_text",text:tools.some((x:any)=>x.name==="Bash")?"Codex fixture work complete.":"Fixture auxiliary",annotations:[]}]}];
   return stream([{type:"response.created",response:{id:"resp_fixture"}},...output.map((item,output_index)=>({type:"response.output_item.done",item,output_index})),
     {type:"response.done",response:{id:"resp_fixture",status:"completed",output,usage:{input_tokens:120,input_tokens_details:{cached_tokens:20},output_tokens:9}}}]);
 };
 const bridge=await startChatGPTBridge({access:async()=>codexToken(),providerKind:()=>"codex"},fixture as typeof fetch);t.after(()=>bridge.close());
 const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE|CLAUDE_CONFIG_DIR|CC_BOT_|https?_proxy$|all_proxy$|no_proxy$)/i.test(k)));
 Object.assign(env,{ANTHROPIC_AUTH_TOKEN:bridge.token,ANTHROPIC_BASE_URL:bridge.baseURL+"/profiles/"+account+"/effort/high",ENABLE_TOOL_SEARCH:"false",CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:"1",DISABLE_TELEMETRY:"1",NO_PROXY:"127.0.0.1"});
 let result:string|undefined;
 for await(const event of startSession({workspace,dataDir,env,model:"gpt-6.3-astra",role:"work",input:"Run the fixture command",maxTurns:4})){
   if(event.type==="result"&&event.subtype==="success")result=event.result;
 }
 assert.equal(result,"Codex fixture work complete.");
 const continuation=received.find(x=>x.input.some((i:any)=>i.type==="function_call_output"&&i.call_id==="call_codex_bash"));
 assert.match(JSON.stringify(continuation),/cc-bot-codex-tool-ok/);
 assert.equal(continuation.reasoning.effort,"high");
});

test("native Codex OAuth has independent authorization, device exchange, refresh and account model catalog",async t=>{
 const {createCodexBackend,codexAuthorizationUrl}=await import("../src/models/codex-oauth.ts");
 const url=new URL(codexAuthorizationUrl("verifier-fixture","state-fixture"));
 assert.equal(url.origin,"https://auth.openai.com");
 assert.equal(url.pathname,"/oauth/authorize");assert.equal(url.searchParams.get("state"),"state-fixture");
 assert.equal(url.searchParams.get("redirect_uri"),"http://localhost:1455/auth/callback");
 assert.equal(url.searchParams.get("originator"),"cc_bot");
 assert.equal(url.searchParams.get("code_challenge_method"),"S256");
 assert.ok(!url.searchParams.has("resource"));
 const requests:string[]=[];let exchanges=0;
 const backend=createCodexBackend((async(input,init)=>{
  const endpoint=String(input);requests.push(endpoint);
  if(endpoint.endsWith("/deviceauth/usercode"))return Response.json({device_auth_id:"device-fixture",user_code:"FIXTURE-ONLY",interval:1});
  if(endpoint.endsWith("/deviceauth/token")){
    assert.deepEqual(JSON.parse(String(init?.body)),{device_auth_id:"device-fixture",user_code:"FIXTURE-ONLY"});
    return Response.json({authorization_code:"authorization-fixture",code_verifier:"verifier-fixture"});
  }
  if(endpoint.endsWith("/oauth/token")){
    const form=new URLSearchParams(String(init?.body));exchanges++;
    assert.ok(!form.has("resource"));assert.ok(!form.has("client_secret"));
    if(exchanges===1){assert.equal(form.get("grant_type"),"authorization_code");assert.equal(form.get("redirect_uri"),"https://auth.openai.com/deviceauth/callback");assert.equal(form.get("code_verifier"),"verifier-fixture");}
    else {assert.equal(form.get("grant_type"),"refresh_token");assert.equal(form.get("refresh_token"),"refresh-1");}
    return Response.json({access_token:codexToken(),refresh_token:"refresh-"+exchanges,expires_in:3600});
  }
  assert.ok(endpoint.startsWith("https://chatgpt.com/backend-api/codex/models?client_version="));
  assert.equal(new Headers(init?.headers).get("chatgpt-account-id"),codexAccount);
  return Response.json({models:[{slug:"gpt-6.3-astra",display_name:"GPT-6.3 Astra",visibility:"list",context_window:272000,supported_reasoning_levels:[{effort:"high"}]},{slug:"hidden",visibility:"hide"}]});
 }) as typeof fetch);
 const flow=backend.login("device_code");t.after(()=>flow.cancel());
 assert.deepEqual(await flow.authorization,{url:"https://auth.openai.com/codex/device",deviceCode:"FIXTURE-ONLY"});
 const credential=await flow.credential;assert.equal(credential.accountId,codexAccount);
 const refreshed=await backend.refresh(credential);assert.equal(refreshed.refresh,"refresh-2");
 assert.deepEqual(await backend.catalog(refreshed.access),[{id:"gpt-6.3-astra",name:"GPT-6.3 Astra",contextWindow:272000,efforts:{high:"high"}}]);
 assert.equal(requests.length,5);
});
