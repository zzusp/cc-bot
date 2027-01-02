import { FeishuChannel } from "./feishu.ts";
import { resolve } from "node:path";
import { attachmentKey, hasMaterial, writeMaterial } from "./material.ts";
import { echoReceiptWindowMs, type ChannelStore } from "./store.ts";
import { localReplyTo } from "./values.ts";
import type {
  AssistanceRecipient, AttachmentReceipt, AttachmentSource, ChannelAdapter, DeliveryReceipt, Destination,
  InboxEntry, InboundMessage, ReceivedAttachment, ReceiveResource, SendIntent
} from "./types.ts";

export class ChannelGateway {
  readonly store: ChannelStore;
  readonly #feishu?: FeishuChannel;
  readonly #adapters: Map<string, ChannelAdapter>;
  readonly #onInboxAdded?: () => void;
  readonly #signal?: AbortSignal;
  readonly #echoChannels: string[];
  readonly #echoChecks = new Set<number>();
  readonly #resolvedDirectRecipients = new Map<string, AssistanceRecipient>();
  readonly #downloads = new Map<string, Promise<AttachmentReceipt | undefined>>();

  constructor({ store, adapters, onInboxAdded, signal }: {
    store: ChannelStore; adapters: readonly ChannelAdapter[]; onInboxAdded?: () => void; signal?: AbortSignal;
  }) {
    this.store = store;
    this.#adapters = new Map(adapters.map(a => [a.id, a]));
    this.#feishu = adapters.find((a): a is FeishuChannel => a instanceof FeishuChannel && a.id === "feishu");
    if (this.#feishu) {
      store.feishu = this.#feishu;
      for (const {chatId,peerId} of store.feishuPeers()) this.#feishu.observePeer(chatId,peerId);
    }
    this.#onInboxAdded = onInboxAdded;
    this.#signal = signal;
    this.#echoChannels = adapters.filter(adapter => adapter.verifyOwnMessage).map(adapter => adapter.id);
  }

  isFeishu(channel: string) {
    return channel === "feishu" || !!this.#feishu?.binding(channel);
  }

