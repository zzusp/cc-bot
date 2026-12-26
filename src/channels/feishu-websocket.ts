import { EventDispatcher, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import { channelRecovery } from "./recovery.ts";
import type { ChannelGateway } from "./gateway.ts";
import { fields } from "./values.ts";
import type { FeishuChannel } from "./feishu.ts";
import type { InboundMessage } from "./types.ts";

type Receive = (message: InboundMessage) => void | Promise<void>;

class FeishuDispatcher extends EventDispatcher {
  override invoke(data: unknown, params?: { needCheck?: boolean }) {
    const envelope = fields(data);
    if (params?.needCheck === false && "schema" in envelope) {
      // The SDK flattens header and event. Only event.app_id identifies a reaction operator.
      const { app_id: _recipient, ...header } = fields(envelope.header);
      return super.invoke({ ...envelope, header }, params);
    }
    return super.invoke(data, params);
  }
}

export function feishuDispatcher(adapter: FeishuChannel, receive: Receive) {
  const dispatch = async (data: Record<string, unknown>) => {
    const result = await adapter.handleEvent(data, data, receive);
    if (!result.ok) throw new Error("Feishu event failed with status " + result.status);
  };
  return new FeishuDispatcher({ loggerLevel: LoggerLevel.error }).register({
    "im.message.receive_v1": dispatch,
    "im.message.recalled_v1": dispatch,
    "im.message.reaction.created_v1": dispatch,
    "im.message.reaction.deleted_v1": dispatch
  });
}

export function listenFeishu(credentials: { appId: string; appSecret: string }, adapter: FeishuChannel,
  receive: Receive, signal: AbortSignal, gateway?: Pick<ChannelGateway,"catchUp">) {
  const startedAt = Date.now();
  const recovery = channelRecovery(signal);
  const ready = async () => {
    if (signal.aborted) return;
    console.log("Feishu WebSocket connected");
    if (!gateway) return;
    const through = Date.now();
    // Snapshot current bindings on each connection. One failed chat must not skip the others.
    for (const id of adapter.roomIds) {
      if (signal.aborted) return;
      const since = adapter.rooms?.rows().find(r => r.conversationId === id)?.subscribedAt ?? startedAt;
      try {
        await recovery.recover(() => gateway.catchUp(adapter.address(id).channel, id, since, through));
        adapter.recoveryFailures.delete(id);
      } catch {
        if (signal.aborted) return;
        adapter.recoveryFailures.add(id);
        console.error("Feishu history recovery failed");
      }
    }
  };
  const client = new WSClient({
    ...credentials, loggerLevel: LoggerLevel.error, onReady: ready, onReconnected: ready,
    onReconnecting: () => console.warn("Feishu WebSocket reconnecting"),
    onError: () => console.error("Feishu WebSocket connection failed")
  });
  signal.addEventListener("abort", () => client.close({ force: true }), { once: true });
  if (!signal.aborted) void client.start({ eventDispatcher: feishuDispatcher(adapter, receive) })
    .catch(() => console.error("Feishu WebSocket startup failed"));
  return () => {
    const { state } = client.getConnectionStatus();
    return { connected: state === "connected", degraded: state === "failed" || state === "reconnecting" };
  };
}
