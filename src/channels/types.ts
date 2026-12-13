import type { FollowUp, ResultDelivery } from "../ledger/types.ts";

export interface Destination {
  channel: string;
  conversationId: string;
}

export interface Attachment {
  id: string;
  kind: "image" | "file" | "audio" | "video";
  name?: string;
  resourceType?: "mediaId" | "fileId";
}

export interface InboundMessage extends Destination {
  messageId: string;
  senderId: string;
  senderName?: string;
  text: string;
  occurredAt: number;
  revision: string;
  kind: "message" | "recall" | "reaction";
  replyTo?: string;
  replyToConversationId?: string;
  origin?: "live" | "history";
  mentions?: string[];
  attachments?: Attachment[];
  reaction?: { name: string; operation: string };
  own?: true;
  fromChannelAccount?: true;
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
  | { action: "work"; instruction: string; resultDelivery?: ResultDelivery["kind"] } | { action: "delivered" };

export interface ControlLookup {
  instruction: string;
  routerSessionId?: string;
  candidates: { id: string; exact: boolean; quote: boolean }[];
  taskId?: string;
  operation?: ControlTaskOperation;
  outboundQuery?: string;
}

export interface ControlLookupResult {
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
  file?: { path: string; kind: "image" | "file" };
}

export interface DeliveryReceipt extends Destination {
  id: string;
  state: "pending" | "sent" | "unknown" | "failed" | "recalled" | "recall-unknown";
  messageId?: string;
  replySourceId?: string;
  sentText?: string;
  echoCheckUntil?: number;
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
  | { state: "download-failed"; reason: "unavailable" | "provider"; at: number }
  | { state: "store-failed"; bytes: number; at: number }
);

export interface ChannelAdapter {
  id: string;
  send(intent: SendIntent): Promise<DeliveryReceipt>;
  status?(receipt: DeliveryReceipt, signal?: AbortSignal): Promise<DeliveryReceipt>;
  recall?(receipt: DeliveryReceipt): Promise<DeliveryReceipt>;
  history?(conversationId: string, from: number, to: number): Promise<InboundMessage[]>;
  discoverResources?(source: Omit<ReceiveResource, "attachment">): Promise<Attachment[]>;
  receiveResource?(resource: ReceiveResource): Promise<Uint8Array>;
}
