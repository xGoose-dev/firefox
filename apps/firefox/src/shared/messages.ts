// Typed RPC envelopes between content scripts, background SW, popup, and
// options. Mirrors xgoose-safari/src/shared/messages.ts shape (kind +
// payload + Envelope) — sharing the wire shape means the skill tools and
// options-page code can be ported with minimal diffs.
//
// Unlike safari, the Chrome host:
//   - uses chrome.runtime.connect for streaming fetch (port-based, not
//     RPC), so `sw:proxy_fetch_stream_open` only ACKs the port handshake
//   - has the same skill registry + account message set as safari
//
// The MAIN-world DOM tools (page_info, read_page, …) go through the
// @xgoose/page-controller bridge directly rather than via SW routing,
// so there are no `cs:page_info` / `cs:console_logs` envelopes here.

import {withDeadline} from "./deadline";
import type { Account } from "./account";
import type {MemoryCommand} from "@/background/memory";
import type { LoginState } from "@/background/account";
import type { Provider, RegistrySkill, UserSkill } from "./types";

export type HeaderBag = Record<string, string>;

export const ntfyPriorities = ["low", "normal", "high", "urgent"] as const;

export type NtfyAgentChannel = { id: string; name: string };
export type NtfyAgentStatus = { accountId?: string; channels: NtfyAgentChannel[]; messageMaxBytes?: number };
export type NtfyChannel = NtfyAgentChannel & { topic: string };
export type NtfySettings =
  | { available: boolean; enabled: false }
  | { available: true; enabled: true; server: string; channels: NtfyChannel[] };

