import { defineTool } from "@xgoose/core";
import { z } from "zod";
import { ntfyPriorities, send, type NtfyAgentStatus } from "@/shared/messages";

export function createNtfyTool({ accountId, channels }: NtfyAgentStatus) {
  const channelIds = new Map(channels.map(({ id, name }) => [name, id]));
  const [first, ...rest] = channelIds.keys();
  if (!accountId || !first) return [];

  return [defineTool({
    name: "send_ntfy_notification",
    description: "Send a notification to one of the user's ntfy channels. Choose the channel by its name.",
    inputSchema: z.object({
      channel: z.enum([first, ...rest]),
      title: z.string().trim().min(1).max(80),
      message: z.string().trim().min(1).max(1000),
      priority: z.enum(ntfyPriorities).optional().describe("ntfy delivery priority. The default is normal."),
    }),
    label: () => "Send ntfy notification",
    execute: ({ channel, ...message }) => send("sw:ntfy_send", {
      accountId, channelId: channelIds.get(channel)!, channelName: channel, ...message,
    }),
  })];
}
