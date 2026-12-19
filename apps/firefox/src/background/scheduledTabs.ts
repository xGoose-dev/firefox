import { withDeadline } from "@/shared/deadline";
import { sendToTab, type MessageMap } from "@/shared/messages";
import { matchesTaskPage, type ScheduledTask } from "@/shared/scheduledTasks";

const KEPT_TABS_KEY = "xgoose.scheduledKeptTabs";
const TASK_GROUP_NAME = "xgoose";

type TaskPage = Pick<ScheduledTask, "id" | "url" | "resolvedUrl" | "conversationId">;
type KeptTab = { tabId: number; pageUrl?: string; stagingUrl?: string; restoreAutoDiscardable?: boolean };
type KeptTabs = Record<string, KeptTab>;
type ReadyTab = { tabId: number; url: string };
export type ScheduledTabLocation = { windowId: number; groupId?: number };

async function canGroupTabs(): Promise<boolean> {
  return !!chrome.tabGroups && !!chrome.tabs.group && !!chrome.windows &&
    await chrome.permissions.contains({ permissions: ["tabGroups"] });
}

export async function scheduledTabLocation(preferredWindowId: number): Promise<ScheduledTabLocation> {
  if (!await canGroupTabs()) return { windowId: preferredWindowId };
  const [groups, windows] = await Promise.all([
    chrome.tabGroups.query({ title: TASK_GROUP_NAME }),
    chrome.windows.getAll({ windowTypes: ["normal"] }),
  ]);
  const regularWindows = new Set(windows.filter(window => !window.incognito).map(window => window.id));
  const matches = groups.filter(group => group.title === TASK_GROUP_NAME && regularWindows.has(group.windowId));
  const existing = matches.find(group => group.windowId === preferredWindowId) ?? matches[0];
  return existing ? { windowId: existing.windowId, groupId: existing.id } : { windowId: preferredWindowId };
}

export async function groupScheduledTab(tabId: number): Promise<void> {
  if (!await canGroupTabs()) return;
  const tab = await chrome.tabs.get(tabId);
  if (tab.pinned) return;
  const { windowId, groupId } = await scheduledTabLocation(tab.windowId);
  if (groupId !== undefined) {
    if (tab.groupId === groupId) return;
    if (tab.windowId !== windowId) await chrome.tabs.move(tabId, { windowId, index: -1 });
    await chrome.tabs.group({ tabIds: tabId, groupId });
    return;
  }
  const created = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId } });
  await chrome.tabGroups.update(created, { title: TASK_GROUP_NAME, color: "blue" });
  const pinned = await chrome.tabs.query({ windowId, pinned: true });
  await chrome.tabGroups.move(created, { index: pinned.length }).catch(() => {});
}

export async function scheduledTabMessage<K extends "cs:scheduled_ping" | "cs:scheduled_start" | "cs:scheduled_cancel">(
  tabId: number, kind: K, payload: MessageMap[K]["request"],
): Promise<MessageMap[K]["response"] | undefined> {
  return withDeadline(sendToTab(tabId, kind, payload), 1500, "The task tab did not respond.").catch(() => undefined);
}

async function keptTabs(): Promise<KeptTabs> {
  return (await chrome.storage.session.get<{ [KEPT_TABS_KEY]?: KeptTabs }>(KEPT_TABS_KEY))[KEPT_TABS_KEY] ?? {};
}

const saveKeptTabs = (tabs: KeptTabs) => chrome.storage.session.set({ [KEPT_TABS_KEY]: tabs });

function eligible(tab: chrome.tabs.Tab): tab is chrome.tabs.Tab & { id: number; url: string } {
  return tab.id !== undefined && !!tab.url && !tab.incognito && !tab.discarded && !tab.pendingUrl;
}

export async function findTaskChat(task: TaskPage, groupId?: number, creatorTabId?: number): Promise<ReadyTab | undefined> {
  const kept = (await keptTabs())[task.id];
  const canGroup = (tab: chrome.tabs.Tab) =>
    !tab.pinned && (tab.id === creatorTabId || tab.groupId === groupId || (tab.groupId ?? -1) === -1);
  const tabs = (await chrome.tabs.query({ windowType: "normal" })).filter(eligible).filter(tab =>
    (task.conversationId || canGroup(tab)) &&
    (matchesTaskPage(task.url, tab.url) || (task.resolvedUrl && matchesTaskPage(task.resolvedUrl, tab.url)) ||
    (tab.id === kept?.tabId && matchesTaskPage(kept.pageUrl ?? task.url, tab.url))),
  );
  tabs.sort((a, b) => Number(b.active) - Number(a.active) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  const candidates = await Promise.all(tabs.map(async tab => {
    let chat = await scheduledTabMessage(tab.id, "cs:scheduled_ping", { url: tab.url });
    // The chat may still be mounting in a matching tab that just opened.
    const until = Date.now() + 1800;
    while (!chat && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 150));
      chat = await scheduledTabMessage(tab.id, "cs:scheduled_ping", { url: tab.url });
    }
    return { tab, chat };
  }));
  const existingChat = task.conversationId
    ? candidates.filter(candidate => candidate.chat?.conversationId === task.conversationId) : [];
  const available = existingChat.length ? existingChat : candidates.filter(({ tab, chat }) =>
    canGroup(tab) && chat && (!task.conversationId || chat.conversationId === null));
  const ready = available.find(candidate => candidate.tab.id === creatorTabId)
    ?? available.find(candidate => groupId !== undefined && candidate.tab.groupId === groupId)
    ?? available.find(candidate => candidate.tab.id === kept?.tabId)
    ?? available.find(candidate => candidate.chat?.conversationId)
    ?? available[0];
  return ready && { tabId: ready.tab.id, url: ready.tab.url };
}

