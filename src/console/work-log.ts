import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TaskLedger } from "../ledger/index.ts";
import { revisionOf, webError } from "./web.ts";

const defaultSelection = { enabled: true, time: "23:59", timezone: "Asia/Shanghai" };
type Selection = typeof defaultSelection;
const day = 24 * 60 * 60 * 1000;

function timeZone(zone: string) {
  return zone === "local" ? undefined : zone;
}

function selection(input: Record<string, unknown>): Selection {
  const { enabled, time, timezone } = input;
  if (typeof enabled !== "boolean" || typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)
    || typeof timezone !== "string" || !timezone.trim() || timezone.trim() !== timezone)
    return webError(400, "SETTINGS_INPUT_INVALID");
  try { new Intl.DateTimeFormat("en", { timeZone: timeZone(timezone) }); }
  catch { return webError(400, "SETTINGS_INPUT_INVALID"); }
  return { enabled, time, timezone };
}

const format = (timezone: string) => new Intl.DateTimeFormat("en-GB", {
  timeZone: timeZone(timezone), year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});
function local(clock: Intl.DateTimeFormat, at: Date) {
  const parts = Object.fromEntries(clock.formatToParts(at).map(part => [part.type, part.value]));
  return { date: [parts.year, parts.month, parts.day].join("-"), time: parts.hour + ":" + parts.minute };
}
const code = (value: string) => value.replace(/[\r\n`\\]/g, " ").trim();

export async function createWorkLog(dataDir: string, ledger: Pick<TaskLedger, "workLogEvents">,
  onWorkDay?: (date: string, timezone: string) => void) {
  const config = join(dataDir, "console-work-log.json");
  const directory = join(dataDir, "work-log");
  let saved = await readFile(config, "utf8")
    .then(raw => selection(JSON.parse(raw) as Record<string, unknown>))
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return { ...defaultSelection };
      throw error;
    });
  let lastRecorded = (await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  })).filter(x => /^\d{4}-\d{2}-\d{2}\.md$/.test(x)).sort().at(-1)?.slice(0, -3);
  let pending: Promise<unknown> = Promise.resolve();
  let minute: number | undefined;
  let inspected: string | undefined;
  const run = <T>(operation: () => Promise<T>) => {
    const action = pending.then(operation);
    pending = action.catch(() => {});
    return action;
  };
  const view = () => ({
    saved: { ...saved }, running: { ...saved }, nextStart: { ...saved }, environmentOverrides: [],
    restartRequired: false, appliesImmediately: true, version: revisionOf(JSON.stringify(saved)), lastRecorded
  });
  return {
    view,
    save(input: Record<string, unknown>) {
      return run(async () => {
        if (input.expectedVersion !== view().version) return webError(409, "SETTINGS_VERSION_CONFLICT");
        const next = selection(input);
        const changed = JSON.stringify(saved) !== JSON.stringify(next);
        if (changed) {
          const temporary = config + "." + randomUUID() + ".tmp";
          try {
            await writeFile(temporary, JSON.stringify(next) + "\n", { mode: 0o600 });
            await rename(temporary, config);
          } finally {
            await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
            });
          }
          saved = next;
          minute = undefined;
          inspected = undefined;
        }
        const workLog = view();
        return { ok: true, changed, workLog, version: workLog.version };
      });
    },
    tick(now = new Date()) {
      const currentMinute = Math.floor(now.getTime() / 60_000);
      if (minute === currentMinute) return Promise.resolve();
      minute = currentMinute;
      return run(async () => {
        if (!saved.enabled) return;
        const clock = format(saved.timezone);
        const here = local(clock, now), start = Date.parse(here.date + "T00:00:00.000Z");
        const previous = new Date(start - day).toISOString().slice(0, 10);
        const date = here.time < saved.time ? previous : here.date;
        if (date === inspected) return;
        if (date === lastRecorded) {
          onWorkDay?.(date,saved.timezone);
          inspected = date;
          return;
        }
        const nominal = Date.parse(date + "T00:00:00.000Z");
        const events = ledger.workLogEvents(new Date(nominal - day).toISOString(), new Date(nominal + 2 * day).toISOString())
          .filter(event => local(clock, new Date(event.at)).date === date);
        if (events.length) {
          const rows = new Map<string, {title: string; work: number; passed: number; returned: number; delivered: number}>();
          for (const event of events) {
            const row = rows.get(event.taskId) ?? { title: event.title, work: 0, passed: 0, returned: 0, delivered: 0 };
            if (event.kind === "work-complete") row.work++;
            else if (event.kind === "delivered") row.delivered++;
            else if (event.accepted === 1) row.passed++;
            else row.returned++;
            rows.set(event.taskId, row);
          }
          const lines = ["# " + date + " 工作日志", "",
            ...Array.from(rows, ([id, row]) => "- " + code(row.title) + "（`" + code(id) + "`）："
              + ["执行结果 " + row.work + " 次", "审核通过 " + row.passed + " 次",
                "退回 " + row.returned + " 次", "已交付 " + row.delivered + " 次"].join("；") + "。"),
            ""];
          await mkdir(directory, { recursive: true, mode: 0o700 });
          const path = join(directory, date + ".md");
          const temporary = path + "." + randomUUID() + ".tmp";
          try {
            await writeFile(temporary, lines.join("\n"), { mode: 0o600 });
            await link(temporary, path)
              .catch((error: NodeJS.ErrnoException) => { if (error.code !== "EEXIST") throw error; });
          } finally {
            await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error;
            });
          }
          if (!lastRecorded || lastRecorded < date) lastRecorded = date;
          onWorkDay?.(date,saved.timezone);
        }
        inspected = date;
      });
    },
    async close() { await pending; }
  };
}

export type WorkLog = Awaited<ReturnType<typeof createWorkLog>>;
