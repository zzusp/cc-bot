import test from 'node:test';
import assert from 'node:assert/strict';
import { subscribeConsoleChanges, type ConsoleChangeEvent } from '../packages/web-console/src/consoleChanges.ts';

test('visible console shares an SSE connection; reconnect catches up and last consumer closes', t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const document = Object.assign(new EventTarget(), {visibilityState:'visible'});
  const streams:FakeEventSource[]=[];
  class FakeEventSource extends EventTarget {
    static CLOSED=2;
    readyState=0;
    onerror?:()=>void;
    readonly url:string;
    constructor(url:string) { super(); this.url=url; streams.push(this); }
    close() {this.readyState=FakeEventSource.CLOSED;}
    ready() {this.readyState=1;this.dispatchEvent(new Event('ready'));}
    change(scopes:string[]) {this.dispatchEvent(new MessageEvent('change',{data:JSON.stringify({scopes})}));}
  }
  const globals=globalThis as unknown as Record<string,unknown>;
  const priorDocument=globals.document, priorEventSource=globals.EventSource;
  globals.document=document;globals.EventSource=FakeEventSource;
  const first:ConsoleChangeEvent[]=[],second:ConsoleChangeEvent[]=[];
  const unsubscribeFirst=subscribeConsoleChanges(event=>first.push(event));
  const unsubscribeSecond=subscribeConsoleChanges(event=>second.push(event));
  t.after(()=>{unsubscribeFirst();unsubscribeSecond();globals.document=priorDocument;globals.EventSource=priorEventSource;});
  assert.equal(streams.length,1);
  assert.equal(streams[0].url,'/api/changes');
  streams[0].ready();
  streams[0].change(['tasks','channels']);
  assert.deepEqual(first,[{kind:'ready'},{kind:'change',scopes:['tasks','channels']}]);
  assert.deepEqual(second,first);
  const current:ConsoleChangeEvent[]=[];
  const unsubscribeCurrent=subscribeConsoleChanges(event=>current.push(event));
  assert.deepEqual(current,[{kind:'ready'}]);
  unsubscribeCurrent();
  streams[0].onerror?.();
  streams[0].ready();
  assert.deepEqual(first.slice(-2),[{kind:'disconnected'},{kind:'ready'}]);
  document.visibilityState='hidden';document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(streams[0].readyState,2);
  document.visibilityState='visible';document.dispatchEvent(new Event('visibilitychange'));
  assert.equal(streams.length,2);
  streams[1].ready();
  assert.equal(first.at(-1)?.kind,'ready');
  t.mock.timers.tick(34000);
  streams[1].dispatchEvent(new Event('heartbeat'));
  t.mock.timers.tick(34000);
  assert.equal(streams.length,2,'heartbeat restarts loss detection');
  t.mock.timers.tick(1000);
  assert.equal(streams.length,3,'silence replaces the lost connection');
  assert.equal(first.at(-1)?.kind,'disconnected');
  streams[2].ready();
  unsubscribeFirst();
  assert.equal(streams[2].readyState,1);
  unsubscribeSecond();
  assert.equal(streams[2].readyState,2);
});
