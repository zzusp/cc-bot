import {RiArrowRightSLine, RiArrowUpLine, RiArrowDownLine, RiExpandUpDownLine, RiBookOpenLine, RiBrainLine, RiContactsLine} from '@remixicon/react';
import type {EvolutionItem, MemoryProvenance} from '../api';
import {dateTime} from '../hooks';
import {Button} from './BoardPrimitives';

export const isEvolutionCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
export const formatEvolutionCount = (value: number | null | undefined) => isEvolutionCount(value) ? new Intl.NumberFormat('zh-CN').format(value) : '未记录';
const scopeLabels = {bot: 'Bot 公共', personal: '个人', group: '群组', project: '项目'};
const statuses: Record<EvolutionItem['status'], string> = {applied: '已应用', candidate: '', disabled: '禁止调用', invalid: '格式无效', shadowed: '同名被覆盖', undiscovered: '目录未接入运行时', unsupported: '支持记忆不可用'};

/** Per-entry observations only. Never infer use from modification or aggregate timestamps. */
function lastUsedAt(item: EvolutionItem): string | null {
  if (item.kind === "contact") return null;
  const value = item.kind === 'skill' ? item.lastUsedAt : item.memoryUse?.lastAccess?.at;
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

function LastUsedTime({item}: {item: EvolutionItem}) {
  const value = lastUsedAt(item);
  return value ? <time dateTime={value}>{dateTime(value)}</time> : <span>未记录</span>;
}

export function EvolutionSource({value}: {value?: MemoryProvenance | null}) {
  if (!value) return <span className="muted">来源未知</span>;
  const type = value.conversationType === 'chat-room' ? '群聊' : value.conversationType === 'chat' ? '私聊' : '会话类型未知';
  return <details className="evolution-source"><summary>{value.conversationName ? `${type} · ${value.conversationName}` : value.taskTitle || value.channelId || '来源详情'}</summary><dl><dt>渠道</dt><dd>{value.channelId || '未知'}</dd><dt>会话</dt><dd>{type} · {value.conversationName || '名称未知'}</dd><dt>会话 ID</dt><dd>{value.conversationId || '未知'}</dd><dt>关联任务</dt><dd>{value.taskId ? <a href={`#/tasks/${encodeURIComponent(value.taskId)}`}>{value.taskTitle || value.taskId}</a> : '未知'}</dd></dl>{value.resolvedFrom && <p className="muted">历史来源</p>}</details>;
}

function EntrySource({item}: {item: EvolutionItem}) {
  if (item.kind === 'memory') return <><EvolutionSource value={item.provenance}/>{(item.origins?.length || 0) > 1 && <details><summary>其他来源（{item.origins!.length - 1}）</summary>{item.origins!.filter(row => JSON.stringify(row) !== JSON.stringify(item.provenance)).map((row, index) => <EvolutionSource key={index} value={row}/>)}</details>}{item.migration?.conflict && <span className="muted">旧库同名内容存在冲突</span>}</>;
  if (item.origin === 'installed') return <span className="evolution-location">{item.location || '安装目录'}</span>;
  return <>{item.taskIds?.length ? item.taskIds.map(id => <a className="text-link" key={id} href={`#/tasks/${encodeURIComponent(id)}`}>任务 {id}</a>) : '复盘来源未知'}</>;
}

function usageCounts(item: EvolutionItem) {
  return item.kind === 'skill'
    ? [['模型调用', item.modelUseCount], ['用户引用', item.userUseCount], ['文件读取', item.fileReadCount]] as const
    : item.memoryUse ? [['读取返回', item.memoryUse.readCount], ['搜索命中', item.memoryUse.searchCount]] as const : null;
}

function Usage({item}: {item: EvolutionItem}) {
  const counts = usageCounts(item);
  if (!counts || counts.every(([, value]) => !isEvolutionCount(value))) return <span className="evolution-usage-empty">未记录</span>;
  return <dl className="evolution-use-counts">{counts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{isEvolutionCount(value) ? formatEvolutionCount(value) : <abbr title="未记录">—</abbr>}</dd></div>)}</dl>;
}

