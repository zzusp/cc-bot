import type { FollowUp, LeadSettlement } from "./types.ts";

const text = {type:"string", minLength:1};
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({type:"object", properties, required, additionalProperties:false});
const kinds = ["wait","blocked","complete","quiet_close"];
export const settlementSchema = object({
  decision:object({kind:{type:"string",enum:kinds},reason:text,completionScope:{type:"string",enum:["task","round","partial"]}},["kind","reason"]),
  update:object({action:{type:"string",enum:["follow_up"]},plan:object({
    kind:{type:"string",enum:["time","person"]},assignee:text,nextStep:text,checkAt:text,
    trigger:{type:"string",enum:["automatic","agreed"]},condition:text,receiptId:text
  },["kind","assignee","nextStep","checkAt"])})
},["decision"]);

export const settlementGuide = "Return one StructuredOutput for the current input: decision {kind, reason}. When waiting, include update {action: 'follow_up', plan} in that same result, even while dependencies are running. " +
  "For internal work or a scheduled check use wait with plan {kind: 'time', trigger, condition, assignee, nextStep, checkAt}. For human help use blocked with plan {kind: 'person', receiptId, assignee, nextStep, checkAt} after independent review and Router delivery. " +
  "Check the receipt, assignee and future timestamp before returning. Keep the internal checkAt separate from externally promised completion and progress-report times. Consider outstanding promises and changed dependencies; if a promise needs revision, explain it to the original requester in the reviewed reply and carry the revised commitment in the outward handoff. Do not replace a public promise with a private check. On correction address the stated gap only. " +
  "For every complete or quiet_close decision, include completionScope: 'task' only if the original task goal and all acceptance criteria are fulfilled; use 'round' for a finished current round or 'partial' for a verified subset. Round or partial is not permission to close the original task. " +
  "Use complete with completionScope 'task' only when independent Review has approved full completion and the final delivery for the current round is confirmed and recorded as such. A sent ordinary reply or an earlier round's receipt is not confirmation of this round's final delivery. " +
  "If the task is already answered, the latest input only shares information without a new request, and no further work or reply is needed, use quiet_close with completionScope 'task' only after independent Review has approved full completion. Do not send again just to close. Omit update for both.";

type Decision = NonNullable<LeadSettlement["decision"]>;
function fields(value:unknown, keys:string[]):value is Record<string,unknown> {
  return !!value && typeof value==="object" && !Array.isArray(value) && Object.keys(value).every(k=>keys.includes(k));
}
const present=(s:unknown):s is string=>typeof s==="string" && !!s.trim();

export function parseSettlement(value:unknown): {decision:Decision; plan?:FollowUp} | undefined {
  if (!fields(value,["decision","update"])) return;
  const {decision,update}=value;
  if (!fields(decision,["kind","reason","completionScope"]) || !present(decision.kind) || !kinds.includes(decision.kind) || !present(decision.reason) ||
      decision.completionScope !== undefined && !["task","round","partial"].includes(decision.completionScope as string)) return;
  const result=decision as Decision;
  if (result.kind==="complete" || result.kind==="quiet_close") return update===undefined ? {decision:result} : undefined;
  if (!fields(update,["action","plan"]) || update.action!=="follow_up") return;
  const plan=update.plan;
  if (!fields(plan,["kind","assignee","nextStep","checkAt","receiptId","trigger","condition"]) ||
      !present(plan.assignee) || !present(plan.nextStep) || !present(plan.checkAt) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(plan.checkAt) || !Number.isFinite(Date.parse(plan.checkAt))) return;
  if (plan.kind==="person" ? !present(plan.receiptId) :
      plan.kind!=="time" || !present(plan.condition) || (plan.trigger!=="automatic" && plan.trigger!=="agreed")) return;
  return {decision:result,plan:plan as FollowUp};
}
