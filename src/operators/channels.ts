import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { ChannelGateway, ChannelStore } from "../channels/index.ts";
import { configuredDingTalk, configuredFeishu } from "../channels/config.ts";
import { queryChannelLookup } from "../channels/lookup.ts";

const usage = `Usage: node src/operators/channels.ts <status|pause|resume> <channel-id>
       node src/operators/channels.ts list
       node src/operators/channels.ts lookup <channel-id> <person-name> [provider-recipient-id]
Uses CC_BOT_DATA_DIR (default: data); list and lookup query the live Bot channels.`;

const [command, channel, ...extra] = process.argv.slice(2);
if (!command || command === "--help") {
  console.log(usage);
} else if (command === "list" || command === "lookup") {
  if (command === "list" ? !!channel || !!extra.length : !channel || !extra[0] || extra.length > 2) {
    console.error(usage);
    process.exitCode = 1;
  } else {
    try {
      const result = await queryChannelLookup(resolve(process.env.CC_BOT_DATA_DIR ?? "data"),
        command === "lookup" ? { channel: channel!, name: extra[0]!, recipientId: extra[1] } : undefined);
      console.log(JSON.stringify(result));
    } catch {
      console.error(JSON.stringify({ status: "unavailable", reason: "could not reach the Bot channel service" }));
      process.exitCode = 1;
    }
  }
} else if (!channel || extra.length || !["status", "pause", "resume"].includes(command)) {
  console.error(usage);
  process.exitCode = 1;
} else {
  const data = resolve(process.env.CC_BOT_DATA_DIR ?? "data");
  mkdirSync(data, { recursive: true });
  const store = new ChannelStore(resolve(data, "channels.sqlite"));
  try {
    let result;
    if (command === "resume") {
      const config = channel === "dingtalk" ? configuredDingTalk(process.env)
        : configuredFeishu(process.env);
      const scoped = config && "binding" in config.adapter && config.adapter.binding(channel);
      const gateway = new ChannelGateway({ store, adapters: config ? [config.adapter] : [] });
      result = await gateway.resumeIntake(channel, scoped ? [scoped] : channel === config?.adapter.id ? config.rooms : []);
    } else {
      result = command === "pause" ? store.pauseIntake(channel) : store.intake(channel);
    }
    console.log(JSON.stringify(result, null, 2));
  } finally {
    store.close();
  }
}
