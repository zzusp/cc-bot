import {useEffect,useRef,useState} from 'react';
import {api,ApiError,errorText,type OperatorSettings,type RoleModelCatalog,type TeamModelSaved,type TeamModelSelection,type TeamModelState} from '../api';
import {Badge,Button} from './BoardPrimitives';
import {BoardSelect} from './BoardSelect';
import {Confirm} from './ConfirmDialog';

const roleKey='team-models';
const normalized=(rows:TeamModelSelection[])=>rows.map(({id,provider,model,reasoningEffort,description})=>({
 id,provider,model,...(reasoningEffort&&reasoningEffort!=='model-default'&&{reasoningEffort}),...(description?.trim()&&{description:description.trim()})
}));
const same=(a:TeamModelSelection[],b:TeamModelSelection[])=>JSON.stringify(normalized(a))===JSON.stringify(normalized(b));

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
  if(pendingVersion){if(version!==pendingVersion)setFeedback('设置再次变化，显示最新保存值。');setPendingVersion(null)}
  if(!dirty&&!busy&&!locked){setDraft(state.saved);setDraftVersion(version)}
 },[state.saved,version,dirty,busy,locked,pendingVersion]);
 useEffect(()=>{onStateChange(roleKey,dirty,busy,locked);return()=>onStateChange(roleKey,false,false)},[dirty,busy,locked,onStateChange]);
 const stale=dirty&&draftVersion!==version,disabled=busy||locked||stale||!!pendingVersion;
 const valid=draft.length===new Set(draft.map(x=>x.id)).size&&draft.every(row=>{
  const model=catalog.find(p=>p.provider===row.provider)?.models.find(m=>m.id===row.model);
  return /^[a-z][a-z0-9-]{0,15}$/.test(row.id)&&!row.id.includes('--')&&!!model&&(!row.reasoningEffort||row.reasoningEffort==='model-default'||model.reasoningEfforts.includes(row.reasoningEffort))
 });
 const change=(rows:TeamModelSelection[])=>{setDraft(rows);if(!dirty)setDraftVersion(version);setDirty(true);setError('');setFeedback('')};
 const edit=(index:number,selection:TeamModelSelection)=>change(draft.map((row,i)=>i===index?selection:row));
 const add=()=>{
  const p=catalog.find(x=>x.models.length);
  if(!p)return;
  let n=1;while(draft.some(x=>x.id==='team-'+n))n++;
  change([...draft,{id:'team-'+n,provider:p.provider,model:p.models[0].id}])
 };
 const save=async()=>{
  if(inFlight.current||disabled||!valid)return;
  inFlight.current=true;setBusy(true);setError('');setFeedback('');
  try{
   const chosen=normalized(draft),receipt=await api<TeamModelSaved>('/settings/team-models',{method:'PUT',body:{models:chosen,expectedVersion:draftVersion}});
   if(receipt?.ok!==true||typeof receipt.changed!=='boolean'||!receipt.version||!receipt.teamModels||!same(receipt.teamModels.saved,chosen))throw Error('UNKNOWN_SAVE');
   const latest=await api<OperatorSettings>('/settings'),saved=latest.roleModels?.teamModels;
   if((latest.modelVersion??latest.version)!==receipt.version||!saved||!same(saved.saved,chosen))throw Error('UNKNOWN_SAVE');
   if(!mounted.current)return;pendingBase.current=draftVersion;setDraft(saved.saved);setDraftVersion(receipt.version);setDirty(false);setPendingVersion(receipt.version);
   setFeedback(receipt.changed?'Team 模型方案已保存，正常重启后生效。':'Team 模型方案未变化。');onSaved();
  }catch(cause){if(!mounted.current)return;const rejected=cause instanceof ApiError&&cause.status===400;setLocked(!rejected);setError(rejected?errorText(cause):'无法确认保存结果，请重新读取配置并核对；不会自动重试。');}
  finally{inFlight.current=false;if(mounted.current)setBusy(false)}
 };
 return <section className="settings-card settings-role-card" aria-labelledby="team-models-title">
  <h2 id="team-models-title">Team 成员模型</h2>
  <p className="muted">Lead 根据子目标选择模型方案。未选择方案时沿用 Lead 的模型与推理深度。</p>
  {state.restartRequired&&<Badge tone="warning">待重启</Badge>}
  <p className="muted">当前运行：{state.running.length?state.running.map(row=>row.id+' · '+row.model+' · '+(row.reasoningEffort??'模型默认')).join('；'):'沿用 Lead 模型'}</p>
  <form noValidate onSubmit={event=>{event.preventDefault();if(!disabled&&valid)setConfirm(true)}} onKeyDown={event=>{if(event.key==='Enter'&&(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229))event.preventDefault()}}>
   {draft.map((row,index)=>{
    const provider=catalog.find(p=>p.provider===row.provider),model=provider?.models.find(m=>m.id===row.model),effort=row.reasoningEffort??'model-default',prefix='team-model-'+index;
    return <div key={index} className="team-model-row">
     <div className="settings-field"><label htmlFor={prefix+'-id'}>方案代号</label><input id={prefix+'-id'} value={row.id} disabled={disabled} maxLength={16} onChange={e=>edit(index,{...row,id:e.target.value})} placeholder="例如 deep、fast"/></div>
     <div className="settings-role-fields">
      <div className="settings-field"><label htmlFor={prefix+'-provider'}>模型路由</label><BoardSelect id={prefix+'-provider'} value={row.provider} disabled={disabled} onChange={e=>{const p=catalog.find(x=>x.provider===e.target.value);edit(index,{id:row.id,description:row.description,provider:e.target.value,model:p?.models[0]?.id??''})}}>
       {!provider&&<option value={row.provider} disabled>{row.provider}（不可用）</option>}
       {catalog.map(p=><option key={p.provider} value={p.provider} disabled={!p.models.length}>{p.name}</option>)}
      </BoardSelect></div>
      <div className="settings-field"><label htmlFor={prefix+'-model'}>模型</label><BoardSelect id={prefix+'-model'} value={row.model} disabled={disabled||!provider} onChange={e=>edit(index,{id:row.id,description:row.description,provider:row.provider,model:e.target.value})}>
       {!model&&<option value={row.model} disabled>{row.model}（不可用）</option>}
       {provider?.models.map(m=><option key={m.id} value={m.id}>{m.name===m.id?m.id:m.name+' ('+m.id+')'}</option>)}
      </BoardSelect></div>
      <div className="settings-field"><label htmlFor={prefix+'-effort'}>推理深度</label><BoardSelect id={prefix+'-effort'} value={effort} disabled={disabled||!model} onChange={e=>edit(index,{...row,reasoningEffort:e.target.value==='model-default'?undefined:e.target.value})}>
       <option value="model-default">模型默认</option>
       {effort!=='model-default'&&!model?.reasoningEfforts.includes(effort)&&<option value={effort} disabled>{effort}（不支持）</option>}
       {model?.reasoningEfforts.map(e=><option key={e} value={e}>{e}</option>)}
      </BoardSelect></div>
     </div>
     <p className="muted">{model?.configuredContextWindow?model.configuredContextWindow.toLocaleString('zh-CN')+' tokens':'上下文未配置'} · {model?.input?.length?model.input.join(' / '):'输入能力未配置'}{model?.configuredReasoningEfforts==null&&!!model?.reasoningEfforts.length&&' · 推理档位为通用配置，模型能力未确认'}</p>
     <div className="settings-field"><label htmlFor={prefix+'-description'}>能力与适用场景（可选）</label><textarea id={prefix+'-description'} rows={2} value={row.description??''} disabled={disabled} onChange={e=>edit(index,{...row,description:e.target.value})} placeholder="例如复杂架构推理、长上下文分析、快速实现；填写已知能力"/></div>
     <div className="inline-actions"><Button type="button" disabled={disabled} onClick={()=>change(draft.filter((_,i)=>i!==index))}>移除方案</Button></div>
    </div>
   })}
   <div className="inline-actions"><Button type="button" disabled={disabled||!catalog.some(p=>p.models.length)} onClick={add}>添加方案</Button><Button type="submit" variant="primary" busy={busy} disabled={disabled||!valid||!dirty}>保存 Team 配置</Button></div>
   {!valid&&<p role="alert">方案代号需唯一（小写英文开头，可含数字或连字符），并选择支持的模型和推理深度。</p>}
   {stale&&!locked&&<p role="alert">设置已变化，请重新读取后编辑。</p>}
   <p className="field-error" hidden={!error} role={error?'alert':undefined}>{error}</p><p role="status" hidden={!feedback}>{feedback}</p>
   {(locked||stale)&&<Button type="button" disabled={busy||reloading} busy={reloading} onClick={onReload}>重新读取并替换草稿</Button>}
  </form>
  {confirm&&<Confirm title="保存 Team 模型配置" onClose={()=>setConfirm(false)} onConfirm={()=>void save()}><p>配置在正常重启后供 Lead 选择，不改变已有成员会话。</p></Confirm>}
 </section>;
}