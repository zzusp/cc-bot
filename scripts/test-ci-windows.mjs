import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const groups = {
  core: ["sdk.test.ts", "sdk-inquiries.test.ts"],
  delivery: ["sdk-delivery.test.ts", "sdk-recovery.test.ts"],
  lead: ["sdk-lead-contract.test.ts"],
  application: ["application.test.ts"]
};
const files = readdirSync("test").filter(file => file.endsWith(".test.ts")).sort();
const covered = Object.values(groups).flat();
if (new Set(covered).size !== covered.length || covered.some(file => !files.includes(file))) {
  throw new Error("Invalid Windows CI test split: missing or repeated test file");
}
const group = process.argv[2];
const selected = group === "other" ? files.filter(file => !covered.includes(file)) : groups[group];
if (!Array.isArray(selected) || !selected.length) throw new Error("Unknown or empty Windows test group: " + group);
if (process.argv.includes("--list")) {
  console.log(JSON.stringify(selected));
} else {
  console.log("Windows tests (" + group + "): " + selected.length + " files");
  const run = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", "--test", ...selected.map(file => join("test", file))], {stdio:"inherit"});
  if (run.error) throw run.error;
  process.exitCode = run.status ?? 1;
}
