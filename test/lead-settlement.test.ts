import assert from "node:assert/strict";
import test from "node:test";
import {parseSettlement,settlementGuide} from "../src/ledger/settlement.ts";
import {dispatchGuide} from "../src/application.ts";


test("Lead settlement waits only for a dependency that prevents remaining work",()=>{
  assert.match(settlementGuide,/Keep a simple collaboration register/);
  assert.match(settlementGuide,/ask that same session directly and continue the assignment/);
  assert.match(settlementGuide,/do not create update\.follow_up, waiting or blocked for an internal session/);
  assert.doesNotMatch(settlementGuide,/goal-review-verdict:/);
  assert.doesNotMatch(settlementGuide,/scope:'round'/);
  assert.doesNotMatch(settlementGuide,/quiet_close/);
  assert.match(settlementGuide,/A person follow-up receipt must be an external assistance receipt/i);
  assert.match(settlementGuide,/Internal collaboration is never a wait condition/i);
  assert.match(settlementGuide,/never put the Bot's own display name, Lead, Work or the current session in follow_up\.assignee/i);
  assert.match(settlementGuide,/a timer assigned to yourself is not an external dependency/i);
  assert.match(settlementGuide,/successful send and a matching receipt/i);
  assert.match(settlementGuide,/keep the task active/i);
  assert.match(settlementGuide,/never treat a generated draft.*external delivery/i);
  assert.match(settlementGuide,/do not choose close merely to preserve an unresolved delivery gap/i);
  assert.match(settlementGuide,/create one Track todo before calling ChannelGateway directly/i);
  assert.match(settlementGuide,/actual channel result/i);
  assert.match(settlementGuide,/successful send and a matching receipt/i);
  assert.match(settlementGuide,/keep the Track todo open/i);
});

test("outward delivery guidance keeps an unconfirmed channel send open", () => {
  assert.match(settlementGuide,/keep the Track todo open/i);
  assert.match(settlementGuide,/keep the task active/i);
  assert.doesNotMatch(settlementGuide,/parse.*recipient|infer.*recipient/i);
  assert.match(settlementGuide,/pending or unknown delivery, the external provider outcome is a genuine dependency/i);
  assert.match(settlementGuide,/record a time follow-up for the external provider receipt/i);
  assert.doesNotMatch(settlementGuide,/External channel sending is part of this same turn, never a future wait/i);
});

test("Router does not forward Lead outward requests", () => {
  assert.match(dispatchGuide,/Lead sends its own outward task messages directly through ChannelGateway/i);
  assert.match(dispatchGuide,/must not forward Lead messages/i);
  assert.match(dispatchGuide,/progress-only question[\s\S]*use reply to answer your own incoming status inquiry now/i);
  assert.match(dispatchGuide,/status-only inquiry may queue behind that tool/i);
  assert.match(dispatchGuide,/Use task_progress when the Lead needs to supply additional business context/i);
  assert.match(settlementGuide,/Call mcp__channel_gateway__send directly/i);
});

test("Lead may block while choosing a timed follow-up", () => {
  const parsed = parseSettlement({
    decision: {kind:"blocked",reason:"补充投递没有确认回执"},
    update: {action:"follow_up",plan:{
      kind:"time",trigger:"automatic",condition:"投递记录发生变化",assignee:"Lead",
      nextStep:"检查最新投递回执",checkAt:"2090-01-01T00:00:00Z"
    }}
  });
  assert.equal(parsed?.decision.kind,"blocked");
  assert.equal(parsed?.plan?.kind,"time");
});

test("round-scoped settlement is rejected; Lead returns a task decision", () => {
  const parsed = parseSettlement({decision:{kind:"close",scope:"round",reason:"Only the confirmation round is complete."}});
  assert.equal(parsed,undefined);
  assert.equal(parseSettlement({decision:{kind:"complete",scope:"round",reason:"Invalid parent completion."}}),undefined);
  assert.equal(parseSettlement({decision:{kind:"wait",scope:"round",reason:"Invalid wait scope."},update:{action:"follow_up",plan:{
    kind:"time",trigger:"automatic",condition:"Check again",assignee:"Lead",nextStep:"Check again",checkAt:"2090-01-01T00:00:00Z"
  }}}),undefined);
});
