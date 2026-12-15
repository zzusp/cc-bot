import { readFileSync } from "node:fs";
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
    tools: [...read, ...peer, ...parallel, "Write", "Edit", "Bash", "TaskStop"],
    instructions: "You are Work. Execute the assigned work, verify the outcome, and return evidence. " + coordinate + " " + interruption
  },
  review: {
    tools: [...read, ...peer, ...parallel],
    instructions: "You are a temporary reviewer. Check the result against the user's request. Return an accepted result to Router, or return the specific gap to the original Work. " + coordinate
  }
} as const;

export type Role = keyof typeof roles;

const sessionPermissionMode = "bypassPermissions";
const permissionPrompts = "none";
const githubReadTools = ["get_file_contents", "issue_read", "pull_request_read", "actions_list"] as const;
const githubReadServer = "github-read";
let warnedGitHubReadCredential = false;

function loadGitHubReadCredential(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try {
    const credential = readFileSync(path, "utf8").trim();
    if (credential) return credential;
  } catch {
    // Leave the rest of Control available if the optional Secret is not mounted/readable.
  }
  if (!warnedGitHubReadCredential) {
    warnedGitHubReadCredential = true;
    process.emitWarning("GitHub read-only MCP is disabled: its configured credential file could not be read or was empty.", {
      code: "CC_BOT_GITHUB_READ_CREDENTIAL_UNAVAILABLE"
    });
  }
  return undefined;
}
export const workPermissionEvidence =
  `CC Bot Work runtime: Claude Agent SDK mode ${sessionPermissionMode}; interactive permission prompts are ${permissionPrompts}. The configured tool list and underlying runtime access still apply.`;

export interface SessionOptions {
  readOnlyProgress?: boolean;
  replyReview?: boolean;
  role: Role;
  workspace: string;
  dataDir: string;
  input: string | AsyncIterable<SDKUserMessage>;
  model?: string;
  effort?: Options["effort"];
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

export function buildSessionOptions({
  role, workspace, dataDir, model, effort, resume, sessionName, env = process.env, abortController, maxTurns, outputFormat, relayOnly, readOnlyProgress, replyReview, resources, hooks, agents, guidance
}: Omit<SessionOptions, "input">): Options {
  if (!isAbsolute(workspace) || !isAbsolute(dataDir)) {
    throw new TypeError("workspace and dataDir must be absolute paths");
  }
  const { CC_BOT_GITHUB_READ_TOKEN_FILE: githubReadTokenFile, ...sessionEnv } = env;
  const githubCredential = role !== "router" && !relayOnly && !readOnlyProgress && !replyReview
    ? loadGitHubReadCredential(githubReadTokenFile) : undefined;
  const profile = roles[role];
  const secretReadRules = githubReadTokenFile && isAbsolute(githubReadTokenFile)
    ? ["Read", "Edit", "Write", "Grep"].map(tool => tool + "(//" + githubReadTokenFile.replaceAll("\\", "/").replace(/^\/+/, "") + ")")
    : [];
  const instructions = relayOnly
    ? "You are " + ({work:"Lead",review:"Review",control:"Control",router:"Router"} as const)[role] + "'s internal publisher. The application selected the internal recipient. Call SendMessage with the supplied recipient and handoff reference, then stop after the native tool result."
    : [replyReview ? "You are the independent outward reply reviewer. Review only the proposed outward text against the supplied facts. Return your structured verdict. Do not execute work or communicate with the channel." : readOnlyProgress ? "You are the task Lead answering one progress inquiry using the recorded task facts. Do not execute work or communicate externally. Return the reply text." : profile.instructions, githubCredential
      ? "Use the native GitHub tools directly for file, Issue, PR and Actions evidence in the authorized repository. Use them if the local workspace has no checkout or a shell command cannot run. Distinguish an actual GitHub response from a local permission denial. Cite the record; a build alone is not deployment evidence."
      : undefined, guidance].filter(Boolean).join("\n");
  return {
    cwd: workspace,
    env: { ...sessionEnv, CLAUDE_CONFIG_DIR: join(dataDir, "claude") },
    settingSources: [],
    settings: { idleCompaction: false, switchModelsOnFlag: false, permissions: { deny: [
      ...secretReadRules,
      ...["Read", "Edit", "Write", "Grep"].map(tool => tool + "(" + join(dataDir, "credentials.model-settings.json").replaceAll("\\", "/") + ")")
    ] } },
    ...(!replyReview && resources && { additionalDirectories: resources.additionalDirectories, plugins: resources.plugins, skills: resources.skills }),
    systemPrompt: { type: "preset", preset: "claude_code", append: instructions },
    tools: replyReview ? ["StructuredOutput"] : relayOnly ? ["SendMessage"] : readOnlyProgress ? ["Agent"] : [...profile.tools, ...(role === "router" && resources ? ["Write", "Edit"] : [])],
    allowedTools: replyReview ? [] : relayOnly ? ["SendMessage"] : readOnlyProgress ? ["Agent"] : ["Read", "Glob", "Grep", ...peer, ...(role === "router" ? [] : parallel),
      ...(githubCredential ? githubReadTools.map(tool => `mcp__${githubReadServer}__${tool}`) : [])],
    ...(githubCredential && {
      mcpServersDelivery: "initialize", // Keep HTTP credentials out of argv and the subprocess environment.
      mcpServers: {
        [githubReadServer]: {
          type: "http",
          url: "https://api.githubcopilot.com/mcp/readonly",
          headers: {
            Authorization: `Bearer ${githubCredential}`,
            "X-MCP-Tools": githubReadTools.join(",")
          }
        }
      }
    }),
    permissionMode: sessionPermissionMode,
    allowDangerouslySkipPermissions: true,
    permissionPrompts,
    includePartialMessages: true,
    ...(outputFormat && { outputFormat }),
    ...(hooks && { hooks }),
    ...(agents && { agents }),
    ...(model && { model }),
    ...(effort && { effort }),
    ...(resume && { resume }),
    extraArgs: { "replay-user-messages": null, ...(sessionName && { name: sessionName }) },
    ...(abortController && { abortController }),
    ...(maxTurns !== undefined && { maxTurns })
  };

}

export function startSession({ input, ...session }: SessionOptions): Query {
  return query({ prompt: input, options: buildSessionOptions(session) });
}
