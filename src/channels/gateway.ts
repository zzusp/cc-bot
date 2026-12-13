import { resolve } from "node:path";
import { attachmentKey, hasMaterial, writeMaterial } from "./material.ts";
import { echoReceiptWindowMs, type ChannelStore } from "./store.ts";
import { localReplyTo } from "./values.ts";
import type {
  AttachmentReceipt, AttachmentSource, ChannelAdapter, DeliveryReceipt, Destination,
  InboxEntry, InboundMessage, ReceivedAttachment, ReceiveResource, SendIntent
} from "./types.ts";

export class ChannelGateway {
  readonly store: ChannelStore;
  readonly #adapters: Map<string, ChannelAdapter>;
  readonly #onInboxAdded?: () => void;
  readonly #downloads = new Map<string, Promise<AttachmentReceipt | undefined>>();

  constructor({ store, adapters, onInboxAdded }: {
    store: ChannelStore; adapters: readonly ChannelAdapter[]; onInboxAdded?: () => void;
  }) {
    this.store = store;
    this.#adapters = new Map(adapters.map(a => [a.id, a]));
    this.#onInboxAdded = onInboxAdded;
  }

  hasAdapter(id: string): boolean { return this.#adapters.has(id); }

  #adapter(id: string): ChannelAdapter {
    const adapter = this.#adapters.get(id);
    if (!adapter) throw new Error(`Channel not configured: ${id}`);
    return adapter;
  }

  receive(message: InboundMessage, receivedAt?: number): boolean {
    const added = this.store.receive(message, receivedAt);
    if (added) this.#onInboxAdded?.();
    return added;
  }
  nextBatch(limit: number): InboxEntry[] { return this.store.nextBatch(limit); }
  acknowledge(sequences: readonly number[]): void { this.store.acknowledge(sequences); }

  async send(intent: SendIntent): Promise<DeliveryReceipt> {
    const adapter = this.#adapter(intent.channel);
    const { id, channel, conversationId, replySourceId } = intent;
    const source = { replySourceId, originalReplyTo: intent.replyTo };
    const echoCheckUntil = channel === "dingtalk" && intent.text.trim() && !intent.file ? Date.now() + echoReceiptWindowMs : undefined;
    const uncertain: DeliveryReceipt = { id, channel, conversationId, state: "unknown", ...source };
    if (!this.store.reserve({ ...uncertain, ...(echoCheckUntil ? { echoCheckUntil, sentText: intent.text } : {}) })) {
      const prior = this.store.receipt(id)!;
      if (prior.channel !== channel || prior.conversationId !== conversationId) {
        throw new Error("Delivery ID already belongs to another destination");
      }
      return prior;
    }
    const target = intent.replyTo && !this.store.message(channel, conversationId, intent.replyTo, true)
      ? { ...intent, replyTo: undefined } : intent;
    const observed = await adapter.send(target).catch(() => uncertain);
    const receipt = { ...observed, ...source,
      ...(observed.providerId && !observed.messageId && echoCheckUntil ? { echoCheckUntil, sentText: intent.text } : {}) };
    this.store.record(receipt);
    return receipt;
  }

  async refresh(id: string, signal?: AbortSignal): Promise<DeliveryReceipt | undefined> {
    const prior = this.store.receipt(id);
    if (!prior) return undefined;
    if (signal?.aborted || (prior.state !== "pending" && prior.state !== "unknown")) return prior;
    const adapter = this.#adapters.get(prior.channel);
    if (!adapter?.status || !prior.providerId) return prior;
    const observed = await adapter.status(prior, signal).catch(() => prior);
    const receipt = { ...prior, ...observed };
    this.store.record(receipt);
    return receipt;
  }

  async recall(id: string): Promise<DeliveryReceipt | undefined> {
    const prior = this.store.receipt(id);
    if (!prior || prior.state !== "sent" || !prior.messageId) return prior;
    const adapter = this.#adapter(prior.channel);
    if (!adapter.recall) return prior;
    const uncertain = { ...prior, state: "recall-unknown" } as const;
    this.store.record(uncertain);
    const result = await adapter.recall(prior).catch(() => uncertain);
    const observed = this.store.receipt(id);
    if (observed?.state === "recalled") return observed;
    const receipt = { ...prior, ...result };
    this.store.record(receipt);
    return receipt;
  }

