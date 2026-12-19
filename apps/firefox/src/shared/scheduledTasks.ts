import { z } from "zod";

export const SCHEDULED_TASKS_FLAG = "xgoose.features.scheduledTasks";
export const SCHEDULED_TASKS_KEY = "xgoose.scheduledTasks";
export const SCHEDULED_TASKS_SECTION = "options.html#section-scheduled-tasks";
export const SCHEDULED_ALERT_PREFIX = "xgoose-scheduled:";
export const DEFAULT_MISSED_RUN_POLICY = "run_on_reopen";

const conditionSchema = z.object({
  selector: z.string().trim().min(1).optional(),
  code: z.string().trim().min(1).optional(),
  expression: z.string().trim().min(1).optional(),
  action: z.enum(["notify", "agent"]),
}).refine(trigger => !!(trigger.code || trigger.expression), "Provide the JavaScript condition.");

export const scheduledTaskFields = z.object({
  title: z.string().trim().min(1).max(100),
  url: z.string().trim().max(2048).url(),
  prompt: z.string().trim().min(1).max(8000),
  cron: z.string().trim().min(1).max(120),
  timezone: z.string().trim().min(1).max(100),
  keepTabOpen: z.boolean().optional(),
  notifyOnCompletion: z.boolean().optional(),
  ntfyChannels: z.array(z.string().trim().min(1).max(64)).nullable().optional(),
  notifyWhen: z.string().trim().min(1).max(1000).nullable().optional(),
  trigger: conditionSchema.nullable().optional(),
  missedRunPolicy: z.enum(["skip", "run_on_reopen"]).optional(),
});
export type ScheduledTaskFields = z.infer<typeof scheduledTaskFields>;
export type ScheduledTaskSave =
  | (Omit<ScheduledTaskFields, "timezone"> & { id?: string; timezone?: string; enabled?: boolean; sourceConversationId?: string; createAnother?: boolean; useDefaultNtfy?: boolean })
  | { id: string; patch: Partial<ScheduledTaskFields>; sourceConversationId?: string };

export type ScheduledNtfyDestination = { accountId: string; channelId: string; channelName: string };

export interface ScheduledTask extends ScheduledTaskFields {
  id: string;
  enabled: boolean;
  nextRunAt: number;
  conversationId?: string;
  createdInConversationId?: string;
  resolvedUrl?: string;
  ntfy?: ScheduledNtfyDestination;
  ntfyDestinations?: ScheduledNtfyDestination[];
  lastConditionMatched?: boolean;
  lastConditionMatchAt?: number;
  lastRun?: {
    id: string;
    finishedAt: number;
    result: ScheduledResult;
    alert: "pending" | "sent" | "unavailable" | "disabled";
    ntfyAlert?: "pending" | "sending" | "sent" | "unavailable";
  };
}

export function taskNtfyDestinations(task: ScheduledTask): ScheduledNtfyDestination[] {
  return task.ntfyDestinations ?? (task.ntfy ? [task.ntfy] : []);
}

export type ScheduledResult = {
  status: "completed" | "failed";
  text: string;
  condition?: "waiting" | "matched" | "unchanged";
  notificationDecision?: ScheduledNotificationDecision;
  notificationMessages?: string[];
  browserNotification?: { title: string; message: string };
};
export type ScheduledNotificationDecision = "send" | "skip";
export type ScheduledRun = Pick<ScheduledTask, "url" | "prompt" | "title" | "trigger" | "lastConditionMatched" | "conversationId" | "notifyWhen"> &
  { id: string; deadline: number; ntfyDestinations?: ScheduledNtfyDestination[] };

export function matchesTaskPage(expected: string, actual: string | undefined): boolean {
  return !!actual && URL.canParse(actual) && new URL(expected).href === new URL(actual).href;
}
export type ScheduledAuditEvent = {
  at: number;
  taskId: string;
  title: string;
  action: "created" | "updated" | "enabled" | "disabled" | "deleted" | "prepared" | "started" | "claimed" | "skipped" | "finished" | "alert" | "condition" | "notification_decision" | "chat_rebound";
  runId?: string;
  method?: "chat" | "temporary_tab" | "tab_opened" | "tab_reused" | "skip" | "ntfy";
  outcome?: "completed" | "failed" | "cancelled" | "sent" | "unavailable" | "retrying" | "disabled" | "waiting" | "matched" | "unchanged" | "send" | "skip" | "no_decision";
  reason?: string;
  detail?: string;
  durationMs?: number;
  channelName?: string;
};

export type ScheduledTaskList = { enabled: boolean; tasks: ScheduledTask[]; audit: ScheduledAuditEvent[]; runningTaskIds: string[] };

export async function scheduledTasksEnabled(): Promise<boolean> {
  return (await chrome.storage.local.get(SCHEDULED_TASKS_FLAG))[SCHEDULED_TASKS_FLAG] === true;
}
