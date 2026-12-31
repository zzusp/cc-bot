import type { Receipt, Task } from "./ledger/types.ts";

export function retainedOperationDeadline(task: Task | undefined, workEventId: string, receipt?: Receipt): string | undefined {
  if (task?.phase !== "running" || task.candidateEventId !== workEventId) return;
  const wait = task.followUp?.plan;
  if (wait?.kind === "person") return wait.checkAt;
  const authorization = task.work?.eventId === workEventId && task.work.operation?.authorization;
  if (!authorization) return;
  // The native owner is independent of delivery reconciliation. An approved attempt
  // must not lose its process just because its channel receipt is still pending.
  if ((receipt?.outcome === "unknown" && receipt.assistance) || task.interruption?.reason === "disconnected") return authorization.expiresAt;
}
