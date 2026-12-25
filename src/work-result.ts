import type { SourceRef, WorkArtifact } from "./ledger/types.ts";

export function workCompletion(text: string, allowLeadVerification = true): { result: string; artifact?: WorkArtifact; leadVerification?: string; reviewEvidence?: string; rawOperation?: unknown; roundMemory?: unknown; leadDisposition?: unknown; replySelection?: string; recipientRef?: SourceRef; replyTo?: string } {
  let result = text, artifact: WorkArtifact | undefined, leadVerification: string | undefined, reviewEvidence: string | undefined, rawOperation: unknown, roundMemory: unknown, leadDisposition: unknown;
  let replySelection: string | undefined, recipientRef: SourceRef | undefined, replyTo: string | undefined;
  const marker = /(?:^|\r?\n)(?:<(review-evidence)>((?:(?!<\/?review-evidence>)[\s\S])*)<\/review-evidence>|<(work-artifact|lead-verified|operation-checkpoint|reply-route|recipient-ref|reply-to|round-memory|lead-disposition)>([^\r\n]*)<\/\3>)\s*$/u;
  for (let found = marker.exec(result); found; found = marker.exec(result)) {
    result = result.slice(0, found.index).trimEnd();
    if (found[1] === "review-evidence") {
      reviewEvidence ??= found[2]!.trim() || undefined;
      continue;
    }
    if (found[3] === "reply-route") {
      const route = found[4]!.trim();
      if (route) replySelection ??= route;
      continue;
    }
    if (found[3] === "reply-to") {
      replyTo ??= found[4]!.trim() || undefined;
      continue;
    }
    if (found[3] === "recipient-ref") {
      try {
        const value = JSON.parse(found[4]!) as Partial<SourceRef> | null;
        if (value && typeof value.channel === "string" && typeof value.conversationId === "string" && typeof value.messageId === "string" && value.channel && value.conversationId && value.messageId)
          recipientRef ??= { channel: value.channel, conversationId: value.conversationId, messageId: value.messageId };
      } catch {}
      continue;
    }
    if (found[3] === "lead-verified") {
      if (allowLeadVerification) leadVerification ??= found[4]!.trim() || undefined;
      continue;
    }
    try {
      const value = JSON.parse(found[4]!) as Partial<WorkArtifact> | null;
      if (found[3] === "operation-checkpoint") { rawOperation ??= value; continue; }
      if (found[3] === "round-memory") { roundMemory ??= value; continue; }
      if (found[3] === "lead-disposition") { leadDisposition ??= value; continue; }
      if (typeof value?.name === "string" && value.name && (value.kind === "image" || value.kind === "file"))
        artifact ??= { name: value.name, kind: value.kind };
    } catch {}
  }
  return { result, ...(artifact && { artifact }), ...(leadVerification && result.trim() && { leadVerification }), ...(reviewEvidence && { reviewEvidence }), ...(rawOperation !== undefined && { rawOperation }), ...(roundMemory !== undefined && { roundMemory }), ...(leadDisposition !== undefined && { leadDisposition }), ...(replySelection && { replySelection }), ...(recipientRef && { recipientRef }), ...(replyTo && { replyTo }) };
}
