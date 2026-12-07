import { z } from "zod";
import { apiFetch, getAccount } from "@/shared/account";
import type { MessageMap, NtfyAgentStatus } from "@/shared/messages";
import { withHostedSession } from "./hostedSession";

const ntfyChannelsSchema = z.object({ channels: z.array(z.object({ id: z.string(), name: z.string() })) });

let channelCache: { accountId: string; expiresAt: number; result: Promise<NtfyAgentStatus> } | undefined;

async function supported() {
  return (await chrome.runtime.getPlatformInfo()).os !== "android";
}

export async function listNtfyChannels(): Promise<NtfyAgentStatus> {
  if (!await supported()) return { channels: [] };
  const account = await getAccount();
  const now = Date.now();
  if (!account) return { channels: [] };

  const accountId = account.user.id;
  if (channelCache?.accountId === accountId && channelCache.expiresAt > now) return channelCache.result;
  const result = withHostedSession((session) => apiFetch<unknown>("/me/notifications/agent", {
    bearer: session.accessToken,
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(1400),
  }), { accountId }).then((response) => {
    const parsed = ntfyChannelsSchema.safeParse(response.ok ? response.data : null);
    return parsed.success ? { accountId, channels: parsed.data.channels } : { channels: [] };
  });
  channelCache = { accountId, expiresAt: now + 15_000, result };
  return result;
}

function notificationSource(sender: chrome.runtime.MessageSender) {
  const source = { browser: "firefox", locale: navigator.language };
  const rawUrl = sender.url ?? sender.tab?.url;
  if (!rawUrl || !URL.canParse(rawUrl)) return source;
  const url = new URL(rawUrl);
  const host = url.hostname.replace(/\.$/, "");
  if (!/^https?:$/.test(url.protocol) || host.length > 253 || !host.includes(".") ||
    /^\d+(?:\.\d+){3}$/.test(host) || /\.(?:local|localhost|internal|home\.arpa)$/.test(host)) return source;
  url.username = url.password = url.search = url.hash = "";
  if (url.href.length > 2048) return source;
  const pageTitle = sender.tab?.url === rawUrl
    ? sender.tab.title?.replace(/\s+/g, " ").trim().slice(0, 160)
    : undefined;
  return { ...source, url: url.href, pageTitle };
}

export async function sendNtfy(
  { accountId, ...payload }: MessageMap["sw:ntfy_send"]["request"],
  sender: chrome.runtime.MessageSender,
) {
  if (!await supported()) throw new Error("ntfy notifications are available on desktop.");
  const response = await withHostedSession((account) => apiFetch<{ sent: true; id: string }>("/me/notifications/send", {
    method: "POST",
    bearer: account.accessToken,
    credentials: "omit",
    redirect: "error",
    body: JSON.stringify({ ...payload, source: notificationSource(sender) }),
    signal: AbortSignal.timeout(8000),
  }), { accountId });
  if (!response.ok) {
    if (response.status === 409) channelCache = undefined;
    throw new Error(response.error);
  }
  return response.data;
}
