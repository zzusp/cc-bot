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
  description: "Private outline. Generate before the corresponding outward text. Omit inapplicable fields.",
  properties: Object.fromEntries(Object.entries(fields).map(([key, description]) =>
    [key, {type:"string", minLength:1, description}]))
};

export const outlineGuide = [
  "For each new outward message first emit a private JSON object called outline BEFORE text (or candidate in a review request), including inside assistance. Put outline before blockedSummary, progressText or beforeCloseText too. For a batch do this separately inside each decision.",
  "Consider only these keys, in order: recipient, purpose, conclusion, completed, reason, nextStep, owner, time. Use short string values. Derive recipient from the actual route; owner means who will act, never assume it is the recipient. Include the core answer or question. For each relevant fact fill its specific key, even for a short reply. Put every named responsible party in owner and every explicit time with its meaning in time, even when also in conclusion. Example: Mei sends an update on Friday → owner=Mei, time=Friday progress update. For multiple items label each value by item.",
  "Omit absent details entirely. Skip empty values, placeholders such as 待定 or 待确认, and guesses. Keep material limits in the conclusion. Use separate private evidence for checks.",
  "Then compose natural text from that outline in the requested format. Keep necessary distinctions and exact terms. Leave private labels and reasoning out. On revision rebuild the outline first. When relaying previously approved text, copy it unchanged."
].join(" ");

function validOutline(value: unknown): value is ReplyOutline {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entries = Object.entries(value);
  return entries.some(([key]) => key !== "recipient" && key !== "purpose") &&
    entries.every(([key, item]) => Object.hasOwn(fields, key) &&
    typeof item === "string" && item.trim() && !/^(?:待定|未定|待确认|暂无|未知|不适用|TBD|N\/A|unknown)$/iu.test(item.trim()));
}

// 在 SDK 工具调用边界核对本次生成的顺序，转发已审核原文时不重新起草。
export function outlinedBeforeText(value: unknown, field = "text"): boolean {
  if (!value || typeof value !== "object" || !("outline" in value) || !validOutline(value.outline)) return false;
  const keys = Object.keys(value);
  return keys.indexOf("outline") < keys.indexOf(field);
}

export function missingOutline(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  if ("decisions" in value && Array.isArray(value.decisions) &&
      value.decisions.some(item => missingOutline(item?.decision))) return true;
  if ("assistance" in value && missingOutline(value.assistance)) return true;
  return ["text","blockedSummary","beforeCloseText","progressText"].some(key => {
    const content = (value as Record<string,unknown>)[key];
    return (typeof content === "string" ? !!content.trim() : !!content) && !outlinedBeforeText(value,key);
  });
}

export const outlineCorrection = "First emit outline with the supported facts (recipient, purpose, conclusion, completed, reason, nextStep, owner, time). Include the answer itself, not only recipient or purpose. Use nonempty strings, omit unknowns and placeholders. Then write the corresponding outward text. Correct the draft only; never repeat the operation.";
