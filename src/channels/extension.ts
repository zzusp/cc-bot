import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type { ChannelAdapter } from "./types.ts";
import type { startService } from "../service.ts";

type Extension = {
  adapter: ChannelAdapter;
  status(): { connected: boolean; degraded: boolean } | undefined;
  attach(service: Awaited<ReturnType<typeof startService>>): void;
};

/** Load only an explicitly configured, trusted local deployment module. */
export async function loadChannelExtension(
  filename: string | undefined, dataDir: string, env: NodeJS.ProcessEnv, builtInIds: readonly string[],
): Promise<Extension | undefined> {
  if (!filename) return;
  if (!isAbsolute(filename)) throw new Error("Channel extension must be an absolute local file path.");
  const plugin = await import(pathToFileURL(filename).href);
  if (typeof plugin.setupChannel !== "function") throw new Error("Channel extension must export setupChannel.");
  const extension = await plugin.setupChannel(dataDir, env);
  const id = extension?.adapter?.id;
  if (typeof id !== "string" || !id.trim() || builtInIds.includes(id) ||
      typeof extension.attach !== "function" || typeof extension.status !== "function")
    throw new Error("Channel extension is incomplete or uses an existing channel ID.");
  return extension;
}
