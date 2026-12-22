import {useEffect,useState,useRef} from 'react';
import {api,errorText,ApiError} from '../api';
import {Badge,Button} from './BoardPrimitives';
import {Confirm} from './ConfirmDialog';

type Status={profiles:{id:string;email:string;connected:boolean;models:{id:string;name:string}[]}[];pending:boolean;authorizationUrl?:string|null;error:string|null};
const errorLabels:Record<string,string>={
 CHATGPT_AUTHORIZATION_DECLINED:'未授予订阅使用权限，可以重新授权。',
 CHATGPT_PLAN_NOT_AUTHORIZED:'已登录，但未授权使用 ChatGPT 订阅额度。',
 CHATGPT_SIGN_IN_EXPIRED:'登录已超时，请重新发起登录。',
 CHATGPT_MODEL_DISCOVERY_FAILED:'登录已完成，暂时未能读取模型列表。',
 CHATGPT_ACCOUNT_CHANGED:'登录账号与原连接不一致，请使用原账号或添加新账号。',
 CHATGPT_OPERATION_FAILED:'连接操作未完成，请检查服务与网络。'
};
export function ChatGPTAccounts({onSaved}:{onSaved:()=>void}){
 const [status,setStatus]=useState<Status|null>(null),[url,setUrl]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[logout,setLogout]=useState<Status['profiles'][number]|null>(null);
 const latest=useRef(onSaved);latest.current=onSaved;
 const changed=useRef('');
 useEffect(()=>{
  let alive=true,timer:ReturnType<typeof setTimeout>|undefined;
  const check=async()=>{
   try{
    const next=await api<Status>('/settings/chatgpt');
    if(!alive)return;
    const signature=JSON.stringify(next.profiles);
    if(changed.current&&signature!==changed.current)latest.current();
    changed.current=signature;setStatus(next);
    setUrl(next.authorizationUrl??'');
   }catch(cause){if(alive&&!(cause instanceof ApiError&&cause.status===404))setError(errorText(cause))}
   finally{if(alive&&status?.pending)timer=setTimeout(check,2000)}
  };
  void check();return()=>{alive=false;clearTimeout(timer)};
 },[status?.pending]);
 const act=async(action:'login'|'models'|'logout',profile?:string)=>{
  setBusy(true);setError('');setNotice('');
  try{
   if(action==='login'){
    const result=await api<{url:string}>('/settings/chatgpt',{method:'PUT',body:{action,profile}});
    setUrl(result.url);setStatus(s=>s&&({...s,pending:true,error:null}));
   }else if(action==='models'){
    setStatus(await api<Status>('/settings/chatgpt',{method:'PUT',body:{action,profile}}));
    latest.current();setNotice('模型列表已更新。');
   }else{
    const result=await api<{revoked:boolean}>('/settings/chatgpt',{method:'PUT',body:{action,profile}});
    setStatus(await api<Status>('/settings/chatgpt'));latest.current();setNotice(result.revoked?'已退出登录。':'已清除本机登录，远端撤销未确认，可在 ChatGPT 设置中断开连接。');
   }
  }catch(cause){setError(cause instanceof ApiError?(errorLabels[cause.code]??errorText(cause)):errorText(cause))}
  finally{setBusy(false)}
 };
 if(!status)return null;
 return <section className="chatgpt-account-settings" aria-label="ChatGPT 订阅">
  <h3>ChatGPT 订阅</h3>
  <p className="field-help">使用已授权的 ChatGPT 订阅额度，无需填写 API Key。连接后在模型分工中选择此路由。</p>
  {status.profiles.length>0&&<ul className="model-catalog-list">{status.profiles.map(p=><li key={p.id}><div><strong>{p.email||'ChatGPT 账号'}</strong><span className="model-catalog-id">{p.models.length} 个模型 · {p.id.slice(0,8)}</span><Badge tone={p.connected?'success':'neutral'}>{p.connected?'已连接':'未连接'}</Badge></div><div className="inline-actions"><Button disabled={busy||status.pending} onClick={()=>void act('login',p.id)}>重新登录</Button>{p.connected&&<><Button disabled={busy||status.pending} onClick={()=>void act('models',p.id)}>获取模型</Button><Button disabled={busy||status.pending} onClick={()=>setLogout(p)}>退出登录</Button></>}</div></li>)}</ul>}
  <div className="inline-actions"><Button variant="primary" busy={busy} disabled={status.pending} onClick={()=>void act('login')}>Continue with ChatGPT</Button><a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">管理用量</a></div>
  {status.pending&&<p role="status">{url?<a href={url} target="_blank" rel="noreferrer">打开 ChatGPT 完成授权 ↗</a>:'等待浏览器授权…'}</p>}
  {notice&&<p role="status">{notice}</p>}
  {(error||status.error)&&<p className="field-error" role="alert">{error||errorLabels[status.error!]||status.error}</p>}
  <p className="field-help">本机部署可直接登录。服务器或容器部署请按<a href="https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms" target="_blank" rel="noreferrer">自托管说明</a>，在本机授权后通过安全通道导入。</p>
  {logout&&<Confirm title="退出 ChatGPT 登录" actionLabel="退出登录" onClose={()=>setLogout(null)} onConfirm={()=>void act('logout',logout.id)}><p>退出 {logout.email||'该账号'}；使用此路由的会话将无法继续调用订阅模型，直到重新登录。</p></Confirm>}
 </section>;
}
