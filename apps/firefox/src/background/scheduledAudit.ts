import { recordEvent } from "@/shared/analytics";
import type { ScheduledAuditEvent } from "@/shared/scheduledTasks";

const AUDIT_LIMIT = 250;

export function appendScheduledAudit(
  history: ScheduledAuditEvent[] | undefined,
  event: Omit<ScheduledAuditEvent, "at">,
): ScheduledAuditEvent[] {
  recordEvent(`scheduled_task_${event.action}`, {
    target: event.taskId,
    ...(event.runId ? { flow_id: event.runId } : {}),
    ...(event.method ? { method: event.method } : {}),
    ...(event.outcome ? { outcome: event.outcome } : {}),
    ...(event.durationMs !== undefined ? { duration_ms: event.durationMs } : {}),
    ...(event.reason ? { reason: event.reason } : {}),
  });
  return [...(history ?? []).slice(-(AUDIT_LIMIT - 1)), { ...event, at: Date.now() }];
}
