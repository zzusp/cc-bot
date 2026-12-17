import assert from "node:assert/strict";
import test from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {channelRecovery,channelReconnectDelay} from "../src/channels/recovery.ts";
test("channel startup batches, queues arrivals, and cancels remaining starts on shutdown",async()=>{
 const c=new AbortController(),r=channelRecovery(c.signal,{batch:2,spacingMs:15}),seen:number[]=[];
 for(let x=0;x<7;x++)r.start(()=>{seen.push(x);if(x===3)c.abort();});
 await delay(55);
 assert.deepEqual(seen,[0,1,2,3]);
});
test("recovery limits global IO concurrency and keeps task results",async()=>{
 const c=new AbortController(),r=channelRecovery(c.signal,{batch:2});let active=0,max=0;
 const result=await Promise.all(Array.from({length:7},(_,i)=>r.recover(async()=>{active++;max=Math.max(max,active);await delay(5);active--;return i;})));
 assert.equal(max,2);assert.deepEqual(result,[0,1,2,3,4,5,6]);
});
test("rapid reconnects back off and jitter separately",()=>{
 assert.equal(channelReconnectDelay(1,0),1000);assert.equal(channelReconnectDelay(3,0.5),4500);
 assert.equal(channelReconnectDelay(20,0.5),30500);
});

