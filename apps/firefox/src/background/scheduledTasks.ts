import {
  DEFAULT_MISSED_RUN_POLICY,
  SCHEDULED_TASKS_FLAG,
  SCHEDULED_TASKS_KEY,
  matchesTaskPage,
  scheduledTaskFields,
  taskNtfyDestinations,
  type ScheduledNtfyDestination,
  type ScheduledAuditEvent,
  scheduledTasksEnabled,
  type ScheduledResult,
  type ScheduledRun,
  type ScheduledTask,
  type ScheduledTaskSave,
  type ScheduledTaskList,
} from "@/shared/scheduledTasks";
import { emitScheduledTaskNotification } from "./notifications";
import { nextScheduledRun } from "./scheduledCron";
import { compileScheduledCondition } from "@/shared/scheduledCondition";
import { defaultScheduledNtfyDestinations, listNtfyChannels, NtfyRequestError, notificationSource, ntfySettings, publishNtfy, type NtfyPush, type NtfySource } from "./ntfy";
import { formatNtfyMessage, NTFY_MESSAGE_MAX_BYTES, splitNtfyMessage } from "@/shared/ntfyMarkdown";
import type { MessageMap } from "@/shared/messages";
import { getAccount } from "@/shared/account";
import { failureReason } from "@/shared/analytics";
import { appendScheduledAudit } from "./scheduledAudit";
import {
  detachKeptTaskTab, findTaskChat, groupScheduledTab, isKeptTaskTab, prepareTaskTab, reconcileKeptTaskTabs,
  scheduledTabLocation, scheduledTabMessage,
} from "./scheduledTabs";

const ALARM = "xgoose:scheduled-tasks";
const DELIVERY_ALARM = "xgoose:ntfy-delivery";
const TAB_KEY = "xgoose.scheduledRunTab";
const AVAILABLE_SINCE_KEY = "xgoose.scheduledBrowserAvailableSince";
const RUN_LIMIT_MS = 10 * 60_000;
const TIMED_OUT: ScheduledResult = { status: "failed", text: "The scheduled task timed out." };
const NAVIGATION_RETRY_MS = 15_000;
const NTFY_RETRY_MS = 15_000;
const LEGACY_NTFY_MESSAGE_MAX_BYTES = 1000;

type ActiveRun = {
  id: string; taskId: string; startedAt?: number; deadline: number;
  method?: "chat" | "temporary_tab"; trigger?: "cron" | "manual"; requestedNtfyChannelIds?: string[];
};
type RunTab = {
  runId: string; tabId: number; claimed?: boolean; navigationAt?: number; mode?: "chat";
  chatUrl?: string; documentId?: string; browserDocumentId?: string; restoreAutoDiscardable?: boolean;
};
type NtfyDelivery = {
  id: string;
  push: Omit<NtfyPush, "message">;
  source: NtfySource;
  parts: string[];
  prepared?: boolean;
  nextPart: number;
  attempts: number;
  nextAttemptAt: number;
  schedule?: { taskId: string; runId: string; title: string; ordinal?: string; awaitingDecision?: boolean };
};
type State = { tasks: ScheduledTask[]; runs: ActiveRun[]; audit?: ScheduledAuditEvent[]; deliveries?: NtfyDelivery[] };

function audit(state: State, task: ScheduledTask, event: Omit<ScheduledAuditEvent, "at" | "taskId" | "title">) {
  state.audit = appendScheduledAudit(state.audit, { taskId: task.id, title: task.title, ...event });
}

let queue: Promise<unknown> = Promise.resolve();
function serialized<T>(operation: () => Promise<T>): Promise<T> {
  const result = queue.then(operation);
  queue = result.catch(() => {});
  return result;
}

async function loadState(): Promise<State> {
  const data = await chrome.storage.local.get<{ [SCHEDULED_TASKS_KEY]?: Omit<State, "runs"> & { runs?: ActiveRun[]; active?: ActiveRun } }>(SCHEDULED_TASKS_KEY);
  const { active, runs, ...stored } = data[SCHEDULED_TASKS_KEY] ?? { tasks: [] };
  return { ...stored, runs: runs ?? (active ? [{ ...active, startedAt: active.deadline - 4 * 60_000 }] : []) };
}

const saveState = (state: State) => chrome.storage.local.set({ [SCHEDULED_TASKS_KEY]: state });
const stagingUrl = (runId: string) => chrome.runtime.getURL("scheduled-run.html") + "#" + runId;
const creatorTabKey = (taskId: string) => `xgoose.scheduledCreatorTab:${taskId}`;

async function creatorTabId(taskId: string): Promise<number | undefined> {
  const key = creatorTabKey(taskId);
  return (await chrome.storage.session.get<Record<string, number | undefined>>(key))[key];
}

async function loadRunTabs(): Promise<Record<string, RunTab>> {
  const data = await chrome.storage.session.get<{ [TAB_KEY]?: RunTab | Record<string, RunTab> }>(TAB_KEY);
  const stored = data[TAB_KEY];
  if (!stored) return {};
  if (typeof stored.runId === "string") return { [stored.runId]: stored as RunTab };
  return stored as Record<string, RunTab>;
}

async function getRunTab(runId: string): Promise<RunTab | undefined> {
  return (await loadRunTabs())[runId];
}

async function saveRunTab(tab: RunTab) {
  const tabs = await loadRunTabs();
  tabs[tab.runId] = tab;
  await chrome.storage.session.set({ [TAB_KEY]: tabs });
}

async function releaseRunTab(runId: string) {
  const binding = await getRunTab(runId);
  const staging = stagingUrl(runId);
  const tab = binding
    ? await chrome.tabs.get(binding.tabId).catch(() => undefined)
    : (await chrome.tabs.query({})).find(candidate => candidate.url === staging);
  // Clean up the extension's staging document. A real website is left open
  // whether the scheduler or the user opened it.
  if (tab?.id !== undefined && tab.url === staging && !tab.pendingUrl) {
    await chrome.tabs.remove(tab.id).catch(() => {});
  } else if (binding?.mode === "chat") {
    await scheduledTabMessage(binding.tabId, "cs:scheduled_cancel", { id: runId });
    if (tab && binding.restoreAutoDiscardable && !await isKeptTaskTab(binding.tabId)) {
      await chrome.tabs.update(binding.tabId, { autoDiscardable: true }).catch(() => {});
    }
  }
  if (binding) {
    const tabs = await loadRunTabs();
    delete tabs[runId];
    await chrome.storage.session.set({ [TAB_KEY]: tabs });
  }
}

