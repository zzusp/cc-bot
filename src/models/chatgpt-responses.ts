import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { type ChatGPTAuth, ChatGPTAuthError, withChatGPTAccess } from "./chatgpt-auth.ts";
import { codexEndpoint,codexHeaders } from "./codex-oauth.ts";

// The SDK owns the agent loop and all tools. This adapter only translates its model wire protocol.
type Json = Record<string, any>;
const namespace = "cc_bot";
const reasoningPrefix = "ccbot-responses-v1:";
const blocks = (content: unknown): Json[] => typeof content === "string" ? [{type:"text",text:content}] : Array.isArray(content) ? content : [];
const toolName = (name: string) => /^[A-Za-z0-9_-]{1,64}$/.test(name) ? name : "tool_" + createHash("sha256").update(name).digest("hex").slice(0,59);
function inputPart(b: Json): Json {
  if (b.type === "text") return { type:"input_text", text:b.text };
  if (b.type === "image") {
    const source = b.source;
    return {type:"input_image",detail:"auto",image_url:source.type==="base64" ? "data:"+source.media_type+";base64,"+source.data : source.url};
  }
  if (b.type === "document") {
    const source = b.source;
    if (source.type === "text") return {type:"input_text",text:source.data};
    return {type:"input_file",filename:b.title??"document.pdf",...(source.type==="base64"?{file_data:"data:"+source.media_type+";base64,"+source.data}:{file_url:source.url})};
  }
  throw new Error("Unsupported Messages content: " + b.type);
}
function outputReasoning(item: Json,model:string,profile?:string) {
  // Preserve opaque provider reasoning within a native redacted_thinking block for resumed SDK history.
  return {type:"redacted_thinking",data:Buffer.from(reasoningPrefix+JSON.stringify({item,model,profile})).toString("base64")};
}
function inputReasoning(data: string,model:string,profile?:string) {
  const decoded = Buffer.from(data,"base64").toString();
  if(!decoded.startsWith(reasoningPrefix))return;
  const saved=JSON.parse(decoded.slice(reasoningPrefix.length));
  return saved.model===model&&saved.profile===profile?saved.item:undefined;
}
export function toResponses(body: Json, requestedEffort?: string,profile?:string) {
  const input: Json[] = [], names = new Map<string,string>();
  const tools = (body.tools??[]).map((t:Json) => {
    if (!t.name || !t.input_schema) throw new Error("Unsupported Messages tool: "+(t.type??t.name??"unknown"));
    const name=toolName(t.name); names.set(name,t.name);
    return {type:"function",name,description:t.description??"",parameters:t.input_schema,strict:false};
  });
  const instructions = blocks(body.system).filter(b=>b.type==="text").map(b=>b.text).join("\n\n");
  for (const message of body.messages??[]) {
    let parts:Json[]=[];
    const flush=()=>{if(parts.length){input.push({role:message.role,content:parts});parts=[];}};
    for (const b of blocks(message.content)) {
      if (b.type==="tool_use") {
        flush(); input.push({type:"function_call",namespace,name:toolName(b.name),call_id:b.id,arguments:JSON.stringify(b.input??{})});
      } else if (b.type==="tool_result") {
        flush();
        const output=typeof b.content==="string"?b.content:blocks(b.content).map(inputPart);
        // Preserve the SDK error fact with the tool result, not a new agent decision.
        input.push({type:"function_call_output",call_id:b.tool_use_id,output:b.is_error?(typeof output==="string"?"Tool error: "+output:[{type:"input_text",text:"Tool error:"},...output]):output});
      } else if (b.type==="redacted_thinking") {
        flush();const item=inputReasoning(b.data,body.model,profile);if(item)input.push(item);
      } else if (b.type==="thinking") {
        // An Anthropic reasoning signature belongs to another model family.
        continue;
      } else if (message.role==="assistant" && b.type==="text") {
        parts.push({type:"output_text",text:b.text,annotations:[]});
      } else {
        parts.push(inputPart(b));
      }
    }
    flush();
  }
  const effort = requestedEffort ?? body.output_config?.effort;
  const reason = effort;
  const result:Json={model:body.model,input,store:false,stream:true,
    ...(instructions?{instructions}:{}),
    ...(tools.length?{tools:[{type:"namespace",name:namespace,description:"Local CC Bot SDK tools",tools}]}:{}),
    ...(reason && ["none","minimal","low","medium","high","xhigh","max"].includes(reason)?{reasoning:{effort:reason}}:{})};
  const choice=body.tool_choice;
  if (tools.length && choice) {
    if (choice.type==="tool") result.tool_choice={type:"function",name:toolName(choice.name),namespace};
    else if(choice.type==="any") result.tool_choice="required";
    else if(choice.type==="auto"||choice.type==="none") result.tool_choice=choice.type;
    if(choice.disable_parallel_tool_use===true)result.parallel_tool_calls=false;
  }
  const schema=body.output_config?.format??body.output_format;
  if(schema?.type==="json_schema")result.text={format:{type:"json_schema",name:"structured_output",schema:schema.schema,strict:true}};
  return {body:result,names};
}
export async function* responseEvents(body: ReadableStream<Uint8Array>) {
  const reader=body.getReader(), decoder=new TextDecoder();
  let pending="";
  try {
    for(;;) {
      const {done,value}=await reader.read();
      if(value)pending+=decoder.decode(value,{stream:true});
      if(done)pending+=decoder.decode();
      for(;;){
        const match=/\r?\n\r?\n/.exec(pending);
        if(!match)break;
        const frame=pending.slice(0,match.index);pending=pending.slice(match.index+match[0].length);
        const data=frame.split(/\r?\n/).filter(l=>l.startsWith("data:")).map(l=>l.slice(5).trimStart()).join("\n");
        if(data && data!=="[DONE]")yield JSON.parse(data) as Json;
      }
      if(done)break;
    }
    const tail=pending.split(/\r?\n/).filter(l=>l.startsWith("data:")).map(l=>l.slice(5).trimStart()).join("\n");
    if(tail&&tail!=="[DONE]")yield JSON.parse(tail) as Json;
  } finally { await reader.cancel().catch(()=>{});reader.releaseLock(); }
}
function usageOf(response:Json) {
  const u=response.usage??{},cached=u.input_tokens_details?.cached_tokens??0,written=u.input_tokens_details?.cache_write_tokens??0;
  return {input_tokens:Math.max(0,(u.input_tokens??0)-cached-written),cache_read_input_tokens:cached,cache_creation_input_tokens:written,output_tokens:u.output_tokens??0};
}
const failure = (event:Json) => event.response?.error?.code??event.code??event.response?.incomplete_details?.reason??"CHATGPT_RESPONSE_FAILED";
function wireError(code:string) { return {type:"error",error:{type:code==="subscription_sharing_usage_limit_exceeded"?"rate_limit_error":"api_error",message:code}}; }
export async function translateResponse(upstream:ReadableStream<Uint8Array>,model:string,names:Map<string,string>,emit:(e:Json)=>void,profile?:string) {
  const id="msg_"+randomUUID().replaceAll("-","");
  let index=0,started=false,finished=false;
  const content:Json[]=[];
  let final:Json|undefined;
  const start=()=>{
    if(started)return;started=true;
    emit({type:"message_start",message:{id,type:"message",role:"assistant",model,content:[],stop_reason:null,stop_sequence:null,usage:{input_tokens:0,output_tokens:0}}});
  };
  const add=(block:Json)=>{
    start();const n=index++;
    if(block.type==="text"){
      emit({type:"content_block_start",index:n,content_block:{type:"text",text:""}});
      if(block.text)emit({type:"content_block_delta",index:n,delta:{type:"text_delta",text:block.text}});
    }else if(block.type==="tool_use"){
      emit({type:"content_block_start",index:n,content_block:{...block,input:{}}});
      emit({type:"content_block_delta",index:n,delta:{type:"input_json_delta",partial_json:JSON.stringify(block.input)}});
    }else emit({type:"content_block_start",index:n,content_block:block});
    emit({type:"content_block_stop",index:n});content.push(block);
  };
  // Track text parts by output/content index. Function arguments are emitted atomically once the item ends.
  const texts = new Map<string,{index:number,block:Json,closed:boolean}>();
  const seen=new Set<string>();
  const textKey=(event:Json)=>event.output_index+":"+event.content_index;
  const startText=(event:Json)=>{
    const key=textKey(event);let x=texts.get(key);
    if(x)return x;
    start();x={index:index++,block:{type:"text",text:""},closed:false};
    texts.set(key,x);content.push(x.block);
    emit({type:"content_block_start",index:x.index,content_block:{type:"text",text:""}});return x;
  };
  const stopText=(x:{index:number,block:Json,closed:boolean})=>{if(!x.closed){x.closed=true;emit({type:"content_block_stop",index:x.index})}};
  const itemDone=(item:Json,outputIndex:number)=>{
    const key=String(outputIndex);if(seen.has(key))return;seen.add(key);
    if(item.type==="function_call"){
      const name=names.get(item.name)??item.name;
      add({type:"tool_use",id:item.call_id,name,input:JSON.parse(item.arguments||"{}")});
    }else if(item.type==="reasoning" && item.encrypted_content){
      add(outputReasoning(item,model,profile));
    }else if(item.type==="message"){
      for(const [j,part] of (item.content??[]).entries()){
        if(part.type!=="output_text"&&part.type!=="refusal")continue;
        const existing=texts.get(outputIndex+":"+j);
        if(existing)stopText(existing);
        else add({type:"text",text:part.text??part.refusal??""});
      }
    }
  };
  try{
    for await(const event of responseEvents(upstream)){
      switch(event.type){
        case "response.created": start();break;
        case "response.output_text.delta":case "response.refusal.delta":{
          const x=startText(event);x.block.text+=event.delta;emit({type:"content_block_delta",index:x.index,delta:{type:"text_delta",text:event.delta}});break;
        }
        case "response.output_text.done":case "response.refusal.done":{
          const x=texts.get(textKey(event));if(x)stopText(x);break;
        }
        case "response.output_item.done":itemDone(event.item,event.output_index);break;
        case "response.done":case "response.completed":{
          if(event.response?.status==="incomplete"||event.response?.status==="failed")throw new ChatGPTAuthError(failure(event),502);
          final=event.response;
          for(const [i,item] of (final!.output??[]).entries())itemDone(item,i);
          finished=true;break;
        }
        case "response.failed":case "response.incomplete":case "error":throw new ChatGPTAuthError(failure(event),502);
      }
      if(finished)break;
    }
    if(!finished||!final)throw new ChatGPTAuthError("CHATGPT_STREAM_INCOMPLETE",502);
    for(const x of texts.values())stopText(x);
    start();const stopReason=content.some(b=>b.type==="tool_use")?"tool_use":"end_turn",usage=usageOf(final);
    emit({type:"message_delta",delta:{stop_reason:stopReason,stop_sequence:null},usage});
    emit({type:"message_stop"});
    return {id,type:"message",role:"assistant",model,content,stop_reason:stopReason,stop_sequence:null,usage};
  }catch(e){
    if(started)emit(wireError(e instanceof ChatGPTAuthError?e.code:"CHATGPT_PROTOCOL_ERROR"));
    throw e;
  }
}
// Claude keeps its native agent/session/tool protocol. CC Bot speaks the Codex
// protocol; retain the existing SDK Messages translation.
export function codexPayload(body:Json, transportBody:Json={}):Json {
  const {instructions,tools,tool_choice,input,...rest}=body;
  const unnamespace=(value:Json)=>{const {namespace:_namespace,...item}=value;return item;};
  const inputs=[...(instructions?[{role:"developer",content:[{type:"input_text",text:instructions}]}]:[]),
    ...input.map((item:Json)=>item.type==="function_call"?unnamespace(item):item)];
  const functions=(tools??[]).flatMap((t:Json)=>t.type==="namespace"?t.tools: [t]);
  return {...transportBody,...rest,input:inputs,store:false,stream:true,
    include:["reasoning.encrypted_content"],...(functions.length?{tools:functions}:{}),
    ...(tool_choice?{tool_choice:typeof tool_choice==="object"?unnamespace(tool_choice):tool_choice}:{}),
    ...(body.reasoning?{reasoning:{...body.reasoning,summary:"auto"}}:{})};
}
function sdkCodexSession(original:Json,profile:string) {
  const raw=original.metadata?.user_id;
  try{
    const value=typeof raw==="string"?JSON.parse(raw):raw;
    if(typeof value?.session_id==="string"&&value.session_id)
      return createHash("sha256").update(profile+":"+value.session_id+":"+original.model).digest("hex");
  }catch{}
  return undefined;
}
export function estimateCodexInput(body:Json){
  // Codex provider does not expose the public Responses input_tokens route.
  // Estimate locally rather than send this OAuth token to a different API.
  const compact=JSON.stringify(codexPayload(body),(key,value)=>{
    if(key==="image_url"||key==="file_data")return "[attached media]";
    if(key==="encrypted_content")return undefined;
    return value;
  });
  const images=(JSON.stringify(body.input).match(/"type":"input_image"/g)??[]).length;
  // Approximate local count (not provider usage); actual response usage remains authoritative.
  const nonAscii=[...compact].filter(c=>c.charCodeAt(0)>127).length;
  return Math.max(1,Math.ceil((compact.length-nonAscii)/3.5+nonAscii)+images*1400);
}
async function readJson(req:IncomingMessage) {
  const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString()) as Json;
}
function json(res:ServerResponse,status:number,body:unknown) { res.writeHead(status,{"Content-Type":"application/json","Cache-Control":"no-store"}).end(JSON.stringify(body)); }
export async function startChatGPTBridge(auth:Pick<ChatGPTAuth,"access"> & Partial<Pick<ChatGPTAuth,"providerKind">> & {requestAPI?:typeof fetch},request:typeof fetch=auth.requestAPI??fetch) {
  const token=randomUUID()+randomUUID();
  const server=createServer(async(req,res)=>{
    if(req.headers.authorization!=="Bearer "+token&&req.headers["x-api-key"]!==token){json(res,401,wireError("CHATGPT_BRIDGE_UNAUTHORIZED"));return;}
    const url=new URL(req.url??"/","http://127.0.0.1");
    const match=/^\/profiles\/([a-f0-9-]+)(?:\/effort\/(low|medium|high|xhigh|max))?\/(v1\/messages(?:\/count_tokens)?)$/.exec(url.pathname);
    if(!match||req.method!=="POST"){json(res,404,wireError("CHATGPT_BRIDGE_ROUTE_NOT_FOUND"));return;}
    const [,profile,effort,route]=match;
    const abort=new AbortController();
    res.on("close",()=>{if(!res.writableEnded)abort.abort()});
    let streaming=false;
    try{
      const original=await readJson(req);
      const {body,names}=toResponses(original,effort,profile);
      const count=route.endsWith("/count_tokens");
      const codex=auth.providerKind?.(profile)==="codex";
      if(codex&&count){await auth.access(profile);json(res,200,{input_tokens:estimateCodexInput(body)});return;}
      const send=(e:Json)=>{
        if(!original.stream||res.destroyed)return;
        if(!streaming){streaming=true;res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache","Connection":"keep-alive"});}
        res.write("event: "+e.type+"\ndata: "+JSON.stringify(e)+"\n\n");
      };
      if(count){delete body.store;delete body.stream;}
      const payload=JSON.stringify(body);
      const message=await withChatGPTAccess(auth,profile,async access=>{
        abort.signal.throwIfAborted();
        const sessionId=codex?sdkCodexSession(original,profile):undefined;
        const response=await request(codex?codexEndpoint+"/responses":"https://api.openai.com/v1/responses"+(count?"/input_tokens":""),{
          method:"POST",redirect:"error",signal:abort.signal,
          body:codex?JSON.stringify(codexPayload(body,sessionId?{prompt_cache_key:sessionId}:{})):payload,
          headers:codex?{...codexHeaders(access),"Content-Type":"application/json",Accept:"text/event-stream",
            "OpenAI-Beta":"responses=experimental",...(sessionId&&{"session-id":sessionId,"x-client-request-id":sessionId})}
            :{"Content-Type":"application/json",Authorization:"Bearer "+access}
        });
        if(!response.ok){
          const error=await response.json().catch(()=>({})) as Json;
          throw new ChatGPTAuthError(error?.error?.code??"CHATGPT_REQUEST_FAILED",response.status);
        }
        if(count){const result=await response.json() as Json;return {input_tokens:result.input_tokens};}
        if(!response.body)throw new ChatGPTAuthError("CHATGPT_STREAM_MISSING",502);
        return translateResponse(response.body,original.model,names,send,profile);
      });
      if(count){json(res,200,message);return;}
      if(original.stream)res.end();else json(res,200,message);
    }catch(e){
      if(res.destroyed)return;
      if(streaming)res.end();
      else json(res,e instanceof ChatGPTAuthError?e.status:502,wireError(e instanceof ChatGPTAuthError?e.code:"CHATGPT_PROTOCOL_ERROR"));
    }
  });
  await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",()=>{server.off("error",reject);resolve()})});
  const baseURL="http://127.0.0.1:"+(server.address() as {port:number}).port;
  return {baseURL,token,close:()=>new Promise<void>(resolve=>{server.close(()=>resolve());server.closeAllConnections();})};
}
