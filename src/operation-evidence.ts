import { createHash } from "node:crypto";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AuthorizationHandoff, OperationCheckpoint, WorkToolReceipt } from "./ledger/types.ts";

/** Keep bounded transient output for handoff evidence; persist only receipts and matched fingerprints. */
export class OperationEvidence {
  #calls = new Map<string, WorkToolReceipt>();
  #output = new Map<string, {body:string; observedAt:string}>();

  observe(event: SDKMessage): void {
    if ((event.type !== "assistant" && event.type !== "user") || event.parent_tool_use_id) return;
    if (event.type === "user" && "isReplay" in event && event.isReplay) return;
    const blocks = event.message.content;
    if (!Array.isArray(blocks)) return;
    for (const block of blocks) {
      if (event.type === "assistant" && block.type === "tool_use" && !event.error
          && /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/.test(block.name) && /^[A-Za-z0-9_-]{1,100}$/.test(block.id) && !this.#calls.has(block.id)) {
        this.#calls.set(block.id, { id: block.id, tool: block.name, outcome: "no-result" });
        if (this.#calls.size > 32) {
          const first = this.#calls.keys().next().value!;
          this.#calls.delete(first);
          this.#output.delete(first);
        }
      }
      if (event.type === "user" && block.type === "tool_result") {
        const observed = this.#calls.get(block.tool_use_id);
        if (observed) {
          observed.outcome = block.is_error ? "tool-error" : "tool-returned";
          if (!block.is_error) {
            const body = typeof block.content === "string" ? block.content
              : block.content?.flatMap(entry => entry.type === "text" ? [entry.text] : []).join("\n");
            if (body) this.#output.set(block.tool_use_id, {body:body.slice(0, 16_384),observedAt:new Date().toISOString()});
          }
        }
      }
    }
  }

  receiptForQuote(quote: unknown): string | undefined {
    if (typeof quote !== "string" || quote.trim().length < 8 || quote.length > 400 || /[\r\n]/.test(quote)) return;
    const evidence = quote.trim();
    return [...this.#output].reverse().find(([id,value]) => {
      const receipt = this.#calls.get(id);
      return receipt?.outcome === "tool-returned" && !/^(SendMessage|StructuredOutput|Write|Edit)$/i.test(receipt.tool) &&
        value.body.split(/\r?\n/).some(line=>line.trim()===evidence);
    })?.[0];
  }

  snapshot(raw?: unknown): WorkToolReceipt[] {
    const candidate = raw as Partial<OperationCheckpoint> | undefined;
    const challenge = authorizationHandoff(candidate?.authorization);
    const matches = challenge ? [...this.#calls.values()].filter(receipt => {
      const output = this.#output.get(receipt.id)?.body;
      return receipt.outcome === "tool-returned" && output !== undefined &&
        output.match(/https:\/\/[^\s<>"'\x60\uFFFD]+/gu)?.includes(challenge.verificationUrl) &&
        output.includes(challenge.userCode);
    }) : [];
    const source = matches.find(receipt => receipt.id === candidate?.receiptId) ?? (matches.length === 1 ? matches[0] : undefined);
    return [...this.#calls.values()].map(receipt => {
      const output = this.#output.get(receipt.id);
      return { ...receipt, ...(challenge && source?.id === receipt.id && output && {
        userHandoffFingerprint: handoffFingerprint(challenge), deviceChallenge: {
          origin:new URL(challenge.verificationUrl).origin, observedAt:output.observedAt,
          expiresAt:challenge.expiresAt, source:"native-tool-output" as const
        }
      }) };
    });
  }
}

export const operationStageGuide = [
  "For actions that need a person later, separate four facts: what the supported method permits, whether you actually started it, what specific confirmation is needed and from whom, and the verified final outcome. An environment probe, a successful tool return, an expected later step or a Lead self-check is not proof that the requested action ran, was rejected, or finished.",
  "Use official documentation or client behavior to establish prerequisites for the specific stage. When explicitly asked to start, use the supported method if prerequisites for that stage and an authorized path for any human handoff are available. Do not ask the requester to run a command you can run. If the only unavailable part is an approved way to show or complete a challenge, say that separately, say whether you started, and identify the one usable surface needed. Treat initiation evidence and delivery as separate stages: verify the explicitly selected private route, or the configured fallback for a Bot-owned operation, before invoking an authorized, short-lived request; the host handles reviewed delivery after the native client reports what confirmation it requires. A requirement about entering a code is not a recorded CLI error or proof the CLI cannot issue a challenge. Never infer a recipient from the operation initiator or relay credentials, internal device codes or raw output.",
  "Record a short private evidence summary for the applicable stages: what was actually attempted, the provider result if any, what has not been attempted, and exactly what would let the next step happen. Exclude secrets and verification codes. An explicit question about a method is not a request to start it. For an action request, do not mark it verified complete on the basis of a capability probe or a confirmation step still outstanding. Use a follow-up only when the pending step was reached, a named participant can actually act through a usable authorized surface, and there is a deadline or observable wake event. If that handoff cannot be made, do not park the operation. Stop any still-running attempt you own using the native task handle when safe, verify the stop, and report the exact prerequisite for resuming. Do not stop unrelated work or repeat the attempt automatically.",
  "When reviewing outward text, distinguish Host-observed tool receipts from Lead-authored evidence. A tool return is not the provider action outcome; require the relevant source or result for claims of a refusal, execution or completion. If only a probe ran, state what it proves and that the action was not attempted. Report the concrete missing step without shifting the work to the requester or inventing a permission failure. If delivery would finish an action request whose required action has not been done, reject the final delivery with the precise remaining step; changing the wording alone must not close the task."
].join(" ");