/** Sum only the entry's observed events. Missing values never become zero. */
function UsageTotal({item}: {item: EvolutionItem}) {
  if (item.kind === 'memory') return <span>{formatEvolutionCount(item.memoryUse?.readCount)}</span>;
  const counts = usageCounts(item);
  const known = counts?.map(([, value]) => value).filter(isEvolutionCount) ?? [];
  const total = known.reduce((sum, value) => sum + value, 0);
  const recorded = known.length > 0 && Number.isSafeInteger(total);
  return <span>{recorded ? formatEvolutionCount(total) : '未记录'}</span>;
}

/** Source and audit metadata stay available without crowding the browsing list. */
export function EvolutionEntryMetadata({item}: {item: EvolutionItem}) {
  const usedAt = lastUsedAt(item);
  return <details className="evolution-entry-details"><summary>来源与版本</summary><div className="evolution-entry-details-body">
    <dl className="evolution-entry-properties"><div><dt>类型</dt><dd>{item.kind === 'memory' ? '记忆' : item.origin === 'installed' ? '目录技能' : '学习技能'}</dd></div>{statuses[item.status] && <div><dt>状态</dt><dd>{statuses[item.status]}</dd></div>}<div><dt>作用域</dt><dd>{scopeLabels[item.scope]}</dd></div><div><dt>版本</dt><dd className="evolution-entry-version">{String(item.revision)}</dd></div></dl>
    <div className="evolution-entry-source"><EntrySource item={item}/></div>
    <Usage item={item}/>
    <p className="evolution-used-at">{usedAt ? <>最近{item.kind === 'skill' ? '使用' : '返回'} <time dateTime={usedAt}>{dateTime(usedAt)}</time></> : '最近使用未记录'}</p>
    {item.kind === 'memory' && item.memoryUse?.lastAccess && <EvolutionSource value={item.memoryUse.lastAccess.provenance}/>}
    {item.updatedSinceUse && <p className="evolution-update-hint">载入版本与当前不同</p>}
  </div></details>;
}

export type EvolutionSort = 'usage' | 'lastUsed' | 'updated';
export type EvolutionDirection = 'asc' | 'desc';
const columns = [['usage', '使用次数'], ['lastUsed', '最近使用'], ['updated', '最近更新']] as const;

