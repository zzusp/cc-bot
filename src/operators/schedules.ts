import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { TaskLedger } from "../ledger/index.ts";

const usage = `Usage: node src/operators/schedules.ts <command>
  list
  create <id> --at <ISO timestamp> --instruction <text> [--task <task-id>]
  edit <id> [--at <ISO timestamp>] [--instruction <text>] [--task <task-id> | --clear-task]
  enable <id>
  disable <id>

Uses CC_BOT_DATA_DIR/tasks.sqlite (default: data/tasks.sqlite).`;

function run([command, ...args]: string[]) {
  if (command === undefined || command === "--help") {
    console.log(usage);
    return;
  }
  if (!["list", "create", "edit", "enable", "disable"].includes(command)) {
    throw new Error(`Unknown command: ${command}. Run with --help for usage.`);
  }
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    at: { type: "string" }, instruction: { type: "string" }, task: { type: "string" },
    "clear-task": { type: "boolean" }
  } });
  const [id] = positionals;
  if (command === "list" ? positionals.length !== 0 : !id || positionals.length !== 1) {
    throw new Error(command === "list" ? "list does not take a schedule ID." : `${command} needs one schedule ID.`);
  }
  if (command !== "create" && command !== "edit" && Object.keys(values).length) {
    throw new Error(`${command} does not take options.`);
  }
  if (values.task !== undefined && values["clear-task"]) {
    throw new Error("Use --task or --clear-task, not both.");
  }

  const ledger = new TaskLedger(resolve(process.env.CC_BOT_DATA_DIR ?? "data", "tasks.sqlite"));
  try {
    const schedules = ledger.schedules();
    if (command === "list") return schedules;
    const current = schedules.find(schedule => schedule.id === id);
    if (command === "create") {
      if (current) throw new Error(`Schedule already exists: ${id}. Use edit.`);
      if (!values.at || !values.instruction) throw new Error("create needs --at and --instruction.");
      return ledger.saveSchedule({ id, instruction: values.instruction, checkAt: values.at, taskId: values.task });
    }
    if (!current) throw new Error(`Unknown schedule: ${id}.`);
    return ledger.saveSchedule({
      id,
      instruction: values.instruction ?? current.instruction,
      checkAt: values.at ?? current.checkAt,
      taskId: values["clear-task"] ? null : values.task,
      enabled: command === "enable" ? true : command === "disable" ? false : undefined
    });
  } finally {
    ledger.close();
  }
}

try {
  const result = run(process.argv.slice(2));
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
