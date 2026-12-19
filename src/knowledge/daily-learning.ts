import type { DatabaseSync } from "node:sqlite";
import type { LedgerEvent } from "../ledger/types.ts";
import { sensitive, type Observation } from "./history.ts";

export type ReviewDay = { date: string; timezone: string };
const dayMs = 86_400_000;

function confirmedBotChange(scope: string, finding: string) {
  if (!/\b(?:cc[- ]?bot|night[- ]?bot|bot)\b|小小鹏/i.test(scope + " " + finding)) return false;
  // A change proposal is useful as a task observation, not as authority over current memory.
  if (/尚未|未部署|未上线|未生效|待部署|待上线|待生效|部署失败|仅提交|沿用现行|not (?:yet )?(?:deployed|live|active|verified|effective)|(?:pending|awaiting) (?:deployment|rollout)|deployment failed|no (?:deployment|rollout)/i.test(finding)) return false;
  const deployed = /已(?:部署|上线|生效)|\b(?:deployed|rolled out|is (?:now )?(?:live|active|effective))\b/i.test(finding);
  const readBack = /运行态|在役|已验证|已核对|回读|实测|\b(?:runtime|verified|readback|read back|running)\b/i.test(finding);
  const revision = /\b(?:commit|sha|digest|revision|main)\b|提交版本|在役版本|镜像摘要|设定版本/i.test(finding);
  return deployed && readBack && revision;
}

export function dailyEvidence(db: DatabaseSync, { date, timezone }: ReviewDay): Observation[] {
  const clock = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone === "local" ? undefined : timezone,
    year: "numeric", month: "2-digit", day: "2-digit",
  });
  const sameDay = (at: string) => {
    const parts = clock.formatToParts(new Date(at));
    return ["year", "month", "day"].map(part => parts.find(p => p.type === part)?.value).join("-") === date;
  };
  const nominal = Date.parse(date + "T00:00:00.000Z");
  const rows = db.prepare(
    "SELECT e.task_id AS task, e.body, json_extract(t.body,'$.title') AS title FROM task_events e " +
    "JOIN tasks t ON t.id=e.task_id WHERE json_extract(e.body,'$.at')>=? AND json_extract(e.body,'$.at')<? " +
    "AND json_extract(e.body,'$.kind') IN ('work-complete','review','interrupted','delivered','close') ORDER BY e.seq"
  ).all(new Date(nominal - dayMs).toISOString(), new Date(nominal + 2 * dayMs).toISOString()) as
    {task: string; body: string; title: string | null}[];

  const tasks = new Map<string, {title: string | null; events: LedgerEvent[]}>();
  for (const row of rows) {
    const event = JSON.parse(row.body) as LedgerEvent;
    if (!event.at || !sameDay(event.at)) continue;
    const task = tasks.get(row.task) ?? {title:row.title,events:[]};
    task.events.push(event);
    tasks.set(row.task,task);
  }
  const safe = (text: string | undefined) => text?.trim() && !sensitive.test(text)
    ? text.replace(/\s+/g," ").trim().slice(0,480) : undefined;
  const observations = Array.from(tasks, ([task, { title, events }]) => {
    const accepted = events.findLast(e=>e.kind==="review" && e.accepted);
    const finding = accepted?.kind==="review"
      ? events.find(e=>e.kind==="work-complete" && e.id===accepted.workEventId)
      : undefined;
    const checked = finding?.kind==="work-complete" && !finding.operation?.authorization
      ? safe(finding.result) : undefined;
    const failureKinds = [...new Set(events.flatMap(e=>e.kind==="interrupted" ? [e.reason] : []))];
    const rework = events.findLast(e=>e.kind==="review" && !e.accepted);
    const feedback = rework?.kind==="review" ? safe(rework.reason) : undefined;
    const delivered = events.some(e=>e.kind==="delivered");
    const scope = safe(title ?? undefined);
    const lines = [
      scope && "Task: " + scope,
      checked && "Finding accepted by Review: " + checked,
      feedback && "Review found a gap: " + feedback,
      failureKinds.length && "Recorded interruption types: " + failureKinds.join(", "),
      delivered && "Ledger confirmed delivery.",
    ].filter(Boolean);
    return checked || feedback || failureKinds.length ? {
      id: task, kind: checked && confirmedBotChange(scope ?? "", checked) ? "daily-bot-change" : "daily-task", text: lines.join("\n"), cross: failureKinds.length > 0 || !!feedback,
      at: events.at(-1)?.at ?? "",
    } : undefined;
  }).filter(x=>x!==undefined);
  // Give both rework and ordinary successful tasks room in the bounded daily sample.
  const byRecency = (a: typeof observations[number],b: typeof observations[number]) => b.at.localeCompare(a.at);
  const rework = observations.filter(x=>x.cross).sort(byRecency);
  const ordinary = observations.filter(x=>!x.cross).sort(byRecency);
  const picked = [...rework.slice(0,6), ...ordinary.slice(0,6), ...rework.slice(6), ...ordinary.slice(6)].slice(0,12);
  return picked.map(({id,kind,text})=>({id,kind,text}));
}

