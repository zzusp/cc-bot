import {useState} from 'react';
import {createPortal} from 'react-dom';
import {ExecutionHistory} from './components/ExecutionHistory';
import {ExecutionSearchToolbar} from './components/ExecutionSearch';
import './styles/router-conversation.css';

export default function RouterPage({headerTools}: {headerTools: HTMLElement | null}) {
  const [search,setSearch]=useState<HTMLDivElement|null>(null);
  const [sync,setSync]=useState<HTMLDivElement|null>(null);
  return <section className="router-workspace" aria-label="Router 会话">
    {headerTools && createPortal(<div className="router-tools">
      <div ref={setSync} className="execution-sync-status" role="status" />
      <div ref={setSearch} className="router-search-slot" />
    </div>,headerTools)}
    <div className="conversation-session-records" role="region" aria-label="路由记录">
      <ExecutionSearchToolbar.Provider value={search}>
        <ExecutionHistory endpoint="/router/session" router sessionKind="router" controlsTarget={null} commitStatusTarget={sync}/>
      </ExecutionSearchToolbar.Provider>
    </div>
  </section>;
}
