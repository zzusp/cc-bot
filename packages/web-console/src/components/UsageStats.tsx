import {useRef,useState} from 'react';
import {usageChartScale,usageTickLabel} from '../usage-chart-scale';
import {RiArrowLeftSLine,RiArrowRightSLine} from '@remixicon/react';
import {IconButton} from './BoardPrimitives';
import {UsageDatePicker} from './UsageDatePicker';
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
const tooltipLabel=(at:string,mode:'hourly'|'daily')=>mode==='hourly'?`${at.slice(0,10).replace(/-/g,'/')} ${at.slice(11,16)}`:at.slice(0,10).replace(/-/g,'/');
const showAxisLabel=(index:number,mode:'hourly'|'daily')=>mode==='daily'||index%2===1;

function UsageChart({data,mode}:{data:{at:string;tokens:number}[];mode:'hourly'|'daily'}){
 const {max,ticks}=usageChartScale(data.map(item=>item.tokens));
 const chart=useRef<HTMLDivElement>(null);
 const [hover,setHover]=useState<{at:string;x:number}|null>(null);
 const hovered=data.find(item=>item.at===hover?.at);
 const showHover=(at:string,element:HTMLElement)=>{
  const box=element.getBoundingClientRect(),frame=chart.current?.getBoundingClientRect();
  if(frame)setHover({at,x:box.left+box.width/2-frame.left});
 };
 return <div className="usage-chart" ref={chart} aria-label={mode==='hourly'?'小时用量':'每日用量'}>
  {data.length?<>
   <div className="usage-chart-axis" aria-hidden="true">{ticks.map((tick,index)=><span key={tick} style={{top:`${index*25}%`}}>{usageTickLabel(tick)}</span>)}</div>
   <div className="usage-chart-scroll" onScroll={()=>setHover(null)}>
    <div className={`usage-chart-plot usage-chart-plot-${mode}`}>
     <div className="usage-chart-gridlines" aria-hidden="true">{ticks.map(tick=><i key={tick}/>)}</div>
     {data.map((item,index)=><div className="usage-chart-column" key={item.at} tabIndex={0} aria-label={`${tooltipLabel(item.at,mode)}：${formatFull(item.tokens)} tokens`} onMouseEnter={e=>showHover(item.at,e.currentTarget)} onMouseLeave={()=>setHover(null)} onFocus={e=>showHover(item.at,e.currentTarget)} onBlur={()=>setHover(null)}><div className="usage-chart-bar-wrap"><div className="usage-chart-bar" style={{height:`${item.tokens/max*100}%`}}/></div><span className={showAxisLabel(index,mode)?undefined:'is-label-hidden'}>{label(item.at,mode)}</span></div>)}
    </div>
   </div>
   {hovered&&hover&&<div className="usage-chart-tooltip" role="tooltip" style={{left:`clamp(100px,${hover.x}px,calc(100% - 100px))`}}><strong>{tooltipLabel(hovered.at,mode)}</strong><span><i/>Tokens <b>{formatFull(hovered.tokens)}</b></span></div>}
  </>:<span className="usage-chart-empty">暂无数据</span>}
 </div>;
}
const beijingToday=()=>new Date(Date.now()+8*3600000).toISOString().slice(0,10);
const moveDate=(date:string,days:number)=>new Date(Date.parse(date+'T00:00:00Z')+days*86400000).toISOString().slice(0,10);

export function UsageStats({active}:{active:boolean}) {
 const [selected,setSelected]=useState<string|null>(null),[mode,setMode]=useState<'hourly'|'daily'>('hourly');
 const query=useResource<UsageSummary>(active?(selected?'/usage?date='+encodeURIComponent(selected):'/usage'):null,30000,{pauseWhenHidden:true,quiet:true,timeoutMs:120000});
 const data=query.data,today=beijingToday(),date=selected??data?.date??today,earliest=data?.firstDate;
 const choose=(value:string)=>{if(value&&value<=today)setSelected(value===today?null:value);};
 const shift=(direction:number)=>{const next=moveDate(date,direction*(mode==='daily'?7:1));choose(next>today?today:earliest&&next<earliest?earliest:next);};
 const totals=data?.[mode==='hourly'?'day':'week'];
 const cards=totals?[['输入',totals.inputTokens,'input'],['输出',totals.outputTokens,'output'],['缓存读取',totals.cacheReadTokens,'cache-read'],['缓存写入',totals.cacheWriteTokens,'cache-write']] as const:[];
 const period=mode==='hourly'?date:`${moveDate(date,-6)} 至 ${date}`;
 return <section className="settings-card usage-stats-card" aria-labelledby="usage-stats-title">
  <div className="settings-card-heading"><div className="usage-heading"><span className="usage-eyebrow">Tokens</span><h2 id="usage-stats-title">用量统计</h2></div>
   <div className="usage-date-controls" aria-label="统计日期">
    <IconButton label={mode==='hourly'?'前一天':'前七天'} disabled={!!earliest&&date<=earliest} onClick={()=>shift(-1)}><RiArrowLeftSLine size={19}/></IconButton>
    <UsageDatePicker value={date} max={today} min={earliest??undefined} onChange={choose}/>
    <IconButton label={mode==='hourly'?'后一天':'后七天'} disabled={date>=today} onClick={()=>shift(1)}><RiArrowRightSLine size={19}/></IconButton>
    <button className="usage-today" type="button" disabled={date===today} onClick={()=>setSelected(null)}>今天</button>
   </div>
  </div>
  {query.error&&<Notice read error={query.error} onRetry={query.refresh}/>}
  {!data||!totals?(!query.error&&<div className="usage-loading"><Loading>读取用量记录</Loading></div>):<>
   <div className="usage-total"><div><span>{mode==='hourly'?'当日用量':'近 7 天用量'}</span><strong title={formatFull(totals.totalTokens)}>{formatCompact(totals.totalTokens)}</strong><span>tokens</span></div><div className="usage-total-aside"><span>{formatFull(totals.requests)} 次请求</span><span title={formatFull(data.lifetime.totalTokens)}>累计 {formatCompact(data.lifetime.totalTokens)}</span></div></div>
   <div className="usage-stats-grid">{cards.map(([name,value,tone])=><div className={`usage-stat usage-stat-${tone}`} key={name}><span>{name}</span><strong title={formatFull(value)}>{formatCompact(value)}</strong></div>)}</div>
   {totals.incompleteRequests>0&&<div className="usage-coverage" role="status">{formatFull(totals.incompleteRequests)} 次请求的用量字段未完整记录</div>}
   <div className="usage-chart-heading"><div><span className="usage-chart-title">用量趋势</span><span className="usage-chart-period">{period}</span></div><div className="usage-chart-switch" role="tablist" aria-label="统计周期"><button type="button" role="tab" aria-selected={mode==='hourly'} onClick={()=>setMode('hourly')}>小时</button><button type="button" role="tab" aria-selected={mode==='daily'} onClick={()=>setMode('daily')}>日</button></div></div>
   <UsageChart data={mode==='hourly'?data.hourly:data.daily} mode={mode}/>
  </>}
 </section>;
}