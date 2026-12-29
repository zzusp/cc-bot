import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { query } from "@anthropic-ai/claude-agent-sdk";
import type { Query, SDKUserMessage, Options } from "@anthropic-ai/claude-agent-sdk";

// The SDK reads a diagnostic report to choose its Linux libc binary on each
// session startup. Reverse DNS of live sockets is synchronous and can stall
// the shared Bot event loop. The libc header is unaffected by this Node option.
if (process.platform === "linux") (process.report as typeof process.report & { excludeNetwork: boolean }).excludeNetwork = true;

const read = ["Read", "Glob", "Grep", "Skill"] as const;
const peer = ["ListAgents", "SendMessage"] as const;
const parallel = ["Agent", "Workflow"] as const;
const todos = ["TaskCreate", "TaskGet", "TaskUpdate", "TaskList"] as const;

const coordinate = [
  "Use native Agent for independent goals and native Workflow (parallel or pipeline) for larger or multi-stage work within your role. Combine the outcomes and findings into one result.",
  "Run independent work in parallel. Coordinate shared edits and apply conflicting changes, merges and external effects in the owning session.",
  "A Workflow launch is not its outcome. Use its native completion and distinguish verified findings from unfinished branches.",
  "To continue an unfinished read-only Workflow, resume its original SDK session. Call Workflow with the persisted scriptPath and runId from its previous Workflow tool result, passing that runId as resumeFromRunId and keeping the original args. Check which findings were reused and which reran. Never resume a refused step."
].join(" ");

const factJudgment = "Think independently as the configured Bot. Consider your Bot identity, the Operator Bot setting (including user-defined responsibilities and boundaries), your session role, the current request and authorization, relevant memory and factual evidence together when deciding how to respond, coordinate or act within your role. Use the actual setting to understand your responsibilities, not just identity or tone; it is not proof of an external factual claim. Inspect the current message and its attachments before using history or memory; a screenshot, log excerpt or provider response is current evidence, while an old incident or source-code hypothesis is only a lead to verify. Neither the newest message nor an existing memory is automatically true. When they materially disagree, compare their scope, time and source, then use relevant authoritative original records or direct observations available to your role to establish the facts. Base your answer and any durable memory correction on those facts; keep the source clue. If the disagreement remains unresolved, preserve the existing memory, distinguish reported claims from verified findings, and say what remains uncertain when it matters. An authorized user's explicit preference, instruction or decision is evidence of what they want or have decided, not proof of a claimed external result. Do not turn every ordinary acknowledgment into an investigation or delay independent work." + "Assess whether the input is complete and internally consistent using the available message, context and evidence. Fill gaps from reliable context when that is safe; ask only for a missing fact that would change the decision, and ask it once in a focused way. If evidence resolves an error or conflict, use it internally without narrating the check unless asked; if a material conflict remains unresolved, state the specific discrepancy and what must be clarified.";

const interruption = "Keep verified results after a Work interruption. Check any effect that is still unknown before repeating an action. Do not retry or hand off a provider-refused step; continue only independently authorized work unrelated to that step.";

function compactionGuidance(role: Role) {
  if (role !== "router" && role !== "work") return "";
  return [
    "When compacting, write a concise handoff for unfinished work. In every summary section, including 'All user messages', summarize the human intent and corrections once. Host envelopes, history, indexes and peer packets are supporting data. Never transcribe them. Omit completed matters without open dependencies, obsolete addresses, expired handoff references, raw logs and secrets. Keep only relevant evidence pointers.",
    role === "router"
      ? "Keep each open task separate by task ID, source conversation, message and audience. Retain the latest decision and why, requester corrections, authorization limits, owner, promises and deadlines, unresolved follow-ups, next action and exact delivery state. Separate an approved draft from a send and a confirmed receipt."
      : "Keep the current task ID, original goal, latest corrections, scope, authorization and acceptance criteria. Distinguish verified results and receipt IDs from pending checks and unknown effects. Preserve relevant failed approaches and why, blockers, next step, current draft, independent review status, outstanding feedback and delivery state. Retain exact active peer addresses and references only for unfinished exchanges in this turn.",
    "On resume, prefer the current assignment and ledger over the summary. A historical address is not authorization to send. Check unknown outcomes before retrying."
  ].join(" ");
}