/** Metadata only. Opening a row requests the version-bound content. */
export default function EvolutionEntryList({kind, items, onView, sort, direction = 'desc', onSort}: {kind: EvolutionItem['kind']; sort?: EvolutionSort; direction?: EvolutionDirection; onSort?: (sort: EvolutionSort) => void; items: EvolutionItem[]; onView: (item: EvolutionItem, button: HTMLButtonElement) => void}) {
  if (kind === "contact") return <div className="evolution-table-wrap"><table className="evolution-table">
    <caption className="sr-only">Bot 联系人名册</caption>
    <colgroup><col className="evolution-col-entry"/><col className="evolution-col-updated"/><col className="evolution-col-action"/></colgroup>
    <thead><tr><th scope="col">姓名</th><th scope="col" aria-sort={direction === "asc" ? "ascending" : "descending"}><button type="button" className="evolution-sort" onClick={() => onSort?.("updated")}>最近更新{direction === "asc" ? <RiArrowUpLine size={14} aria-hidden="true"/> : <RiArrowDownLine size={14} aria-hidden="true"/>}</button></th><th scope="col"><span className="sr-only">查看档案</span></th></tr></thead>
    <tbody>{items.map(item => <tr key={item.id}>
      <td className="evolution-entry-cell"><Button variant="ghost" className="evolution-entry-open" aria-label={"查看档案：" + item.name} onClick={event => onView(item, event.currentTarget)}><span className="evolution-item-icon" aria-hidden="true"><RiContactsLine size={18}/></span><span className="evolution-item-title">{item.name}</span></Button></td>
      <td className="evolution-updated-cell"><span className="evolution-time-label">最近更新</span><time dateTime={item.updatedAt || undefined}>{dateTime(item.updatedAt || undefined)}</time></td>
      <td className="evolution-action-cell"><Button variant="ghost" className="evolution-entry-action" aria-label={"打开档案：" + item.name} onClick={event => onView(item, event.currentTarget)}><RiArrowRightSLine size={17} aria-hidden="true"/></Button></td>
    </tr>)}</tbody>
  </table></div>;
  const usageLabel = kind === 'memory' ? '读取次数' : '使用次数';
  return <div className="evolution-table-wrap"><table className="evolution-table">
    <caption className="sr-only">Bot 公共记忆与技能，使用次数仅统计已核查会话中的有效记录。</caption>
    <colgroup><col className="evolution-col-entry"/><col className="evolution-col-temperature"/><col className="evolution-col-usage"/><col className="evolution-col-last-used"/><col className="evolution-col-updated"/><col className="evolution-col-action"/></colgroup>
    <thead><tr><th scope="col">{kind === 'memory' ? '索引描述' : '名称'}</th><th scope="col">冷热</th>{columns.map(([key, name]) => { const label = key === 'usage' ? usageLabel : name; return <th key={key} scope="col" aria-sort={sort === key ? direction === 'asc' ? 'ascending' : 'descending' : 'none'}><button type="button" className="evolution-sort" onClick={() => onSort?.(key)} aria-label={`${label}，${sort === key && direction === 'desc' ? '升序' : '降序'}排列`}><span>{label}</span>{sort === key ? direction === 'asc' ? <RiArrowUpLine size={14} aria-hidden="true"/> : <RiArrowDownLine size={14} aria-hidden="true"/> : <RiExpandUpDownLine size={14} aria-hidden="true"/>}</button></th> })}<th scope="col"><span className="sr-only">查看内容</span></th></tr></thead>
    <tbody>{items.map(item => { const label = item.kind === 'memory' ? item.summary || '未填写索引描述' : item.name || '未命名记录'; return <tr key={`${item.kind}:${item.id}`}>
      <td className="evolution-entry-cell"><Button variant="ghost" className="evolution-entry-open" aria-label={`查看内容：${label}${item.status !== 'applied' && statuses[item.status] ? `，${statuses[item.status]}` : ''}${item.updatedSinceUse ? '，载入版本与当前不同' : ''}`} onClick={event => onView(item, event.currentTarget)}>
        <span className="evolution-item-icon" aria-hidden="true">{item.kind === 'memory' ? <RiBrainLine size={18}/> : <RiBookOpenLine size={18}/>}</span>
        <span className="evolution-item-copy"><span className={item.kind === 'memory' ? 'evolution-item-description' : 'evolution-item-title'}>{label}</span><span className="sr-only">{item.kind === 'memory' ? '记忆' : '技能'} · {scopeLabels[item.scope]}</span>
          {item.status === 'applied' ? <span className="sr-only">已应用</span> : statuses[item.status] && <span className="evolution-item-status">{statuses[item.status]}</span>}
          {item.updatedSinceUse && <span className="evolution-update-hint">载入版本与当前不同</span>}
        </span>
      </Button></td>
      <td className="evolution-temperature-cell"><span className="evolution-time-label">冷热</span><span data-temperature={item.temperature} title={item.kind === 'skill' && item.temperature ? '最近 7 天有记录为热' : undefined}>{item.kind === 'skill' && item.temperature ? item.temperature === 'hot' ? '热' : '冷' : item.temperature ?? '未记录'}</span></td>
      <td className="evolution-usage-cell"><span className="evolution-time-label">{usageLabel}</span><UsageTotal item={item}/></td>
      <td className="evolution-last-used-cell"><span className="evolution-time-label">最近使用</span><LastUsedTime item={item}/></td>
      <td className="evolution-updated-cell"><span className="evolution-time-label">最近更新</span><time dateTime={item.updatedAt || undefined}>{dateTime(item.updatedAt || undefined)}</time></td>
      <td className="evolution-action-cell"><Button variant="ghost" className="evolution-entry-action" aria-label={`查看详情：${label}`} onClick={event => onView(item, event.currentTarget)}><RiArrowRightSLine className="evolution-item-arrow" size={17} aria-hidden="true"/></Button></td>
    </tr>; })}</tbody>
  </table></div>;
}
