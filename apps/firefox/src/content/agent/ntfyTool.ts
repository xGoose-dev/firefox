import { defineTool } from "@xgoose/core";
import { z } from "zod";
import { ntfyPriorities, send, type NtfyAgentStatus } from "@/shared/messages";

import { NTFY_MARKDOWN_GUIDANCE } from "@/shared/ntfyMarkdown";

export function createNtfyTool({ accountId, channels }: NtfyAgentStatus, opts: {
  isSkipped?: () => boolean;
  scheduledRunId?: string;
}) {
  const channelIds = new Map(channels.map(({ id, name }) => [name, id]));
  const [first, ...rest] = channelIds.keys();
  if (!accountId || !first) return [];

  return [defineTool({
    name: "send_ntfy_notification",
    description: "Send through the user's configured xgoose ntfy channel. The channel name is a display label mapped to the user's private topic by this tool. For a conditional run, call this after the condition is met. A sent result is confirmed by ntfy. A queued result means delivery is still pending.",
    inputSchema: z.object({
      channel: z.enum([first, ...rest]),
      title: z.string().trim().min(1).max(80),
      message: z.string().trim().min(1).describe(NTFY_MARKDOWN_GUIDANCE),
      priority: z.enum(ntfyPriorities).optional().describe("ntfy delivery priority. The default is normal."),
    }),
    label: () => "Send ntfy notification",
    execute: async ({ channel, ...message }) => {
      if (opts.isSkipped?.()) return { skipped: true };
      const channelId = channelIds.get(channel)!;
      return send("sw:ntfy_send", { accountId, channelId, channelName: channel, ...message }, opts.scheduledRunId);
    },
  })];
}
