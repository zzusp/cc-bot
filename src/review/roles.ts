import { readFileSync } from "node:fs";
import type { AgentDefinition } from "@anthropic-ai/claude-agent-sdk";

const files = [
  ["code-reviewer", "Check the code change for correctness and repository conventions."],
  ["comment-analyzer", "Check added or modified comments for accuracy and usefulness."],
  ["pr-test-analyzer", "Check regression coverage for the change; an actual PR is not required."],
  ["silent-failure-hunter", "Look for silent failures and inappropriate fallback in changed error handling."],
  ["type-design-analyzer", "Evaluate introduced or materially changed types and their invariants."],
  ["code-simplifier", "Identify unnecessary complexity in the changed code. Suggest edits to Work; do not edit."],
  ["memory-use-reviewer", "Compare applicable memory already in effect during Work with recorded execution."],
  ["result-ownership-reviewer", "Check that the result states observed findings and concrete gaps, and that Work owns the next step rather than deflecting it."],
  ["ui-ue-reviewer", "Review implemented UI and interactions for visual quality, accessibility and reproducible browser evidence."]
] as const;

export const reviewAgents: Record<string, AgentDefinition> = Object.fromEntries(files.map(([name, description]) => {
  const source = readFileSync(new URL("agents/" + name + ".md", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const prompt = source.slice(source.indexOf("\n---\n", 4) + 5).trim();
  return [name, {
    description,
    prompt: prompt + "\n\nCC Bot assignment: inspect only the work assigned by the parent Review. Use the supplied change and evidence; a PR is not required. Report evidence and any proposed change to Review, never edit, commit, send, or update task state.",
    model: "inherit",
    omitClaudeMd: true
  }];
}));
