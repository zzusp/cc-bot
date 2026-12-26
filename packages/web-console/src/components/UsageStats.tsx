import {useState} from 'react';
import {useResource} from '../hooks';
import type {UsageSummary} from '../api';
import {Loading,Notice} from './Shared';

const formatCompact=(value:number)=>{
 if (value>=1_000_000_000) return (value/1_000_000_000).toFixed(value>=10_000_000_000?0:1).replace(/\.0$/,'')+'B';
 if (value>=1_000_000) return (value/1_000_000).toFixed(value>=10_000_000?0:1).replace(/\.0$/,'')+'M';
 if (value>=1_000) return (value/1_000).toFixed(value>=10_000?0:1).replace(/\.0$/,'')+'K';
 return String(value);
};
const formatFull=(value:number)=>new Intl.NumberFormat('zh-CN').format(value);
const label=(at:string,mode:'hourly'|'daily')=>mode==='hourly'?at.slice(11,16):at.slice(5,10);

function UsageChart({data,mode}:{data:{at:string;tokens:number}[];mode:'hourly'|'daily'}){
 const max=Math.max(1,...data.map(item=>item.tokens));
 return <div className="usage-chart" aria-label={mode==='hourly'?'小时用量':'每日用量'}>
  {data.length?data.map(item=><div className="usage-chart-column" key={item.at} title={`${label(item.at,mode)}  ${formatFull(item.tokens)} tokens`}><div className="usage-chart-bar" style={{height:`${Math.max(4,item.tokens/max*100)}%`}}/><span>{label(item.at,mode)}</span></div>):<span className="usage-chart-empty">暂无数据</span>}
 </div>;
}

export function UsageStats({active}:{active:boolean}) {
 const query=useResource<UsageSummary>(active?'/usage':null),[mode,setMode]=useState<'hourly'|'daily'>('hourly');
 if (query.error && !query.data) return <Notice read error={query.error} onRetry={query.refresh}/>;
 if (query.loading && !query.data) return <Loading/>;
 const data=query.data;
 if (!data) return null;
 const cards=[['输入',data.inputTokens],['输出',data.outputTokens],['缓存读取',data.cacheReadTokens],['缓存写入',data.cacheWriteTokens]] as const;
 return <section className="settings-card usage-stats-card" aria-labelledby="usage-stats-title">
  <div className="settings-card-heading"><h2 id="usage-stats-title">用量统计</h2></div>
  <div className="usage-total"><span>总用量</span><strong>{formatCompact(data.totalTokens)}</strong></div>
  <div className="usage-stats-grid">{cards.map(([name,value])=><div className="usage-stat" key={name}><span>{name}</span><strong>{formatCompact(value)}</strong></div>)}</div>
  <div className="usage-chart-heading"><span>{mode==='hourly'?'小时':'天'}</span><div className="usage-chart-switch" role="tablist" aria-label="统计周期"><button type="button" role="tab" aria-selected={mode==='hourly'} onClick={()=>setMode('hourly')}>小时</button><button type="button" role="tab" aria-selected={mode==='daily'} onClick={()=>setMode('daily')}>天</button></div></div>
  <UsageChart data={mode==='hourly'?data.hourly:data.daily} mode={mode}/>
 </section>;
}
