import {createPortal} from 'react-dom';

export function ExecutionHeaderTools({target, search, sync, task = false}: {
  target: HTMLElement | null; search: (node: HTMLDivElement | null) => void;
  sync: (node: HTMLDivElement | null) => void; task?: boolean;
}) {
  return target && createPortal(<div className="execution-header-tools">
    <div ref={sync} className="execution-sync-status" role="status"/>
    <div ref={search} className="execution-header-search" data-task={task || undefined}/>
  </div>,target);
}
