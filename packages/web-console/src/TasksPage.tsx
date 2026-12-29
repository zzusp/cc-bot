import { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { RiArrowRightLine, RiFileTextLine } from '@remixicon/react';
import { ApiError, type Page, type Task } from './api';
import { dateTime, navigate, textOf, useResource } from './hooks';
import { Button, EmptyState, IconButton } from './components/BoardPrimitives';
import { Loading, Markdown, Notice, Pagination, Search } from './components/Shared';
import { ConversationFrame } from './components/ConversationFrame';
import { ExecutionHistory } from './components/ExecutionHistory';
import { SlidingFilterNav } from './components/SlidingFilterNav';
import { ExecutionHeaderTools } from './components/ExecutionHeaderTools';
import { ExecutionSearchToolbar } from './components/ExecutionSearch';
import { taskDurationText } from './task-duration';
import { taskConclusion, taskConclusionDuration, taskConclusionEntryId } from './task-conclusion';
import { ContextWindow, type ContextWindowSnapshot } from './components/ContextWindow';
import { TaskFollowUpTime, TaskInformationCard } from './components/TaskOverview';
import { TASK_SIDEBAR_REFRESH_MS } from './task-sidebar-refresh';
import { taskPresentation, TaskLifecycleStatus, TaskLifecycleGlyph } from './components/TaskState';

const taskListFilters = [
  ['', '全部'], ['progressing', '执行中'], ['follow-up', '等待中'], ['finished', '已完成'],
] as const;
const legacyTaskFilters = new Map([['running', 'progressing'], ['queued', 'not-running'], ['interrupted', 'follow-up'], ['attention', 'follow-up'], ['delivered', 'finished'], ['closed', 'finished']]);

export function TaskList({ route }: { route: URL }) {
  const requestedState = route.searchParams.get('state') || '';
  const filter = legacyTaskFilters.get(requestedState) ?? requestedState;
  // An old bookmark may contain tasks now in different categories. Keep its
  // original server cohort accessible without reviving it as a lifecycle tab.
  const legacyFilter = filter === 'not-running';
  const state = legacyFilter || taskListFilters.some(([value]) => value === filter) ? filter : '';
  const offset = Math.max(0, Number(route.searchParams.get('offset')) || 0);
  const [search, setSearch] = useState(route.searchParams.get('q') || '');
  const query = useResource<Page<Task>>(`/tasks?offset=${offset}&limit=10${state ? `&state=${encodeURIComponent(state)}` : ''}`, 10000,{refreshOn:['tasks'],quiet:true});
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (query.error) return;
    setElapsed(0);
    if (!query.data?.items.some(task => task.durations?.total.activeSince)) return;
    const start = performance.now();
    const timer = window.setInterval(() => setElapsed(performance.now() - start), 1000);
    return () => window.clearInterval(timer);
  }, [query.data, query.error]);
  useEffect(() => setSearch(route.searchParams.get('q') || ''), [route.href]);
  const changePage = (next: number) => navigate(`/tasks?state=${encodeURIComponent(state)}&offset=${next}${search ? `&q=${encodeURIComponent(search)}` : ''}`);
  const items = (query.data?.items || []).filter(task => `${task.title || ''} ${task.objective || ''}`.toLocaleLowerCase().includes(search.toLocaleLowerCase()));
  return <div className="page-content tasks-page">
    <div className="list-toolbar"><div className="task-filter-groups"><SlidingFilterNav active={state} label="任务状态" items={taskListFilters.map(([value,label])=>({value,label,href:'#/tasks' + (value ? '?state=' + value : '')}))}/>
      {legacyFilter && <nav className="filter-tabs task-exception-filters" aria-label="历史任务筛选"><a href="#/tasks?state=not-running" aria-current="page">历史筛选</a></nav>}
    </div>
      <Search value={search} onChange={value => { setSearch(value); const url = new URL(route); value ? url.searchParams.set('q', value) : url.searchParams.delete('q'); history.replaceState(null, '', '#' + url.pathname + url.search); }} />
    </div>
    {query.error && <Notice error={query.error} stale={!!query.data} onRetry={query.refresh} />}
    <div className="task-table-wrap" tabIndex={0} role="region" aria-label="任务列表，可横向滚动">{!query.data && query.loading ? <Loading /> : !query.data && query.error ? null : !items.length ? <EmptyState title={search ? '这一页没有匹配的任务' : '暂无任务'} action={search ? <Button variant="secondary" onClick={() => { setSearch(''); navigate(`/tasks?state=${state}&offset=${offset}`); }}>清除筛选</Button> : <a className="text-link" href="#/chat">与 Bot 对话 <RiArrowRightLine size={16} /></a>} /> :
      <table className="task-table"><caption className="sr-only">任务与最近进度</caption><thead><tr><th scope="col">任务</th><th scope="col" className="task-status">状态</th><th scope="col" className="task-check-time">检查时间</th><th scope="col" className="task-duration">总时长</th><th scope="col" className="task-updated" aria-sort="descending">最近更新</th><th scope="col" className="task-action"><span className="sr-only">查看</span></th></tr></thead>
        <tbody>{items.map(task => {
          const presentation = taskPresentation(task);
          const { followUp } = presentation;
          const checkPlan = task.pendingFollowUp ? task.followUpPlan : undefined;
          return <tr key={task.taskId}><td><div className="task-name"><TaskLifecycleGlyph presentation={presentation} /><div><a href={`#/tasks/${encodeURIComponent(task.taskId)}`}>{task.title || task.objective || '未命名任务'}</a>{(task.objective && task.objective !== task.title || textOf(task.result)) && <p>{task.objective && task.objective !== task.title ? task.objective : textOf(task.result)}</p>}{followUp && <div className="task-follow-up-inline" role="group" aria-label="跟进计划"><span className="task-follow-up-action">下一步：{followUp.action}</span>{followUp.waitingFor && <span>等待条件：{followUp.waitingFor}</span>}<span>跟进人：{followUp.owner}</span></div>}</div></div></td><td className="task-status"><TaskLifecycleStatus presentation={presentation} /></td><td className="task-check-time">{checkPlan ? <TaskFollowUpTime plan={checkPlan} compact /> : "—"}</td><td className="task-duration">{taskDurationText(task.durations?.total, task.durations?.observedAt, elapsed)}</td><td className="task-updated"><time dateTime={task.updatedAt || task.createdAt}>{dateTime(task.updatedAt || task.createdAt)}</time></td><td className="task-action"><a className="row-link" aria-label={`查看任务：${task.title || '未命名任务'}`} href={`#/tasks/${encodeURIComponent(task.taskId)}`}><RiArrowRightLine size={18} /></a></td></tr>;
        })}</tbody></table>}
    </div>
    {query.data && <Pagination offset={offset} total={query.data.total} pageSize={10} nextOffset={query.data.nextOffset} onPage={changePage} loading={query.loading} showPageNumbers />}
  </div>;
}

