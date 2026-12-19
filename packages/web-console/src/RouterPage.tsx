import {useState} from 'react';
import {createPortal} from 'react-dom';
import {RiArrowDownSLine, RiArrowRightSLine, RiCheckboxCircleLine} from '@remixicon/react';
import type {Overview} from './api';
import type {useResource} from './hooks';
import {TaskRow} from './components/ActivityPanel';
import {Button} from './components/BoardPrimitives';
import {ExecutionHistory} from './components/ExecutionHistory';
import {ExecutionSearchToolbar} from './components/ExecutionSearch';
import './styles/router-conversation.css';

export default function RouterPage({headerTools, overview}: {headerTools: HTMLElement | null; overview: ReturnType<typeof useResource<Overview>>}) {
  const [search,setSearch]=useState<HTMLDivElement|null>(null);
  const [sync,setSync]=useState<HTMLDivElement|null>(null);
  const [tasksOpen,setTasksOpen]=useState(()=>window.matchMedia('(min-width: 1150px)').matches);
  const items = overview.error || overview.data?.sectionErrors?.tasks ? undefined : overview.data?.tasks?.items;
  return <section className="router-workspace" aria-label="Router 会话">
    {headerTools && createPortal(<div className="router-tools">
      <div ref={setSync} className="execution-sync-status" role="status" />
      <div ref={setSearch} className="router-search-slot" />
    </div>,headerTools)}
    <aside className="router-task-float" aria-label="最近任务">
      <details open={tasksOpen} onToggle={event=>setTasksOpen(event.currentTarget.open)}>
        <summary><RiCheckboxCircleLine size={16} aria-hidden="true"/><span>最近任务</span><RiArrowDownSLine className="router-task-chevron" size={17} aria-hidden="true"/></summary>
        {items?.length ? <>
          <div className="rail-task-list">{items.slice(0, 4).map(task=><TaskRow key={task.taskId} task={task}/>)}</div>
          <a className="router-task-more" href="#/tasks">查看全部任务 <RiArrowRightSLine size={15} aria-hidden="true"/></a>
        </> : <p className="rail-empty">{items ? '暂无任务' : overview.loading ? '正在读取任务…' : <>暂时读不到任务 <Button variant="ghost" onClick={overview.refresh}>重试</Button></>}</p>}
      </details>
    </aside>
    <div className="conversation-session-records" role="region" aria-label="路由记录">
      <ExecutionSearchToolbar.Provider value={search}>
        <ExecutionHistory endpoint="/router/session" router sessionKind="router" controlsTarget={null} commitStatusTarget={sync}/>
      </ExecutionSearchToolbar.Provider>
    </div>
  </section>;
}
