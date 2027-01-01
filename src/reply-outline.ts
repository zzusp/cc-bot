// 仅供作者和审核使用。recipient 描述受众，不参与实际投递寻址。
const fields = {
  recipient: "Actual recipient from this conversation or assigned route. Use a role if unnamed.",
  purpose: "Why this person needs this reply.",
  conclusion: "The central answer, request or question, preserving quantities and scope.",
  completed: "Observed outcomes, grouped by item.",
  reason: "Established cause only when useful.",
  nextStep: "Concrete next action, distinguishing a proposal from a commitment.",
  owner: "Always fill when a relevant responsible person is explicitly known, even if also in conclusion.",
  time: "Always fill for an explicit relevant time. Label what happens then, e.g. progress check versus completion."
};
export type ReplyOutline = Partial<Record<keyof typeof fields, string>>;

export const outlineSchema = {
  type: "object", additionalProperties: false, minProperties: 1,
  description: "Optional private outline for organizing complex messages. Omit inapplicable fields.",
  properties: Object.fromEntries(Object.entries(fields).map(([key, description]) =>
    [key, {type:"string", minLength:1, description}]))
};

export const outlineGuide = "Before writing an outward message, identify the information that this situation actually needs: recipient, purpose, conclusion, completed work, reason, next step, owner and time, as applicable. Organize those facts first, then compose a natural reply from them. An outline is optional; omit irrelevant fields rather than filling a template, and do not send a field dump. Use punctuation, paragraph breaks, and supported Markdown emphasis, links, code or lists when they help the reader understand the content. Keep material limits, facts, names and times clear.";
