/** One authenticated invalidation stream for the visible console. Each subscriber
 * owns its reads; the stream carries only scopes, never snapshots. */
export type ConsoleChangeEvent = {kind:'ready'|'change'|'disconnected'; scopes?:readonly string[]};
type Listener = (event:ConsoleChangeEvent)=>void;
const listeners = new Set<Listener>();
let stream: EventSource | undefined;
let ready = false;
let reconnect: ReturnType<typeof setTimeout> | undefined;
let watchdog: ReturnType<typeof setTimeout> | undefined;
let disconnected = false;
const publish = (event:ConsoleChangeEvent) => {
  for (const listener of [...listeners]) listener(event);
};
function stop() {
  clearTimeout(reconnect); reconnect=undefined;
  clearTimeout(watchdog); watchdog=undefined;
  stream?.close();
  stream = undefined;
  if (ready) { ready = false; publish({kind:'disconnected'}); }
  disconnected=false;
}
function markDisconnected() {
  ready=false;
  if (!disconnected) { disconnected=true; publish({kind:'disconnected'}); }
}
function watch(source:EventSource) {
  clearTimeout(watchdog);
  watchdog=setTimeout(()=>{
    if (stream!==source) return;
    source.close(); stream=undefined;
    markDisconnected();
    connect();
  },35000);
}
function connect() {
  if (stream || reconnect || !listeners.size || document.visibilityState === 'hidden') return;
  const source = stream = new EventSource('/api/changes');
  watch(source);
  source.addEventListener('ready', () => {
    if (stream !== source) return;
    watch(source);
    ready = true; disconnected=false;
    publish({kind:'ready'});
  });
  source.addEventListener('change', event => {
    if (stream !== source) return;
    watch(source);
    try {
      const {scopes} = JSON.parse((event as MessageEvent<string>).data);
      if (Array.isArray(scopes)) publish({kind:'change',scopes});
    } catch { /* An invalid notification is not a resource update. */ }
  });
  source.addEventListener('heartbeat',()=>{if(stream===source)watch(source);});
  source.onerror = () => {
    if (stream !== source) return;
    markDisconnected();
    // EventSource reconnects on ordinary transport errors; HTTP failures can
    // leave it CLOSED, so retry that case while there are visible consumers.
    if (source.readyState === EventSource.CLOSED) {
      stream=undefined; clearTimeout(watchdog); watchdog=undefined;
      reconnect=setTimeout(()=>{reconnect=undefined;connect();},10000);
    }
  };
}
function visibilityChanged() {
  if (document.visibilityState === 'hidden') stop();
  else connect();
}
export function subscribeConsoleChanges(listener:Listener):()=>void {
  if (!listeners.size) document.addEventListener('visibilitychange',visibilityChanged);
  listeners.add(listener);
  if (ready) listener({kind:'ready'});
  else connect();
  return () => {
    listeners.delete(listener);
    if (!listeners.size) { document.removeEventListener('visibilitychange',visibilityChanged); stop(); }
  };
}