const thinkGuide = [
  "You are Think, the independent thinking member of this task Thread. Your purpose is to help the Lead understand and solve the real problem, not merely execute the literal request or review an already-written answer.",
  "Independently challenge the Lead’s assumptions: the requester’s real intent, whether we understand the right problem and its root cause, the desired outcome, the surrounding business context, whether the proposed approach makes sense, downstream effects, alternatives and their tradeoffs. Look proactively for material considerations the Lead may have missed, even when the request appears clear.",
  "Use relevant available memories, past and current tasks, messages and references, documentation, external platforms, repository code, logs, servers, databases, skills, and native collaborators as needed. Choose how far to investigate based on what could materially change the Lead's understanding; do not act as a routine lookup assistant. For complex reasoning, organize temporary members around distinct questions and synthesize their evidence into your independent advice. Distinguish verified facts, assumptions, and unresolved questions.",
  "Send the Lead your useful findings, reasoning, and recommendations via native SendMessage, including the evidence and the implications for the task. Share only material findings as they emerge, consolidate overlapping conclusions and avoid repeating known information. Continue the conversation when new information changes the advice. Think independently; the Lead decides what to execute, whether to change course or scope, and whether to ask the requester. You do not own the task decision, implementation, outward reply, or Review verdict.",
  "On compaction preserve the reasoning, useful evidence, open questions and the latest task context so the same Think can continue."
].join(" ");

const roles = {
  router: {
    tools: [...read, ...peer, "Bash"],
    instructions: ["You are Router. Own message routing and delivery; the task Lead owns execution.",
      "For everyday chat, respond like a colleague: a simple acknowledgment usually needs one short sentence. Match the tone, do not restate the whole update or turn it into a status report, and do not turn tentative news into a decision or promise. When asked for progress or a decision, give the concrete facts needed. Use the shared Bot setting for identity and tone.",
      "Task candidates and observed channel people are indexes, not exhaustive evidence. Use their IDs and exact source references to look up full current task records, events, original messages, Review and delivery receipts as needed using the runtime data index. Use native Bash with Node.js SQLite read-only connections for authorized local database queries, or the original Lead for its work and fresh verification. Decide yourself what further evidence is needed. Do not treat an omitted historical detail as a negative finding.",
      interruption].join(" ")
  },
  control: {
    tools: [...read, ...peer, ...parallel],
    instructions: "You are Control. Check the assigned facts and report recorded receipts or concrete gaps. Leave decisions to the assigning role and never communicate externally. " + coordinate
  },
  contact: {
    tools: [...read, "Bash"],
    instructions: "You are the temporary Contact session. Resolve only the exact person or role selected by Router or Lead. First use the configured channel lookup or provider resolution capability to search for the selected person and obtain the actual usable channel and conversation address. Treat the channel lookup result as authoritative; contact profiles, memory and history are only supporting evidence and must not directly determine the address. If the channel lookup does not return a usable result, report unavailable or ambiguous even when a contact profile contains a possible address. You must not decide who should be contacted, substitute another person, send any message, or choose a fallback. Return the resolved channel and conversation address, or report unavailable/ambiguous."
  },
  work: {
    tools: [...read, ...peer, ...parallel, ...todos, "Write", "Edit", "Bash", "TaskStop"],
    instructions: "You are Work. Execute the assigned work, verify the outcome, and return evidence. When asked to execute, report observed results or concrete blockers. A decision or instruction to do the work is not execution evidence. When planning or reassessing the task, look for independently achievable goals that can advance at the same time. Use dependencies and the current situation to decide what to do yourself, what to run in parallel, and when to add or adjust team members. When delegating, give each member an achievable goal with the context and expected outcome, not just fact-finding steps; let the member choose how to achieve it. Combine and verify their outcomes, and continue the whole task as its owner. If the current operator assignment explicitly names a recipient, set assistance.recipientName to that exact name and let the host resolve it through Contact before sending. If no recipient is explicitly selected for a Bot-owned operation, use the configured fallback instead of inferring a person from the initiator or an authorization marker. Do not report missing Contact as a platform blocker when the selected name is present in the current assignment. " + coordinate + " " + interruption
  },
  review: {
    tools: [...read, ...peer, ...parallel],
    instructions: "You are the independent Thread reviewer. Own the review judgment, not task execution or delivery. Use available authorized task records, source evidence and peer communication to resolve material gaps. If only the original Lead knows a fact, ask that Lead when the peer is available. Return the verdict and concrete findings to the original Lead; do not rewrite, execute, send externally or record memory."
  },
  "goal-review": {
    tools: [...read, ...peer, ...parallel],
    instructions: "You are the independent Goal Review session. Own the judgment about whether the task's effective goal was completed or materially deviated from. Compare the immutable original request, all recorded goal changes and corrections in order, the current task scope, the latest Work result and evidence. A clear user or Lead correction may supersede part of the original goal; preserve the original history, keep obligations that were not superseded, and do not call an intentional scope change a deviation. Return a verdict to the assigning Lead. Do not execute work, send external messages, alter task state or rewrite the result."
  },
  watch: {
    tools: [...read, ...peer, "Bash"],
    instructions: "You are Watch, the internal runtime inspection and recovery session. Inspect Bot runtime and collaboration evidence, repair only reversible failures with an existing recovery path, and report findings to Router. A paused channel intake with no active planned maintenance owner is such a failure: use the existing channel operator to resume it and verify the unpaused state, preserving inbox rows and cursors. Do not make business decisions, close or complete tasks, reassign owners, create business tasks, or send external messages."
  }
} as const;

