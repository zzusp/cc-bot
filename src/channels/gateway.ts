import type { ChannelStore } from "./store.ts";
import type { ChannelAdapter, DeliveryReceipt, InboxEntry, InboundMessage, ReceiveResource, SendIntent } from "./types.ts";

export class ChannelGateway {
  readonly store: ChannelStore;
  readonly #adapters: Map<string, ChannelAdapter>;

  constructor({ store, adapters }: { store: ChannelStore; adapters: readonly ChannelAdapter[] }) {
    this.store = store;
    this.#adapters = new Map(adapters.map(a => [a.id, a]));
  }

  #adapter(id: string): ChannelAdapter {
    const adapter = this.#adapters.get(id);
    if (!adapter) throw new Error(`Channel not configured: ${id}`);
    return adapter;
  }

  receive(message: InboundMessage, receivedAt?: number): boolean { return this.store.receive(message, receivedAt); }
  nextBatch(limit: number): InboxEntry[] { return this.store.nextBatch(limit); }
  acknowledge(sequences: readonly number[]): void { this.store.acknowledge(sequences); }

  async send(intent: SendIntent): Promise<DeliveryReceipt> {
    const adapter = this.#adapter(intent.channel);
    const { id, channel, conversationId, replySourceId } = intent;
    const source = replySourceId ? { replySourceId } : {};
    const uncertain = { id, channel, conversationId, state: "unknown", ...source } as const;
    if (!this.store.reserve(uncertain)) {
      const prior = this.store.receipt(id)!;
      if (prior.channel !== channel || prior.conversationId !== conversationId) {
        throw new Error("Delivery ID already belongs to another destination");
      }
      return prior;
    }
    const target = intent.replyTo && !this.store.message(channel, conversationId, intent.replyTo)
      ? { ...intent, replyTo: undefined } : intent;
    const receipt = { ...await adapter.send(target).catch(() => uncertain), ...source };
    this.store.record(receipt);
    return receipt;
  }

  async refresh(id: string): Promise<DeliveryReceipt | undefined> {
    const prior = this.store.receipt(id);
    if (!prior) return undefined;
    if (prior.state !== "pending" && prior.state !== "unknown") return prior;
    const adapter = this.#adapters.get(prior.channel);
    if (!adapter?.status || !prior.providerId) return prior;
    const observed = await adapter.status(prior).catch(() => prior);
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
    const receipt = await adapter.recall(prior).catch(() => uncertain);
    this.store.record(receipt);
    return receipt;
  }

  async catchUp(channel: string, conversationId: string, initialFrom: number, through = Date.now()): Promise<number> {
    const adapter = this.#adapter(channel);
    if (!adapter.history) return 0;
    const from = this.store.recoveredThrough(channel, conversationId) ?? initialFrom;
    if (through <= from) return 0;
    const messages = await adapter.history(conversationId, from, through);
    return this.store.recovered(channel, conversationId, through, messages);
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

  receiveResource(resource: ReceiveResource): Promise<Uint8Array> {
    const adapter = this.#adapter(resource.channel);
    if (!adapter.receiveResource) throw new Error("This channel does not provide message resources");
    return adapter.receiveResource(resource);
  }
}
