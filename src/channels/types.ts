import type { FollowUp, ResultDelivery, SourceRef } from "../ledger/types.ts";

export interface Destination {
  channel: string;
  conversationId: string;
}

export interface Attachment {
  id: string;
  kind: "image" | "file" | "audio" | "video";
  name?: string;
  mediaType?: string;
  bytes?: number;
  resourceType?: "mediaId" | "fileId";
}

export interface InboundMessage extends Destination {
  conversationType?: "chat" | "chat-room";
  privateConversation?: true;
  peerId?: string;
  messageId: string;
  senderId: string;
  senderName?: string;
  text: string;
  occurredAt: number;
  revision: string;
  kind: "message" | "recall" | "reaction";
  replyTo?: string;
  replyToConversationId?: string;
  operatorTaskInput?: { taskId: string; sessionId: string };
  origin?: "live" | "history";
  forwardedChat?: true;
  forwardedChatCount?: number;
  mentions?: string[];
  /** Per-message placeholders in the original text. Multiple keys may refer to one person. */
  mentionRefs?: Record<string, { id: string; name?: string }>;
  /** Conflicting keys must stay unresolved even if an older copy is replayed. */
  mentionConflicts?: string[];
  attachments?: Attachment[];
  reaction?: { name: string; operation: string };
  own?: true;
  fromChannelAccount?: true;
  verifiedInbound?: true;
  sharedDws?: true;
}

export interface InboxEntry {
  sequence: number;
  message: InboundMessage;
  receivedAt: number;
  storedAt: number;
  handedOffAt?: number;
  admittedAt?: number;
  disposition?: "refused" | "failed";
}

export type ControlTaskOperation = { action: "close"; reason?: string } | { action: "follow_up"; plan: FollowUp }
  | { action: "work"; instruction: string; resultDelivery?: ResultDelivery["kind"]; updatedTitle?: string } | { action: "delivered" };

export type ControlCheck = "tasks" | "conversation" | "receipts";

export interface ControlLookup {
  leadProgress?: boolean;
  leadVerify?: boolean;
  leadMessage?: boolean;
  leadAssistance?: { channelId?: string; privateOnly?: boolean; recipientRef?: SourceRef | string; recipientName?: string; ownerRef?: SourceRef; replyTo?: string };
  instruction: string;
  checks?: ControlCheck[];
  routerSessionId?: string;
  candidates: { id: string; exact: boolean; quote: boolean }[];
  taskId?: string;
  operation?: ControlTaskOperation;
  outboundQuery?: string;
  runtimeAccess?: boolean;
  channelHistory?: { from: string; to: string };
}

export interface ControlLookupResult {
  replyReviewed?: boolean;
  outcome?: "checked" | "matched" | "not-found" | "not-executed";
  text: string;
  at: string;
  sessionId?: string;
  taskId?: string;
}

export interface MessageCorrection {
  receiptId: string;
  replacement?: string;
  taskId?: string;
}

export interface SendIntent extends Destination {
  id: string;
  text: string;
  replyTo?: string;
  replySourceId?: string;
  mentions?: string[];
  file?: { path: string; kind: "image" | "file"; privateRecipientId?: string };
}

export interface DeliveryReceipt extends Destination {
  id: string;
  /** Written to the local conversation, not delivered to an external provider. */
  localOnly?: true;
  state: "pending" | "sent" | "unknown" | "failed" | "recalled" | "recall-unknown";
  messageId?: string;
  replySourceId?: string;
  sentText?: string;
  /** The send succeeded, but the provider explicitly rejected a later recall. */
  recallFailure?: { code: number; reason: string };
  echoCheckUntil?: number;
  submittedAt?: number;
  returnedAt?: number;
  originalReplyTo?: string;
  providerId?: string;
  reason?: string;
}

export interface ReceiveResource extends Destination {
  messageId: string;
  attachment: Attachment;
}


export interface AttachmentSource extends Destination {
  messageId: string;
  attachmentId: string;
}

export interface ReceivedAttachment {
  source: AttachmentSource;
  attachment: Attachment;
  receivedAt: number;
}

export type AttachmentReceipt = ReceivedAttachment & (
  | { state: "received" }
  | { state: "downloaded"; path: string; bytes: number; at: number }
  | { state: "download-failed"; reason: "unavailable" | "provider"; detail?: string; at: number }
  | { state: "store-failed"; bytes: number; at: number }
);

export interface AssistanceRecipient extends Destination {
  recipientId: string;
}

export interface ChannelAdapter {
  id: string;
  /** A channel with one conversation may surface its legacy history in that same view. */
  singleConversation?: { id: string; name: string };
  fileTarget?(conversationId: string): { privateRecipientId?: string } | undefined;
  /** Keep sends in this channel conversation; never invoke a provider transport. */
  localOnly?: true;
  configuredConversationType?(id: string): "chat" | "chat-room" | undefined;
  /** Events from unbound conversations are retained for discovery, without routing. */
  subscribed?(conversationId: string, occurredAt?: number): boolean;
  /** The adapter may restrict outbound authorization by conversation. */
  allowsOutboundConversation?(conversationId: string): boolean;
  /** Omit for ingress-only channels. External operations are not channel sends. */
  send?(intent: SendIntent): Promise<DeliveryReceipt>;
  status?(receipt: DeliveryReceipt, signal?: AbortSignal): Promise<DeliveryReceipt>;
  recall?(receipt: DeliveryReceipt): Promise<DeliveryReceipt>;
  readMessage?(source: Omit<ReceiveResource, "attachment">): Promise<InboundMessage | undefined>;
  resolveDirectAssistanceRecipient?(name: string, signal?: AbortSignal, observedPeerId?: string): Promise<AssistanceRecipient | undefined>;
  privateRecipient?(recipientId: string, preferredConversationId: string): AssistanceRecipient | undefined;
  history?(conversationId: string, from: number, to: number, signal?: AbortSignal): Promise<InboundMessage[]>;
  verifyOwnMessage?(message: InboundMessage, signal?: AbortSignal): Promise<InboundMessage | undefined>;
  discoverResources?(source: Omit<ReceiveResource, "attachment">): Promise<Attachment[]>;
  receiveResource?(resource: ReceiveResource): Promise<Uint8Array>;
}