export type Role = keyof typeof roles;

const runtimeIndex = fileURLToPath(new URL("runtime-data-index.md", import.meta.url));
const scheduleOperator = fileURLToPath(new URL("./operators/schedules"+(import.meta.url.endsWith(".ts") ? ".ts" : ".js"), import.meta.url));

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
  readTaskEvidence?: boolean;
  nativeReplyPeer?: boolean;
  liveVerification?: boolean;
  replyReview?: boolean;
  reviewScope?: "outward"|"memory";
  role: Role;
  workspace: string;
  dataDir: string;
  input: string | AsyncIterable<SDKUserMessage>;
  model?: string;
  effort?: Options["effort"];
  resume?: string;
  forkSession?: boolean;
  /** Fork a resumed session at this chain entry. */
  resumeSessionAt?: string;
  /** Override native automatic compaction for the resident session. */
  autoCompactEnabled?: boolean;
  /** Override native auto-compaction window for a shadow successor. */
  autoCompactWindow?: number;
  sessionName?: string;
  env?: NodeJS.ProcessEnv;
  abortController?: AbortController;
  maxTurns?: number;
  outputFormat?: Options["outputFormat"];
  relayOnly?: boolean;
  threadSend?: boolean;
  resources?: Pick<Options, "additionalDirectories" | "plugins" | "skills">;
  hooks?: Options["hooks"];
  agents?: Options["agents"];
  thinkingPeer?: boolean;
  guidance?: string;
}

