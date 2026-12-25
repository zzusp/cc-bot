import type { FollowUp, LeadSettlement } from "./types.ts";

const text = {type:"string", minLength:1};
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({type:"object", properties, required, additionalProperties:false});
const kinds = ["wait","blocked","complete","quiet_close"];
export const settlementSchema = object({
  decision:object({kind:{type:"string",enum:kinds},reason:text}),
  update:object({action:{type:"string",enum:["follow_up"]},plan:object({
    kind:{type:"string",enum:["time","person"]},assignee:text,nextStep:text,checkAt:text,
    trigger:{type:"string",enum:["automatic","agreed"]},condition:text,receiptId:text
  },["kind","assignee","nextStep","checkAt"])})
},["decision"]);

export const settlementGuide = "Return one StructuredOutput for the current input: decision {kind, reason}. Before choosing wait or blocked, finish the independently achievable task work. Wait only for a real dependency that prevents further progress; resolve pending receipt checks and internal cooperation independently unless the remaining work actually depends on them. When waiting, include update {action: 'follow_up', plan} in that same result, even while dependencies are running. " +
  "For internal work or a scheduled check use wait with plan {kind: 'time', trigger, condition, assignee, nextStep, checkAt}. For human help use blocked with plan {kind: 'person', receiptId, assignee, nextStep, checkAt} after independent review and Router delivery. " +
  "Check the receipt, assignee and future timestamp before returning. Keep the internal checkAt separate from externally promised completion and progress-report times. Consider outstanding promises and changed dependencies; if a promise needs revision, explain it to the original requester in the reviewed reply and carry the revised commitment in the outward handoff. Do not replace a public promise with a private check. On correction address the stated gap only. " +
  "Lead proposes ending only after independent Review confirms the original task goal and all acceptance criteria are met. A completed round or verified subset is not completion of the task. Use complete only when the independently reviewed final delivery for the current round is confirmed and recorded as such. A sent ordinary reply or an earlier round's receipt is not confirmation of this round's final delivery. " +
  "If the task is already answered, the latest input only shares information without a new request, and no further work or reply is needed, use quiet_close. Do not send again just to close. Omit update for both.";

type Decision = NonNullable<LeadSettlement["decision"]>;
function fields(value:unknown, keys:string[]):value is Record<string,unknown> {
  return !!value && typeof value==="object" && !Array.isArray(value) && Object.keys(value).every(k=>keys.includes(k));
}
const present=(s:unknown):s is string=>typeof s==="string" && !!s.trim();

export function parseSettlement(value:unknown): {decision:Decision; plan?:FollowUp} | undefined {
  if (!fields(value,["decision","update"])) return;
  const {decision,update}=value;
  if (!fields(decision,["kind","reason"]) || !present(decision.kind) || !kinds.includes(decision.kind) || !present(decision.reason)) return;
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
