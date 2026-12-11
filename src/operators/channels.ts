import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { ChannelStore } from "../channels/index.ts";

const usage = `Usage: node src/operators/channels.ts <status|pause|resume> <channel-id>
Uses CC_BOT_DATA_DIR/channels.sqlite (default: data/channels.sqlite).`;

const [command, channel, ...extra] = process.argv.slice(2);
if (!command || command === "--help") {
  console.log(usage);
} else if (!channel || extra.length || !["status", "pause", "resume"].includes(command)) {
  console.error(usage);
  process.exitCode = 1;
} else {
  const data = resolve(process.env.CC_BOT_DATA_DIR ?? "data");
  mkdirSync(data, { recursive: true });
  const store = new ChannelStore(resolve(data, "channels.sqlite"));
  try {
    const result = command === "pause" ? store.pauseIntake(channel)
      : command === "resume" ? store.resumeIntake(channel) : store.intake(channel);
    console.log(JSON.stringify(result, null, 2));
  } finally {
    store.close();
  }
}
