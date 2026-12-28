import type { FollowUp, LeadSettlement } from "./types.ts";

const text = {type:"string", minLength:1};
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({type:"object", properties, required, additionalProperties:false});
const kinds = ["wait","blocked","complete","quiet_close"];
export const workflowSimplificationGuide =
  "Use one loop: goal -> verified facts -> one next action -> result. At every turn choose exactly one: continue work, request one real external input, or deliver/close. Internal Router, Review, Lead, tool and transport failures are Bot faults, not requester waits. If a result is saved, continue from it; if no result is saved, recover the assignment. Keep one owner and one next action. Do not create a duplicate task, repeat completed work, or make one session wait for another session. A verified contact route and account authorization are separate facts: a known private route is enough to deliver an official login challenge; it does not itself grant login authorization, and pending authorization does not make the contact route unavailable.";
export const settlementSchema = object({
  decision:object({kind:{type:"string",enum:kinds},reason:text,waiting:{type:"boolean",description:"True only to close without completion after the final unchanged external follow-up."},scope:{type:"string",enum:["task","round"],description:"Whether this ending applies to the original task or only the current execution round."}},["kind","reason"]),
  update:object({action:{type:"string",enum:["follow_up"]},plan:object({
    kind:{type:"string",enum:["time","person"]},assignee:text,nextStep:text,checkAt:text,
    trigger:{type:"string",enum:["automatic","agreed"]},condition:text,receiptId:text,lastCheck:{type:"boolean",description:"True when this is the one additional check after an unchanged due external follow-up."}
  },["kind","assignee","nextStep","checkAt"])})
},["decision"]);

export const settlementGuide = workflowSimplificationGuide + " Return one StructuredOutput for the current input: decision {kind, reason}. Before choosing wait or blocked, finish the independently achievable task work. Wait only for a real dependency that prevents further progress; resolve pending receipt checks and internal cooperation independently unless the remaining work actually depends on them. When waiting, include update {action: 'follow_up', plan} in that same result, even while dependencies are running. " +
  "An unreachable Review, Router, Lead peer or other Bot session is an internal Bot fault, not a business or requester wait. Do not manufacture a time follow_up such as 'wait for the Review session to recover'. Send one concrete assistance request through the configured fallback/operations route to restore the internal session, and wait only on that confirmed assistance receipt; if no such route is available, report the infrastructure blocker through the fallback path instead of scheduling a requester-facing check. A genuine missing input or confirmation from the requester may still be awaited when the current task actually depends on it and the request was delivered to the correct private route. " +
  "For internal work or a scheduled check use wait with plan {kind: 'time', trigger, condition, assignee, nextStep, checkAt}. For human help use blocked with plan {kind: 'person', receiptId, assignee, nextStep, checkAt} after independent review and Router delivery. " +
  "Check the receipt, assignee and future timestamp before returning. Keep the internal checkAt separate from externally promised completion and progress-report times. Consider outstanding promises and changed dependencies; if a promise needs revision, explain it to the original requester in the reviewed reply and carry the revised commitment in the outward handoff. Do not replace a public promise with a private check. On correction address the stated gap only. " +
  "Lead proposes successful completion only after independent Review confirms the original task goal and all acceptance criteria are met. A completed round or verified subset is not completion of the task. Use complete only when the independently reviewed final delivery for the current round is confirmed and recorded as such. A sent ordinary reply or an earlier round's receipt is not confirmation of this round's final delivery. When the latest input only finishes a child follow-up, personal confirmation, clarification or other sub-round while the original task remains open, use scope:'round' only with quiet_close to end that round without closing the parent task. A wait or blocked decision must include its follow-up plan and must omit scope or use scope:'task'. Never infer parent completion from a child-round result. " +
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
