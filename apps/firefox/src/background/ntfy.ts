import { apiFetch } from "@/shared/account";
import type { MessageMap } from "@/shared/messages";
import { withHostedSession } from "./hostedSession";

let channelCache: { accountId: string; expiresAt: number; result: Promise<string[]> } | undefined;

async function supported() {
  return (await chrome.runtime.getPlatformInfo()).os !== "android";
}

export async function listNtfyChannels({ accountId }: { accountId: string }) {
  if (!await supported()) return [];
  const now = Date.now();
  if (channelCache?.accountId === accountId && channelCache.expiresAt > now) return channelCache.result;

  const result = withHostedSession((account) => apiFetch<{ channels: string[] }>("/me/notifications/agent", {
    bearer: account.accessToken,
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(3000),
  }), { accountId }).then((response) => response.ok ? response.data.channels : []);
  channelCache = { accountId, expiresAt: now + 15_000, result };
  return result;
}

export async function sendNtfy({ accountId, ...payload }: MessageMap["sw:ntfy_send"]["request"]) {
  if (!await supported()) throw new Error("ntfy notifications are available on desktop.");
  const response = await withHostedSession((account) => apiFetch<{ sent: true; id: string }>("/me/notifications/send", {
    method: "POST",
    bearer: account.accessToken,
    credentials: "omit",
    redirect: "error",
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  }), { accountId });
  if (!response.ok) throw new Error(response.error);
  return response.data;
}