export type MessageMap = {
  "sw:ntfy_settings": { request: { accountId: string; enabled?: boolean }; response: NtfySettings };
  "sw:ntfy_save_channel": { request: { accountId: string; name: string; channelId?: string }; response: NtfyChannel };
  "sw:ntfy_channels": { request: void; response: NtfyAgentStatus };
  "sw:ntfy_send": {
    request: {
      accountId: string;
      channelId: string;
      channelName: string;
      title: string;
      message: string;
      priority?: typeof ntfyPriorities[number];
    };
    response: { sent: true; id: string } | { queued: true; id: string };
  };
  "sw:scheduled_list": { request: void; response: import("./scheduledTasks").ScheduledTaskList };
  "sw:scheduled_agent_list": {
    request: { sourceConversationId?: string };
    response: (Pick<import("./scheduledTasks").ScheduledTask, "id" | "title" | "url" | "cron" | "timezone" | "enabled" | "ntfyChannels"> &
      { canUpdate: boolean; prompt?: string; notifyWhen?: import("./scheduledTasks").ScheduledTask["notifyWhen"];
        trigger?: import("./scheduledTasks").ScheduledTask["trigger"] })[];
  };
  "sw:scheduled_flag": { request: { enabled: boolean }; response: void };
  "sw:scheduled_save": {
    request: import("./scheduledTasks").ScheduledTaskSave;
    response: import("./scheduledTasks").ScheduledTask;
  };
  "sw:scheduled_delete": {
    request: { id: string; sourceConversationId?: string };
    response: { id: string; deleted: false } | { id: string; deleted: true; title: string };
  };
  "sw:scheduled_enabled": { request: { id: string; enabled: boolean }; response: void };
  "sw:scheduled_run_now": { request: { id: string; sourceConversationId?: string }; response: void };
  "sw:scheduled_claim": { request: { id: string; documentId: string }; response: import("./scheduledTasks").ScheduledRun | null };
  "sw:scheduled_bind_chat": { request: { id: string; conversationId: string }; response: void };
  "sw:scheduled_tab_ready": { request: void; response: void };
  "sw:scheduled_finish": {
    request: { id: string; result: import("./scheduledTasks").ScheduledResult; pageUrl?: string };
    response: void;
  };
  "cs:scheduled_ping": { request: { url: string }; response: { conversationId: string | null; documentId: string } | null };
  "cs:scheduled_start": { request: { id: string; url: string }; response: boolean };
  "cs:scheduled_cancel": { request: { id: string }; response: void };
  "cs:external": {request:{op:"info"|"tools"|"call";documentId?:string;name?:string;arguments?:unknown;requestId?:string;ifVersion?:string};response:any};
  "sw:search_web": {request:{query:string;requestId:string;accountId:string};response:import("./search").SearchReply};
  "sw:search_abort": {request:{requestId:string};response:void};
  "sw:notification_status": {request:void;response:{supported:boolean;enabled:boolean}};
  "sw:notification_emit": {request:import("./notifications").NotificationRequest;response:import("./notifications").NotificationReceipt};
  "sw:peer": {request: import("./peers").PeerRequest; response: import("./peers").PeerReply};
  'sw:capture_page': {request:{requestId:string;tabId?:number;selector?:string;fullPage?:boolean};response:import('@/shared/imageParts').PreparedImage[]};
  'sw:capture_abort': {request:{requestId:string};response:void};
  'sw:read_images': {request:{urls:string[];maxParts?:number};response:import('@/background/images').ImageReadResult[]};
  'sw:nga_images': {request:{urls:string[]};response:import('@/background/ngaImages').NgaImageResult[]};
  "sw:user_scripts_status": {request:void;response:{enabled:boolean}};
  "sw:open_user_scripts_setup": {request:{guide?:boolean};response:void};
  "sw:substack_read": {
    request: import("./substackReadBridge").SubstackReadRequest;
    response: import("./substackReadBridge").SubstackReadReply;
  };
  "sw:hosted_status": { request: { claim?: boolean; useHosted?: boolean }; response: Awaited<ReturnType<typeof import("@/background/hosted").hostedStatus>> };
  "sw:claim_skill_notice": { request: void; response: boolean };
  "sw:skill_updates": {request:{check?:boolean};response:import("@/background/skillUpdates").UpdateState};
  "sw:update_skill": {request:import("@/background/skillUpdates").SkillUpdate;response:void};
  "sw:skill_catalog": {request:void;response:import("@/background/catalog").CatalogSkill[]};
  "sw:install_catalog_skill": {request:{slug:string;version:string};response:void};
  "sw:open_skill_catalog": {request:{slugs:string[]};response:void};

  "sw:transcript_event": { request: import("@/background/sessionDb").JournalEvent; response: void };
  "sw:consent_get": { request: void; response: {hosted:boolean;byok:boolean} };
  "sw:consent_set": { request: {hosted:boolean;byok:boolean}; response: {hosted:boolean;byok:boolean} };

  "sw:reconcile_skills": { request: void; response: void };
  "sw:session": { request: { op: "list" | "get" | "save" | "delete" | "is_deleted" | "event" | "events"; id?: string; value?: any }; response: any };
  "sw:page_exec": { request: { code: string; args?: unknown[]; timeoutMs?: number; execId: string }; response: any };
  "sw:page_abort": { request: { execId: string }; response: void };

  // ── skill registry (background → caller) ─────────────────────────────
  "sw:list_skills": {
    request: void;
    response: Array<
      RegistrySkill & { enabled: boolean; userAuthored: boolean }
    >;
  };
  "sw:active_skills_for_url": {
    request: { url: string };
    response: RegistrySkill[];
  };
  "sw:get_disabled_skills": { request: void; response: string[] };
  "sw:set_skill_disabled": {
    request: { name: string; disabled: boolean };
    response: { ok: true };
  };

  // ── user-skill CRUD ──────────────────────────────────────────────────
  "sw:list_user_skills": { request: void; response: UserSkill[] };
  "sw:get_user_skill": {
    request: { name: string };
    response: UserSkill | null;
  };
  "sw:save_user_skill": {
    request: { skill: UserSkill };
    response: { ok: true };
  };
  "sw:delete_user_skill": { request: { name: string }; response: { ok: true } };

  "sw:get_skill_source": {
    request: { name: string };
    response:
      | { ok: true; source: string; origin: "user" | "builtin" }
      | { ok: false; error: string };
  };

  "sw:edit_skill": {
    request: { name: string; source: string };
    response:
      | {
          ok: true;
          name: string;
          namespace: string;
          version: string;
          bodyChanged: boolean;
        }
      | { ok: false; error: string };
  };

  // ── install page handoff ─────────────────────────────────────────────
  // Stash the raw `.xgs.js` source in `chrome.storage.session` keyed by a
  // one-shot uuid so the content script can navigate the tab to the
  // extension-served install page without forcing the install page to
  // re-fetch the source (which would re-trigger the content script and
  // any auth headers the original navigation had).
  "sw:stash_install_source": {
    request: { source: string; originUrl?: string };
    response: { ok: true; key: string } | { ok: false; error: string };
  };
  // Convenience for the content script: stash the source AND swap the
  // current tab to `install.html?stash=<key>` in one round-trip.
  "sw:open_install_page": {
    request: { source: string; originUrl?: string };
    response: { ok: true } | { ok: false; error: string };
  };
  "sw:open_install_url": {
    request: { sourceUrl: string; originUrl?: string };
    response: { ok: true } | { ok: false; error: string };
  };

  // ── provider fetch proxy (one-shot + streaming) ──────────────────────
  "sw:proxy_fetch": {
    request: { url: string; method: string; headers: HeaderBag; body?: string; hostedAccountId?: string };
    response:
      | { ok: true; status: number; headers: HeaderBag; body: string }
      | { ok: false; error: string };
  };
  "sw:proxy_fetch_stream_open": {
    request: {
      hostedAccountId?: string;
      streamId: string;
      url: string;
      method: string;
      headers: HeaderBag;
      body?: string;
    };
    response: { ok: true } | { ok: false; error: string };
  };

  // ── xgoose cloud account (email confirmation login) ─────────────────────────
  /** Returns the currently-persisted account, or null when signed out. */
  "sw:account_get": { request: void; response: Account | null };
  "sw:memory": {request: MemoryCommand; response: string};
  /**
   * Returns the current login flow status. `phase` mirrors RFC-8628
   * vocabulary plus an `idle` sentinel for "no flow in progress". Use
   * this from the UI to render a polling spinner.
   */
  "sw:account_login_state": { request: void; response: LoginState };
  /**
   * Start email confirmation login. Without an email, the legacy device flow opens a tab and
   * begins polling. Safe to call multiple times — returns the existing
   * flow if one is already in progress.
   */
  "sw:account_cancel_login": { request: void; response: LoginState };
  "sw:account_start_login": { request: {email:string} | void; response: LoginState };
  /** Force one extra poll (in addition to the timer-driven polling loop). */
  "sw:account_poll_now": { request: void; response: LoginState };
  /** Revoke server session + wipe local account state. */
  "sw:account_logout": { request: void; response: { ok: true } };
  /** Manually rotate the access/refresh tokens. */
  "sw:account_refresh": { request: void; response: Account | null };
  /**
   * Fetch the list of models the signed-in user can call through the
   * xgoose-hosted AI gateway. Backed by `GET /ai/v1/models` on the
   * xgoose-web worker (which mirrors LiteLLM's catalogue). Cached
   * server-side for 5 min so it's safe to call from the options page
   * on every render.
   */
  "sw:list_xgoose_models": {
    request: { refresh?: boolean };
    response:
      | { ok: true; models: string[]; defaultModel?: string; contextWindows?: Record<string,number> }
      | { ok: false; error: string; signedIn: boolean };
  };

  /**
   * Validate a user-supplied provider API key by issuing a lightweight
   * `GET /models` call against the relevant provider:
   *   - `gemini`         → https://generativelanguage.googleapis.com/v1beta/models
   *   - `gemini-litellm` → <baseUrl>/v1beta/models (proxy must speak Google REST)
   *   - `openai-compat`  → <baseUrl>/v1/models (baseUrl auto-normalised, same
   *                        rule as `createModel` in @xgoose/core: add /v1 if
   *                        missing, strip trailing slashes)
   *
   * Returns the model count on success so the UI can confirm we hit a real
   * provider (and not e.g. a 200 from a captive-portal page). The
   * `xgoose-hosted` provider has no user-supplied key — its credential is
   * the signed-in account token. Its test sends a small chat request to verify
   * actual inference and trial readiness, not just model discovery.
   */
  "sw:test_api_key": {
    request: { provider: Provider; apiKey: string; baseUrl: string; model?: string };
    response:
      | { ok: true; message: string; modelCount: number | null }
      | { ok: false; error: string };
  };

  // ── popup / options ──────────────────────────────────────────────────
  "sw:open_options": { request: void; response: void };
  "sw:get_page_info": {
    request: void;
    response: { url: string; title: string } | null;
  };
  "sw:toggle_panel": { request: void; response: { ok: true } };
  "sw:inject_page_bridge": {
    request: void;
    response: { ok: true } | { ok: false; error: string };
  };

  // ── skill injection (Chrome-specific) ────────────────────────────────
  // Files are extension-relative paths (e.g. 'skills/aa-awards.xgs.js')
  // that the SW resolves with chrome.scripting.executeScript({world:'MAIN'}).
  "sw:skill_snapshot": {
    request: void;
    response: Record<string, {functions?: Record<string, any>; instructions?: string}>;
  };
  "sw:inject_skill_files": {
    request: { files: string[] };
    response: { ok: true } | { ok: false; error: string };
  };
  // User skills always use chrome.userScripts.execute in the sender document;
  // enabling Allow User Scripts is required for dynamic source.
  "sw:inject_skill_code": {
    request: { code: string };
    response: { ok: true } | { ok: false; error: string };
  };
  // Direct skill function invocation. The SW reaches into the MAIN world
  // via `chrome.scripting.executeScript({func, args})` — Chrome serializes
  // the func and its args natively (no blob URL, no eval), so strict-CSP
  // pages like global.americanexpress.com (no `unsafe-eval`, no `blob:` in
  // script-src) can still call skill functions through the agent's
  // `skill_call` tool.
  "sw:skill_invoke": {
    request: {
      namespace: string;
      functionName: string;
      args: unknown;
      timeoutMs?: number;
    };
    response:
      | { ok: true; result: unknown }
      | { ok: false; error: string; stack?: string }
      | {
          ok: false;
          notLoaded: true;
          namespace: string;
        }
      | {
          ok: false;
          fnMissing: true;
          namespace: string;
          function: string;
          available: string[];
        };
  };

  // ── analytics (UI contexts → background) ─────────────────────────────
  // Forward a funnel event to the background worker, which batches + flushes
  // to the worker's GA4 Measurement Protocol proxy. Fire-and-forget.
  "sw:track": {
    request: {
      event: string;
      params?: Record<string, string | number | boolean>;
      device?: {language?:string;screen_resolution?:string};
    };
    response: void;
  };

  // ── background → content script push (per-tab) ───────────────────────
  "cs:set_active_skills": {
    request: { skills: RegistrySkill[] };
    response: void;
  };
  "cs:toggle_panel": { request: void; response: void };
};

