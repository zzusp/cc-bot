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

export const outlineGuide = "Before writing an outward message, first generate the necessary content fields for this specific situation: recipient, purpose, conclusion, completed work, reason, next step, owner and time, only where relevant; these are a content filter, not a fixed reply template. In this first step remove background that the reader already knows, irrelevant process detail, self-justification, blame shifting, defensive wording, generic reassurances and repeated facts. Retain material uncertainty or constraints that affect the reader’s decision, and own actual mistakes plainly. For simple chat, the only necessary content may be the answer itself. Treat recipient and purpose as private context, not sentences to include. Rank the selected information by what the recipient is asking now. Only express the most important answer and essential qualification; leave optional details for a follow-up question. Do not squeeze all the selected fields into one sentence merely because they exist. Use the shortest natural, accurate wording and omit the subject when already clear. Stop once the recipient has what they need. An outline is optional as a tool field; the writing method still applies. Omit irrelevant fields and do not send a field dump. Use punctuation, paragraph breaks, and supported Markdown emphasis, links, code or lists when they help the reader understand the content. Keep material limits, facts, names and times clear.";