function authorizationHandoff(raw: unknown): AuthorizationHandoff | undefined {
  if (!raw || typeof raw !== "object") return;
  const { verificationUrl, userCode, expiresAt, presentation } = raw as Partial<AuthorizationHandoff>;
  if (typeof verificationUrl !== "string" || verificationUrl.length > 2048 || /[\s<>]/u.test(verificationUrl)
    || typeof userCode !== "string" || !userCode.trim() || userCode.length > 64 || /[\r\n<>`]/u.test(userCode)
    || typeof expiresAt !== "string" || !/(Z|[+-]\d{2}:\d{2})$/u.test(expiresAt) || !Number.isFinite(Date.parse(expiresAt))) return;
  try {
    const url = new URL(verificationUrl);
    if (url.protocol !== "https:" || url.username || url.password) return;
    // Retain the provider's full URL string, including query and fragment; never recompose it.
    // An unrecognized mode cannot opt out of matching the originating client.
    const trustedPresentation = presentation === "private-message" ? "private-message" : "originating-client";
    return { verificationUrl, userCode, expiresAt: new Date(expiresAt).toISOString(), presentation:trustedPresentation };
  } catch { return; }
}

export const handoffFingerprint = (challenge: AuthorizationHandoff) =>
  createHash("sha256").update(JSON.stringify(challenge)).digest("hex");

export function operationSummary(checkpoint: OperationCheckpoint | undefined) {
  if (!checkpoint) return null;
  const { authorization, ...facts } = checkpoint;
  return { ...facts, ...(authorization && { providerChallenge: true, expiresAt: authorization.expiresAt }) };
}

export function operationCheckpoint(raw: unknown, receipts: readonly WorkToolReceipt[]): OperationCheckpoint | undefined {
  if (!raw || typeof raw !== "object") return;
  const c = raw as Partial<OperationCheckpoint>;
  if (c.stage !== "not-started" && c.stage !== "started" && c.stage !== "verified") return;
  if (c.nextOwner !== "lead" && c.nextOwner !== "requester" && c.nextOwner !== "provider" && c.nextOwner !== "none") return;
  if ((c.stage === "verified") !== (c.nextOwner === "none")) return;
  if (typeof c.nextStep !== "string" || !c.nextStep.trim() || c.nextStep.length > 360) return;
  const authorization = c.stage === "started" && c.nextOwner === "requester" ? authorizationHandoff(c.authorization) : undefined;
  const candidates = authorization ? receipts.filter(receipt => receipt.outcome === "tool-returned" &&
    receipt.userHandoffFingerprint === handoffFingerprint(authorization)) : [];
  const observed = candidates.find(receipt => receipt.id === c.receiptId) ?? (candidates.length === 1 ? candidates[0] : undefined);
  const receiptId = observed?.id ?? c.receiptId;
  if (c.authorization !== undefined && (!authorization || !observed)) return;
  if (c.stage !== "not-started" && !receipts.some(receipt => receipt.id === receiptId && receipt.outcome === "tool-returned")) return;
  return { stage:c.stage, nextOwner:c.nextOwner, nextStep:c.nextStep.trim(),
    ...(c.stage !== "not-started" && {receiptId}), ...(authorization && {authorization}) };
}


export const operationReportGuide = "When an operation checkpoint is useful, include an operation-checkpoint with stage, nextOwner, nextStep and receiptId. Include receiptId for a started or verified stage, referring to the actual provider-result tool call; a diagnostic result does not prove initiation or verification. Set nextOwner to none only for verified. For an official device challenge, include authorization with the provider URL, user code, expiry and presentation inside a started/requester checkpoint. Choose originating-client when the provider directs the selected recipient to compare the code at the initiating device. Do not infer who should receive the challenge from who initiated the task. The host owns reviewed delivery to the explicit recipient or configured fallback. Never put the challenge fields in prose, notes or raw output. Once confirmation arrives, verify the original attempt without initiating another login.";

// Native review is the current handoff; legacy saved results retain their existing parser.
export const nativeOperationReportGuide = "Include operation with stage, nextOwner, nextStep and receiptId in the private native review draft when useful. For an official device challenge, use ordinary assistance with an explicit recipientName or recipientRef when the assignment names a person, or the configured fallback when it does not, and preserve authorization fields only in the operation checkpoint. The Host sends those fields only through the selected route, not with the Router packet or in prose. Reuse actual execution and delivery results; never forward secrets or raw tool output.";
