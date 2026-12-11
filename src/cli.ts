import { resolve } from "node:path";
import { startSession } from "./runtime.ts";

const args = process.argv.slice(2);
const prompt = args.join(" ").trim();
if (!prompt || args.includes("--help")) {
  console.log("Usage: npm run probe -- <prompt>");
  process.exitCode = prompt ? 0 : 2;
} else {
  const abortController = new AbortController();
  const cancel = () => abortController.abort();
  process.once("SIGINT", cancel);
  process.once("SIGTERM", cancel);
  try {
    const session = startSession({
      role: "work",
      workspace: process.cwd(),
      dataDir: resolve(process.env.CC_BOT_DATA_DIR ?? "data"),
      input: prompt,
      model: process.env.CC_BOT_MODEL,
      maxTurns: 4,
      abortController
    });
    for await (const event of session) {
      if (event.type !== "result") continue;
      if (event.subtype === "success" && !event.is_error) console.log(event.result);
      else {
        console.error(`SDK result: ${event.subtype}`);
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error(abortController.signal.aborted ? "SDK session cancelled." : "SDK session failed.");
    if (error instanceof Error && error.name === "TypeError") console.error(error.message);
    process.exitCode = abortController.signal.aborted ? 130 : 1;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
