import { defineTool } from "@xgoose/core";
import { z } from "zod";
import { send } from "@/shared/messages";

export function createNtfyTool(accountId: string | undefined, channels: string[]) {
  const [first, ...rest] = channels;
  if (!accountId || !first) return [];

  return [defineTool({
    name: "send_ntfy_notification",
    description: "Send a notification to one of the user's ntfy channels. Choose the channel by its name.",
    inputSchema: z.object({
      channel: z.enum([first, ...rest]),
      title: z.string().trim().min(1).max(80),
      message: z.string().trim().min(1).max(1000),
    }),
    label: () => "Send ntfy notification",
    execute: (input) => send("sw:ntfy_send", { accountId, ...input }),
  })];
}
