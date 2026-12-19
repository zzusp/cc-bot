import {useMemo} from 'react';
import {ApiError} from '../api';
import { RiArrowRightSLine, RiCheckboxCircleLine } from '@remixicon/react';
import type { Overview, Page, Task } from '../api';
import { dateTime, useResource } from '../hooks';
import { Loading, Notice } from './Shared';
import {taskPresentation, TaskLifecycleStatus} from './TaskState';
import '../styles/activity-panel.css';
import {ContextWindow,type ContextWindowSnapshot} from './ContextWindow';
import {RouterInboxCard} from './RouterInboxCard';

export function TaskRow({task}: {task: Task}) {
  const title = task.title || task.objective || '未命名任务';
  const updated = task.updatedAt || task.createdAt;
  return <a className="rail-task" href={`#/tasks/${encodeURIComponent(task.taskId)}`} title={title}>
    <div className="rail-task-copy"><strong>{title}</strong><div className="rail-task-meta"><TaskLifecycleStatus presentation={taskPresentation(task)} /><time title={dateTime(updated, false, true)}>{dateTime(updated)}</time></div></div>
    <RiArrowRightSLine className="rail-task-arrow" size={16} aria-hidden="true" />
  </a>;
}

function RecentTasks({tasks, failed}: {tasks?: Page<Task> | null; failed: boolean}) {
  return <section className="rail-section rail-section-recent" aria-label="最近任务">
    <div className="rail-section-title"><h3><RiCheckboxCircleLine size={16} aria-hidden="true" />最近任务</h3></div>
    {tasks?.items.length ? <div className="rail-task-list">{tasks.items.slice(0, 5).map(task => <TaskRow key={task.taskId} task={task}/>)}</div> : <p className="rail-empty">{failed || !tasks || tasks.total > 0 ? '—' : '暂无任务'}</p>}
  </section>;
}

export function ActivityPanel({overview}:{overview:ReturnType<typeof useResource<Overview>>}) {
  const {data:cached,error,loading,refresh:onRetry}=overview
  const data=error?undefined:cached
  const context=useResource<ContextWindowSnapshot>('/router/context-window',15000,{pauseWhenHidden:true});
  const path='/overview';
  const partialError=useMemo(()=>new ApiError(503,'OVERVIEW_PARTIAL'),[]);
  const incomplete = !!data?.sectionErrors?.tasks;
  return <aside id="activity-panel" className="activity-rail" aria-label="任务动态">
    <div className="rail-heading"><h2>工作动态</h2></div>
    {!!error && <Notice error={error} stale={!!data} onRetry={onRetry}/>}
    {incomplete && !error && <Notice read error={partialError} source={path} message="部分工作动态暂不可读。" onRetry={onRetry}/>}
    <RouterInboxCard/>
    <ContextWindow snapshot={context.error?undefined:context.data??undefined} loading={context.loading}/>
    {!data && loading ? <Loading/> : <RecentTasks tasks={data?.tasks} failed={incomplete}/>}
  </aside>;
}
