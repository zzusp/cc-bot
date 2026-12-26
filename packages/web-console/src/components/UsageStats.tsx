import {useResource} from '../hooks';
import type {UsageSummary} from '../api';
import {Loading,Notice} from './Shared';

const number = new Intl.NumberFormat('zh-CN');
const format = (value:number) => number.format(value);

export function UsageStats({active}:{active:boolean}) {
 const query=useResource<UsageSummary>(active?'/usage':null);
 if (query.error && !query.data) return <Notice read error={query.error} onRetry={query.refresh}/>;
 if (query.loading && !query.data) return <Loading/>;
 const data=query.data;
 if (!data) return null;
 const cards=[
  ['输入',data.inputTokens],
  ['输出',data.outputTokens],
  ['缓存读取',data.cacheReadTokens],
  ['缓存写入',data.cacheWriteTokens]
 ] as const;
 return <section className="settings-card usage-stats-card" aria-labelledby="usage-stats-title">
  <div className="settings-card-heading"><div><h2 id="usage-stats-title">用量统计</h2><p className="usage-stats-subtitle">Bot 已记录的 tokens 总用量</p></div><button type="button" className="usage-stats-refresh" onClick={()=>query.refresh()} disabled={query.loading}>{query.loading?'刷新中':'刷新'}</button></div>
  <div className="usage-total"><span>总用量</span><strong>{format(data.totalTokens)}</strong><small>tokens</small></div>
  <div className="usage-stats-grid">{cards.map(([label,value])=><div className="usage-stat" key={label}><span>{label}</span><strong>{format(value)}</strong><small>tokens</small></div>)}</div>
  <div className="usage-stats-meta"><span>已记录请求 {format(data.requests)}</span><span>数据来源 {data.source==='provider'?'Provider':data.source==='sdk'?'SDK':data.source==='estimated'?'估算':'暂无'}</span></div>
  <p className="usage-stats-note">统计基于当前保留的控制台历史记录。</p>
 </section>;
}