async function restoreDiscardable(tabId: number, entries: KeptTabs) {
  const other = Object.values(entries).find(entry => entry.tabId === tabId);
  if (other) other.restoreAutoDiscardable = true;
  else await chrome.tabs.update(tabId, { autoDiscardable: true }).catch(() => {});
}

// A URL edit starts a new page binding. Leave the previous page open, but
// never consider its redirect or staging URL a match for the edited task.
export async function detachKeptTaskTab(taskId: string): Promise<void> {
  const entries = await keptTabs();
  const entry = entries[taskId];
  if (!entry) return;
  delete entries[taskId];
  if (entry.restoreAutoDiscardable) await restoreDiscardable(entry.tabId, entries);
  await saveKeptTabs(entries);
}

export async function reconcileKeptTaskTabs(tasks: TaskPage[], claimedTabs: ReadonlySet<number>) {
  const entries = await keptTabs();
  const byId = new Map(tasks.map(task => [task.id, task]));
  let changed = false;
  const detached = new Set<number>();
  for (const [key, entry] of Object.entries(entries)) {
    // Earlier builds kept one entry per URL.
    const task = byId.get(key) ?? tasks.find(task => task.url === key && !entries[task.id]);
    if (task && key !== task.id) {
      entries[task.id] = entry;
      delete entries[key];
      changed = true;
    }
    const tab = await chrome.tabs.get(entry.tabId).catch(() => undefined);
    if (task && tab && claimedTabs.has(entry.tabId)) continue;
    const pageUrl = tab?.url;
    const samePage = task && tab && (entry.pageUrl
      ? [entry.pageUrl, task.url, task.resolvedUrl].some(url => url && matchesTaskPage(url, pageUrl))
      : !pageUrl || pageUrl === "about:blank" || pageUrl === entry.stagingUrl || new URL(pageUrl).origin === new URL(task.url).origin);
    if (!task || !samePage) {
      if (tab && entry.restoreAutoDiscardable) detached.add(entry.tabId);
      delete entries[task?.id ?? key];
      changed = true;
    } else if (pageUrl !== entry.pageUrl && tab?.status === "complete" && eligible(tab) && /^https?:/.test(tab.url)) {
      const chat = await scheduledTabMessage(entry.tabId, "cs:scheduled_ping", { url: tab.url });
      if (chat) {
        entry.pageUrl = tab.url;
        delete entry.stagingUrl;
        changed = true;
      }
    }
  }
  for (const tabId of detached) await restoreDiscardable(tabId, entries);
  if (changed) await saveKeptTabs(entries);
}

export async function prepareTaskTab(task: TaskPage, location: ScheduledTabLocation,
  ready?: ReadyTab, stagingUrl?: string): Promise<{ tabId: number; opened: boolean }> {
  const entries = await keptTabs();
  const kept = entries[task.id];
  if (kept) {
    const retained = await chrome.tabs.get(kept.tabId).catch(() => undefined);
    if (retained && (ready?.tabId === kept.tabId ||
        !ready && !retained.pinned && (retained.discarded || retained.status === "loading" || retained.url === kept.stagingUrl))) {
      if (!stagingUrl) await groupScheduledTab(kept.tabId);
      if (retained.discarded) await chrome.tabs.reload(kept.tabId);
      return { tabId: kept.tabId, opened: false };
    }
    delete entries[task.id];
    if (retained && kept.restoreAutoDiscardable) await restoreDiscardable(kept.tabId, entries);
  }

  const existing = ready
    ? await chrome.tabs.get(ready.tabId).catch(() => undefined)
    : task.conversationId ? undefined : (await chrome.tabs.query({ windowType: "normal" })).find(tab =>
      !tab.incognito && !tab.pinned && (tab.groupId ?? -1) === -1 && matchesTaskPage(task.url, tab.url));
  const tab = existing ?? await chrome.tabs.create({ url: stagingUrl ?? task.url, windowId: location.windowId, active: false });
  if (tab.id === undefined) throw new Error("The browser did not return a task tab.");
  if (!stagingUrl) await groupScheduledTab(tab.id);
  const entry: KeptTab = { tabId: tab.id, pageUrl: ready?.url, stagingUrl: existing ? undefined : stagingUrl };
  if (tab.autoDiscardable) {
    const protectedTab = await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => undefined);
    entry.restoreAutoDiscardable = protectedTab?.autoDiscardable === false;
  }
  entries[task.id] = entry;
  await saveKeptTabs(entries);
  if (tab.discarded) await chrome.tabs.reload(tab.id);
  return { tabId: tab.id, opened: !existing };
}

export async function isKeptTaskTab(tabId: number): Promise<boolean> {
  return Object.values(await keptTabs()).some(tab => tab.tabId === tabId);
}
