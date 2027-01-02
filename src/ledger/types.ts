export type SessionRole = "router" | "control" | "lead" | "work" | "review" | "goal-review" | "think" | "watch" | "contact";
export type TaskPhase = "queued" | "running" | "delivered" | "closed";
export type ModelAvailability = "available" | "unavailable" | "quota";

export interface SourceRef {
  channel: string;
  conversationId: string;
  messageId: string;
}
/** A delivery may be a standalone message, without an inbound quote. */
export type ReceiptSource = Omit<SourceRef, "messageId"> & { messageId?: string };
/** One outward delivery decision shared by Router, Lead, Review and delivery. */
export type DeliveryTarget = {
  channel: string;
  conversationId: string;
  conversationKind: "private" | "group" | "fixer";
  recipientId?: string;
  recipientName?: string;
  replyTo?: { messageId: string };
  mentions?: string[];
};

type FollowUpDetails = { nextStep: string; assignee: string; checkAt: string; lastCheck?: boolean };
export type FollowUp = FollowUpDetails & (
  | { kind: "time"; condition?: string; trigger?:"automatic"|"agreed" }
  | { kind: "person"; receiptId: string }
);
// 账本仍能读取升级前登记的前置任务，模型只生成上面的两类计划。
export type RecordedFollowUp = FollowUp | (FollowUpDetails & {kind:"prerequisite"; taskId:string});
export type InterruptionReason = "handoff-not-sent" | "disconnected" | "model-unavailable" | "model-quota" | "refused" | "unknown-effect" | "assistance-failed" | "assistance-unconfirmed" | "delivery-failed" | "review-decision-missing" | "unreviewed-result" | "review-requirements-changed" | "reply-review-rejected" | "goal-review-rejected";

export type UnsentLeadAssignment = { source: SourceRef; revision: string; instruction: string };
export type WorkProgressRequest = { source: SourceRef; sequence: number; deliveryTarget?: DeliveryTarget };
export type OperationStage = "not-started" | "started" | "verified";
export type AuthorizationHandoff = {
  verificationUrl: string; userCode: string; expiresAt: string;
  presentation?: "private-message" | "originating-client";
};
export type OperationCheckpoint = { stage: OperationStage; nextOwner: "lead" | "requester" | "provider" | "none"; nextStep: string; receiptId?: string; authorization?: AuthorizationHandoff };
export type OperationGoal = Exclude<OperationStage, "not-started">;
export type WorkArtifact = { name: string; kind: "image" | "file" };
export type ResultDelivery = { kind: "artifact" | "text"; source: SourceRef; revision: string };

export type ReviewDecision = Pick<import("../application.ts").Decision, "action" | "outline" | "text" | "artifact" | "instruction" | "followUp" | "assistance" | "blockedReport" | "blockedSummary" | "blockedOwnerRef" | "deliveryTarget">;

export interface LeadSettlement {
  roundId: string;
  requirement?: string;
  inputSeq: number;
  sessionId?: string;
  resultId?: string;
  decision?: {kind:"wait"|"blocked"|"complete"|"close"|"quiet_close"; reason:string; waiting?: boolean; scope?:"task"|"round"};
  checkedFollowUp?: RecordedFollowUp;
  rejection?: string;
  pending?: Extract<FollowUp,{kind:"person"}>;
  proposal?: {resultId: string; output: unknown};
  waitEventId?: string;
  attempts: number;
  claimed?: string;
  state: "open"|"passed"|"exhausted"|"cancelled";
}

