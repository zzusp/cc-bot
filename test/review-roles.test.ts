import assert from "node:assert/strict";
import test from "node:test";
import { reviewAgents } from "../src/review/roles.ts";

test("Review exposes a focused UI/UE specialist without changing Review authority", () => {
  const reviewer = reviewAgents["ui-ue-reviewer"];
  assert.ok(reviewer);
  assert.match(reviewer.description ?? "", /UI and interactions/i);
  assert.equal(reviewer.tools, undefined, "SDK specialist inherits the parent session's tools");
  assert.match(reviewer.prompt ?? "", /already implemented page and interaction behavior/i);
  assert.match(reviewer.prompt ?? "", /style and visual hierarchy/i);
  assert.match(reviewer.prompt ?? "", /Layout behavior/i);
  assert.match(reviewer.prompt ?? "", /Motion behavior/i);
  assert.match(reviewer.prompt ?? "", /WCAG 2\.2.*WAI-ARIA APG/i);
  assert.match(reviewer.prompt ?? "", /Playwright/i);
  assert.match(reviewer.prompt ?? "", /blocker.*major.*minor/is);
  assert.match(reviewer.prompt ?? "", /visual.*layout.*motion.*functionality.*accessibility/is);
  assert.match(reviewer.prompt ?? "", /page\/viewport.*operation steps.*screenshot/i);
  assert.match(reviewer.prompt ?? "", /Do not invent a browser result/i);
  assert.match(reviewer.prompt ?? "", /do not edit files.*decide whether the business task is complete/is);
});
