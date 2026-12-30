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

export const settlementGuide = "You are the Lead and own the task. Return one StructuredOutput with your current conclusion or next decision. Use native SendMessage whenever you need another session: choose it from the collaboration list, send the concrete assignment, receive its result, and continue. When asking Goal Review, include the current Work event ID and require the exact goal-review-verdict:<workEventId> reply protocol; Goal Review only reports its finding and never decides the lifecycle. Internal collaboration is never a wait condition: Router, Work, Team, Think, Reviewer, Goal Review, Control and every native SendMessage peer are internal sessions. Do not create update.follow_up, waiting or blocked merely because an internal session has not replied, registered a result, or acknowledged a handoff; never assign an internal session or yourself as the follow-up owner. A native SendMessage is an internal handoff, not external delivery. Do not wait for a program callback, hidden status or a peer handoff to make the decision for you. Do not treat a peer handoff as task completion or failure. Choose wait or blocked only when you personally decide a real external dependency, user reply, authorized person, scheduled event or explicit future check remains, and include the required plan. A person follow-up receipt must be an external assistance receipt, never a native peer receipt. Choose complete when the goal is fulfilled, or close when Lead decides to stop or finish without claiming completion. The application records your conclusion; it does not decide for you.";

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
