import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { TaskLedger, type ScheduleRecurrence } from "../ledger/index.ts";
import { nextScheduleTime } from "../ledger/schedule-recurrence.ts";

const usage = `Usage: node src/operators/schedules.ts <command>
  list
  create <id> --instruction <text> (--at <ISO timestamp> | --every <duration> | --cron <expression>) [--timezone <IANA zone>] [--task <task-id>]
  edit <id> [--at <ISO timestamp>] [--every <duration> | --cron <expression> | --once] [--timezone <IANA zone>] [--instruction <text>] [--task <task-id> | --clear-task]
  enable <id>
  disable <id>

--every accepts whole-minute durations, e.g. 10m, 2h, 3d or 1w.
--cron uses five fields, e.g. "0 9 * * 1-5"; --timezone defaults to the runtime time zone.
--at may be combined with recurrence to set the first occurrence. --once clears recurrence.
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
    "clear-task": { type: "boolean" }, every: { type: "string" }, cron: { type: "string" },
    timezone: { type: "string" }, once: { type: "boolean" }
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
    if ([values.every !== undefined, values.cron !== undefined, !!values.once].filter(Boolean).length > 1)
      throw new Error("Choose one of --every, --cron or --once.");
    let recurrence: ScheduleRecurrence | null | undefined;
    if (values.once) recurrence = null;
    if (values.every !== undefined) {
      const match = /^(\d+)(m|h|d|w)$/.exec(values.every);
      if (!match) throw new Error("Use a duration such as 10m, 2h, 3d or 1w.");
      recurrence = { kind: "interval", minutes: Number(match[1]) * ({m:1,h:60,d:1440,w:10080}[match[2]]!) };
    }
    if (values.cron !== undefined || values.timezone !== undefined) {
      const prior = current?.recurrence?.kind === "cron" ? current.recurrence : undefined;
      const expression = values.cron ?? prior?.expression;
      if (!expression || values.every !== undefined || values.once) throw new Error("--timezone applies to a Cron schedule.");
      recurrence = { kind: "cron", expression, timezone: values.timezone ?? prior?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone };
    }
    const initial = recurrence ? nextScheduleTime(recurrence, new Date().toISOString(), undefined, id) : undefined;
    if (command === "create") {
      if (current) throw new Error(`Schedule already exists: ${id}. Use edit.`);
      const checkAt = values.at ?? initial;
      if (!checkAt || !values.instruction) throw new Error("create needs --instruction and a time or recurrence.");
      return ledger.saveSchedule({ id, instruction: values.instruction, checkAt, taskId: values.task, recurrence });
    }
    if (!current) throw new Error(`Unknown schedule: ${id}.`);
    return ledger.saveSchedule({
      id,
      instruction: values.instruction ?? current.instruction,
      checkAt: values.at ?? initial ?? current.checkAt,
      recurrence,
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
