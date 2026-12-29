import assert from "node:assert/strict";
import test from "node:test";
import {usageChartScale,usageTickLabel} from "../packages/web-console/src/usage-chart-scale.ts";

test("usage bars and five readable axis ticks share one scale",()=>{
 assert.deepEqual(usageChartScale([0,0]),{max:4,ticks:[4,3,2,1,0]});
 assert.deepEqual(usageChartScale([17_200_000,1_200_000]),{max:20_000_000,ticks:[20_000_000,15_000_000,10_000_000,5_000_000,0]});
 assert.deepEqual(usageChartScale([426_490_863]),{max:500_000_000,ticks:[500_000_000,375_000_000,250_000_000,125_000_000,0]});
 assert.deepEqual(usageChartScale([1_230_000_000]),{max:1_600_000_000,ticks:[1_600_000_000,1_200_000_000,800_000_000,400_000_000,0]});
 assert.equal(usageTickLabel(12_500_000),"12.5M");
 assert.equal(usageTickLabel(2_500),"2.5K");
 assert.equal(usageTickLabel(1_250_000_000),"1.25B");
 assert.equal(usageTickLabel(0),"0");
});