export interface Task {
  settlement?: LeadSettlement;
  id: string;
  title: string;
  scheduleId?: string;
  phase: TaskPhase;
  source?: SourceRef;
  sources: SourceRef[];
  requirementSources?: SourceRef[];
  requirementEventId?: string;
  resultDelivery?: ResultDelivery;
  responsiblePerson?: { name: string; source: SourceRef };
  responsibilityOwners?: { scope: string; name: string; source: SourceRef }[];
  operationGoal?: OperationGoal;
  sessions: Partial<Record<SessionRole, string>>;
  createdAt: string;
  updatedAt: string;
  expectedAt?: string;
  checkInAt?: string;
  candidateEventId?: string;
  work?: { eventId: string; sessionId: string; result: string; instruction?: string; artifact?: WorkArtifact; correction?: { receiptId: string; replacement?: string }; leadVerification?: string; reviewEvidence?: string; reviewOwner?: "lead"; memoryEvidence?: WorkMemoryEvidence; toolReceipts?: WorkToolReceipt[]; operation?: OperationCheckpoint; permissionDenials?: WorkPermissionDenial[]; progressRequest?: WorkProgressRequest; resultRequest?: WorkProgressRequest; responseRequest?: WorkProgressRequest; deliveryTarget?: DeliveryTarget; operationInputSequence?: number; verificationReceiptId?: string; replySelection?: string; transcriptEntryId?: string; at: string };
  review?: { eventId?: string; workEventId?: string; requirementEventId?: string; requirements?: string; sessionId: string; role?: "review" | "goal-review"; accepted: boolean; reason?: string; artifact?: WorkArtifact; finalApproved?: boolean; authorizationHandoffApproved?: boolean; requesterReply?: string; verifiedBy?: "lead"; at: string };
  /** Completion-only Goal Review when a separate specialist result is already recorded. */
  goalReview?: { eventId: string; workEventId: string; requirementEventId?: string; requirements?: string; sessionId: string; accepted: boolean; reason?: string; finalApproved?: boolean; at: string };
  reviewDisposition?: { workEventId: string; reviewId: string; requirements: string; decision: ReviewDecision; nativeReviewedText?: string };
  delivery?: { eventId: string; receiptId: string; at: string };
  closure?: { eventId: string; reason: string; cancelled: boolean; at: string; reportReceiptId?: string; waiting?: RecordedFollowUp };
  followUp?: { eventId: string; plan: RecordedFollowUp };
  interruption?: {
    eventId: string;
    sessionId?: string;
    reason: InterruptionReason;
    detail?: string;
    unsentAssignment?: UnsentLeadAssignment;
    at: string;
  };
}

export type WorkToolReceipt = {id:string; tool:string; outcome:"no-result" | "tool-error" | "tool-returned"; userHandoffFingerprint?: string; deviceChallenge?: { origin:string; observedAt:string; expiresAt:string; source:"official-client-output" | "native-tool-output" }};
export type WorkMemoryEvidence = { principles: string[]; reads: string[]; fingerprints?:Record<string,string> };
export type WorkPermissionDenial = { tool: string; count: number };

export type ReplyCommitments = { expectedAt?: string | null; checkInAt?: string | null };

export type TaskEvent = (
  | { kind: "settlement"; value: LeadSettlement }
  | { kind: "add-source"; source: SourceRef; requirement?: true; resultDelivery?: ResultDelivery; responsiblePerson?: Task["responsiblePerson"]; responsibilityOwners?: Task["responsibilityOwners"]; updatedTitle?: string }
  | { kind: "operation-goal"; goal: OperationGoal }
  | { kind: "link-session"; role: SessionRole; sessionId: string }
  | { kind: "start"; roundId?: string; checkedFollowUp?: RecordedFollowUp; scheduleId?: string }
  | { kind: "estimate"; expectedAt: string; progressOnly?: true }
  | { kind: "commitments"; commitments: ReplyCommitments }
  | { kind: "restore-review-candidate"; workEventId:string; result:string; reviewEvidence?:string; receiptEntry?:string }
  | { kind: "work-complete"; sessionId: string; result: string; instruction?: string; artifact?: WorkArtifact; correction?: { receiptId: string; replacement?: string }; leadVerification?: string; reviewEvidence?: string; reviewOwner?: "lead"; memoryEvidence?: WorkMemoryEvidence; toolReceipts?: WorkToolReceipt[]; operation?: OperationCheckpoint; permissionDenials?: WorkPermissionDenial[]; progressRequest?: WorkProgressRequest; resultRequest?: WorkProgressRequest; responseRequest?: WorkProgressRequest; deliveryTarget?: DeliveryTarget; operationInputSequence?: number; verificationReceiptId?: string; replySelection?: string; transcriptEntryId?: string }
  | { kind: "review"; sessionId: string; role?: "review" | "goal-review"; completionOnly?: true; accepted: boolean; reason?: string; artifact?: WorkArtifact; workEventId?: string; requirementEventId?: string; requirements?: string; finalApproved?: boolean; authorizationHandoffApproved?: boolean; requesterReply?: string; verification?: OperationCheckpoint }
  | { kind: "lead-verified"; sessionId: string; workEventId: string; requirements?: string }
  | ({ kind: "review-disposition" } & NonNullable<Task["reviewDisposition"]>)
  | { kind: "interrupted"; sessionId?: string; reason: InterruptionReason; detail?: string; unsentAssignment?: UnsentLeadAssignment }
  | { kind: "resume" }
  | { kind: "delivered"; receiptId: string }
  | { kind: "close"; reason: string; reportReceiptId?: string; waiting?: RecordedFollowUp }
  | { kind: "round-close"; reason: string; roundId: string }
  | { kind: "cancel"; reason: string }
  | { kind: "follow-up"; plan: RecordedFollowUp | null }
) & { id?: string; at?: string };

