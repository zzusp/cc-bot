import { createContext, useContext, useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { subscribeConsoleChanges } from './consoleChanges';

/** Settings overlays leave the underlying page mounted (including drafts) but suspend its reads. */
export const ResourcePauseContext = createContext(false);
export const useResourcePaused = () => useContext(ResourcePauseContext);

export function useResource<T>(path: string | null, interval = 0, { pauseWhenHidden = true, refreshPath, timeoutMs, quiet = false, refreshKey, refreshOn, paused: pause = false }: { pauseWhenHidden?: boolean; refreshPath?: string; timeoutMs?: number; quiet?: boolean; refreshKey?: string; refreshOn?: readonly string[]; paused?:boolean } = {}) {
  const contextPaused = useResourcePaused();
  const paused = contextPaused || pause;
  const [visible, setVisible] = useState(() => document.visibilityState !== 'hidden');
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const activePath = useRef(path);
  const lastBody = useRef<string | undefined>(undefined);
  const lastReadKey = useRef<string | undefined>(undefined);
  const request = useRef<(manual?:boolean)=>void>(()=>{});
  const refresh = useCallback(() => request.current(true), []);
  const scopeKey = refreshOn?.join(',') ?? '';
  useEffect(() => {
    const update = () => setVisible(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', update);
    return () => document.removeEventListener('visibilitychange', update);
  }, []);
  useEffect(() => {
    if (activePath.current !== path) { setData(null); setUpdatedAt(null); lastBody.current = undefined; lastReadKey.current = undefined; activePath.current = path; setError(null); }
    if (!path || paused || pauseWhenHidden && !visible) { setLoading(false); return; }
    const readKey = JSON.stringify([path,refreshKey]);
    const scopes = scopeKey.split(',').filter(Boolean);
    let disposed = false, failures = 0, timer: ReturnType<typeof setTimeout> | undefined;
    let initialReadStarted = false, inFlight = false, queued = false, manualQueued = false, connected = false, receivedReady = false, rejectedAccess = false;
    const controller = new AbortController();
    const schedule = (delay: number) => {
      clearTimeout(timer);
      if (!disposed) timer = setTimeout(() => {timer=undefined; void read();}, delay);
    };
    const trigger = (manual = false) => {
      const alreadyQueued = queued;
      queued = true;
      manualQueued ||= manual;
      if (!inFlight && (!alreadyQueued || manual)) schedule(manual ? 0 : 100);
    };
    const read = async () => {
      if (disposed || inFlight) return;
      initialReadStarted = true; inFlight = true;
      const target = manualQueued && refreshPath ? refreshPath : path;
      queued = false; manualQueued = false;
      if (!quiet || lastBody.current === undefined) setLoading(true);
      rejectedAccess = false;
      try {
        const value = await api<T>(target, { signal: controller.signal, timeoutMs });
        if (disposed) return;
        const body = quiet ? JSON.stringify(value) : undefined;
        if (!quiet || lastBody.current !== body) {
          setData(value); setUpdatedAt(Date.now()); lastBody.current = body;
        }
        lastReadKey.current = readKey;
        setError(null); failures = 0;
      } catch (err) {
        if (disposed) return;
        rejectedAccess = err instanceof ApiError && [401,403,404].includes(err.status);
        if (rejectedAccess) { setData(null); lastBody.current = undefined; lastReadKey.current = undefined; }
        setError(err instanceof Error ? err : new Error('REQUEST_FAILED')); failures += 1;
      } finally {
        inFlight = false;
        if (!disposed) {
          setLoading(false);
          if (queued) schedule(100);
          else if (interval && !connected && !rejectedAccess) schedule(interval * 2 ** Math.min(failures, 3));
        }
      }
    };
    request.current = trigger;
    const unsubscribe = scopes.length ? subscribeConsoleChanges(event => {
      if (event.kind === 'ready') {
        connected = true;
        clearTimeout(timer);
        if (receivedReady || initialReadStarted) trigger();
        if (queued && !inFlight) schedule(100);
        receivedReady = true;
      } else if (event.kind === 'disconnected') {
        receivedReady = true; connected = false;
        if (!inFlight && !queued && interval && !rejectedAccess) schedule(interval);
      } else if (event.scopes?.some(scope => scopes.includes(scope))) trigger();
    }) : undefined;
    // Static screens read once per path / explicit revision, not on tab focus.
    if (lastReadKey.current !== readKey || interval || scopes.length) void read();
    const online = () => { if (interval && !scopes.length) trigger(); };
    window.addEventListener('online',online);
    return () => {
      disposed = true; controller.abort(); clearTimeout(timer);
      unsubscribe?.(); window.removeEventListener('online',online); request.current = ()=>{};
    };
  }, [path, interval, paused, visible, pauseWhenHidden, refreshPath, timeoutMs, quiet, refreshKey, scopeKey]);
  const current = activePath.current === path;
  return { data: current ? data : null, error: current ? error : null, loading: !!path && (!current || loading), updatedAt: current ? updatedAt : null, refresh };
}

export function useRoute() {
  const [hash, setHash] = useState(() => window.location.hash.slice(1) || '/chat');
  useEffect(() => {
    const update = () => setHash(window.location.hash.slice(1) || '/chat');
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  return new URL(hash.startsWith('/') ? hash : '/chat', window.location.origin);
}

export function navigate(path: string) { window.location.hash = path; }

export const dateTime = (value?: string | number, precise = false, fullDate = false) => {
  if (!value || !Number.isFinite(new Date(value).getTime())) return '未记录';
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', ...(fullDate ? { year: 'numeric' as const, timeZoneName: 'short' as const } : {}), ...(precise ? { second: '2-digit' as const, fractionalSecondDigits: 3 as const } : {}), hour12: false }).format(new Date(value));
};

export function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const row = value as Record<string, unknown>;
  for (const key of ['text', 'summary', 'result', 'message', 'detail', 'reason', 'objective', 'title']) {
    if (typeof row[key] === 'string') return row[key] as string;
  }
  return '';
}
