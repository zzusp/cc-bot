import {useState} from 'react';
import {ExecutionHeaderTools} from './components/ExecutionHeaderTools';
import {useResource} from './hooks';
import {ContextWindow, type ContextWindowSnapshot} from './components/ContextWindow';
import './styles/activity-panel.css';
import {ExecutionHistory} from './components/ExecutionHistory';
import {ExecutionSearchToolbar} from './components/ExecutionSearch';
import './styles/router-conversation.css';

export default function RouterPage({headerTools}: {headerTools: HTMLElement | null}) {
  const [search,setSearch]=useState<HTMLDivElement|null>(null);
  const [sync,setSync]=useState<HTMLDivElement|null>(null);
  const context=useResource<ContextWindowSnapshot>('/router/context-window',15000,{pauseWhenHidden:true,quiet:true,refreshOn:['execution']});
  return <section className="router-workspace" aria-label="Router 会话">
    <ExecutionHeaderTools target={headerTools} search={setSearch} sync={setSync}/>
    <aside className="router-context-float">
      <ContextWindow snapshot={context.error?undefined:context.data??undefined} loading={context.loading} collapsible />
    </aside>
    <div className="conversation-session-records" role="region" aria-label="路由记录">
      <ExecutionSearchToolbar.Provider value={search}>
        <ExecutionHistory endpoint="/router/session" router sessionKind="router" controlsTarget={null} commitStatusTarget={sync}/>
      </ExecutionSearchToolbar.Provider>
    </div>
  </section>;
}