export type LedgerEvent = (TaskEvent | { kind: "created"; title: string; source?: SourceRef })
  & { id: string; taskId: string; at: string };

export interface Receipt {
  id: string;
  /** Actual SDK tool invocation for native outbound delivery. */
  toolCallId?: string;
  taskId: string;
  source: ReceiptSource;
  outcome: "sent" | "failed" | "unknown";
  purpose?: "reply" | "assistance";
  recipientId?: string;
  assistance?: {
    channel: string;
    conversationId: string;
    conversationWide?: boolean;
    nextStep: string;
    checkAt: string;
    requestedAt?: string;
    recipientName?: string;
    requestText?: string;
    expectedReply?: string;
    blockingReason?: string;
    ownerRef?: SourceRef;
  };
  assistanceIntentSeq?: number;
  workEventId?: string;
  promisedAt?: string;
  commitments?: ReplyCommitments;
  final?: boolean;
  fileAttached?: boolean;
  messageId?: string;
  at?: string;
}

export const deliveryFulfillsRequest = (task: Task, receipt: Receipt): boolean =>
  (!task.work?.resultRequest || (task.work.resultRequest.source.channel === receipt.source.channel &&
    task.work.resultRequest.source.conversationId === receipt.source.conversationId &&
    (task.work.resultRequest.source.messageId === receipt.source.messageId ||
      // Older direct sends could re-read the newly emitted own message as their anchor.
      receipt.final === true && receipt.workEventId === task.work.eventId && task.work.resultRequest.source.messageId === receipt.messageId))) &&
  (!task.review || task.review.requirementEventId === task.requirementEventId) &&
  (!task.resultDelivery || (task.resultDelivery.kind === "artifact") === receipt.fileAttached);

/** The goal verdict belongs to an exact Work result and effective requirement. */
export const goalReviewFor = (task: Task, workEventId = task.work?.eventId) => {
  const review = task.review?.role === "goal-review" ? task.review : task.goalReview;
  return workEventId !== undefined && review?.workEventId === workEventId &&
    review.requirementEventId === task.requirementEventId ? review : undefined;
};
export const goalReviewed = (task: Task, workEventId = task.work?.eventId): boolean => {
  const review = goalReviewFor(task, workEventId);
  return review?.accepted === true && review.finalApproved === true;
};

export type RecordedReceipt = Omit<Receipt, "purpose" | "at">
  & { purpose: "reply" | "assistance"; at: string };

export type ScheduleRecurrence =
  | { kind: "interval"; minutes: number }
  | { kind: "cron"; expression: string; timezone: string };

export interface ScheduleSpec {
  id: string;
  instruction: string;
  checkAt: string;
  taskId?: string | null;
  enabled?: boolean;
  recurrence?: ScheduleRecurrence | null;
}

export type Schedule = Omit<ScheduleSpec, "enabled" | "taskId" | "recurrence">
  & { taskId?: string; recurrence?: ScheduleRecurrence; enabled: boolean; revision: string; updatedAt: string; acknowledgedAt?: string; lastTriggeredAt?: string };

export type ScheduleOccurrenceStatus = "triggered" | "running" | "completed" | "failed" | "skipped";
export interface ScheduleOccurrence {
  id: string;
  scheduleId: string;
  dueAt: string;
  triggeredAt: string;
  taskId?: string;
  taskTitle?: string;
  status: ScheduleOccurrenceStatus;
  detail?: string;
}

export type DueNotice = { id: string; dueAt: string } & (
  | ({ kind: "follow-up"; taskId: string; plan: RecordedFollowUp } & (
    | { trigger: "time" }
    | { trigger: "prerequisite"; prerequisite: Pick<Task, "id" | "phase" | "closure" | "delivery"> }
  ))
  | { kind: "interruption"; taskId: string; reason: InterruptionReason }
  | { kind: "schedule"; scheduleId: string; taskId?: string; instruction: string }
);