  // Resolve web-created channels live, without opening additional SDK connections.
  #find(channel: string, conversationId?: string): ChannelAdapter | undefined {
    const adapter = this.#adapters.get(channel) ?? (this.#feishu?.binding(channel) ? this.#feishu : undefined);
    if (adapter instanceof FeishuChannel && conversationId && !adapter.matches(channel,conversationId)) return;
    return adapter;
  }

  destination(channel: string, conversationId: string) {
    const a = this.#find(channel,conversationId);
    return a instanceof FeishuChannel ? a.address(conversationId) : {channel,conversationId};
  }

  hasAdapter(id: string): boolean { return !!this.#find(id); }

  fileTarget({channel, conversationId}: InboundMessage) {
    const adapter = this.#find(channel,conversationId);
    return adapter?.fileTarget ? adapter.fileTarget(conversationId) : adapter && {};
  }

  isLocalOnly(id: string): boolean { return this.#find(id)?.localOnly === true; }

  isReceiveOnly(id: string): boolean { const adapter=this.#find(id); return !!adapter && !adapter.send && !adapter.localOnly; }

  usesPlatformReplies(id: string): boolean { return this.isReceiveOnly(id) || this.isLocalOnly(id); }

  outboundChannelIds(): string[] {
    const ids = [...this.#adapters.values()].filter(adapter => adapter.send && !adapter.localOnly).map(adapter => adapter.id);
    if (this.#feishu) ids.push(...this.#feishu.channelIds);
    return [...new Set(ids)];
  }

  conversationType(channel: string, id: string) {
    ({channel,conversationId:id} = this.destination(channel,id));
    const configured = this.#find(channel,id)?.configuredConversationType?.(id);
    const observed = this.store.conversationType(channel, id);
    return observed === "chat-room" ? observed : configured ?? observed;
  }

  allowsOutboundConversation(channel: string, conversationId: string): boolean {
    const adapter = this.#find(channel,conversationId);
    return !!adapter?.send && !adapter.localOnly && (adapter.allowsOutboundConversation?.(conversationId) ?? true);
  }

  directAssistanceChannels(): string[] {
    return [...this.#adapters.values()].filter(adapter => adapter.send && !adapter.localOnly && adapter.resolveDirectAssistanceRecipient).map(adapter => adapter.id);
  }

  #adapter(id: string): ChannelAdapter {
    const adapter = this.#find(id);
    if (!adapter) throw new Error(`Channel not configured: ${id}`);
    return adapter;
  }

  receive(message: InboundMessage, receivedAt?: number): boolean {
    const owner = this.#find(message.channel,message.conversationId);
    if (!owner && this.isFeishu(message.channel)) return false;
    if (owner instanceof FeishuChannel) message = {...message,...owner.address(message.conversationId)};
    const archiveOnly = this.#find(message.channel)?.subscribed?.(message.conversationId, message.occurredAt) === false;
    const added = this.store.receive(message, receivedAt, archiveOnly);
    if (added) {
      if (message.origin && message.kind === "message" && (message.fromChannelAccount || message.sharedDws || !message.senderId)) this.#verifyPendingEchoes();
      this.#onInboxAdded?.();
    }
    return added;
  }

  #verifyPendingEchoes(): void {
    const limit = 15 - this.#echoChecks.size;
    if (!this.#echoChannels.length || this.#signal?.aborted || limit <= 0) return;
    for (const { sequence, message } of this.store.pendingEchoChecks(this.#echoChannels, [...this.#echoChecks], limit)) {
      const adapter = this.#find(message.channel)!;
      this.#echoChecks.add(sequence);
      void adapter.verifyOwnMessage!(message, this.#signal).catch(() => undefined).then(verified => {
        if (!this.#signal?.aborted) this.store.finishEchoCheck(sequence, verified);
      }).catch(() => { if (!this.#signal?.aborted) console.error("DingTalk echo evidence could not be stored"); }).finally(() => {
        this.#echoChecks.delete(sequence);
        if (!this.#signal?.aborted) this.#onInboxAdded?.();
      });
    }
  }

  nextBatch(limit: number, active: readonly number[] = []): InboxEntry[] {
    this.#verifyPendingEchoes();
    return this.store.nextBatch(limit, this.#echoChannels, active);
  }
  acknowledge(sequences: readonly number[]): void { this.store.acknowledge(sequences); }

  async send(intent: SendIntent): Promise<DeliveryReceipt> {
    const adapter = this.#adapter(intent.channel);
    if (this.isFeishu(intent.channel)) {
      if (!this.#find(intent.channel,intent.conversationId))
        return {id:intent.id,channel:intent.channel,conversationId:intent.conversationId,state:"failed",reason:"channel-target-mismatch"};
      intent = {...intent,...this.destination(intent.channel,intent.conversationId)};
    }
    const { id, channel, conversationId, replySourceId } = intent;
    if (adapter.localOnly) {
      const local={id,channel,conversationId,...(intent.toolCallId && {toolCallId:intent.toolCallId}),localOnly:true as const};
      if (intent.file || intent.mentions?.length || !intent.text.trim())
        return {...local,state:"failed",reason:"local-channel-text-only"};
      const prior=this.store.receipt(id);
      if (prior && (prior.channel!==channel || prior.conversationId!==conversationId))
        throw new Error("Delivery ID already belongs to another destination");
      if (prior) return prior;
      const messageId="local-reply:"+id;
      const replyTo=intent.replyTo && this.store.message(channel,conversationId,intent.replyTo,true) ? intent.replyTo : undefined;
      const room=adapter.singleConversation?.id ?? conversationId;
      if (!this.store.message(channel,room,messageId,true))
        this.store.receive({channel,conversationId:room,messageId,text:intent.text,replyTo,
          ...(replyTo && room!==conversationId && {replyToConversationId:conversationId}),own:true,senderId:"cc-bot",senderName:"CC Bot",
          occurredAt:Date.now(),kind:"message",revision:"original"});
      const receipt={...local,messageId,state:"sent" as const};
      this.store.reserve(receipt);
      return receipt;
    }
    if (!adapter.send) return {id,channel,conversationId,state:"failed",reason:"channel-receive-only"};
    const source = { ...(intent.toolCallId && {toolCallId:intent.toolCallId}), replySourceId, originalReplyTo: intent.replyTo, ...(intent.text.trim() && { sentText: intent.text }), ...(channel === "dingtalk" && { submittedAt: Date.now() }) };
    const echoCheckUntil = channel === "dingtalk" && intent.text.trim() && !intent.file ? Date.now() + echoReceiptWindowMs : undefined;
    const uncertain: DeliveryReceipt = { id, channel, conversationId, state: "unknown", ...source };
    if (!this.store.reserve({ ...uncertain, ...(echoCheckUntil ? { echoCheckUntil, sentText: intent.text } : {}) })) {
      const prior = this.store.receipt(id)!;
      const previous = this.destination(prior.channel,prior.conversationId);
      if (previous.channel !== channel || previous.conversationId !== conversationId) {
        throw new Error("Delivery ID already belongs to another destination");
      }
      return prior;
    }
    const target = intent.replyTo && !this.store.message(channel, conversationId, intent.replyTo, true)
      ? { ...intent, replyTo: undefined } : intent;
    const observed = await adapter.send(target).catch(() => ({ ...uncertain, reason: "channel-transport-no-receipt" }));
    const current = this.store.receipt(id);
    if (current?.messageId && !observed.messageId) return current;
    const awaitingId = !observed.messageId && (observed.state === "unknown" || observed.state === "pending");
    const receipt = { ...observed, ...source, ...(source.submittedAt && { returnedAt: Date.now() }),
      ...(awaitingId && echoCheckUntil ? { echoCheckUntil, sentText: intent.text } : {}) };
    this.store.record(receipt);
    return receipt;
  }

  async refresh(id: string, signal?: AbortSignal): Promise<DeliveryReceipt | undefined> {
    const prior = this.store.receipt(id);
    if (!prior) return undefined;
    if (signal?.aborted || (prior.state !== "pending" && prior.state !== "unknown")) return prior;
    const adapter = this.#find(prior.channel);
    if (!adapter?.status || !prior.providerId) return prior;
    const observed = await adapter.status(prior, signal).catch(() => prior);
    const current = this.store.receipt(id);
    if (current?.messageId && current.state !== prior.state) return current;
    const receipt = { ...prior, ...observed };
    this.store.record(receipt);
    return receipt;
  }

  async recall(id: string): Promise<DeliveryReceipt | undefined> {
    const prior = this.store.receipt(id);
    if (!prior || prior.state !== "sent" || !prior.messageId) return prior;
    const adapter = this.#adapter(prior.channel);
    if (!adapter.recall) return prior;
    const { recallFailure: _, ...sent } = prior;
    const uncertain = { ...sent, state: "recall-unknown" } as const;
    this.store.record(uncertain);
    const result = await adapter.recall(sent).catch(() => uncertain);
    const observed = this.store.receipt(id);
    if (observed?.state === "recalled") return observed;
    const receipt = { ...sent, ...result };
    this.store.record(receipt);
    return receipt;
  }

  privateRecipient(channel: string, recipientId: string, preferredConversationId: string): AssistanceRecipient | undefined {
    const target = this.#find(channel)?.privateRecipient?.(recipientId, preferredConversationId);
    return target && (target.channel === channel || this.isFeishu(channel) && this.#feishu?.binding(target.channel) === target.conversationId) && target.recipientId === recipientId && target.conversationId ? target : undefined;
  }

  async resolveDirectAssistanceRecipient(channel: string, name: string, observedPeerId?: string): Promise<AssistanceRecipient | undefined> {
    const target = await this.#find(channel)?.resolveDirectAssistanceRecipient?.(name, this.#signal, observedPeerId);
    if (!target || !(target.channel === channel || channel === "feishu" && this.#feishu?.binding(target.channel) === target.conversationId) || !target.conversationId.trim() || !target.recipientId.trim() ||
        (observedPeerId && observedPeerId !== target.recipientId)) return;
    this.#resolvedDirectRecipients.set(JSON.stringify([target.channel,target.conversationId]),target);
    return target;
  }

  resolvedDirectRecipient(channel: string, conversationId: string) { return this.#resolvedDirectRecipients.get(JSON.stringify([channel,conversationId])); }

  async readMessage(ref: Destination & {messageId: string}): Promise<InboundMessage | undefined> {
    ref = {...ref,...this.destination(ref.channel,ref.conversationId)};
    const row = await this.#find(ref.channel,ref.conversationId)?.readMessage?.(ref);
    return row?.kind === "message" && row.channel === ref.channel && row.conversationId === ref.conversationId &&
      row.messageId === ref.messageId ? this.#historyMessage(row) : undefined;
  }

  async #historyMessage(row: InboundMessage): Promise<InboundMessage | undefined> {
    if (row.kind !== "message") return row;
    if (row.own) {
      this.store.markOwn(row);
      return row;
    }
    if (this.store.ownMessage(row)) return { ...row, own: true };
    const adapter = this.#find(row.channel);
    if (!row.sharedDws && !row.fromChannelAccount && (row.senderId || row.channel !== "dingtalk")) return row;
    const stored = this.store.message(row.channel, row.conversationId, row.messageId)?.message;
    if (stored?.verifiedInbound && stored.senderId === row.senderId) return { ...row, sharedDws: stored.sharedDws, fromChannelAccount: stored.fromChannelAccount };
    const checked = await adapter?.verifyOwnMessage?.(row, this.#signal);
    const verified = checked && this.store.resolveSharedSend(checked);
    if (!verified) return;
    if (verified.own) this.store.markOwn(verified);
    return verified.own || this.store.ownMessage(row) ? { ...row, own: true } : verified;
  }

  async readHistory({ channel, conversationId }: Destination, from: number, to: number): Promise<InboundMessage[] | undefined> {
    const rows = await this.#find(channel,conversationId)?.history?.(conversationId, from, to);
    if (!rows) return;
    const result: InboundMessage[] = [];
    for (const row of rows) {
      const verified = await this.#historyMessage(row);
      if (!verified) throw new Error("Channel history ownership could not be verified");
      result.push(verified);
    }
    return result;
  }

  async catchUp(channel: string, conversationId: string, initialFrom: number, through = Date.now()): Promise<number> {
    ({channel,conversationId} = this.destination(channel,conversationId));
    const adapter = this.#find(channel,conversationId);
    if (!adapter?.history) return 0;
    const from = this.store.recoveredThrough(channel, conversationId) ?? initialFrom;
    if (through <= from) return 0;
    const messages = await adapter.history(conversationId, from, through);
    if (adapter instanceof FeishuChannel && (!adapter.subscribed(conversationId) || !adapter.matches(channel,conversationId))) return 0;
    const added = this.store.recovered(channel, conversationId, through, messages);
    if (added) this.#onInboxAdded?.();
    return added;
  }

  // Some provider message types can appear in chat history without a push event.
  // Insert the original card through normal ingress without moving the general recovery cursor.
  async recoverForwarded({ channel, conversationId }: Destination, from: number, through: number, signal?: AbortSignal): Promise<number> {
    ({channel,conversationId} = this.destination(channel,conversationId));
    const adapter = this.#find(channel,conversationId);
    if (!adapter?.history || through <= from || signal?.aborted) return 0;
    const messages = await adapter.history(conversationId, from, through, signal);
    if (signal?.aborted) return 0;
    let added = 0;
    for (const message of messages) {
      if (!message.forwardedChat || message.channel !== channel || message.conversationId !== conversationId ||
          message.occurredAt < from || message.occurredAt >= through) continue;
      if (this.receive(message)) added++;
      else this.store.enrichForwardedChat(message);
    }
    return added;
  }

  async resumeIntake(channel: string, rooms: readonly string[], through = Date.now()) {
    const bound = this.#feishu?.binding(channel);
    if (bound && rooms.some(room => room !== bound)) throw Error("Feishu recovery target mismatch");
    const configured = [...new Set(rooms)];
    const intake = this.store.resumeIntake(channel, configured);
    const recovered = await Promise.allSettled(configured.map(async room => {
      if (!this.#feishu || !this.isFeishu(channel)) return this.catchUp(channel,room,through,through);
      try {
        const since = this.#feishu.rooms?.rows().find(r => r.conversationId === room)?.subscribedAt ?? this.#feishu.startedAt;
        const added = await this.catchUp(channel,room,since,through);
        this.#feishu.recoveryFailures.delete(room);
        return added;
      } catch (error) {
        this.#feishu.recoveryFailures.add(room);
        throw error;
      }
    }));
    const failures = recovered.filter(result => result.status === "rejected");
    if (failures.length) {
      throw new Error("Intake resumed; history recovery failed for " + failures.length + " configured room(s).",
        { cause: failures[0]!.reason });
    }
    return intake;
  }

  #resourceEntries({ channel, conversationId, messageId }: Destination & { messageId: string }, includeQuote = true) {
    const entry = this.store.message(channel, conversationId, messageId, true);
    if (!entry || entry.disposition) return [];
    const replyTo = includeQuote ? localReplyTo(entry.message) : undefined;
    const quoted = replyTo && replyTo !== messageId ? this.store.message(channel, conversationId, replyTo, true) : undefined;
    return [entry, ...(quoted && !quoted.disposition ? [quoted] : [])];
  }

  resourcesFor(source: Destination & { messageId: string }, includeQuote = true): ReceivedAttachment[] {
    return this.#resourceEntries(source, includeQuote).flatMap(({ message, receivedAt }) =>
      (message.attachments ?? []).map(attachment => ({
        source: { channel: message.channel, conversationId: message.conversationId, messageId: message.messageId, attachmentId: attachment.id, revision: message.revision },
        attachment, receivedAt
      })));
  }

  async prepareResources(source: Destination & { messageId: string }, discover = (_message: InboundMessage) => true, includeQuote = true): Promise<ReceivedAttachment[]> {
    await Promise.all(this.#resourceEntries(source, includeQuote).map(async ({ sequence, message }) => {
      if (message.origin !== "live" || message.attachments?.length || !discover(message)) return;
      const adapter = this.#find(message.channel);
      if (!adapter?.discoverResources) return;
      const attachments = await adapter.discoverResources(message).catch(() => []);
      if (attachments.length) this.store.saveMessageAttachments(sequence, attachments);
    }));
    return this.resourcesFor(source, includeQuote);
  }

  #attachment(source: AttachmentSource): ReceivedAttachment | undefined {
    const entry = this.store.message(source.channel, source.conversationId, source.messageId);
    const attachment = entry?.message.attachments?.find(item => item.id === source.attachmentId);
    return entry && attachment ? { source: { ...source, revision: entry.message.revision }, attachment, receivedAt: entry.receivedAt } : undefined;
  }

  async resourceReceipt(source: AttachmentSource, directory: string): Promise<AttachmentReceipt | undefined> {
    const resource = this.#attachment(source);
    return resource && this.#resourceReceipt(resource, resolve(directory));
  }

  async #resourceReceipt(resource: ReceivedAttachment, directory: string): Promise<AttachmentReceipt> {
    const receipt = this.store.resourceReceipt(attachmentKey(resource.source, directory));
    if (receipt?.state === "downloaded" && !await hasMaterial(receipt.path, receipt.bytes)) {
      return { ...resource, state: "received" };
    }
    return receipt ?? { ...resource, state: "received" };
  }

  materializeResource(source: AttachmentSource, directory: string): Promise<AttachmentReceipt | undefined> {
    const resource = this.#attachment(source);
    if (!resource) return Promise.resolve(undefined);
    const destination = resolve(directory);
    const key = attachmentKey(resource.source, destination);
    const active = this.#downloads.get(key);
    if (active) return active;
    const work = this.#materialize(resource, destination, key).finally(() => { this.#downloads.delete(key); });
    this.#downloads.set(key, work);
    return work;
  }

  async #materialize(input: ReceivedAttachment, directory: string, key: string): Promise<AttachmentReceipt> {
    const resource = await this.#resourceReceipt(input, directory);
    if (resource.state === "downloaded") return resource;
    const { source } = resource;
    const base = { source: resource.source, attachment: resource.attachment, receivedAt: resource.receivedAt };
    const adapter = this.#find(source.channel,source.conversationId);
    let receipt: AttachmentReceipt;
    if (!adapter?.receiveResource) {
      receipt = { ...base, state: "download-failed", reason: "unavailable", at: Date.now() };
    } else {
      let bytes: Uint8Array;
      try {
        bytes = await adapter.receiveResource({
          channel: source.channel, conversationId: source.conversationId, messageId: source.messageId,
          attachment: base.attachment
        });
      } catch (error) {
        const detail = error instanceof Error && error.message ? error.message.slice(0, 500) : undefined;
        receipt = { ...base, state: "download-failed", reason: "provider", ...(detail ? { detail } : {}), at: Date.now() };
        this.store.recordResource(key, receipt);
        return receipt;
      }
      try {
        const path = await writeMaterial(directory, source, base.attachment, bytes);
        receipt = { ...base, state: "downloaded", path, bytes: bytes.byteLength, at: Date.now() };
      } catch {
        receipt = { ...base, state: "store-failed", bytes: bytes.byteLength, at: Date.now() };
      }
    }
    this.store.recordResource(key, receipt);
    return receipt;
  }

  receiveResource(resource: ReceiveResource): Promise<Uint8Array> {
    const adapter = this.#find(resource.channel,resource.conversationId);
    if (!adapter?.receiveResource) throw new Error("This channel does not provide message resources");
    return adapter.receiveResource(resource);
  }
}
