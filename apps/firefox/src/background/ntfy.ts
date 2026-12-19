import { z } from "zod";
import { apiFetch, getAccount } from "@/shared/account";
import type { MessageMap, NtfyAgentStatus } from "@/shared/messages";
import type { ScheduledNtfyDestination } from "@/shared/scheduledTasks";
import { withHostedSession } from "./hostedSession";

const ntfyChannelsSchema = z.object({
  channels: z.array(z.object({ id: z.string(), name: z.string() })),
  messageMaxBytes: z.number().int().min(1000).optional(),
});
const channelSchema = z.object({ id: z.string().uuid(), name: z.string(), topic: z.string().uuid() });
const validationDetail = z.object({ fieldErrors: z.record(z.string(), z.array(z.string())), formErrors: z.array(z.string()) });
const settingsSchema = z.discriminatedUnion("enabled", [
  z.object({ available: z.boolean(), enabled: z.literal(false) }),
  z.object({
    available: z.literal(true),
    enabled: z.literal(true),
    server: z.string().url().startsWith("https://"),
    channels: z.array(channelSchema),
  }),
]);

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
    return parsed.success ? { accountId, ...parsed.data } : { channels: [] };
  });
  channelCache = { accountId, expiresAt: now + 15_000, result };
  return result;
}

async function requestNtfy(
  accountId: string,
  path: string,
  method: "GET" | "PUT" | "POST" | "PATCH",
  payload?: object,
) {
  const response = await withHostedSession(account => apiFetch(path, {
    method,
    bearer: account.accessToken,
    credentials: "omit",
    redirect: "error",
    body: payload ? JSON.stringify(payload) : undefined,
    signal: AbortSignal.timeout(8000),
  }), { accountId });
  if (response.ok && method !== "GET") channelCache = undefined;
  return response;
}

async function manageNtfy(
  sender: chrome.runtime.MessageSender,
  ...request: Parameters<typeof requestNtfy>
) {
  if (sender.url?.split(/[?#]/)[0] !== chrome.runtime.getURL("options.html")) {
    throw new Error("Manage ntfy in xgoose settings.");
  }
  if (!await supported()) throw new Error("ntfy notifications are available on desktop.");
  const response = await requestNtfy(...request);
  if (!response.ok) throw new Error(response.error);
  return response.data;
}

export async function ntfySettings(
  { accountId, enabled }: MessageMap["sw:ntfy_settings"]["request"],
  sender: chrome.runtime.MessageSender,
) {
  const path = "/me/notifications";
  const data = enabled === undefined
    ? await manageNtfy(sender, accountId, path, "GET")
    : await manageNtfy(sender, accountId, path, "PUT", { enabled });
  return settingsSchema.parse(data);
}

export async function saveNtfyChannel(
  { accountId, name, channelId }: MessageMap["sw:ntfy_save_channel"]["request"],
  sender: chrome.runtime.MessageSender,
) {
  const data = await manageNtfy(sender, accountId, "/me/notifications/channels",
    channelId ? "PATCH" : "POST", channelId ? { name, channelId } : { name });
  return channelSchema.parse(data);
}

export async function defaultScheduledNtfyDestinations(): Promise<ScheduledNtfyDestination[]> {
  if (!await supported()) return [];
  const accountId = (await getAccount())?.user.id;
  if (!accountId) return [];
  const readSettings = async () => {
    const response = await requestNtfy(accountId, "/me/notifications", "GET");
    if (!response.ok) throw new Error(response.error);
    return settingsSchema.parse(response.data);
  };
  const settings = await readSettings();
  if (!settings.enabled) return [];

  let channel = settings.channels[0];
  if (!channel) {
    const response = await requestNtfy(accountId, "/me/notifications/channels", "POST", { name: "Scheduled tasks" });
    if (response.ok) channel = channelSchema.parse(response.data);
    else {
      if (response.status !== 409) throw new Error(response.error);
      const updated = await readSettings();
      if (!updated.enabled) return [];
      channel = updated.channels[0];
      if (!channel) throw new Error(response.error);
    }
  }
  return [{ accountId, channelId: channel.id, channelName: channel.name }];
}

export function notificationSource(sender: chrome.runtime.MessageSender) {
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

export type NtfyPush = MessageMap["sw:ntfy_send"]["request"];
export type NtfySource = ReturnType<typeof notificationSource>;

export class NtfyRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export async function publishNtfy(
  { accountId, channelId, channelName, title, message, priority }: NtfyPush,
  source: NtfySource,
) {
  if (!await supported()) throw new Error("ntfy notifications are available on desktop.");
  const response = await withHostedSession((account) => apiFetch<{ sent: true; id: string }>("/me/notifications/send", {
    method: "POST",
    bearer: account.accessToken,
    credentials: "omit",
    redirect: "error",
    body: JSON.stringify({ channelId, channelName, title, message, priority, source }),
    signal: AbortSignal.timeout(8000),
  }), { accountId });
  if (!response.ok) {
    if (response.status === 409) channelCache = undefined;
    const detail = validationDetail.safeParse(response.detail);
    const fields = detail.success ? [
      ...Object.keys(detail.data.fieldErrors),
      ...(detail.data.formErrors.length ? ["request format"] : []),
    ] : [];
    const summary = fields.length ? `${response.error} (${fields.join(", ")})` : response.error;
    throw new NtfyRequestError(summary, response.status);
  }
  return response.data;
}
