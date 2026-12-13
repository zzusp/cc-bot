export type SessionRole = "router" | "control" | "work" | "review";
export type TaskPhase = "queued" | "running" | "completed" | "delivered" | "closed";
export type ModelAvailability = "available" | "unavailable" | "quota";

export interface SourceRef {
  channel: string;
  conversationId: string;
  messageId: string;
}

type FollowUpDetails = { nextStep: string; assignee: string; checkAt: string };
export type FollowUp = FollowUpDetails & (
  | { kind: "time" }
  | { kind: "person"; receiptId: string }
  | { kind: "prerequisite"; taskId: string }
);
export type InterruptionReason = "disconnected" | "model-unavailable" | "model-quota" | "refused" | "unknown-effect" | "assistance-failed" | "delivery-failed";

export type WorkArtifact = { name: string; kind: "image" | "file" };
export type ResultDelivery = { kind: "artifact" | "text"; source: SourceRef; revision: string };

export interface Task {
  id: string;
  title: string;
  phase: TaskPhase;
  source?: SourceRef;
  sources: SourceRef[];
  requirementSources?: SourceRef[];
  resultDelivery?: ResultDelivery;
  sessions: Partial<Record<SessionRole, string>>;
  createdAt: string;
  updatedAt: string;
  expectedAt?: string;
  work?: { eventId: string; sessionId: string; result: string; instruction?: string; artifact?: WorkArtifact; at: string };
  review?: { sessionId: string; accepted: boolean; reason?: string; artifact?: WorkArtifact; at: string };
  delivery?: { eventId: string; receiptId: string; at: string };
  closure?: { eventId: string; reason: string; cancelled: boolean; at: string };
  followUp?: { eventId: string; plan: FollowUp };
  interruption?: {
    eventId: string;
    sessionId?: string;
    reason: InterruptionReason;
    detail?: string;
    at: string;
  };
}

export type TaskEvent = (
  | { kind: "add-source"; source: SourceRef; requirement?: true; resultDelivery?: ResultDelivery }
  | { kind: "link-session"; role: SessionRole; sessionId: string }
  | { kind: "start" }
  | { kind: "estimate"; expectedAt: string }
  | { kind: "work-complete"; sessionId: string; result: string; instruction?: string; artifact?: WorkArtifact }
  | { kind: "review"; sessionId: string; accepted: boolean; reason?: string; artifact?: WorkArtifact; workEventId?: string }
  | { kind: "interrupted"; sessionId?: string; reason: InterruptionReason; detail?: string }
  | { kind: "resume" }
  | { kind: "delivered"; receiptId: string }
  | { kind: "close"; reason: string }
  | { kind: "cancel"; reason: string }
  | { kind: "follow-up"; plan: FollowUp | null }
) & { id?: string; at?: string };

export type LedgerEvent = (TaskEvent | { kind: "created"; title: string; source?: SourceRef })
  & { id: string; taskId: string; at: string };

export interface Receipt {
  id: string;
  taskId: string;
  source: SourceRef;
  outcome: "sent" | "failed" | "unknown";
  purpose?: "reply" | "assistance";
  recipientId?: string;
  assistance?: {
    channel: string;
    conversationId: string;
    nextStep: string;
    checkAt: string;
  };
  assistanceIntentSeq?: number;
  workEventId?: string;
  final?: boolean;
  fileAttached?: boolean;
  messageId?: string;
  at?: string;
}

export const deliveryFulfillsRequest = (task: Task, receipt: Receipt): boolean =>
  !task.resultDelivery || (task.resultDelivery.kind === "artifact") === receipt.fileAttached;

export type RecordedReceipt = Omit<Receipt, "purpose" | "at">
  & { purpose: "reply" | "assistance"; at: string };

export interface ScheduleSpec {
  id: string;
  instruction: string;
  checkAt: string;
  taskId?: string | null;
  enabled?: boolean;
}

export type Schedule = Omit<ScheduleSpec, "enabled" | "taskId">
  & { taskId?: string; enabled: boolean; revision: string; updatedAt: string; acknowledgedAt?: string };

export type DueNotice = { id: string; dueAt: string } & (
  | ({ kind: "follow-up"; taskId: string; plan: FollowUp } & (
    | { trigger: "time" }
    | { trigger: "prerequisite"; prerequisite: Pick<Task, "id" | "phase" | "closure" | "delivery"> }
  ))
  | { kind: "interruption"; taskId: string; reason: InterruptionReason }
  | { kind: "schedule"; scheduleId: string; taskId?: string; instruction: string }
);
