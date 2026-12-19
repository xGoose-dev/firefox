import { defineTool } from "@xgoose/core";
import { send } from "@/shared/messages";
import { scheduledTaskFields, taskNtfyDestinations, type ScheduledNotificationDecision, type ScheduledTask } from "@/shared/scheduledTasks";
import { scheduledTimeZoneOverride } from "@/shared/scheduledTimeZone";
import { z } from "zod";

export const scheduledTaskInstructions = `# Scheduled tasks
Before creating or changing a scheduled task, call list_scheduled_tasks. Compare the requested website, purpose, schedule, and notification conditions with the existing tasks.
If an equivalent task exists, report that task and its status without creating another. If the user wants to change an existing task, call update_scheduled_task with its ID and only the requested changes. If the task cannot be identified, report what you found and ask which task they mean before creating anything.
Use schedule_task only for a distinct new task. Set createAnother only if the user explicitly requests a separate task. When the user asks to delete a task, list the existing tasks and use delete_scheduled_task with the matching ID. Confirm the result using the tool receipt.`;

function taskReceipt(task: ScheduledTask) {
  const { id, title, url, cron, timezone, missedRunPolicy, keepTabOpen, trigger,
    notifyWhen, notifyOnCompletion, enabled, nextRunAt } = task;
  return { id, title, url, cron, timezone, missedRunPolicy, keepTabOpen, trigger,
    ntfyChannels: taskNtfyDestinations(task).map(channel => channel.channelName),
    notifyWhen, notifyOnCompletion, enabled, nextRunAt: new Date(nextRunAt).toISOString() };
}

export function createScheduledTaskTools(sourceConversationId?: string, userText?: string) {
  const create = defineTool({
    name: "schedule_task",
    description: "Create a distinct recurring website task after checking list_scheduled_tasks for an equivalent one. For changes to an existing task, use update_scheduled_task. Use five-field cron with the requested clock time. A JavaScript condition can send directly to ntfy or continue in the chat when matched.",
    inputSchema: scheduledTaskFields.extend({
      url: scheduledTaskFields.shape.url.optional().describe("Website URL. Omit it to use the current page."),
      timezone: scheduledTaskFields.shape.timezone.optional().describe("Time zone explicitly specified by the user. Times without a named zone use the browser's local time."),
      createAnother: z.boolean().optional().describe("Set true only when the user explicitly asks for a separate additional schedule for a website or chat that already has one."),
      ntfyChannels: scheduledTaskFields.shape.ntfyChannels.describe("Omit to use the account's default ntfy channel. Pass names only for channels the user selects, or null if the user asks for no ntfy notifications."),
      notifyWhen: scheduledTaskFields.shape.notifyWhen.describe("Condition stated by the user that the Agent should verify against the page before sending a browser or ntfy notification. Omit for automatic delivery. Use the JS trigger alone for direct JavaScript notifications."),
      trigger: scheduledTaskFields.shape.trigger.describe("Optional JavaScript condition. Supply async-capable code as a function body with return. It runs in the page and can use document, fetch, signal, previouslyMatched, and snapshot. An optional selector populates snapshot. Return false, true, a message, or an array of messages. The notify action sends the returned messages (or the saved message for true). The agent action runs the prompt on match."),
      keepTabOpen: scheduledTaskFields.shape.keepTabOpen.describe("When enabled, prepare the target tab ahead of the first run and protect it from browser tab discarding. Default: false."),
      notifyOnCompletion: scheduledTaskFields.shape.notifyOnCompletion.describe("Enable browser notifications, subject to any notification condition. Default: true. If the user asks for no notifications, set this to false and ntfyChannels to null."),
      missedRunPolicy: scheduledTaskFields.shape.missedRunPolicy.describe("Use skip if the user wants to skip times when the browser is closed, or run_on_reopen to run once when it opens again. Default: run_on_reopen."),
    }),
    label: () => "Schedule website task",
    execute: async (input) => {
      const task = await send("sw:scheduled_save", {
        ...input,
        sourceConversationId,
        url: input.url ?? location.href,
        timezone: scheduledTimeZoneOverride(userText, input.timezone),
      });
      const receipt = taskReceipt(task);
      return input.ntfyChannels === undefined && !receipt.ntfyChannels.length
        ? { ...receipt, ntfySetup: "Enable ntfy in xgoose settings, then choose a channel for this task." }
        : receipt;
    },
  });
  const list = defineTool({
    name: "list_scheduled_tasks",
    description: "List all saved scheduled tasks in this browser profile, including paused tasks and tasks from other pages or chats. Entries with canUpdate set to true can be updated or deleted here. Call before creating, updating, or deleting a schedule.",
    inputSchema: z.object({}),
    label: () => "Find scheduled tasks",
    execute: () => send("sw:scheduled_agent_list", { sourceConversationId }),
  });
  const update = defineTool({
    name: "update_scheduled_task",
    description: "Update an existing task whose listed entry has canUpdate set to true. Pass its ID and only the fields the user asked to change. All omitted fields are preserved. Use null to clear ntfyChannels, trigger, or notifyWhen.",
    inputSchema: z.object({
      id: z.string().uuid().describe("The existing task ID returned by list_scheduled_tasks."),
      patch: scheduledTaskFields.partial().strict().describe("Only the changes the user requested. Use five-field cron. Include a new time zone only when the user explicitly requests one."),
    }),
    label: () => "Update scheduled task",
    execute: async ({ id, patch: { timezone, ...patch } }) => {
      const override = timezone && scheduledTimeZoneOverride(userText, timezone);
      return taskReceipt(await send("sw:scheduled_save", { id, patch: override ? { ...patch, timezone: override } : patch, sourceConversationId }));
    },
  });
  const remove = defineTool({
    name: "delete_scheduled_task",
    description: "Permanently delete a scheduled task the user asked to remove. Use the ID returned by list_scheduled_tasks for a matching entry with canUpdate set to true.",
    inputSchema: z.object({ id: z.string().uuid().describe("The existing task ID returned by list_scheduled_tasks.") }),
    label: () => "Delete scheduled task",
    execute: ({ id }) => send("sw:scheduled_delete", { id, sourceConversationId }),
  });
  return [create, list, update, remove];
}

export function createScheduledNotificationDecisionTool(record: (decision: ScheduledNotificationDecision) => void) {
  return defineTool({
    name: "set_scheduled_notification",
    description: "Record the notification decision for this scheduled run after checking the user's condition. Choose skip if the condition is unmet or cannot be verified. The scheduler handles delivery after the run finishes.",
    inputSchema: z.object({ decision: z.enum(["send", "skip"]) }),
    label: ({ decision }) => decision === "send" ? "Notify after this run" : "Keep this run silent",
    execute: async ({ decision }) => {
      record(decision);
      return { decision };
    },
  });
}