export function TaskDetail({ id, headerTools, railTarget }: { id: string; headerTools: HTMLElement | null; railTarget: HTMLElement | null }) {
  const railId = useId();
  const recordId = useId();
  const [showTaskRecord, setShowTaskRecord] = useState(false);
  const [railOpen, setRailOpen] = useState(() => window.matchMedia('(min-width: 900px)').matches);
  const railLabel = railOpen ? '收起右侧卡片' : '展开右侧卡片';
  const [finishedId, setFinishedId] = useState<string | null>(null);
  const query = useResource<Task>(`/tasks/${encodeURIComponent(id)}`, finishedId === id ? 0 : TASK_SIDEBAR_REFRESH_MS, {pauseWhenHidden:true,quiet:true,refreshOn:['tasks']});
  const forbidden = query.error instanceof ApiError && [401, 403, 404].includes(query.error.status);
  const [denied, setDenied] = useState(false);
  const [tokenTarget, setTokenTarget] = useState<HTMLDivElement | null>(null);
  const [commitStatus, setCommitStatus] = useState<HTMLDivElement | null>(null);
  const [searchToolbar, setSearchToolbar] = useState<HTMLDivElement | null>(null);
  useEffect(() => { if (forbidden) setDenied(true); }, [forbidden]);
  useEffect(() => { if (!query.error) setDenied(false); }, [query.updatedAt]);
  const task = forbidden || denied ? undefined : query.data;
  useEffect(() => { if (task?.taskId === id) setFinishedId(taskPresentation(task).state === 'finished' ? id : null); }, [task, id]);
  const context = useResource<ContextWindowSnapshot>(railOpen && railTarget && task && !query.error
    ? `/tasks/${encodeURIComponent(id)}/context-window` : null, task?.state === 'running' ? TASK_SIDEBAR_REFRESH_MS : 0, {pauseWhenHidden:true,quiet:true,refreshKey:task?.session?.sessionId,refreshOn:['execution','tasks']});
  const record = useResource<{status: 'ready'; text: string} | {status: 'missing' | 'unavailable' | 'too-large'}>(
    showTaskRecord && task && !query.error ? "/tasks/" + encodeURIComponent(id) + "/record" : null,
    task?.state === 'running' ? TASK_SIDEBAR_REFRESH_MS : 0, {pauseWhenHidden: true, quiet: true,refreshOn:['execution','tasks']});
  return <div className="task-workspace">
    <ExecutionHeaderTools target={headerTools} search={setSearchToolbar} sync={setCommitStatus} task actions={<>
      <IconButton className="task-record-toggle" label={showTaskRecord ? '返回会话' : '查看 TASK.md'} aria-pressed={showTaskRecord} aria-controls={showTaskRecord ? recordId : undefined}
        disabled={!task || !!query.error} onClick={() => setShowTaskRecord(open => !open)}>
        <RiFileTextLine size={17} aria-hidden="true" />
      </IconButton>
      <IconButton className="task-rail-toggle" label={railLabel} aria-expanded={railOpen} aria-controls={railId} onClick={() => setRailOpen(open => !open)}>
        <svg className="task-rail-glyph" viewBox="0 0 24 24" width="18" height="18" fill="none" aria-hidden="true">
          <path className="task-rail-glyph-pane" d="M9 5h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9Z" fill="currentColor"/>
          <rect x="4" y="5" width="16" height="14" rx="2.5" stroke="currentColor" strokeWidth="1.5"/>
          <path d="M9 5v14" stroke="currentColor" strokeWidth="1.5"/>
        </svg>
      </IconButton>
    </>}/>
    {railTarget && createPortal(<aside id={railId} className="task-info-rail" tabIndex={0} aria-label="任务详情侧栏" data-open={railOpen} inert={!railOpen} aria-hidden={railOpen ? undefined : true}>
      {!task ? <section className="detail-section"><p className="muted">{query.loading ? '正在读取任务信息…' : '任务信息暂不可读。'}</p></section> : <>
        <div className="task-info-cards">
          <TaskInformationCard task={task} />
        </div>
        <div className="task-metric-cards">
          <ContextWindow task snapshot={context.error ? undefined : context.data ?? undefined} loading={context.loading} />
          <div ref={setTokenTarget} />
        </div>
      </>}
    </aside>, railTarget)}
    <ConversationFrame label={showTaskRecord ? "任务记录" : "任务执行记录"}>
      {query.error && <Notice error={query.error} onRetry={query.refresh} stale={!!task} />}
      {!task ? query.loading ? <Loading>正在读取任务…</Loading> : query.error ? null : <EmptyState title="无法读取任务" /> :
        <><div className="task-dialogue" hidden={showTaskRecord}><ExecutionSearchToolbar.Provider value={showTaskRecord ? null : searchToolbar}><ExecutionHistory key={id} visible={!showTaskRecord} endpoint={`/tasks/${encodeURIComponent(id)}/session`} status={task.session?.status} taskTitle={task.title} taskState={task.state} controlsTarget={null} commitStatusTarget={commitStatus} tokenTarget={tokenTarget} taskError={query.error} taskRetry={query.refresh} conclusion={!query.error ? taskConclusion(task) : null} conclusionEntryId={taskConclusionEntryId(task)} conclusionDuration={taskConclusionDuration(task)} /></ExecutionSearchToolbar.Provider>
        </div>
        {showTaskRecord && <section id={recordId} className="task-record-view" aria-label="TASK.md" tabIndex={0}>
          <div className="task-record-content">
            {query.error ? <p className="muted">暂时无法读取任务记录。</p> :
              record.error ? <Notice error={record.error} onRetry={record.refresh} message="任务记录读取失败" /> :
              !record.data ? <Loading>正在读取 TASK.md…</Loading> :
              record.data.status === 'ready' ? record.data.text.trim() ? <Markdown text={record.data.text} /> : <p className="muted">TASK.md 暂无内容。</p> :
              <p className="muted">{record.data.status === 'missing' ? '这项任务还没有 TASK.md。' :
                record.data.status === 'too-large' ? 'TASK.md 内容过长，暂不预览。' : '暂时无法读取 TASK.md。'}</p>}
          </div>
        </section>}
        </>}
    </ConversationFrame>
  </div>;
}