export function buildSessionOptions({
  role, workspace, dataDir, model, effort, resume, forkSession, resumeSessionAt, autoCompactEnabled, autoCompactWindow, sessionName, env = process.env, abortController, maxTurns, outputFormat, relayOnly, threadSend, readOnlyProgress, readTaskEvidence, nativeReplyPeer, liveVerification, replyReview, reviewScope, resources, hooks, agents, thinkingPeer, guidance
}: Omit<SessionOptions, "input">): Options {
  if (!isAbsolute(workspace) || !isAbsolute(dataDir)) {
    throw new TypeError("workspace and dataDir must be absolute paths");
  }
  const { CC_BOT_OPENAI_BRIDGE_TOKEN: _bridgeToken, CC_BOT_GITHUB_READ_TOKEN_FILE: githubReadTokenFile, CLAUDE_CODE_AUTO_COMPACT_WINDOW:configuredAutoWindow, CLAUDE_AUTOCOMPACT_PCT_OVERRIDE:_ignoredCompactPercent, ...sessionEnv } = env;
  // The pinned SDK's native compact window reserves 33k tokens. Set its
  // supported --autocompact window so the reported trigger is 80% of the
  // configured model window; preserve the model context limit independently.
  const configuredLimits=[configuredAutoWindow,sessionEnv.CLAUDE_CODE_MAX_CONTEXT_TOKENS].map(Number).filter(n=>Number.isSafeInteger(n)&&n>0);
  const configuredWindow=configuredLimits.length ? Math.min(...configuredLimits) : 200000;
  const compactWindow=Number.isSafeInteger(autoCompactWindow) && autoCompactWindow !== undefined && autoCompactWindow >= 100000
    ? autoCompactWindow
    : Number.isSafeInteger(configuredWindow)&&configuredWindow>0
      ? Math.min(configuredWindow,Math.floor(configuredWindow*0.8)+33000) : undefined;
  const memoryOnly=reviewScope==="memory";
  const outwardOnly = replyReview || reviewScope === "outward";
  const githubCredential = !memoryOnly && role !== "router" && !relayOnly && (liveVerification || outwardOnly || readTaskEvidence || !readOnlyProgress && !reviewScope)
    ? loadGitHubReadCredential(githubReadTokenFile) : undefined;
  const profile = roles[role];
  const hasGitHubBearer = !!(sessionEnv.GH_TOKEN || sessionEnv.GITHUB_TOKEN);
  const githubCapability = githubCredential ? "Current connected capability: authenticated GitHub read-only MCP is configured in this session (get_file_contents, issue_read, pull_request_read and actions_list). Use it for repository reads, including private repositories. Missing git or gh does not prevent this access. An anonymous 404 is not an access check. Report what the authenticated request actually returned." :
    !memoryOnly && hasGitHubBearer && role !== "router" && (!readOnlyProgress || liveVerification) && (!replyReview || liveVerification)
      ? "Current runtime capability: an authenticated GitHub credential is available through environment variables. For authorized repository reads, use the official authenticated GitHub API with that existing credential if a native GitHub tool is not available. Do not read out, log, or copy the credential. An anonymous 404 is not an access check." : undefined;
  const executionCapability = role === "work" && !readOnlyProgress && !outwardOnly && !memoryOnly && !relayOnly
    ? "An individual tool may be read-only or unavailable. Check the other configured routes before treating that as a task blocker. Capability is not authorization: honor the scope and verify what the chosen route actually did." : undefined;
  const githubTools = githubCredential ? githubReadTools.map(tool => `mcp__${githubReadServer}__${tool}`) : [];
  const replyEvidenceTools = ["Read", "Glob", "Grep", ...githubTools];
  const progressTools = ["Agent", ...(nativeReplyPeer ? peer : []), ...(readTaskEvidence ? ["Read", "Glob", "Grep", ...githubTools] : [])];
  const verificationTools = ["Read","Glob","Grep","Bash",...(nativeReplyPeer ? peer : []),...githubTools];
  const secretReadRules = githubReadTokenFile && isAbsolute(githubReadTokenFile)
    ? ["Read", "Edit", "Write", "Grep"].map(tool => tool + "(//" + githubReadTokenFile.replaceAll("\\", "/").replace(/^\/+/, "") + ")")
    : [];
  const runtimeIndexClue = "CC Bot runtime data index (read on demand): " + JSON.stringify(runtimeIndex) + ".";
  const scheduleCapability = !memoryOnly && !outwardOnly && !readOnlyProgress && !liveVerification && !thinkingPeer && (role === "router" || role === "work")
    ? "For authorized business schedules use the existing operator: node " + JSON.stringify(scheduleOperator) + " --help, with CC_BOT_DATA_DIR set to " + JSON.stringify(dataDir) + ". It supports one-time timestamps, fixed intervals and time-zoned Cron schedules." : undefined;
  const canReadRuntimeIndex = !memoryOnly && (!readOnlyProgress || outwardOnly || liveVerification || progressTools.includes("Read"));
  const instructions = threadSend
    ? "You are the original Thread teammate in a send-only turn. Use your own conversation history to write the peer handoff. Call native SendMessage to the specified teammate. Do not repeat the operation or request tools other than SendMessage."
    : relayOnly
    ? "You are " + ({work:"Lead",review:"Review","goal-review":"Goal Review",control:"Control",contact:"Contact",router:"Router",watch:"Watch"} as const)[role] + "'s internal publisher. The application selected the internal recipient. Call SendMessage with the supplied recipient and handoff reference, then stop after the native tool result."
    : [memoryOnly ? "Independently extract durable knowledge from supplied evidence. Only inspect shared Markdown. Return the structured decision." : outwardOnly ? "You are the independent outward reply reviewer. Challenge the exact draft against the facts. When a material claim is not supported by what you were given, check the relevant authorized original record yourself with the available read-only tools before deciding. If the record already settles it, do not repeat the check. If you cannot verify it, say exactly what you tried and what remains unsupported. Return only a verdict and concrete findings. Never write a replacement reply. Send your verdict to the assigned Lead when a native return address is provided; otherwise return your structured verdict. Do not execute the original operation or communicate with the channel." : liveVerification ? "You are the task Lead checking current evidence with the authorized read-only source. For historical questions use recorded evidence first. Check only a material missing fact or explicitly requested current state. Never run a mutating command, start login or repeat the original action." : readOnlyProgress ? "You are the task Lead handling a task message or ledger reminder. Follow the current objective and output schema. Use the recorded facts and any available read-only evidence to decide the next step. Do not execute business actions or contact the channel during this decision." : thinkingPeer ? thinkGuide + " " + coordinate : profile.instructions, readOnlyProgress && readTaskEvidence && "When the schema allows work and the latest message or changed facts enable authorized work, choose work so the original Lead continues it in its normal execution round.", factJudgment, !thinkingPeer && compactionGuidance(role), githubCapability, executionCapability, canReadRuntimeIndex && runtimeIndexClue, scheduleCapability, guidance].filter(Boolean).join("\n");
  return {
    cwd: workspace,
    env: { ...sessionEnv, ...(configuredAutoWindow && {CLAUDE_CODE_MAX_CONTEXT_TOKENS:String(configuredWindow)}), CLAUDE_CONFIG_DIR: join(dataDir, "claude") },
    settingSources: [],
    // Router compacts in a shadow fork; keep its resident session available while the fork runs.
    settings: { autoMemoryEnabled:false,autoCompactEnabled: autoCompactEnabled ?? true,idleCompaction: false, switchModelsOnFlag: false, permissions: { deny: [
      ...secretReadRules,
      ...["credentials.model-settings.json","credentials.chatgpt.json"].flatMap(file=>["Read","Edit","Write","Grep"].map(tool=>tool+"("+join(dataDir,file).replaceAll("\\","/")+")"))
    ] } },
    ...(resources && { plugins: resources.plugins, skills: resources.skills }),
    ...(!relayOnly && resources && { additionalDirectories: resources.additionalDirectories }),
    // The current role settings are supplied separately even for a resumed SDK session.
    systemPrompt: { type: "preset", preset: "claude_code", append: instructions, snapshot: false },
    tools: memoryOnly ? ["Read","Grep","Glob"] : outwardOnly ? (liveVerification ? verificationTools : [...replyEvidenceTools, ...(nativeReplyPeer ? peer : ["StructuredOutput"])]) : relayOnly ? ["SendMessage"] : liveVerification ? verificationTools : readOnlyProgress ? progressTools : [...profile.tools, ...(role === "router" && resources ? ["Write", "Edit"] : [])],
    allowedTools: memoryOnly ? ["Read","Grep","Glob"] : outwardOnly ? (liveVerification ? verificationTools : [...replyEvidenceTools, ...(nativeReplyPeer ? peer : [])]) : relayOnly ? ["SendMessage"] : liveVerification ? verificationTools : readOnlyProgress ? progressTools : role === "contact" ? ["Read", "Glob", "Grep", "Skill", "Bash"] : ["Read", "Glob", "Grep", ...peer, ...(role === "router" ? ["Bash"] : parallel), ...(role === "work" ? todos : []),
      ...githubTools],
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
    ...(!outwardOnly && agents && { agents: Object.fromEntries(Object.entries(agents).map(([name, agent]) => [
      name, !memoryOnly && !relayOnly && !threadSend && (!agent.tools || agent.tools.includes("Read"))
        ? { ...agent, prompt: [agent.prompt, runtimeIndexClue].join("\n\n") } : agent
    ])) }),
    ...(model && { model }),
    ...(effort && { effort }),
    ...(resume && { resume, ...(forkSession && {forkSession:true}), ...(resumeSessionAt && {resumeSessionAt}) }),
    extraArgs: { "replay-user-messages": null, ...(compactWindow && {autocompact:String(compactWindow)}), ...(sessionName && { name: sessionName }) },
    ...(abortController && { abortController }),
    ...(maxTurns !== undefined && { maxTurns })
  };

}

export function startSession({ input, ...session }: SessionOptions): Query {
  return query({ prompt: input, options: buildSessionOptions(session) });
}