function sameSite(expected: string, actual?: string): boolean {
  return !!actual && URL.canParse(actual) && new URL(expected).origin === new URL(actual).origin;
}

function isSettingsPage(sender: chrome.runtime.MessageSender): boolean {
  return sender.url?.split(/[?#]/)[0] === chrome.runtime.getURL("options.html");
}

function requireSettingsPage(sender: chrome.runtime.MessageSender) {
  if (!isSettingsPage(sender)) {
    throw new Error("Manage scheduled tasks in xgoose settings.");
  }
}

function requireSitePage(sender: chrome.runtime.MessageSender): asserts sender is chrome.runtime.MessageSender & { url: string } {
  if (sender.frameId !== 0 || sender.tab?.id === undefined || sender.tab.incognito || !/^https?:\/\//.test(sender.url ?? "")) {
    throw new Error("Open a website in a regular browser window to schedule a task.");
  }
}

function belongsToConversation(task: ScheduledTask, conversationId?: string): boolean {
  return !!conversationId && (task.conversationId === conversationId || task.createdInConversationId === conversationId);
}

function agentCanManage(task: ScheduledTask, url: string | undefined, conversationId?: string): boolean {
  return sameSite(task.url, url) || belongsToConversation(task, conversationId);
}

function equivalentSchedule(left: ScheduledTask, right: ScheduledTask): boolean {
  return left.url === right.url && left.prompt === right.prompt && left.cron === right.cron && left.timezone === right.timezone &&
    JSON.stringify(left.trigger ?? null) === JSON.stringify(right.trigger ?? null) &&
    (left.notifyWhen ?? null) === (right.notifyWhen ?? null) && JSON.stringify(taskNtfyDestinations(left).map(channel => channel.channelId).sort()) ===
      JSON.stringify(taskNtfyDestinations(right).map(channel => channel.channelId).sort()) &&
    (left.notifyOnCompletion ?? true) === (right.notifyOnCompletion ?? true);
}

function nudgeScheduler(scheduledAt?: number, prepareTaskId?: string) {
  void serialized(() => pump(scheduledAt, prepareTaskId)).catch(error => console.warn("[xgoose] scheduled tasks", error));
}

export function installScheduledTaskEvents() {
  chrome.alarms.onAlarm.addListener(alarm => {
    if (alarm.name === ALARM) nudgeScheduler(alarm.scheduledTime);
    if (alarm.name === DELIVERY_ALARM) nudgeNtfyDelivery();
  });
  chrome.runtime.onStartup.addListener(() => { nudgeScheduler(); nudgeNtfyDelivery(); });
  chrome.runtime.onInstalled.addListener(() => nudgeScheduler());
  chrome.windows?.onCreated.addListener(() => nudgeScheduler());
  chrome.windows?.onRemoved.addListener(() => nudgeScheduler());
  const checkRunTab = (tabId: number) => {
    void Promise.all([loadRunTabs(), isKeptTaskTab(tabId)]).then(([tabs, kept]) => {
      if (Object.values(tabs).some(tab => tab.tabId === tabId) || kept) nudgeScheduler();
    });
  };
  chrome.tabs.onRemoved.addListener(checkRunTab);
  chrome.tabs.onUpdated.addListener((tabId, change) => {
    if (change.url || change.status === "complete") checkRunTab(tabId);
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes[SCHEDULED_TASKS_FLAG]) nudgeScheduler();
  });
  nudgeScheduler();
  nudgeNtfyDelivery();
}

export async function listScheduledTasks(sender: chrome.runtime.MessageSender): Promise<ScheduledTaskList> {
  requireSettingsPage(sender);
  const enabled = await scheduledTasksEnabled();
  const { tasks, runs, audit } = await loadState();
  return { enabled, tasks, audit: audit ?? [], runningTaskIds: runs.map(run => run.taskId) };
}

export async function listAgentScheduledTasks(conversationId: string | undefined, sender: chrome.runtime.MessageSender) {
  requireSitePage(sender);
  if (!await scheduledTasksEnabled()) throw new Error("Enable scheduled tasks in xgoose settings.");
  const { tasks } = await loadState();
  return tasks.map(task => {
    const canUpdate = agentCanManage(task, sender.url, conversationId);
    return {
      id: task.id, title: task.title, url: canUpdate ? task.url : new URL(task.url).origin,
      cron: task.cron, timezone: task.timezone,
      enabled: task.enabled, canUpdate, ...(canUpdate ? {
        ntfyChannels: taskNtfyDestinations(task).map(channel => channel.channelName),
        prompt: task.prompt.slice(0, 240), notifyWhen: task.notifyWhen,
        trigger: task.trigger && { ...task.trigger, code: task.trigger.code?.slice(0, 240) },
      } : {}),
    };
  });
}

export function setScheduledTasksFlag(enabled: boolean, sender: chrome.runtime.MessageSender) {
  requireSettingsPage(sender);
  return serialized(async () => {
    if (enabled && !await scheduledTasksEnabled()) {
      const state = await loadState();
      const now = Date.now();
      for (const task of state.tasks) {
        if (task.enabled && task.nextRunAt <= now) task.nextRunAt = nextScheduledRun(task.cron, task.timezone, now);
      }
      await saveState(state);
    }
    await chrome.storage.local.set({ [SCHEDULED_TASKS_FLAG]: enabled });
    await pump(undefined, enabled ? "all" : undefined);
  });
}

export function saveScheduledTask(
  input: ScheduledTaskSave,
  sender: chrome.runtime.MessageSender,
): Promise<ScheduledTask> {
  return serialized(async () => {
    if (!await scheduledTasksEnabled()) throw new Error("Enable scheduled tasks in xgoose settings.");
    const fromSettings = isSettingsPage(sender);
    if (!fromSettings) requireSitePage(sender);
    const state = await loadState();
    const index = state.tasks.findIndex(task => task.id === input.id);
    if (input.id !== undefined && index < 0) throw new Error("This scheduled task was deleted.");
    const existing = state.tasks[index];
    if (!fromSettings && existing && (!("patch" in input) || !agentCanManage(existing, sender.url, input.sourceConversationId))) {
      throw new Error("This scheduled task is unavailable in the current chat. List scheduled tasks to find the one you can update.");
    }
    const patch = "patch" in input ? scheduledTaskFields.partial().parse(input.patch) : undefined;
    if (patch && Object.keys(patch).length === 0) throw new Error("Specify what to change on the scheduled task.");
    const fields = scheduledTaskFields.parse("patch" in input ? { ...existing, ...patch } : {
      ...input, timezone: input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    const url = new URL(fields.url);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Use a website URL starting with https:// or http://.");
    }
    const channelNames = patch ? patch.ntfyChannels : fields.ntfyChannels;
    const trigger = fields.trigger === undefined ? existing?.trigger : fields.trigger;
    const notifyWhen = fields.notifyWhen === undefined ? existing?.notifyWhen : fields.notifyWhen;
    if (trigger?.expression && !trigger.code) compileScheduledCondition(trigger.expression);
    if (trigger?.action === "notify" && notifyWhen) throw new Error("A direct JavaScript notification cannot use an Agent notification condition.");
    const sameTrigger = existing?.url === url.href && JSON.stringify(existing.trigger) === JSON.stringify(trigger);
    const enabled = ("enabled" in input ? input.enabled : undefined) ?? existing?.enabled ?? true;
    const sameSchedule = existing && existing.cron === fields.cron && existing.timezone === fields.timezone
      && (existing.enabled || !enabled);
    const nextRunAt = sameSchedule ? existing.nextRunAt : nextScheduledRun(fields.cron, fields.timezone, Date.now());
    const ntfyDestinations = channelNames !== undefined ? await resolveNtfyChannels(channelNames ?? [])
      : existing && !("useDefaultNtfy" in input && input.useDefaultNtfy) ? taskNtfyDestinations(existing)
      : await defaultScheduledNtfyDestinations();
    if (trigger?.action === "notify" && !ntfyDestinations.length) throw new Error("Choose an ntfy channel for the JavaScript notification.");
    const task: ScheduledTask = {
      ...fields,
      url: url.href,
      conversationId: existing && sameSite(existing.url, url.href) ? existing.conversationId :
        !fromSettings && matchesTaskPage(url.href, sender.url) ? input.sourceConversationId : undefined,
      createdInConversationId: existing?.createdInConversationId ??
        (!fromSettings ? input.sourceConversationId : undefined),
      resolvedUrl: existing?.url === url.href ? existing.resolvedUrl : undefined,
      ntfyDestinations,
      ntfyChannels: ntfyDestinations.map(channel => channel.channelName),
      notifyWhen,
      trigger,
      lastConditionMatched: sameTrigger ? existing?.lastConditionMatched : undefined,
      lastConditionMatchAt: sameTrigger ? existing?.lastConditionMatchAt : undefined,
      keepTabOpen: fields.keepTabOpen ?? existing?.keepTabOpen ?? false,
      notifyOnCompletion: fields.notifyOnCompletion ?? existing?.notifyOnCompletion ?? true,
      missedRunPolicy: fields.missedRunPolicy ?? existing?.missedRunPolicy ?? DEFAULT_MISSED_RUN_POLICY,
      id: existing?.id ?? crypto.randomUUID(),
      enabled,
      nextRunAt,
      lastRun: existing?.lastRun,
    };
    if (!existing) {
      const separate = "createAnother" in input && input.createAnother === true;
      const overlaps = !fromSettings && state.tasks.some(previous =>
        equivalentSchedule(previous, task) ||
        (!separate && agentCanManage(previous, task.url, input.sourceConversationId) &&
          (previous.title === task.title || previous.prompt === task.prompt)));
      if (overlaps) {
        throw new Error("A scheduled task already exists for this request. Use list_scheduled_tasks to find it and update_scheduled_task if the user requested a change.");
      }
      state.tasks.push(task);
    } else {
      if (existing.url !== task.url) await detachKeptTaskTab(existing.id);
      state.tasks[index] = task;
      if (channelNames !== undefined || ("useDefaultNtfy" in input && input.useDefaultNtfy)) {
        cancelDeliveries(state, ({ schedule, push }) => schedule?.taskId === task.id &&
          !ntfyDestinations.some(channel => channel.accountId === push.accountId && channel.channelId === push.channelId));
      }
    }
    if (!existing && !fromSettings && sender.tab?.id !== undefined) {
      await chrome.storage.session.set({ [creatorTabKey(task.id)]: sender.tab.id });
    }
    audit(state, task, { action: existing ? "updated" : "created" });
    const active = state.runs.find(run => run.taskId === task.id);
    if (active) await settle(state, active);
    else await saveState(state);
    const prepare = task.enabled && task.keepTabOpen && (!existing?.keepTabOpen || !existing.enabled || existing.url !== task.url);
    nudgeScheduler(undefined, prepare ? task.id : undefined);
    return task;
  });
}

async function resolveNtfyChannels(names: string[]): Promise<ScheduledNtfyDestination[]> {
  if (!names.length) return [];
  const { accountId, channels } = await listNtfyChannels();
  return [...new Set(names)].map(name => {
    const channel = channels.find(channel => channel.name === name);
    if (!accountId || !channel) throw new Error("Choose available ntfy channels in your xgoose account.");
    return { accountId, channelId: channel.id, channelName: channel.name };
  });
}

export function setScheduledTaskEnabled(id: string, enabled: boolean, sender: chrome.runtime.MessageSender) {
  requireSettingsPage(sender);
  return serialized(async () => {
    if (!await scheduledTasksEnabled()) throw new Error("Enable scheduled tasks in xgoose settings.");
    const state = await loadState();
    const task = state.tasks.find(task => task.id === id);
    if (!task || task.enabled === enabled) return;
    task.enabled = enabled;
    if (enabled) task.nextRunAt = nextScheduledRun(task.cron, task.timezone, Date.now());
    audit(state, task, { action: enabled ? "enabled" : "disabled" });
    const active = !enabled && state.runs.find(run => run.taskId === id);
    if (active) await settle(state, active);
    else await saveState(state);
    nudgeScheduler(undefined, enabled && task.keepTabOpen ? task.id : undefined);
  });
}

export function deleteScheduledTask(
  { id, sourceConversationId }: MessageMap["sw:scheduled_delete"]["request"],
  sender: chrome.runtime.MessageSender,
): Promise<MessageMap["sw:scheduled_delete"]["response"]> {
  const fromSettings = isSettingsPage(sender);
  if (!fromSettings) requireSitePage(sender);
  return serialized(async () => {
    if (!await scheduledTasksEnabled()) throw new Error("Enable scheduled tasks in xgoose settings.");
    const state = await loadState();
    const task = state.tasks.find(task => task.id === id);
    if (!task) return { id, deleted: false };
    if (!fromSettings && !agentCanManage(task, sender.url, sourceConversationId)) {
      throw new Error("This scheduled task is unavailable in the current chat.");
    }
    audit(state, task, { action: "deleted" });
    cancelDeliveries(state, delivery => delivery.schedule?.taskId === id);
    const active = state.runs.find(run => run.taskId === id);
    if (active) await settle(state, active);
    state.tasks = state.tasks.filter(task => task.id !== id);
    await saveState(state);
    await chrome.storage.session.remove(creatorTabKey(id));
    nudgeScheduler();
    return { id, deleted: true, title: task.title };
  });
}

export function runScheduledTaskNow(
  { id, sourceConversationId }: MessageMap["sw:scheduled_run_now"]["request"],
  sender: chrome.runtime.MessageSender,
) {
  const fromSettings = isSettingsPage(sender);
  if (!fromSettings) requireSitePage(sender);
  return serialized(async () => {
    if (!await scheduledTasksEnabled()) throw new Error("Enable scheduled tasks in xgoose settings.");
    const state = await loadState();
    const task = state.tasks.find(task => task.id === id);
    if (!task) throw new Error("This scheduled task was deleted.");
    if (!fromSettings && !agentCanManage(task, sender.url, sourceConversationId)) {
      throw new Error("This scheduled task is unavailable in the current chat.");
    }
    if (state.runs.some(run => run.taskId === id)) throw new Error("This scheduled task is already running.");
    const availability = await checkBrowserAvailability();
    if (!availability) throw new Error("Open a regular browser window to run this task.");
    if (await startRun(state, task, availability.windowId, Date.now(), "manual") === undefined) {
      throw new Error("Another scheduled task is using this chat.");
    }
  });
}

export function claimScheduledRun(
  sender: chrome.runtime.MessageSender, { id, documentId }: MessageMap["sw:scheduled_claim"]["request"],
): Promise<ScheduledRun | null> {
  return serialized(async () => {
    if (sender.frameId !== 0 || sender.tab?.id === undefined || !sender.documentId || sender.tab.incognito || !await scheduledTasksEnabled()) return null;
    const state = await loadState();
    const run = state.runs.find(run => run.id === id);
    if (!run || run.deadline <= Date.now()) return null;
    const tab = await getRunTab(run.id);
    const task = state.tasks.find(task => task.id === run.taskId && (task.enabled || run.trigger === "manual"));
    if (!tab?.chatUrl || tab.tabId !== sender.tab.id || tab.claimed || !task) return null;
    // The sender URL can still be the original document URL after a history update.
    const pageUrl = (await chrome.tabs.get(tab.tabId)).url;
    if (!matchesTaskPage(tab.chatUrl, pageUrl)) return null;
    if (!sameSite(task.url, sender.url) || !sameSite(task.url, pageUrl)) {
      await settle(state, run, { status: "failed", text: "The page redirected to a different website." });
      nudgeScheduler();
      return null;
    }
    await saveRunTab({ ...tab, claimed: true, documentId, browserDocumentId: sender.documentId });
    task.resolvedUrl = matchesTaskPage(task.url, pageUrl) ? undefined : pageUrl;
    audit(state, task, { action: "claimed", runId: run.id, method: run.method, durationMs: Math.max(0, Date.now() - (run.startedAt ?? run.deadline - RUN_LIMIT_MS)) });
    await saveState(state);
    return {
      id: run.id, deadline: run.deadline, url: tab.chatUrl, title: task.title, prompt: task.prompt,
      trigger: task.trigger, lastConditionMatched: task.lastConditionMatched, conversationId: task.conversationId,
      notifyWhen: task.notifyWhen, ntfyDestinations: taskNtfyDestinations(task),
    };
  });
}

export async function noteScheduledTabReady(sender: chrome.runtime.MessageSender) {
  const tabId = sender.tab?.id;
  if (sender.frameId !== 0 || tabId === undefined || sender.tab?.incognito) return;
  const tabs = await loadRunTabs();
  if (Object.values(tabs).some(tab => tab.tabId === tabId) || await isKeptTaskTab(tabId)) nudgeScheduler();
}

function ownsScheduledDocument(tab: RunTab | undefined, sender: chrome.runtime.MessageSender): boolean {
  return !!tab?.claimed && tab.tabId === sender.tab?.id && sender.frameId === 0 &&
    !!sender.documentId && tab.browserDocumentId === sender.documentId &&
    !!tab.chatUrl && sameSite(tab.chatUrl, sender.url);
}

export function bindScheduledConversation(id: string, conversationId: string, sender: chrome.runtime.MessageSender) {
  return serialized(async () => {
    if (sender.frameId !== 0 || sender.tab?.id === undefined) return;
    const state = await loadState();
    const slot = await getRunTab(id);
    const run = state.runs.find(run => run.id === id);
    if (!run || !ownsScheduledDocument(slot, sender)) return;
    const task = state.tasks.find(task => task.id === run.taskId);
    if (task && task.conversationId !== conversationId) {
      if (task.conversationId) audit(state, task, { action: "chat_rebound", runId: id, method: "chat" });
      task.conversationId = conversationId;
      await saveState(state);
    }
  });
}

export function finishScheduledRun(
  { id: runId, result, pageUrl }: MessageMap["sw:scheduled_finish"]["request"],
  sender: chrome.runtime.MessageSender,
) {
  return serialized(async () => {
    if (!await scheduledTasksEnabled() || sender.frameId !== 0 || sender.tab?.id === undefined) return;
    const state = await loadState();
    const tab = await getRunTab(runId);
    const run = state.runs.find(run => run.id === runId);
    if (!run || !ownsScheduledDocument(tab, sender)) return;
    // A suspended page can resume and reply before Firefox delivers the overdue alarm.
    if (run.deadline <= Date.now()) result = TIMED_OUT;
    const task = state.tasks.find(task => task.id === run.taskId);
    const url = pageUrl ?? sender.url;
    if (task && result.status === "completed" && sameSite(task.url, url)) {
      task.resolvedUrl = matchesTaskPage(task.url, url) ? undefined : url;
    }
    await settle(state, run, result);
    nudgeScheduler();
  });
}

async function settle(state: State, run: ActiveRun, result?: ScheduledResult) {
  const task = state.tasks.find(task => task.id === run.taskId);
  if (!result) cancelDeliveries(state, delivery => delivery.schedule?.runId === run.id);
  if (task) {
    const finishedAt = Date.now();
    const condition = result?.condition;
    const triggered = !condition || condition === "matched";
    const deferred = state.deliveries?.filter(item => item.schedule?.runId === run.id && item.schedule.awaitingDecision) ?? [];
    const requestedChannels = run.requestedNtfyChannelIds ?? deferred.map(item => item.push.channelId);
    const decision = task.notifyWhen && result?.status === "completed"
      ? result.notificationDecision ?? (requestedChannels.length ? "send" : undefined)
      : undefined;
    const actionable = triggered && (!task.notifyWhen || decision === "send");
    if (task.notifyWhen && result && triggered) {
      audit(state, task, { action: "notification_decision", runId: run.id, outcome: decision ?? "no_decision" });
    }
    const alert = actionable && (task.notifyOnCompletion !== false || result?.browserNotification) ? "pending" : "disabled";
    if (condition) {
      task.lastConditionMatched = condition !== "waiting";
      if (condition === "matched") task.lastConditionMatchAt = finishedAt;
      audit(state, task, { action: "condition", runId: run.id, outcome: condition });
    }
    if (result && actionable) {
      for (const item of deferred) delete item.schedule!.awaitingDecision;
      enqueueScheduledResult(state, task, run.id, result, requestedChannels);
    } else if (deferred.length) {
      cancelDeliveries(state, delivery => delivery.schedule?.runId === run.id);
    }
    const hasDelivery = state.deliveries?.some(delivery => delivery.schedule?.runId === run.id);
    const receipts = state.audit?.filter(event => event.runId === run.id && event.action === "alert" && event.method === "ntfy") ?? [];
    const ntfyAlert = receipts.some(receipt => receipt.outcome === "unavailable") ? "unavailable"
      : hasDelivery ? "pending" : receipts.some(receipt => receipt.outcome === "sent") ? "sent" : undefined;
    if (result) task.lastRun = {
      id: run.id,
      finishedAt,
      result: decision ? { ...result, notificationDecision: decision } : result,
      alert,
      ntfyAlert,
    };
    audit(state, task, {
      action: "finished",
      runId: run.id,
      method: run.method,
      outcome: result?.status ?? "cancelled",
      durationMs: Math.max(0, finishedAt - (run.startedAt ?? run.deadline - RUN_LIMIT_MS)),
      ...(result?.status === "failed" ? { reason: failureReason(result.text), detail: result.text.slice(0, 500) } : {}),
    });
    if (result && actionable && alert === "disabled") audit(state, task, { action: "alert", runId: run.id, outcome: "disabled" });
  }
  state.runs = state.runs.filter(active => active.id !== run.id);
  await saveState(state);
  await releaseRunTab(run.id);
  nudgeNtfyDelivery();
}

async function wakeAt(when: number) {
  const alarm = await chrome.alarms.get(ALARM);
  if (alarm && Math.abs(alarm.scheduledTime - when) < 1000) return;
  // Leave a retry if a tick is interrupted before the worker can rearm the alarm.
  await chrome.alarms.create(ALARM, { when, periodInMinutes: 1 });
}

async function checkBrowserAvailability() {
  const [windows, session] = await Promise.all([
    // Firefox for Android exposes tabs but no windows API.
    chrome.windows?.getAll({ windowTypes: ["normal"] }) ?? chrome.tabs.query({}).then(tabs =>
      tabs.map(tab => ({ id: tab.windowId, incognito: tab.incognito }))),
    chrome.storage.session.get<{ [AVAILABLE_SINCE_KEY]?: number }>(AVAILABLE_SINCE_KEY),
  ]);
  const window = windows.find(window => !window.incognito && window.id !== undefined);
  const availableSince = session[AVAILABLE_SINCE_KEY];
  if (window?.id === undefined) {
    if (availableSince !== undefined) await chrome.storage.session.remove(AVAILABLE_SINCE_KEY);
    return null;
  }
  if (availableSince !== undefined) return { windowId: window.id, since: availableSince };

  // Session storage survives worker suspension and clears when the browser restarts.
  const since = Date.now();
  await chrome.storage.session.set({ [AVAILABLE_SINCE_KEY]: since });
  return { windowId: window.id, since };
}

async function skipOfflineOccurrences(state: State, availableSince: number) {
  const missed = state.tasks.filter(task => task.enabled && task.missedRunPolicy === "skip" && task.nextRunAt < availableSince);
  if (missed.length === 0) return;
  for (const task of missed) {
    // Keep any occurrence that became due while the browser was already open.
    task.nextRunAt = nextScheduledRun(task.cron, task.timezone, availableSince - 1);
    audit(state, task, { action: "skipped", method: "skip", reason: "browser_closed" });
  }
  await saveState(state);
}

function enqueueNtfy(deliveries: NtfyDelivery[], { message, ...push }: NtfyPush, source: NtfySource, schedule?: NtfyDelivery["schedule"], delayMs = 0): string {
  const text = message.trim();
  if (!text) throw new Error("The ntfy message is empty.");
  const id = crypto.randomUUID();
  deliveries.push({ id, push, source, parts: [text], nextPart: 0, attempts: 0, nextAttemptAt: Date.now() + delayMs, schedule });
  return id;
}

function enqueueScheduledResult(state: State, task: ScheduledTask, runId: string, result: ScheduledResult, requestedChannels?: string[]) {
  const source = notificationSource({ url: task.url });
  const title = result.status === "failed" ? `Failed: ${task.title}` : task.title;
  const messages = (result.notificationMessages ?? [result.text]).filter(message => message.trim());
  for (const channel of taskNtfyDestinations(task)) {
    if (requestedChannels?.includes(channel.channelId)) continue;
    for (const [index, message] of messages.entries()) {
      const ordinal = messages.length > 1 ? ` (${index + 1} of ${messages.length})` : "";
      enqueueNtfy(state.deliveries ??= [], { ...channel, title, message }, source,
        { taskId: task.id, runId, title: task.title, ordinal });
    }
  }
}

const ntfyStatus = (error: unknown) => error instanceof NtfyRequestError ? error.status : 0;
const retryNtfy = (status: number) => status === 0 || status === 409 || status === 429 || status >= 500;

function cancelDeliveries(state: State, cancel: (delivery: NtfyDelivery) => boolean): boolean {
  const pending = state.deliveries ?? [];
  const retained = pending.filter(delivery => !cancel(delivery));
  if (pending.length === retained.length) return false;
  state.deliveries = retained;
  for (const task of state.tasks) {
    const last = task.lastRun;
    if (last?.ntfyAlert !== "pending" && last?.ntfyAlert !== "sending") continue;
    if (pending.some(item => item.schedule?.runId === last.id) && !retained.some(item => item.schedule?.runId === last.id)) {
      delete last.ntfyAlert;
      audit(state, task, { action: "alert", runId: last.id, method: "ntfy", outcome: "cancelled" });
    }
  }
  nudgeNtfyDelivery();
  return true;
}

export async function manageNtfySettings(input: MessageMap["sw:ntfy_settings"]["request"], sender: chrome.runtime.MessageSender) {
  const settings = await ntfySettings(input, sender);
  if (input.enabled === false && !settings.enabled) {
    await serialized(async () => {
      const state = await loadState();
      if (cancelDeliveries(state, delivery => delivery.push.accountId === input.accountId)) await saveState(state);
    });
  }
  return settings;
}

export async function sendNtfyNotification(
  push: NtfyPush, sender: chrome.runtime.MessageSender, scheduledRunId?: string,
): Promise<MessageMap["sw:ntfy_send"]["response"]> {
  const source = notificationSource(sender);
  const message = formatNtfyMessage(push.message);
  if (!scheduledRunId && isSettingsPage(sender)) return publishNtfy({ ...push, message }, source);

  const schedule = scheduledRunId ? await serialized(async () => {
    const state = await loadState();
    const run = state.runs.find(run => run.id === scheduledRunId);
    const tab = run && await getRunTab(run.id);
    const task = state.tasks.find(task => task.id === run?.taskId);
    if (!run || run.deadline <= Date.now() || !task || !ownsScheduledDocument(tab, sender)) {
      throw new Error("The scheduled task is no longer running on this page.");
    }
    if (!taskNtfyDestinations(task).some(channel => channel.accountId === push.accountId && channel.channelId === push.channelId)) {
      throw new Error("This ntfy channel is not selected for the scheduled task.");
    }
    const schedule = { taskId: task.id, runId: run.id, title: task.title };
    if (!task.notifyWhen) return schedule;
    // Keep explicit sends cancellable until the conditional run has a final decision.
    if ((await getAccount())?.user.id !== push.accountId) throw new Error("The ntfy account is no longer signed in.");
    const id = enqueueNtfy(state.deliveries ??= [], push, source, { ...schedule, awaitingDecision: true });
    await saveState(state);
    return { queued: true as const, id };
  }) : undefined;
  if (schedule && "queued" in schedule) return schedule;
  let receipt: Awaited<ReturnType<typeof publishNtfy>> | undefined;
  let retryReason: string | undefined;
  const messageBytes = new TextEncoder().encode(message).length;
  let directLimit = LEGACY_NTFY_MESSAGE_MAX_BYTES;
  if (messageBytes > directLimit && messageBytes <= NTFY_MESSAGE_MAX_BYTES) {
    const relay = await listNtfyChannels();
    if (relay.accountId === push.accountId) directLimit = Math.min(relay.messageMaxBytes ?? directLimit, NTFY_MESSAGE_MAX_BYTES);
  }
  if (messageBytes <= directLimit) {
    receipt = await publishNtfy({ ...push, message }, source).catch(error => {
      const status = ntfyStatus(error);
      if (!retryNtfy(status) && status !== 413) throw error;
      if (status !== 413) retryReason = failureReason(error);
      return undefined;
    });
  }
  if (receipt && !schedule) return receipt;
  if (!receipt && (await getAccount())?.user.id !== push.accountId) {
    throw new Error("The ntfy account is no longer signed in.");
  }

  const delivery = await serialized(async () => {
    const state = await loadState();
    const run = state.runs.find(run => run.id === schedule?.runId);
    if (schedule && !run) {
      if (receipt) return receipt;
      throw new Error("The scheduled task is no longer running on this page.");
    }
    const id = receipt?.id ?? enqueueNtfy(state.deliveries ??= [], push, source, schedule, retryReason ? NTFY_RETRY_MS : 0);
    if (run && !run.requestedNtfyChannelIds?.includes(push.channelId)) {
      (run.requestedNtfyChannelIds ??= []).push(push.channelId);
    }
    if (schedule && (receipt || retryReason)) {
      state.audit = appendScheduledAudit(state.audit, {
        ...schedule, action: "alert", method: "ntfy", outcome: receipt ? "sent" : "retrying",
        channelName: push.channelName, reason: retryReason,
      });
    }
    await saveState(state);
    return receipt ?? { queued: true as const, id };
  });
  if ("queued" in delivery) nudgeNtfyDelivery();
  return delivery;
}

let delivering = false;
let deliveryRequested = false;

function nudgeNtfyDelivery() {
  deliveryRequested = true;
  if (delivering) return;
  delivering = true;
  void (async () => {
    while (deliveryRequested) {
      deliveryRequested = false;
      if (await processNtfyDelivery()) deliveryRequested = true;
    }
  })().catch(error => console.warn("[xgoose] ntfy delivery", error)).finally(() => {
    delivering = false;
    if (deliveryRequested) nudgeNtfyDelivery();
  });
}

async function processNtfyDelivery(): Promise<boolean> {
  const selected = await serialized(async () => {
    const state = await loadState();
    const groups = new Set<string>();
    let next: NtfyDelivery | undefined;
    for (const delivery of state.deliveries ?? []) {
      if (delivery.schedule) {
        if (delivery.schedule.awaitingDecision) continue;
        const group = `${delivery.schedule.runId}:${delivery.push.channelId}`;
        if (groups.has(group)) continue;
        groups.add(group);
      }
      if (!next || delivery.nextAttemptAt < next.nextAttemptAt) next = delivery;
    }
    if (!next) {
      await chrome.alarms.clear(DELIVERY_ALARM);
      return;
    }
    if (next.nextAttemptAt > Date.now()) {
      await chrome.alarms.create(DELIVERY_ALARM, { when: next.nextAttemptAt, periodInMinutes: 1 });
      return;
    }
    // Rearm before publishing so an interrupted delivery can be retried.
    await chrome.alarms.create(DELIVERY_ALARM, { when: Date.now() + 60_000, periodInMinutes: 1 });
    return next;
  });
  if (!selected) return false;
  const delivery = selected;
  let failure: { reason: string; retry: boolean } | undefined;
  try {
    // Persist the part count only after the relay confirms the first publish.
    if (!delivery.prepared && delivery.parts.length === 1) {
      const relay = await listNtfyChannels();
      if (relay.accountId !== delivery.push.accountId) throw new Error("Could not read the ntfy delivery limit.");
      delivery.parts = splitNtfyMessage(delivery.parts[0], Math.min(relay.messageMaxBytes ?? LEGACY_NTFY_MESSAGE_MAX_BYTES, NTFY_MESSAGE_MAX_BYTES));
      // The user can remove a task or channel while the relay settings are loading.
      if (!await serialized(async () => (await loadState()).deliveries?.some(item => item.id === delivery.id))) return true;
    }
    const ordinal = delivery.schedule?.ordinal ?? "";
    const part = delivery.parts.length > 1 ? ` (${delivery.nextPart + 1}/${delivery.parts.length})` : "";
    const label = ordinal + part;
    await publishNtfy({
      ...delivery.push,
      title: delivery.push.title.slice(0, 80 - label.length) + label,
      message: delivery.parts[delivery.nextPart],
    }, delivery.source);
  } catch (error) {
    const status = ntfyStatus(error);
    const sameAccount = (await getAccount())?.user.id === delivery.push.accountId;
    if (sameAccount && status === 409) {
      const current = await listNtfyChannels().catch(() => undefined);
      const channel = current?.channels.find(channel => channel.id === delivery.push.channelId);
      if (current?.accountId === delivery.push.accountId && channel) delivery.push.channelName = channel.name;
    }
    failure = { reason: sameAccount ? failureReason(error) : "account_changed", retry: sameAccount && retryNtfy(status) };
  }

  await serialized(async () => {
    const state = await loadState();
    const current = state.deliveries?.find(item => item.id === delivery.id);
    if (!current) return;
    if (!failure && !current.prepared) {
      current.parts = delivery.parts;
      current.prepared = true;
    }
    const now = Date.now();
    const backoff = failure ? Math.min(600_000, NTFY_RETRY_MS * 2 ** Math.min(current.attempts, 6)) : 0;
    const finished = failure ? !failure.retry : current.nextPart + 1 === current.parts.length;
    if (failure?.retry) {
      current.push.channelName = delivery.push.channelName;
      current.attempts++;
      current.nextAttemptAt = now + backoff;
    } else if (!failure && current.nextPart + 1 < current.parts.length) {
      current.nextPart++;
      current.attempts = 0;
      current.nextAttemptAt = now;
    } else {
      state.deliveries = state.deliveries!.filter(item => item.id !== current.id);
    }
    if (current.schedule && (failure || finished)) {
      const { taskId, runId, title } = current.schedule;
      const outcome = failure ? (failure.retry ? "retrying" : "unavailable") : "sent";
      state.audit = appendScheduledAudit(state.audit, {
        taskId, title, runId, action: "alert", method: "ntfy", outcome,
        channelName: current.push.channelName, reason: failure?.reason,
      });
      const lastRun = state.tasks.find(task => task.id === taskId)?.lastRun;
      if (lastRun?.id === runId) {
        const more = state.deliveries?.some(item => item.schedule?.runId === runId);
        if (outcome === "unavailable") lastRun.ntfyAlert = "unavailable";
        else if (!more && lastRun.ntfyAlert !== "unavailable") lastRun.ntfyAlert = "sent";
      }
    }
    await saveState(state);
  });
  return true;
}

async function pump(scheduledAt?: number, prepareTaskId?: string) {
  const state = await loadState();
  const tabs = await loadRunTabs();
  for (const runId of Object.keys(tabs)) {
    if (!state.runs.some(run => run.id === runId)) await releaseRunTab(runId);
  }
  if (!await scheduledTasksEnabled()) {
    let changed = cancelDeliveries(state, delivery => !!delivery.schedule);
    for (const task of state.tasks) {
      if (task.lastRun?.alert === "pending") {
        task.lastRun.alert = "disabled";
        changed = true;
      }
    }
    if (changed) await saveState(state);
    for (const run of state.runs) await settle(state, run);
    await reconcileKeptTaskTabs([], new Set());
    if (await chrome.alarms.get(ALARM)) await chrome.alarms.clear(ALARM);
    return;
  }
  const availability = await checkBrowserAvailability();
  const keptTasks = state.tasks.filter(task => task.enabled && task.keepTabOpen);
  const claimedTabs = new Set(Object.values(tabs).filter(binding => binding.claimed).map(binding => binding.tabId));
  await reconcileKeptTaskTabs(keptTasks, claimedTabs);
  if (availability && prepareTaskId) {
    for (const task of keptTasks.filter(task => prepareTaskId === "all" || task.id === prepareTaskId)) {
      try {
        const location = await scheduledTabLocation(availability.windowId);
        const ready = await findTaskChat(task, location.groupId, await creatorTabId(task.id));
        const tab = await prepareTaskTab(task, location, ready);
        audit(state, task, { action: "prepared", method: tab.opened ? "tab_opened" : "tab_reused" });
      } catch (error) {
        audit(state, task, { action: "prepared", outcome: "failed", reason: failureReason(error) });
      }
      await saveState(state);
    }
  }
  const now = Math.max(Date.now(), scheduledAt ?? 0);
  let nextWake = Infinity;
  for (const run of state.runs) {
    const wake = await advanceRun(state, run, now);
    if (typeof wake === "number") nextWake = Math.min(nextWake, wake);
  }

  for (const task of state.tasks) {
    const run = task.lastRun;
    if (!run) continue;
    if (run.alert === "pending") {
      run.alert = task.notifyOnCompletion === false && !run.result.browserNotification ? "disabled" :
        await emitScheduledTaskNotification(task.title, run.id, run.result.status, run.result.browserNotification) ? "sent" : "unavailable";
      audit(state, task, { action: "alert", runId: run.id, outcome: run.alert });
      await saveState(state);
    }
    if ((run.ntfyAlert === "pending" || run.ntfyAlert === "sending") &&
        !state.deliveries?.some(delivery => delivery.schedule?.runId === run.id) && task.ntfy && !task.ntfyDestinations) {
      enqueueScheduledResult(state, task, run.id, run.result);
      task.ntfyDestinations = taskNtfyDestinations(task);
      await saveState(state);
      nudgeNtfyDelivery();
    }
  }

  if (availability) await skipOfflineOccurrences(state, availability.since);
  for (const task of state.tasks.filter(task => task.enabled).sort((left, right) => left.nextRunAt - right.nextRunAt)) {
    if (state.runs.some(run => run.taskId === task.id)) continue;
    if (task.nextRunAt > now || !availability) {
      nextWake = Math.min(nextWake, Math.max(task.nextRunAt, !availability ? now + 60_000 : now));
      continue;
    }
    const deadline = await startRun(state, task, availability.windowId, now);
    if (deadline !== undefined) nextWake = Math.min(nextWake, deadline);
  }
  if (Number.isFinite(nextWake)) await wakeAt(nextWake);
  else await chrome.alarms.clear(ALARM);
}

async function advanceRun(state: State, run: ActiveRun, now: number): Promise<number | void> {
  const task = state.tasks.find(task => task.id === run.taskId && (task.enabled || run.trigger === "manual"));
  let binding = await getRunTab(run.id);
  if (binding && !binding.mode && !binding.claimed) {
    binding = { ...binding, mode: "chat" };
    await saveRunTab(binding);
  }
  const tab = binding && await chrome.tabs.get(binding.tabId).catch(() => undefined);
  if (!task) return settle(state, run);
  if (!binding || !tab) return settle(state, run, { status: "failed", text: "The browser closed or interrupted the task tab." });
  if (run.deadline <= now) return settle(state, run, TIMED_OUT);
  if (tab.url === stagingUrl(run.id)) {
    // Wait for Firefox to finish loading the staging document before navigating.
    let retryAt = (binding.navigationAt ?? 0) + NAVIGATION_RETRY_MS;
    if (tab.status === "complete" && !tab.pendingUrl && retryAt <= now) {
      try {
        await chrome.tabs.update(binding.tabId, { url: task.url });
        await saveRunTab({ ...binding, navigationAt: now });
        retryAt = now + NAVIGATION_RETRY_MS;
      } catch {
        return settle(state, run, { status: "failed", text: "The browser could not open the scheduled website." });
      }
    }
    return retryAt > now ? Math.min(run.deadline, retryAt) : run.deadline;
  }
  if (tab.url && tab.url !== "about:blank" && (!sameSite(task.url, tab.url) ||
      (!binding.claimed && binding.chatUrl && !matchesTaskPage(binding.chatUrl, tab.url)))) {
    return settle(state, run, { status: "failed", text: "The task tab moved to a different page." });
  }
  if (!binding.claimed && tab.status === "complete" && !tab.pendingUrl && tab.url && sameSite(task.url, tab.url)) {
    await saveRunTab({ ...binding, chatUrl: tab.url });
    // Acknowledging the message doesn't guarantee the separate claim reached the worker.
    await scheduledTabMessage(binding.tabId, "cs:scheduled_start", { id: run.id, url: tab.url });
  }
  if (binding.claimed && binding.documentId && tab.url && tab.status === "complete") {
    const current = await scheduledTabMessage(binding.tabId, "cs:scheduled_ping", { url: tab.url });
    if (current && current.documentId !== binding.documentId) {
      return settle(state, run, { status: "failed", text: "The task page was refreshed during the run." });
    }
  }
  return binding.claimed ? run.deadline : Math.min(run.deadline, now + NAVIGATION_RETRY_MS);
}

async function startRun(state: State, task: ScheduledTask, windowId: number, now: number,
  trigger: NonNullable<ActiveRun["trigger"]> = "cron",
): Promise<number | undefined> {
  const sharesChat = state.runs.some(run => {
    const active = state.tasks.find(candidate => candidate.id === run.taskId);
    return active && (task.conversationId ? task.conversationId === active.conversationId : task.url === active.url);
  });
  if (sharesChat) return;
  const location = await scheduledTabLocation(windowId);
  const sourceTab = await creatorTabId(task.id);
  const chatTab = await findTaskChat(task, location.groupId, sourceTab);
  const occupiedTabs = new Set(Object.values(await loadRunTabs()).map(binding => binding.tabId));
  if (chatTab && occupiedTabs.has(chatTab.tabId)) return;

  const dueAt = task.nextRunAt;
  if (trigger === "cron") task.nextRunAt = nextScheduledRun(task.cron, task.timezone, now);
  const run: ActiveRun = { id: crypto.randomUUID(), taskId: task.id, startedAt: now, deadline: now + RUN_LIMIT_MS, method: "chat", trigger };
  state.runs.push(run);
  audit(state, task, { action: "started", runId: run.id, method: run.method,
    ...(trigger === "manual" ? { reason: "manual" } : { durationMs: Math.max(0, now - dueAt) }) });
  await saveState(state);
  try {
    let selected: { tabId?: number; opened: boolean } | undefined;
    // A matching replacement tab must inherit the task's protection after the run ends.
    if (task.enabled && task.keepTabOpen) selected = await prepareTaskTab(task, location, chatTab, stagingUrl(run.id));
    else if (chatTab) selected = { tabId: chatTab.tabId, opened: false };
    if (selected?.tabId === undefined || occupiedTabs.has(selected.tabId)) {
      const tab = await chrome.tabs.create({ windowId: location.windowId, active: false, url: stagingUrl(run.id) });
      selected = { tabId: tab.id, opened: true };
    }
    if (selected.tabId === undefined) throw new Error("No task tab");
    const restoreAutoDiscardable = (await chrome.tabs.get(selected.tabId)).autoDiscardable === true;
    await saveRunTab({
      runId: run.id, tabId: selected.tabId, mode: "chat", chatUrl: selected.opened ? undefined : chatTab?.url, restoreAutoDiscardable,
    });
    await groupScheduledTab(selected.tabId);
    if (restoreAutoDiscardable) await chrome.tabs.update(selected.tabId, { autoDiscardable: false }).catch(() => {});
    audit(state, task, { action: "prepared", runId: run.id, method: selected.opened ? "tab_opened" : "tab_reused" });
    await saveState(state);
  } catch {
    await settle(state, run, { status: "failed", text: "The browser could not open the scheduled website." });
  }
  nudgeScheduler();
  return run.deadline;
}
