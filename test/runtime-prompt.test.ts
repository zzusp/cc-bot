import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildSessionOptions } from "../src/runtime.ts";

const workspace = join(tmpdir(), "cc-prompt-test", "workspace");
const dataDir = join(tmpdir(), "cc-prompt-test", "data");

test("all native roles use CC Bot system text without loading a Claude Code preset or project instructions", () => {
  for (const [role, expected] of [["router","You are Router."],["work","You are Work."],
      ["control","You are Control."],["review","You are a temporary reviewer."]] as const) {
    const options = buildSessionOptions({role,workspace,dataDir,env:{},guidance:"CC fixture role instructions."});
    assert.equal(typeof options.systemPrompt,"string");
    assert.ok((options.systemPrompt as string).startsWith(expected));
    assert.ok((options.systemPrompt as string).endsWith("CC fixture role instructions."));
    assert.deepEqual(options.settingSources,[]);
    assert.ok(options.allowedTools?.includes("SendMessage"));
  }
});

test("specialized relay and outward Review retain separate bot-owned prompts and tool lists", () => {
  const relay=buildSessionOptions({role:"work",workspace,dataDir,env:{},relayOnly:true});
  assert.match(relay.systemPrompt as string,/Lead's internal publisher/);
  assert.deepEqual(relay.tools,["SendMessage"]);
  const review=buildSessionOptions({role:"review",workspace,dataDir,env:{},replyReview:true});
  assert.match(review.systemPrompt as string,/independent outward reply reviewer/);
  assert.deepEqual(review.tools,["StructuredOutput"]);
});
