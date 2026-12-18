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

export const settlementGuide = "Return the current decision via StructuredOutput. wait requires update.action follow_up and a time plan (trigger, condition, assignee, nextStep, checkAt with timezone). No outward report for internal waits. For an independently reviewed assistance sent through Router use blocked with a person plan and its exact receiptId. For a partial answer, reuse the preceding confirmed receiptId only for the unanswered part of that same request to the same recipient. complete requires confirmed reviewed delivery. quiet_close closes without sending. Never repeat a confirmed action.";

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
  const person=result.kind==="blocked";
  if (!fields(plan,["kind","assignee","nextStep","checkAt",...person?["receiptId"]:["trigger","condition"]]) ||
      !present(plan.assignee) || !present(plan.nextStep) || !present(plan.checkAt) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(plan.checkAt) || !Number.isFinite(Date.parse(plan.checkAt))) return;
  if (person ? plan.kind!=="person" || !present(plan.receiptId) :
      plan.kind!=="time" || !present(plan.condition) || (plan.trigger!=="automatic" && plan.trigger!=="agreed")) return;
  return {decision:result,plan:plan as FollowUp};
}
