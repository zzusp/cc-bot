import {useEffect,useRef,useState} from 'react';
import {api,ApiError,errorText,type OperatorSettings,type RoleModelCatalog,type TeamModelSaved,type TeamModelSelection,type TeamModelState} from '../api';
import {Badge,Button} from './BoardPrimitives';
import {BoardSelect} from './BoardSelect';
import {Confirm} from './ConfirmDialog';

const roleKey='team-models';
const normalized=(rows:TeamModelSelection[])=>rows.map(({id,provider,model,description})=>({
 id,provider,model,...(description?.trim()&&{description:description.trim()})
}));
const same=(a:TeamModelSelection[],b:TeamModelSelection[])=>JSON.stringify(normalized(a))===JSON.stringify(normalized(b));
const validId=(id:string)=>/^[a-z][a-z0-9-]{0,15}$/.test(id)&&!id.includes('--');

export function TeamModelEditor({state,catalog,version,onSaved,onReload,reloading,onStateChange}:{
 state:TeamModelState;catalog:RoleModelCatalog[];version:string;onSaved:()=>void;onReload:()=>void;reloading:boolean;
 onStateChange:(key:string,dirty:boolean,busy:boolean,locked?:boolean)=>void;
}){
 const [draft,setDraft]=useState(state.saved),[draftVersion,setDraftVersion]=useState(version),[dirty,setDirty]=useState(false),
  [busy,setBusy]=useState(false),[locked,setLocked]=useState(false),[confirm,setConfirm]=useState(false),[error,setError]=useState(''),
  [feedback,setFeedback]=useState(''),[pendingVersion,setPendingVersion]=useState<string|null>(null);
 const mounted=useRef(true),inFlight=useRef(false),pendingBase=useRef(version);
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false}},[]);
 useEffect(()=>{
  if(pendingVersion&&version===pendingBase.current&&version!==pendingVersion)return;
  if(pendingVersion){if(version!==pendingVersion)setFeedback('配置已再次变化，请重新读取后再保存。');setPendingVersion(null)}
  if(!dirty&&!busy&&!locked){setDraft(state.saved);setDraftVersion(version)}
 },[state.saved,version,dirty,busy,locked,pendingVersion]);
 useEffect(()=>{onStateChange(roleKey,dirty,busy,locked);return()=>onStateChange(roleKey,false,false)},[dirty,busy,locked,onStateChange]);
 const stale=dirty&&draftVersion!==version,disabled=busy||locked||stale||!!pendingVersion;
 const valid=draft.length===new Set(draft.map(x=>x.id)).size&&draft.every(row=>{
  const model=catalog.find(p=>p.provider===row.provider)?.models.find(m=>m.id===row.model);
  return validId(row.id)&&!!model;
 });
 const change=(rows:TeamModelSelection[])=>{setDraft(rows);if(!dirty)setDraftVersion(version);setDirty(true);setError('');setFeedback('')};
 const edit=(index:number,selection:TeamModelSelection)=>change(draft.map((row,i)=>i===index?selection:row));
 const add=()=>{
  const p=catalog.find(x=>x.models.length);
  if(!p)return;
  let n=1;while(draft.some(x=>x.id==='team-'+n))n++;
  change([...draft,{id:'team-'+n,provider:p.provider,model:p.models[0].id}]);
 };
 const save=async()=>{
  if(inFlight.current||disabled||!valid)return;
  inFlight.current=true;setBusy(true);setError('');setFeedback('');
  try{
   const chosen=normalized(draft),receipt=await api<TeamModelSaved>('/settings/team-models',{method:'PUT',body:{models:chosen,expectedVersion:draftVersion}});
   if(receipt?.ok!==true||typeof receipt.changed!=='boolean'||receipt.liveApplied!==true||!receipt.version||!receipt.teamModels||!same(receipt.teamModels.saved,chosen))throw Error('UNKNOWN_SAVE');
   const latest=await api<OperatorSettings>('/settings'),saved=latest.roleModels?.teamModels;
   if((latest.modelVersion??latest.version)!==receipt.version||!saved||!same(saved.saved,chosen))throw Error('UNKNOWN_SAVE');
   if(!mounted.current)return;pendingBase.current=draftVersion;setDraft(saved.saved);setDraftVersion(receipt.version);setDirty(false);setPendingVersion(receipt.version);
   setFeedback(receipt.changed?'Team 模型分工已保存，新建成员立即生效。':'Team 模型分工未变化。');onSaved();
  }catch(cause){if(!mounted.current)return;const rejected=cause instanceof ApiError&&cause.status===400;setLocked(!rejected);setError(rejected?errorText(cause):'无法确认保存结果，请重新读取配置后再试。');}
  finally{inFlight.current=false;if(mounted.current)setBusy(false)}
 };
 return <section className="settings-card settings-role-card team-model-card" aria-labelledby="team-models-title">
  <div className="team-models-header">
   <div>
    <h2 id="team-models-title">Team 成员模型</h2>
   </div>
   <div className="team-models-summary" aria-label="Team 模型状态">
    <Badge tone={state.restartRequired?'warning':'success'}>{state.restartRequired?'待重启':'运行中'}</Badge>
    <span>{draft.length} 个方案</span>
   </div>
  </div>
  {state.restartRequired&&<div className="team-models-notice" role="status">重启后生效，已有会话不变。</div>}
  <div className="team-models-running"><span>当前运行</span><strong>{state.running.length?state.running.map(row=>row.id).join('、'):'沿用 Lead 模型'}</strong></div>
  <form className="team-model-form" noValidate onSubmit={event=>{event.preventDefault();if(!disabled&&valid)setConfirm(true)}} onKeyDown={event=>{if(event.key==='Enter'&&(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229))event.preventDefault()}}>
   {!draft.length&&<div className="team-model-empty"><strong>暂未配置成员模型</strong></div>}
   {draft.map((row,index)=>{
    const provider=catalog.find(p=>p.provider===row.provider),model=provider?.models.find(m=>m.id===row.model),prefix='team-model-'+index,idIsValid=validId(row.id);
    return <fieldset key={index} className="team-model-row">
     <legend className="team-model-row-header">
      <span className="team-model-row-title"><span className="team-model-index">{String(index+1).padStart(2,'0')}</span><span>成员模型</span>{model&&<Badge>{model.name}</Badge>}</span>
      <Button type="button" variant="ghost" className="team-model-remove" disabled={disabled} onClick={()=>change(draft.filter((_,i)=>i!==index))}>移除</Button>
     </legend>
     <div className="team-model-fields">
      <div className="settings-field"><label htmlFor={prefix+'-id'}>方案代号</label><input id={prefix+'-id'} value={row.id} disabled={disabled} maxLength={16} placeholder="如 scan、think" aria-invalid={!idIsValid||undefined} onChange={e=>edit(index,{...row,id:e.target.value})}/></div>
      <div className="settings-field"><label htmlFor={prefix+'-provider'}>模型路由</label><BoardSelect id={prefix+'-provider'} value={row.provider} disabled={disabled} onChange={e=>{const p=catalog.find(x=>x.provider===e.target.value);edit(index,{id:row.id,description:row.description,provider:e.target.value,model:p?.models[0]?.id??''})}}>
       {!provider&&<option value={row.provider} disabled>{row.provider}（不可用）</option>}
       {catalog.map(p=><option key={p.provider} value={p.provider} disabled={!p.models.length}>{p.name}</option>)}
      </BoardSelect></div>
      <div className="settings-field"><label htmlFor={prefix+'-model'}>模型</label><BoardSelect id={prefix+'-model'} value={row.model} disabled={disabled||!provider} onChange={e=>edit(index,{id:row.id,description:row.description,provider:row.provider,model:e.target.value})}>
       {!model&&<option value={row.model} disabled>{row.model}（不可用）</option>}
       {provider?.models.map(m=><option key={m.id} value={m.id}>{m.name===m.id?m.id:m.name+'（'+m.id+'）'}</option>)}
      </BoardSelect></div>
      <div className="settings-field team-model-description"><label htmlFor={prefix+'-description'}>职责说明</label><textarea id={prefix+'-description'} rows={1} value={row.description??''} disabled={disabled} onChange={e=>edit(index,{...row,description:e.target.value})} placeholder="例如：复杂根因分析、方案权衡与审查"/></div>
     </div>
    </fieldset>;
   })}
   <div className="team-model-form-actions"><Button type="button" disabled={disabled||!catalog.some(p=>p.models.length)} onClick={add}>添加成员模型</Button><Button type="submit" variant="primary" busy={busy} disabled={disabled||!valid||!dirty}>保存模型分工</Button></div>
   {!valid&&<p className="team-model-validation" role="alert">请修正方案代号，并选择可用模型。</p>}
   {stale&&!locked&&<p className="team-model-validation" role="alert">配置已变化，请重新读取后再编辑。</p>}
   <p className="field-error" hidden={!error} role={error?'alert':undefined}>{error}</p><p role="status" hidden={!feedback}>{feedback}</p>
   {(locked||stale)&&<Button type="button" disabled={busy||reloading} busy={reloading} onClick={onReload}>重新读取配置</Button>}
  </form>
  {confirm&&<Confirm title="保存 Team 模型分工" onClose={()=>setConfirm(false)} onConfirm={()=>void save()}><p>保存后，新建的 Team 成员可由 Lead 选择这些方案；已有成员会话不变。</p></Confirm>}
 </section>;
}
