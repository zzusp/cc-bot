import type { FollowUp, LeadSettlement } from "./types.ts";

const text = {type:"string", minLength:1};
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({type:"object", properties, required, additionalProperties:false});
const kinds = ["wait","blocked","complete","quiet_close"];
export const settlementSchema = {
  ...object({
  decision:object({kind:{type:"string",enum:kinds},reason:text,waiting:{type:"boolean",description:"True only to close without completion after the final unchanged external follow-up."},scope:{type:"string",enum:["task","round"],description:"Whether this ending applies to the original task or only the current execution round."}},["kind","reason"]),
  update:object({action:{type:"string",enum:["follow_up"]},plan:object({
    kind:{type:"string",enum:["time","person"]},assignee:text,nextStep:text,checkAt:text,
    trigger:{type:"string",enum:["automatic","agreed"]},condition:text,receiptId:text,lastCheck:{type:"boolean",description:"True when this is the one additional check after an unchanged due external follow-up."}
  },["kind","assignee","nextStep","checkAt"])})
  },["decision"]),
  // Keep the model contract aligned with parseSettlement: wait/blocked must
  // carry a follow-up plan; complete/quiet_close must not carry one.
  oneOf: [
    { required:["update"], properties:{ decision:{ properties:{ kind:{ enum:["wait","blocked"] } } } } },
    { not:{ required:["update"] }, properties:{ decision:{ properties:{ kind:{ enum:["complete","quiet_close"] } } } } }
  ]
};

export const settlementGuide = "Return one StructuredOutput for the current input: decision {kind, reason}. Before choosing wait or blocked, finish the independently achievable task work. Wait only for a real dependency that prevents further progress; resolve pending receipt checks and internal cooperation independently unless the remaining work actually depends on them. When waiting, include update {action: 'follow_up', plan} in that same result, even while dependencies are running. " +
  "An unreachable Review, Router, Lead peer or other Bot session is an internal Bot fault, not a business or requester wait. Do not manufacture a time follow_up such as 'wait for the Review session to recover'. Send one concrete assistance request through the configured fallback/operations route to restore the internal session, and wait only on that confirmed assistance receipt; if no such route is available, report the infrastructure blocker through the fallback path instead of scheduling a requester-facing check. A genuine missing input or confirmation from the requester may still be awaited when the current task actually depends on it and the request was delivered to the correct private route. " +
  "For internal work or a scheduled check use wait with plan {kind: 'time', trigger, condition, assignee, nextStep, checkAt}. For human help use blocked with plan {kind: 'person', receiptId, assignee, nextStep, checkAt} after independent review and Router delivery. " +
  "Do not use quiet_close while the current goal still depends on an external person, authorization, channel, or external result that has no confirmed result or channel receipt. In that case return blocked with update {action: 'follow_up', plan: {kind: 'person', receiptId, assignee, nextStep, checkAt}} so the existing assistance flow can generate, review, deliver and audit the request. An internal SendMessage or peer receipt is not an external assistance receipt. Use quiet_close only when no unresolved external dependency remains and no other person needs to act in this round. " +
  "For a person plan, receiptId must be copied exactly from a recorded assistance receipt for this task, with its delivery state and recipient. Never use a native SendMessage ID, peer handoff ID, work event ID or any other internal message ID as receiptId. If no recorded assistance receipt exists, do not invent one: return the blocked reason and let the assistance flow create the request. " +
  "Check the receipt, assignee and future timestamp before returning. Keep the internal checkAt separate from externally promised completion and progress-report times. Consider outstanding promises and changed dependencies; if a promise needs revision, explain it to the original requester in the reviewed reply and carry the revised commitment in the outward handoff. Do not replace a public promise with a private check. On correction address the stated gap only. " +
  "Lead proposes successful completion when the original task goal and acceptance criteria are met by the observed result; the application obtains Goal Review and final delivery before recording completion. A completed round or verified subset is not completion of the task. Use complete when your final result is ready and you have handed it to Router with final:true. The application runs Goal Review, sends the final result if approved and records the real delivery receipt before marking the task delivered. Do not wait for an internal reviewer. A sent ordinary reply or an earlier round's receipt is not confirmation of this round's final delivery. When the latest input only finishes a child follow-up, personal confirmation, clarification or other sub-round while the original task remains open, use scope:'round' only with quiet_close to end that round without closing the parent task. A wait or blocked decision must include its follow-up plan and must omit scope or use scope:'task'. Never infer parent completion from a child-round result. " +
  "For an external dependency that will provide progress through a channel, check the due wait once. When no material progress is found, set lastCheck=true on the one additional follow-up plan, retaining the existing confirmed receipt where relevant. If that marked check is due and still unchanged, use quiet_close with waiting=true and a reason explaining the unresolved dependency, not complete. Retain the waiting facts and update TASK.md; independent Review approves this ending without completion. Material progress starts a new wait without lastCheck. Respect explicit ongoing monitoring and real outstanding commitments; do not apply this policy to active internal execution. A new actionable message may resume the original task. " +
  "If the task is already answered, the latest input only shares information without a new request, and no further work or reply is needed, use quiet_close. Do not send again just to close. Omit update for both.";

type Decision = NonNullable<LeadSettlement["decision"]>;
function fields(value:unknown, keys:string[]):value is Record<string,unknown> {
  return !!value && typeof value==="object" && !Array.isArray(value) && Object.keys(value).every(k=>keys.includes(k));
}
const present=(s:unknown):s is string=>typeof s==="string" && !!s.trim();

export function parseSettlement(value:unknown): {decision:Decision; plan?:FollowUp} | undefined {
  if (!fields(value,["decision","update"])) return;
  const {decision,update}=value;
  if (!fields(decision,["kind","reason","waiting","scope"]) || !present(decision.kind) || !kinds.includes(decision.kind) || !present(decision.reason)) return;
  if (decision.scope !== undefined && decision.scope !== "task" && decision.scope !== "round") return;
  if (decision.scope === "round" && decision.kind !== "quiet_close") return;
  const result={...decision,scope:decision.scope ?? "task"} as Decision;
  if (decision.waiting !== undefined && (typeof decision.waiting !== "boolean" || result.kind!=="quiet_close")) return;
  if (result.kind==="complete" || result.kind==="quiet_close") return update===undefined ? {decision:result} : undefined;
  if (!fields(update,["action","plan"]) || update.action!=="follow_up") return;
  const plan=update.plan;
  if (!fields(plan,["kind","assignee","nextStep","checkAt","receiptId","trigger","condition","lastCheck"]) ||
      (plan.lastCheck !== undefined && typeof plan.lastCheck!=="boolean") || !present(plan.assignee) || !present(plan.nextStep) || !present(plan.checkAt) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(plan.checkAt) || !Number.isFinite(Date.parse(plan.checkAt))) return;
  if (plan.kind==="person" ? !present(plan.receiptId) :
      plan.kind!=="time" || !present(plan.condition) || (plan.trigger!=="automatic" && plan.trigger!=="agreed")) return;
  return {decision:result,plan:plan as FollowUp};
}
