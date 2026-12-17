import { setTimeout as delay } from "node:timers/promises";

/** Bound restart traffic without changing subscription identity or claiming readiness. */
export function channelRecovery(signal: AbortSignal, { batch = 2, spacingMs = 4000 } = {}) {
  const launches: Array<() => void> = [];
  let scheduled = false;
  function start(job: () => void) {
    if (signal.aborted) return;
    launches.push(job);
    if (scheduled) return;
    scheduled = true;
    void (async () => {
      try {
        do {
          // Wait once in the same turn so subscriptions registered together share a batch.
          await delay(0, undefined, { signal });
          if (signal.aborted) return;
          for (const invoke of launches.splice(0, batch)) {
            if (signal.aborted) break;
            try { invoke(); } catch (error) {
              console.error("DingTalk subscription startup failed", error instanceof Error ? error.name : "unknown");
            }
          }
          // Retain a full spacing window even if a new listener is registered mid-window.
          await delay(spacingMs, undefined, { signal });
        } while (launches.length);
      } catch (error) { if (!signal.aborted) console.error("DingTalk subscription startup failed", error instanceof Error ? error.name : "unknown"); }
      finally { scheduled = false; launches.length = 0; }
    })();
  }
  let active = 0;
  const queued: Array<()=>void> = [];
  function recover<T>(job: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve,reject)=>{
      const run=()=>{
        if(signal.aborted){reject(signal.reason);return;}
        active++;
        Promise.resolve().then(job).then(resolve,reject).finally(()=>{
          active--; queued.shift()?.();
        });
      };
      if (signal.aborted) reject(signal.reason);
      else if(active<batch)run();
      else queued.push(run);
    });
  }
  signal.addEventListener("abort",()=>{
    for (const cancel of queued.splice(0)) cancel();
    launches.length=0;
  },{once:true});
  return {start,recover};
}
export function channelReconnectDelay(failures: number, jitter = Math.random()) {
  return Math.min(30_000, 1000 * 2 ** Math.min(5, Math.max(0, failures - 1))) + Math.floor(jitter * 1000);
}

