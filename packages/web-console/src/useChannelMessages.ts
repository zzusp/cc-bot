import {useEffect, useRef, useState} from 'react';
import {api, ApiError, type Message} from './api';
import {subscribeConsoleChanges} from './consoleChanges';
import {useResourcePaused} from './hooks';

type Page = {nextOffset: number | null; total: number; revision?: string};
type Snapshot = {items: Message[]; pages: {messages: Page; outbox: Page}};
const revoked = (error: Error) => error instanceof ApiError && [401, 403, 404].includes(error.status);

/** One serial reader. History retains both source revisions; never mixes pages from different snapshots. */
export function useChannelMessages(id?: string) {
  const [state, setState] = useState<{id?: string; data: Snapshot | null; error: Error | null; olderError: Error | null; loading: boolean; olderLoading: boolean; updatedAt: number | null}>({id, data: null, error: null, olderError: null, loading: !!id, olderLoading: false, updatedAt: null});
  const actions = useRef({refresh: () => {}, load: () => {}});
  const paused = useResourcePaused();
  const pausedRef = useRef(paused); pausedRef.current = paused;
  const visibility = useRef<() => void>(() => {});
  useEffect(() => {
    let disposed = false, busy = false, history = false, failures = 0;
    let olderError: Error | null = null;
    let snapshot: Snapshot | null = null, timer: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined, connected = false, pending = false;
    const visible = () => !pausedRef.current && document.visibilityState !== 'hidden';
    let wasVisible = visible();
    setState({id, data: null, error: null, olderError: null, loading: !!id, olderLoading: false, updatedAt: null});
    if (!id) { visibility.current = () => {}; return; }
    const read = async (older = false) => {
      if (disposed || !visible() || older && !snapshot) return;
      if (busy) { if (!older && !history) pending = true; return; }
      clearTimeout(timer); busy = true;
      if (older) history = true;
      const request = controller = new AbortController();
      olderError = null;
      setState(value => ({...value, loading: !older, olderLoading: older, ...(older ? {olderError: null} : {error: null})}));
      const pages = older ? snapshot!.pages : null;
      const query = new URLSearchParams({messageOffset: String(pages ? pages.messages.nextOffset ?? pages.messages.total : 0), outboxOffset: String(pages ? pages.outbox.nextOffset ?? pages.outbox.total : 0), limit: '50'});
      if (pages?.messages.revision) query.set('messageRevision', pages.messages.revision);
      if (pages?.outbox.revision) query.set('outboxRevision', pages.outbox.revision);
      try {
        const next = await api<Snapshot>(`/conversations/${encodeURIComponent(id)}/messages?${query}`, {signal: request.signal});
        if (disposed || request.signal.aborted) return;
        const items = older ? [...new Map([...snapshot!.items, ...next.items].map(item => [item.id, item])).values()].sort((a,b) => (a.createdAt ?? '').localeCompare(b.createdAt ?? '') || a.id.localeCompare(b.id)) : next.items;
        snapshot = {...next, items}; failures = 0;
        setState({id, data: snapshot, error: null, olderError: null, loading: false, olderLoading: false, updatedAt: Date.now()});
      } catch (caught) {
        if (disposed || request.signal.aborted) return;
        const error = caught instanceof Error ? caught : new Error('REQUEST_FAILED');
        failures++;
        olderError = older ? error : null;
        if (revoked(error)) {snapshot = null; history = true;}
        setState(value => ({...value, data: revoked(error) ? null : value.data, error: !older || revoked(error) ? error : value.error, olderError: older ? error : null, loading: false, olderLoading: false}));
      } finally {
        busy = false;
        if (!disposed && request.signal.aborted) setState(value => ({...value, loading:false, olderLoading:false}));
        if (disposed || history || !visible()) return;
        if (pending) { pending = false; void read(); }
        else if ((!connected || failures) && failures < 3) timer = setTimeout(() => void read(), 5000 * Math.max(1, 2 ** failures));
      }
    };
    const refresh = () => {if (busy) return; history = false; failures = 0; void read();};
    actions.current = {refresh, load: () => {
      // A revision conflict requires a new snapshot, not another stale page.
      if (olderError instanceof ApiError && olderError.status === 409) refresh();
      else if (snapshot && (snapshot.pages.messages.nextOffset != null || snapshot.pages.outbox.nextOffset != null)) void read(true);
    }};
    let unsubscribe: (() => void) | undefined;
    const subscribe = () => { if (visible() && !unsubscribe) unsubscribe = subscribeConsoleChanges(event => {
      if (event.kind === 'ready') connected = true;
      else if (event.kind === 'disconnected') connected = false;
      if (history || !visible() || (event.kind === 'change' && !event.scopes?.includes('channels'))) return;
      if (event.kind === 'ready') failures = 0;
      void read();
    }); };
    const detach = () => { unsubscribe?.(); unsubscribe = undefined; connected = false; };
    const resume = () => {
      const next = visible();
      if (!next) { clearTimeout(timer); controller?.abort(); detach(); }
      else if (!wasVisible) { const interrupted = busy; subscribe(); if (!history && (!busy || interrupted)) { failures = 0; void read(); } }
      wasVisible = next;
    };
    visibility.current = resume;
    const online = () => {if (!history && visible()) { failures = 0; void read(); }};
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', online);
    subscribe(); if (!busy) void read();
    return () => {disposed = true; controller?.abort(); clearTimeout(timer); detach(); document.removeEventListener('visibilitychange', resume); window.removeEventListener('online', online);};
  }, [id]);
  useEffect(() => { visibility.current(); }, [paused]);
  const current = state.id === id ? state : {...state, data: null, error: null, olderError: null, loading: !!id, olderLoading: false, updatedAt: null};
  return {...current, refresh: () => actions.current.refresh(), older: {hasMore: !!current.data && (current.data.pages.messages.nextOffset != null || current.data.pages.outbox.nextOffset != null), loading: current.olderLoading, error: current.olderError, disabled: current.loading || !!current.error, onLoad: () => actions.current.load()}};
}