  async catchUp(channel: string, conversationId: string, initialFrom: number, through = Date.now()): Promise<number> {
    const adapter = this.#adapter(channel);
    if (!adapter.history) return 0;
    const from = this.store.recoveredThrough(channel, conversationId) ?? initialFrom;
    if (through <= from) return 0;
    const messages = await adapter.history(conversationId, from, through);
    const added = this.store.recovered(channel, conversationId, through, messages);
    if (added) this.#onInboxAdded?.();
    return added;
  }

  async resumeIntake(channel: string, rooms: readonly string[], through = Date.now()) {
    const configured = [...new Set(rooms)];
    const intake = this.store.resumeIntake(channel, configured);
    const recovered = await Promise.allSettled(configured.map(room => this.catchUp(channel, room, through, through)));
    const failures = recovered.filter(result => result.status === "rejected");
    if (failures.length) {
      throw new Error("Intake resumed; history recovery failed for " + failures.length + " configured room(s).",
        { cause: failures[0]!.reason });
    }
    return intake;
  }

  #resourceEntries({ channel, conversationId, messageId }: Destination & { messageId: string }) {
    const entry = this.store.message(channel, conversationId, messageId, true);
    if (!entry || entry.disposition) return [];
    const replyTo = localReplyTo(entry.message);
    const quoted = replyTo && replyTo !== messageId ? this.store.message(channel, conversationId, replyTo, true) : undefined;
    return [entry, ...(quoted && !quoted.disposition ? [quoted] : [])];
  }

  resourcesFor(source: Destination & { messageId: string }): ReceivedAttachment[] {
    return this.#resourceEntries(source).flatMap(({ message, receivedAt }) =>
      (message.attachments ?? []).map(attachment => ({
        source: { channel: message.channel, conversationId: message.conversationId, messageId: message.messageId, attachmentId: attachment.id },
        attachment, receivedAt
      })));
  }

  async prepareResources(source: Destination & { messageId: string }): Promise<ReceivedAttachment[]> {
    await Promise.all(this.#resourceEntries(source).map(async ({ sequence, message }) => {
      if (message.origin !== "live" || message.attachments?.length) return;
      const adapter = this.#adapters.get(message.channel);
      if (!adapter?.discoverResources) return;
      const attachments = await adapter.discoverResources(message).catch(() => []);
      if (attachments.length) this.store.saveMessageAttachments(sequence, attachments);
    }));
    return this.resourcesFor(source);
  }

  #attachment(source: AttachmentSource): ReceivedAttachment | undefined {
    const entry = this.store.message(source.channel, source.conversationId, source.messageId);
    const attachment = entry?.message.attachments?.find(item => item.id === source.attachmentId);
    return entry && attachment ? { source, attachment, receivedAt: entry.receivedAt } : undefined;
  }

  async resourceReceipt(source: AttachmentSource, directory: string): Promise<AttachmentReceipt | undefined> {
    const resource = this.#attachment(source);
    if (!resource) return undefined;
    const receipt = this.store.resourceReceipt(attachmentKey(source, resolve(directory)));
    if (receipt?.state === "downloaded" && !await hasMaterial(receipt.path, receipt.bytes)) {
      return { ...resource, state: "received" };
    }
    return receipt ?? { ...resource, state: "received" };
  }

  materializeResource(source: AttachmentSource, directory: string): Promise<AttachmentReceipt | undefined> {
    const destination = resolve(directory);
    const key = attachmentKey(source, destination);
    const active = this.#downloads.get(key);
    if (active) return active;
    const work = this.#materialize(source, destination, key).finally(() => { this.#downloads.delete(key); });
    this.#downloads.set(key, work);
    return work;
  }

  async #materialize(source: AttachmentSource, directory: string, key: string): Promise<AttachmentReceipt | undefined> {
    const resource = await this.resourceReceipt(source, directory);
    if (!resource || resource.state === "downloaded") return resource;
    const base = { source: resource.source, attachment: resource.attachment, receivedAt: resource.receivedAt };
    const adapter = this.#adapters.get(source.channel);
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
      } catch {
        receipt = { ...base, state: "download-failed", reason: "provider", at: Date.now() };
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
    const adapter = this.#adapter(resource.channel);
    if (!adapter.receiveResource) throw new Error("This channel does not provide message resources");
    return adapter.receiveResource(resource);
  }
}
