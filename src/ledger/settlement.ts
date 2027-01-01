import type { FollowUp, LeadSettlement } from "./types.ts";

const text = {type:"string", minLength:1};
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({type:"object", properties, required, additionalProperties:false});
const kinds = ["wait","blocked","complete","close","quiet_close"];
const currentKinds = ["wait","blocked","complete","close"];
export const settlementSchema = {
  ...object({
  decision:object({kind:{type:"string",enum:currentKinds},reason:text,waiting:{type:"boolean",description:"True only when Lead closes after the final unchanged external follow-up."},scope:{type:"string",enum:["task"],description:"Legacy compatibility only. A Lead decision always applies to the task."}},["kind","reason"]),
  update:object({action:{type:"string",enum:["follow_up"]},plan:object({
    kind:{type:"string",enum:["time","person"]},assignee:text,nextStep:text,checkAt:text,
    trigger:{type:"string",enum:["automatic","agreed"]},condition:text,receiptId:text,lastCheck:{type:"boolean",description:"True when this is the one additional check after an unchanged due external follow-up."}
  },["kind","assignee","nextStep","checkAt"])})
  },["decision"]),
  // Keep the model contract aligned with parseSettlement: wait/blocked must
  // carry a follow-up plan; complete/close must not carry one.
  oneOf: [
    { required:["update"], properties:{ decision:{ properties:{ kind:{ enum:["wait","blocked"] } } } } },
    { not:{ required:["update"] }, properties:{ decision:{ properties:{ kind:{ enum:["complete","close"] } } } } }
  ]
};

const collaborationRegister = "Keep a simple collaboration register in the Lead session context: for each session you contact, retain its native session identifier, role or purpose, the exact assignment, and the last known result or unfinished point. This is a working list, not a lifecycle protocol. On resume, continue the same Lead session and use that list to contact the existing session directly. Ask the session what it completed, what remains and whether it was interrupted. If it was interrupted while executing, send the same unfinished assignment to that session and let it continue; if it returned a result, use the result and continue your own work. Never turn an internal session, missing callback, status label or protocol marker into a wait, blocked, close or completion decision. When an outward message is needed, create one Track todo before calling ChannelGateway directly, and keep that todo open until the actual channel result confirms success. This todo is a memory aid, not a new lifecycle protocol.";
export const settlementGuide = "You are the Lead and own the task. Return one StructuredOutput with your current conclusion or next decision. " + collaborationRegister + " Use native SendMessage whenever you need another session: choose it from the collaboration register, send the concrete assignment to the recorded session, receive its result, and continue. When asking Goal Review, use native SendMessage and receive its direct finding in that collaboration context; Goal Review only reports its finding and never decides the lifecycle. Internal collaboration is never a wait condition: Router, Work, Team, Think, Reviewer, Goal Review, Control and every native SendMessage peer are internal sessions. If a peer has not replied or was interrupted, ask that same session directly and continue the assignment; do not create update.follow_up, waiting or blocked for an internal session. Do not wait for a program callback, hidden status, lifecycle label or peer receipt to make the decision for you. Do not treat a peer handoff as task completion or failure. Your own Bot/Lead/Work session is also internal: never put the Bot's own display name, Lead, Work or the current session in follow_up.assignee. Perform any verification that you can do now in this turn; a timer assigned to yourself is not an external dependency. An outward message required by the task is not delivered until the channel reports a successful send and a matching receipt. Send directly in this turn; do not wait for Router or another internal handoff. If ChannelGateway actually reports a pending or unknown delivery, the external provider outcome is a genuine dependency. Keep the original delivery and task active. Decide whether to check again now or record a time follow-up for the external provider receipt with a realistic checkAt; do not resend an uncertain delivery. Before creating a follow-up for a missing channel receipt, verify that an outward send was actually initiated. If no send was initiated, there is no external dependency to wait for: send the recorded final result through ChannelGateway now with final:true, or choose close if the task did not require an outward message. If a send was initiated but its receipt is missing, keep the Track todo open, check the original message and stored channel receipt. If it remains pending, wait for the external provider result using the existing follow-up; if definitively failed, decide how to repair it. Never treat a generated draft, internal handoff or tool-returned call as external delivery. Never use Bash, dws, a provider CLI or a direct adapter call to send the outward task result; those calls bypass the channel gateway and cannot create the task's delivery receipt. Call mcp__channel_gateway__send directly; its result is the actual channel outcome. Router is not part of this send. When a complete decision already exists but the recorded result route has no confirmed receipt, do not emit another complete or close StructuredOutput just saying that the send is unconfirmed; if no send was initiated, send the exact outward result now; otherwise keep the Track todo open, check the existing channel receipt without repeating an uncertain send, and continue or wait for the real external provider result. Do not choose close merely to preserve an unresolved delivery gap; keep the task active and continue delivery reconciliation until the required external delivery is confirmed or the requester explicitly withdraws it. Choose wait or blocked only when you personally decide a real external dependency, user reply, authorized person, scheduled event or explicit future check remains, and include the required plan. A person follow-up receipt must be an external assistance receipt, never a native peer receipt. An already agreed future user reply or restoration event can be a time plan with trigger agreed; there is no need to manufacture an assistance send. Choose complete when the goal is fulfilled, or close when Lead decides to stop or finish without claiming completion. The application records your conclusion; it does not decide for you.";

type Decision = NonNullable<LeadSettlement["decision"]>;
function fields(value:unknown, keys:string[]):value is Record<string,unknown> {
  return !!value && typeof value==="object" && !Array.isArray(value) && Object.keys(value).every(k=>keys.includes(k));
}
const present=(s:unknown):s is string=>typeof s==="string" && !!s.trim();

export function parseSettlement(value:unknown): {decision:Decision; plan?:FollowUp} | undefined {
  if (!fields(value,["decision","update"])) return;
  const {decision,update}=value;
  if (!fields(decision,["kind","reason","waiting","scope"]) || !present(decision.kind) || !kinds.includes(decision.kind) || !present(decision.reason)) return;
  if (decision.scope !== undefined && decision.scope !== "task") return;
  const result={...decision,scope:decision.scope ?? "task"} as Decision;
  if (decision.waiting !== undefined && (typeof decision.waiting !== "boolean" || result.kind!=="close" && result.kind!=="quiet_close")) return;
  if (result.kind==="complete" || result.kind==="close" || result.kind==="quiet_close") return update===undefined ? {decision:result} : undefined;
  if (!fields(update,["action","plan"]) || update.action!=="follow_up") return;
  const plan=update.plan;
  if (!fields(plan,["kind","assignee","nextStep","checkAt","receiptId","trigger","condition","lastCheck"]) ||
      (plan.lastCheck !== undefined && typeof plan.lastCheck!=="boolean") || !present(plan.assignee) || !present(plan.nextStep) || !present(plan.checkAt) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(plan.checkAt) || !Number.isFinite(Date.parse(plan.checkAt))) return;
  if (plan.kind==="person" ? !present(plan.receiptId) :
      plan.kind!=="time" || !present(plan.condition) || (plan.trigger!=="automatic" && plan.trigger!=="agreed")) return;
  return {decision:result,plan:plan as FollowUp};
}
