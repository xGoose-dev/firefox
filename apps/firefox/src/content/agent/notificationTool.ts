import {z} from "zod";
import {defineTool} from "@xgoose/core";
import {send} from "@/shared/messages";
import type { NotificationReceipt } from "@/shared/notifications";
export function createNotificationTool(runId:string,tabId?:number, defer?: (input: { title: string; message: string }) => void) {
  return defineTool({
    name:"emit_notification",
    description:"Send one browser notification for this task when the user should be alerted. Notifications are enabled by the user. Keep the message brief.",
    inputSchema:z.object({title:z.string().trim().min(1).max(80),message:z.string().trim().min(1).max(240)}),
    label:()=>"Notify user",
    execute: async (input): Promise<NotificationReceipt> => {
      if (!defer) return send("sw:notification_emit", { ...input, mode: "explicit", runId, tabId });
      defer(input);
      return { sent: false, reason: "queued" };
    },
  });
}
