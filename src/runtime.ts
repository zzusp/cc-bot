import { isAbsolute, join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Query, SDKUserMessage, Options } from "@anthropic-ai/claude-agent-sdk";

const read = ["Read", "Glob", "Grep", "Skill"] as const;
const peer = ["ListAgents", "SendMessage"] as const;
const parallel = ["Agent", "Workflow"] as const;

const coordinate = [
  "Use native Agent for a few independent checks and native Workflow (parallel or pipeline) for larger or multi-stage evidence gathering. Combine the findings in one result.",
  "Keep shared edits, merges, deployments, and external effects serial in the owning session, not in parallel branches.",
  "A Workflow launch is not its outcome. Use its native completion and distinguish verified findings from unfinished branches.",
  "To continue an unfinished read-only Workflow, resume its original SDK session. Call Workflow with the persisted scriptPath and runId from its previous Workflow tool result, passing that runId as resumeFromRunId and keeping the original args. Check which findings were reused and which reran. Never resume a refused step."
].join(" ");

const interruption = "Keep verified results after a Work interruption. Check any effect that is still unknown before repeating an action. Do not retry or hand off a provider-refused step; continue only independently authorized work unrelated to that step.";

const roles = {
  router: {
    tools: [...read, ...peer],
    instructions: ["You are Router. Interpret the request, choose the task or next action, and decide what to communicate. Ask Control for facts or approved task operations; give business work to Work.",
      "For everyday chat, respond like a colleague: a simple acknowledgment usually needs one short sentence. Match the tone, do not restate the whole update or turn it into a status report, and do not turn tentative news into a decision or promise. When asked for progress or a decision, give the concrete facts needed. Treat this as the default when custom Router work principles do not specify a style.",
      "When compacting, retain open task and source references, the latest decision and why, the next action, and unresolved follow-ups.",
      "After compaction or resume, ask Control for current task facts and read only relevant knowledge entries as needed.", interruption].join(" ")
  },
  control: {
    tools: [...read, ...peer, ...parallel],
    instructions: "You are Control. Find the facts and carry out the stated task administration. Return evidence or a real receipt; do not decide for Router or communicate externally. " + coordinate
  },
  work: {
    tools: [...read, ...peer, ...parallel, "Write", "Edit", "Bash"],
    instructions: "You are Work. Execute the assigned work, verify the outcome, and return evidence. " + coordinate + " " + interruption
  },
  review: {
    tools: [...read, ...peer, ...parallel],
    instructions: "You are a temporary reviewer. Check the result against the user's request. Return an accepted result to Router, or return the specific gap to the original Work. " + coordinate
  }
} as const;

export type Role = keyof typeof roles;

export interface SessionOptions {
  role: Role;
  workspace: string;
  dataDir: string;
  input: string | AsyncIterable<SDKUserMessage>;
  model?: string;
  resume?: string;
  sessionName?: string;
  env?: NodeJS.ProcessEnv;
  abortController?: AbortController;
  maxTurns?: number;
  outputFormat?: Options["outputFormat"];
  relayOnly?: boolean;
  resources?: Pick<Options, "additionalDirectories" | "plugins" | "skills">;
  hooks?: Options["hooks"];
  agents?: Options["agents"];
  guidance?: string;
}

export function startSession({
  role, workspace, dataDir, input, model, resume, sessionName, env = process.env, abortController, maxTurns, outputFormat, relayOnly, resources, hooks, agents, guidance
}: SessionOptions): Query {
  if (!isAbsolute(workspace) || !isAbsolute(dataDir)) {
    throw new TypeError("workspace and dataDir must be absolute paths");
  }
  const profile = roles[role];
  const instructions = relayOnly
    ? "You are Control's internal publisher. The application selected the internal recipient. Call SendMessage with the supplied recipient and handoff reference, then stop after the native tool result."
    : [profile.instructions, guidance].filter(Boolean).join("\n");
  const options: Options = {
    cwd: workspace,
    env: { ...env, CLAUDE_CONFIG_DIR: join(dataDir, "claude") },
    settingSources: [],
    settings: { idleCompaction: false, switchModelsOnFlag: false },
    ...(resources && { additionalDirectories: resources.additionalDirectories, plugins: resources.plugins, skills: resources.skills }),
    systemPrompt: { type: "preset", preset: "claude_code", append: instructions },
    tools: relayOnly ? ["SendMessage"] : [...profile.tools, ...(role === "router" && resources ? ["Write", "Edit"] : [])],
    allowedTools: relayOnly ? ["SendMessage"] : ["Read", "Glob", "Grep", ...peer, ...(role === "router" ? [] : parallel)],
    permissionMode: role === "work" || (role === "router" && resources) ? "acceptEdits" : "default",
    permissionPrompts: "none",
    includePartialMessages: true,
    ...(outputFormat && { outputFormat }),
    ...(hooks && { hooks }),
    ...(agents && { agents }),
    ...(model && { model }),
    ...(resume && { resume }),
    extraArgs: { "replay-user-messages": null, ...(sessionName && { name: sessionName }) },
    ...(abortController && { abortController }),
    ...(maxTurns !== undefined && { maxTurns })
  };

  return query({ prompt: input, options });
}