export type MessageKey = keyof MessageMap;

export type Envelope<K extends MessageKey = MessageKey> = {
  kind: K;
  payload: MessageMap[K]["request"];
  // Internal correlation never goes into the ntfy publish payload.
  scheduledRunId?: K extends "sw:ntfy_send" ? string : never;
};

export async function send<K extends MessageKey>(
  kind: K,
  payload: MessageMap[K]["request"],
  scheduledRunId?: Envelope<K>["scheduledRunId"],
): Promise<MessageMap[K]["response"]> {
  const envelope: Envelope<K> = { kind, payload, ...(scheduledRunId && { scheduledRunId }) };
  const request = chrome.runtime.sendMessage(envelope);
  // These control/storage calls must settle before a chat can start or finish.
  // Leave long-running tools and provider streams on their own deadlines.
  const peerOperation = kind === "sw:peer" ? (payload as MessageMap["sw:peer"]["request"]).operation.op : undefined;
  // Spawning a tab or delivering a task can succeed after the caller stops
  // waiting. Do not turn those uncertain external effects into retryable errors.
  const bounded = (peerOperation !== undefined && peerOperation !== "spawn" && peerOperation !== "send") ||
    kind === "sw:session" || kind === "sw:transcript_event" || kind === "sw:consent_get";
  const response = await (bounded ? withDeadline(request, 25000,
    `Extension request timed out (${kind}). Reload xgoose in your browser's extension settings, then refresh this page.`) : request);
  if (response?.__error) throw new Error(response.__error);
  return response as MessageMap[K]["response"];
}

export async function sendToTab<K extends MessageKey>(
  tabId: number,
  kind: K,
  payload: MessageMap[K]["request"],
): Promise<MessageMap[K]["response"]> {
  const envelope: Envelope<K> = { kind, payload };
  return (await chrome.tabs.sendMessage(
    tabId,
    envelope,
  )) as MessageMap[K]["response"];
}

export type Handler<K extends MessageKey> = (
  payload: MessageMap[K]["request"],
  sender: chrome.runtime.MessageSender,
  envelope: Envelope<K>,
) => Promise<MessageMap[K]["response"]> | MessageMap[K]["response"];

type AnyHandlerMap = { [K in MessageKey]?: Handler<K> };

export function registerRouter(handlers: AnyHandlerMap): void {
  chrome.runtime.onMessage.addListener((rawMsg, sender, sendResponse) => {
    const env = rawMsg as Envelope;
    if (!env?.kind) return false;
    const handler = (handlers as any)[env.kind];
    if (!handler) return false;
    Promise.resolve()
      .then(() => handler(env.payload, sender, env))
      .then((value) => sendResponse(value))
      .catch((err) => sendResponse({ __error: err?.message ?? String(err), code:err?.code, details:err?.details }));
    return true;
  });
}
