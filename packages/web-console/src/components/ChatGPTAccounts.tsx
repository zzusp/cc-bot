import {useEffect,useState,useRef} from 'react';
import {api,errorText,ApiError} from '../api';
import {Badge,Button} from './BoardPrimitives';
import {Confirm} from './ConfirmDialog';

type Status={profiles:{id:string;email:string;kind?:"codex";connected:boolean;models:{id:string;name:string}[]}[];proxyUrl?:string;pending:boolean;authorizationUrl?:string|null;deviceCode?:string;error:string|null};
const errorLabels:Record<string,string>={
 CHATGPT_AUTHORIZATION_DECLINED:'未授予订阅使用权限，可以重新授权。',
 CHATGPT_PLAN_NOT_AUTHORIZED:'已登录，但未授权使用 ChatGPT 订阅额度。',
 CHATGPT_SIGN_IN_EXPIRED:'登录已超时，请重新发起登录。',
 CHATGPT_MODEL_DISCOVERY_FAILED:'登录已完成，暂时未能读取模型列表。',
 CHATGPT_ACCOUNT_CHANGED:'登录账号与原连接不一致，请使用原账号或添加新账号。',
 CODEX_AUTH_FAILED:'Codex 登录未完成，请重试。',
 CODEX_REAUTHORIZATION_REQUIRED:'Codex 登录已失效，请重新登录。',
 CHATGPT_OPERATION_FAILED:'连接操作未完成，请检查服务与网络。',
 CHATGPT_PROXY_INVALID:'请输入有效的 HTTP、HTTPS 或 SOCKS5 代理地址。',
 CHATGPT_PROXY_CONNECTION_FAILED:'代理连接失败，请检查地址及代理服务。',
 CHATGPT_NETWORK_ERROR:'无法连接 OpenAI 服务，请检查网络。',
 unsupported_country_region_territory:'OpenAI 返回地区不可用（unsupported_country_region_territory）。'
};
export function ChatGPTAccounts({onSaved}:{onSaved:()=>void}){
 const [status,setStatus]=useState<Status|null>(null),[url,setUrl]=useState(''),[proxy,setProxy]=useState(''),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[logout,setLogout]=useState<Status['profiles'][number]|null>(null);
 const latest=useRef(onSaved);latest.current=onSaved;
 const changed=useRef('');
 useEffect(()=>{if(status)setProxy(status.proxyUrl??'')},[status?.proxyUrl]);
 useEffect(()=>{
  let alive=true,timer:ReturnType<typeof setTimeout>|undefined;
  const check=async()=>{
   try{
    const next=await api<Status>('/settings/chatgpt');
    if(!alive)return;
    const signature=JSON.stringify(next.profiles);
    if(changed.current&&signature!==changed.current)latest.current();
    changed.current=signature;setStatus(next);setUrl(next.authorizationUrl??'');
   }catch(cause){if(alive&&!(cause instanceof ApiError&&cause.status===404))setError(errorText(cause))}
   finally{if(alive&&status?.pending)timer=setTimeout(check,2000)}
  };
  void check();return()=>{alive=false;clearTimeout(timer)};
 },[status?.pending]);
 const act=async(action:'login'|'models'|'logout'|'proxy',profile?:string,kind?:"codex",method?:"device_code")=>{
  setBusy(true);setError('');setNotice('');
  try{
   if(action==='login'){
    const result=await api<{url:string;deviceCode?:string}>('/settings/chatgpt',{method:'PUT',body:{action,profile,kind,method}});
    setUrl(result.url);setStatus(s=>s&&({...s,pending:true,deviceCode:result.deviceCode,error:null}));
   }else if(action==='proxy'){
    const next=await api<Status>('/settings/chatgpt',{method:'PUT',body:{action,proxyUrl:proxy.trim()}});
    setStatus(next);setProxy(next.proxyUrl??'');setNotice('代理已保存。');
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
 const connected=status.profiles.filter(p=>p.connected).length;
 return <section className="chatgpt-account-settings" aria-label="ChatGPT 订阅">
  <div className="chatgpt-account-header">
   <div className="chatgpt-account-title"><h3>ChatGPT 订阅</h3><Badge tone={connected?'success':'neutral'}>{connected?`${connected} 个账号已连接`:'未连接'}</Badge></div>
   <div className="inline-actions"><Button variant="primary" busy={busy} disabled={status.pending} onClick={()=>void act('login',undefined,"codex")}>Codex OAuth 登录</Button><Button disabled={busy||status.pending} onClick={()=>void act('login',undefined,"codex","device_code")}>设备码登录</Button><Button disabled={busy||status.pending} onClick={()=>void act('login')}>ChatGPT 登录</Button><a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">管理用量</a></div>
  </div>
  {status.profiles.length>0&&<ul className="chatgpt-profile-list">{status.profiles.map(p=><li key={p.id}><div className="chatgpt-profile-info"><strong title={p.email}>{p.email||(p.kind==='codex'?'Codex 账号':'ChatGPT 账号')}</strong>{p.kind==='codex'&&<Badge>Codex OAuth</Badge>}<Badge tone={p.connected?'success':'neutral'}>{p.connected?'已连接':'未连接'}</Badge><span className="chatgpt-profile-models">{p.models.length} 个模型</span></div><div className="inline-actions chatgpt-profile-actions"><Button disabled={busy||status.pending} onClick={()=>void act('login',p.id,p.kind)}>重新登录</Button>{p.connected&&<><Button disabled={busy||status.pending} onClick={()=>void act('models',p.id)}>获取模型</Button><Button disabled={busy||status.pending} onClick={()=>setLogout(p)}>退出登录</Button></>}</div></li>)}</ul>}
  <form className="chatgpt-proxy-row" onSubmit={event=>{event.preventDefault();void act('proxy')}}>
   <label htmlFor="chatgpt-proxy">本地代理</label><input id="chatgpt-proxy" type="text" value={proxy} onChange={event=>{setProxy(event.target.value);setNotice('');setError('')}} placeholder="HTTP / HTTPS / SOCKS5，留空直连" autoComplete="off" spellCheck={false} disabled={busy}/><Button type="submit" aria-label="保存本地代理" disabled={busy||proxy.trim()===(status.proxyUrl??'')}>保存</Button>
  </form>
  {status.pending&&<p role="status">{status.deviceCode&&<><strong>设备码：{status.deviceCode}</strong>{' · '}</>}{url?<a href={url} target="_blank" rel="noreferrer">打开授权页面 ↗</a>:'等待浏览器授权…'}</p>}
  {notice&&<p className="chatgpt-account-notice" role="status">{notice}</p>}
  {(error||status.error)&&<p className="field-error" role="alert">{error||errorLabels[status.error!]||status.error}</p>}
  {logout&&<Confirm title="退出 ChatGPT 登录" actionLabel="退出登录" onClose={()=>setLogout(null)} onConfirm={()=>void act('logout',logout.id)}><p>退出 {logout.email||'该账号'}；使用此路由的会话将无法继续调用订阅模型，直到重新登录。</p></Confirm>}
 </section>;
}
