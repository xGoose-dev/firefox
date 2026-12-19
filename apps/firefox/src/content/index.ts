import { executeScheduledTask, scheduledAgentPrompt } from "./scheduledRun";
import { finalAnswerText, transcriptText } from "./answerText";
import { renderScheduledTaskActions } from "./scheduledTaskActions";
import { matchesTaskPage, scheduledTasksEnabled, type ScheduledNotificationDecision, type ScheduledResult, type ScheduledRun } from "@/shared/scheduledTasks";
import {installAppearanceFont} from "@xgoose/ui";
import {bindDocumentAppearance} from "@/shared/appearance";
import {createAppearanceUsage,normalizeState} from "@xgoose/ui";
import "./firefoxStreamsShim";
import {externalHistory} from "./externalHistory";
import {installExternalTools} from "./externalTools";
import {HOSTED_AUTH_STOPPED,isHostedAuthStopped} from '@/shared/hosted';
import {PagePeers} from './peers';
import {receivePeerResult} from '../../../../packages/core/src/peerAgents';
import {isAgentPage, type PeerModel, type PeerMessage} from '@/shared/peers';
import {getLocale,initializeLocale,localizeRoot,languageReminder,translate} from "@/shared/locale";
import {mountUserScriptsGuide} from "./userScriptsGuide";
import {userScriptsReminder} from "@/shared/userScriptsSetup";
import {resetBridgeReadiness} from "./pageRpc";
import { showRecommendations } from "./recommendations";
import { installSubstackReadContentBridge } from "@/shared/substackReadBridge";
// Content-script orchestrator: spins up the shadow-DOM panel, keeps active
// skills in sync, and drives the ToolLoopAgent streaming loop.
//
// Closely mirrors uscardforum-qa's main.js so behaviour matches the reference:
//   • thinking indicator shown immediately on send, removed on first token /
//     reasoning / tool-call
//   • reasoning blocks open while streaming, finalize on text/tool-call
//   • tool cards de-dup: repeated calls to the same tool reuse the previous
//     "done" card (call count gets bumped to ×N)
//   • generation bar runs the whole time
//   • status bar shows "{n} step(s) · {tokens} tokens" when done
//   • abort handling: assistant text seen so far is preserved into the
//     conversation history before we mark the turn done
//   • conversation persistence: snapshot the running text on beforeunload
//
// xgoose-specific additions:
//   • passing a system reminder (URL, title, active skills, site memory,
//     todos) as the first user message of each turn
//   • API-key empty state when settings.apiKey is missing

/// <reference types="chrome" />

import { registerRouter, send } from "@/shared/messages";
import { track,failureReason,setAnalyticsActive } from "@/shared/analytics";
import {
  deleteConversation,
  getConversation,
  getLayout,
  getShareOptions,
  getMemoryForOrigin,
  getSettings,
  isPanelOpenForOrigin,
  listConversations,
  loadAll,
  newConversationId,
  saveConversation,
  saveLayout,
  saveShareOptions,
  setPanelOpenForOrigin,
} from "@/shared/storage";
import { getProviderApiKey, type RegistrySkill } from "@/shared/types";
import { createPanel, type AssistantBubbleHandle, type Panel, type ImageAttachment, type ShareLabels, type ShareTurn } from "@xgoose/ui";
// Side-effect import: registers per-tool labels for skill_call, list_skills, …
import "./ui/toolLabels";
import { detectActiveSkills, resetInjectedSkills } from "./skillInjector";
import { installBridgeLoader, installPageExecutor } from "@xgoose/page-controller";
import { callBridge } from "@/content/pageRpc";
import { chromeBridgeLoader } from "./hostPorts";
import {
  conversationFilename,
  conversationToMarkdown,
} from "@/shared/exportConversation";
import {
  getCurrentOrigin,
  getCurrentPageTitle,
  getCurrentPageUrl,
  setActiveSkills,
} from "./state";
import { createAgent } from "./agent/createAgent";
import {
  boundedModelText,
  buildSystemReminder,
  clearStoredResults,
  clearTodos,
  costsFor,
  EMPTY_USAGE,
  getTodos as getCurrentTodos,
  priceTurn,
  recordTodos,
  subscribeTodos,
  type ConversationUsage,
  type TodoItem,
  websiteEvidence,
} from "@xgoose/core";

// The build injects Firefox’s Promise-based browser API alias.

const contentGlobal=globalThis as typeof globalThis & {__xgooseContentStarted?:boolean};
if ((location.protocol.startsWith("http") || isAgentPage()) && !contentGlobal.__xgooseContentStarted) {
  contentGlobal.__xgooseContentStarted=true;
  bootstrap().catch((err) => console.warn("[xgoose] bootstrap error", err));
}

async function bootstrap(): Promise<void> {
  installSubstackReadContentBridge(request => send("sw:substack_read", request));
  // Install the page-controller's bridge-loader adapter before any tool
  // can dispatch `callBridge`. Idempotent; safe to call multiple times.
  installBridgeLoader(chromeBridgeLoader);
  installPageExecutor(async (op, payload) => {
    try { return op === "exec" ? await send("sw:page_exec", payload)
      : await send("sw:page_abort", {execId:typeof payload === "string" ? payload : payload.execId}); }
    catch (error) {
      if (/user.?scripts/i.test(String(error))) window.dispatchEvent(new Event("xgoose:user-scripts-required"));
      throw error;
    }
  });
  installOneClickSkillLinks();

  await loadAll();
  if(isAgentPage())await bindDocumentAppearance("peer");
  await initializeLocale();
  installAppearanceFont(chrome.runtime.getURL("fonts/notebook.ttf"));
  let currentConvoId: string | null = null;
  const panel = createPanel({
    imageUploads: true,
    renderToolOutput: (name, output) => name === "list_scheduled_tasks" && Array.isArray(output)
      ? renderScheduledTaskActions(output, currentConvoId ?? undefined) : undefined,
  });
  localizeRoot(document.querySelector("#xgoose-root")!.shadowRoot!);
  const permissionGuide=mountUserScriptsGuide(()=>{resetBridgeReadiness();resetInjectedSkills();void refreshSkills();});
  const origin = getCurrentOrigin();

  // Apply saved layout (button position + panel size) before deciding whether
  // to open the panel, so it appears at the user's chosen spot/size.
  panel.applyLayout(getLayout());
  panel.onLayoutChange((next) => {
    void saveLayout(next);
  });

  if (origin && isPanelOpenForOrigin(origin)) panel.open();

  const appearanceUsage=createAppearanceUsage(track,"panel");
  const sampleAppearance=()=>appearanceUsage(normalizeState(getSettings()),matchMedia("(prefers-color-scheme: dark)").matches,panel.isOpen()&&document.visibilityState==="visible");
  const applyTheme=()=>{panel.setAppearance(normalizeState(getSettings()));sampleAppearance();};
  applyTheme();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change",applyTheme);
  chrome.storage.onChanged.addListener(applyTheme);
  document.addEventListener("visibilitychange",sampleAppearance);
  window.addEventListener("focus",sampleAppearance);

  // Launcher visibility: "never" hides the floating button on all pages;
  // "skill-sites" shows it only on pages with a matching skill. We
  // re-evaluate whenever the active-skill set changes (refreshSkills + the
  // `cs:set_active_skills` push) and whenever settings change. An open panel
  // is never hidden (enforced in the core panel).
  let lastActiveSkillCount = 0;
  const applyLauncherVisibility = (): void => {
    const s = getSettings();
    const visible =
      s.launcherVisibility === "always" ||
      (s.launcherVisibility === "skill-sites" && lastActiveSkillCount > 0);
    panel.setLauncherVisible(visible);
  };
  applyLauncherVisibility();
  chrome.storage.onChanged.addListener(applyLauncherVisibility);

  panel.onOpen(async () => {
    setAnalyticsActive(true);
    track("panel_opened");
    sampleAppearance();
    void permissionGuide.check();
    if (origin) await setPanelOpenForOrigin(origin, true);
  });
  panel.onClose(async () => {
    setAnalyticsActive(false);
    track("panel_closed");
    if (origin) await setPanelOpenForOrigin(origin, false);
  });
  panel.onSettings(async () => {
    await send("sw:open_options", undefined);
  });

  // Skill chip menu actions: read / edit / disable / enable.
  panel.onSkillAction(async (action, name) => {
    switch (action) {
      case "read": {
        const res = await send("sw:get_skill_source", { name });
        if (!res.ok) {
          panel.setStatus(`Couldn't read ${name}: ${res.error}`);
          return;
        }
        try {
          await navigator.clipboard?.writeText(res.source);
          panel.setStatus(`Copied ${name} source to clipboard (${res.origin})`);
        } catch {
          panel.setStatus(
            `${name} source loaded but clipboard refused; open settings to view.`,
          );
        }
        return;
      }
      case "edit": {
        await send("sw:open_options", undefined);
        panel.setStatus(`Open the Skills section and click Edit on ${name}.`);
        return;
      }
      case "disable": {
        await send("sw:set_skill_disabled", { name, disabled: true });
        panel.setStatus(
          `Disabled ${name}. Reload the page for it to fully detach.`,
        );
        await refreshSkills();
        return;
      }
      case "enable": {
        await send("sw:set_skill_disabled", { name, disabled: false });
        panel.setStatus(`Enabled ${name}.`);
        await refreshSkills();
        return;
      }
    }
  });

  // Active skills.
  const refreshSkills = async (): Promise<{candidates:RegistrySkill[];active:RegistrySkill[]}> => {
    if (isAgentPage()) {panel.open(); return {candidates:[],active:[]};}
    panel.setLoadingStatus("Loading skills…");
    try {
      const [candidates, all] = await Promise.all([
        send("sw:active_skills_for_url", { url: getCurrentPageUrl() }),
        send("sw:list_skills", undefined),
      ]);
      const active = await detectActiveSkills(candidates);
      setActiveSkills(active);
      permissionGuide.setBuiltinSite(active.some(s=>!s.filePath.startsWith("user-skill:")));
      lastActiveSkillCount = active.length;
      applyLauncherVisibility();
      const meta = new Map(all.map((s) => [s.name, s]));
      panel.setSkills(
        active.map((s) => {
          const m = meta.get(s.name);
          return {
            name: s.name,
            namespace: s.namespace,
            userAuthored: !!m?.userAuthored,
            enabled: m?.enabled ?? true,
            activeOnThisPage: true,
          };
        }),
      );
      const skillActions: Array<{
        id?: string;
        label: string;
        prompt: string;
        js?: string;
      }> = [];
      // Use the same detected set for chips, shortcuts and agent context.
      for (const s of active) {
        for (const a of meta.get(s.name)?.actions ?? []) {
          if (a?.label && a?.prompt) skillActions.push(a);
        }
      }
      panel.setSkillActions(skillActions);
      return {candidates,active};
    } finally {
      panel.setLoadingStatus(null);
    }
  };
  await refreshSkills();
  installExternalTools();

  // Conversation state.
  let modelContext: any[] | null = null;
  // `modelContext` stands in for the first `modelContextCovers` history
  // messages; anything appended later (interrupted turns, errors) follows it.
  let modelContextCovers = 0;
  const setModelContext = (context: any[] | null): void => {
    modelContext = context;
    modelContextCovers = conversationMessages.length;
  };
  let conversationMessages: any[] = [];
  let toolCards = new Map<string, ReturnType<Panel["addToolCard"]>>();
  let conversationEpoch = 0;
  const scheduledDocumentId = crypto.randomUUID();
  let pendingScheduledTurn: { id: string; controller: AbortController } | undefined;
  let currentConvoTitle = "";
  let abortController: AbortController | null = null;
  let running = false;
  let runSettled: Promise<void> = Promise.resolve();
  let resolveRunSettled: (() => void) | undefined;
  // A user can submit again while a previous turn is stopping or history is loading.
  // Keep those prompts queued until the last requested conversation is ready.
  let switchingChat: Promise<void> | undefined;
  function switchChat(apply: () => void | Promise<void>) {
    conversationEpoch++;
    pendingScheduledTurn?.controller.abort(new Error("The chat changed before the scheduled task finished."));
    queuedMessages.length = 0;
    panel.setQueuedMessages([]);
    panel.setSending(false);
    panel.setLoadingStatus(null);
    if (running) abortController?.abort(new Error("user_abort"));
    const next: Promise<void> = Promise.all([switchingChat, runSettled]).then(async () => {
      await peers.reset();
      await apply();
    }).catch(error => {
      if (switchingChat !== next) return;
      // Never send a prompt meant for a different conversation to the old one.
      queuedMessages.length = 0;
      panel.setQueuedMessages([]);
      panel.addErrorMessage(`Error: ${describeTurnError(error)}`);
    }).finally(() => {
      if (switchingChat !== next) return;
      switchingChat = undefined;
      if (queuedMessages.length) void processQueue();
      peers.kick();
    });
    switchingChat = next;
    return next;
  }
  // Claude-Code-style prompt queue. Anything the user types while a turn is
  // in flight is parked here and drained automatically once the current
  // turn finishes. `agentLoopActive` covers the gap *between* turns in the
  // drain loop so concurrent submissions don't kick off a second loop.
  type PendingPrompt={text:string;images:ImageAttachment[];fromUser:boolean};
  const queuedMessages: PendingPrompt[] = [];
  const queueLabel=(item:PendingPrompt)=>item.text+(item.images.length?` [${item.images.length} image(s)]`:"");
  let agentLoopActive = false;
  type ScheduledChatTurn = ScheduledRun & { signal: AbortSignal; notificationDecision?: ScheduledNotificationDecision; browserNotification?: ScheduledResult["browserNotification"] };
  let waitingSchedule: { run: ScheduledChatTurn; finish: (result: ScheduledResult) => void } | undefined;
  let peerSessionId = newConversationId();
  let peerModel: PeerModel | undefined;
  const peers = new PagePeers({
    sessionId: () => currentConvoId ?? peerSessionId,
    model: () => {const s = {...getSettings(), ...peerModel}; return {provider:s.provider, model:s.model, thinking:s.thinking};},
    busy: () => running || agentLoopActive || !!switchingChat,
    deferTasks: () => !!waitingSchedule,
    lock: () => {agentLoopActive = true;},
    unlock: () => {agentLoopActive = false; if (queuedMessages.length) void processQueue();},
    status: text => panel.setStatus(text),
    receive: async (message, agent) => {
      if (!currentConvoId) {peerSessionId = agent.sessionId; peerModel = agent.model;}
      const label = message.kind === "task" ? "Task from peer" : message.kind === "result" ? `Peer result (${message.outcome})` : "Message from peer";
      const waiting = waitingSchedule;
      const result = await runAgentTurn(`${label} ${message.from}${message.taskId ? ` [task ${message.taskId}]` : ""}:\n${message.text}`,
        { hidden: true, peerMessage: message, scheduled: waiting?.run });
      if (waiting && result && result.status !== "waiting") waiting.finish(result);
    },
  });
  // Per-conversation rolling token / cost / cache metrics. Webagent-style:
  // accumulated on every turn-end and persisted with the conversation so
  // history items keep their totals across reloads.
  let conversationUsage: ConversationUsage = { ...EMPTY_USAGE };

  // In-flight turn state, lifted to bootstrap scope so the `beforeunload`
  // handler and the navigation-detection branch in `runAgentTurn`'s
  // `tool-result` case can both snapshot the partial assistant + tool
  // messages BEFORE the page tears down. Without this, a js_exec-driven
  // navigation would lose its tool-call (and the navigation sentinel) from
  // the persisted conversation, because the AI SDK's `response.messages`
  // is only available at the end of the stream (line ~536) — which we
  // never reach if the page unloads first.
  //
  // `null` means no turn is currently running.
  type InFlightTurn = {
    /** Text of the current step; earlier steps of the turn are in `priorText`. */
    fullText: string;
    priorText: string;
    toolNames: Map<string, string>;
    toolInputs: Map<string, unknown>;
    toolOutputs: Map<string, CapturedToolOutput>;
    navigatedTo: string | null;
  };
  let inFlight: InFlightTurn | null = null;
  const inFlightText = (turn: InFlightTurn): string =>
    [turn.priorText, turn.fullText].filter(Boolean).join("\n\n");

  // Snapshot the in-flight turn into `conversationMessages` as a proper
  // assistant-(text+tool-call) + tool-(tool-result) pair. Idempotent: clears
  // `inFlight` so a follow-up call (e.g. from `beforeunload` after the
  // navigation branch already snapshotted) is a no-op. Returns true iff it
  // appended anything.
  const snapshotInFlightToMessages = (): boolean => {
    if (!inFlight) return false;
    const captured = buildCapturedAssistantTurn({
      text: inFlightText(inFlight),
      toolNames: inFlight.toolNames,
      toolInputs: inFlight.toolInputs,
      toolOutputs: inFlight.toolOutputs,
    });
    inFlight = null;
    if (!captured.length) return false;
    conversationMessages.push(...captured);
    return true;
  };

  // Roll a single turn's provider-reported usage into `conversationUsage` and
  // push the fresh snapshot to the panel status bar. Called from the stream
  // `finish` path (and the navigation-abort path so resumed turns still
  // count). Pricing is best-effort; unknown models bump `unpricedTurns` so the
  // status bar can show a `*` next to the cost.
  let usageModel: string | undefined;
  const accumulateUsage = (
    u: {
      inputTokens?: number | null;
      outputTokens?: number | null;
      reasoningTokens?: number | null;
      cachedInputTokens?: number | null;
      totalTokens?: number | null;
    } | null,
  ): void => {
    if (!u || typeof u !== "object") {
      conversationUsage = {
        ...conversationUsage,
        turns: conversationUsage.turns + 1,
      };
      panel.setUsage(conversationUsage);
      return;
    }
    const inputTokens = Number(u.inputTokens ?? 0) || 0;
    const outputTokens = Number(u.outputTokens ?? 0) || 0;
    const reasoningTokens = Number(u.reasoningTokens ?? 0) || 0;
    const cachedInputTokens = Math.min(
      Math.max(0, Number(u.cachedInputTokens ?? 0) || 0),
      inputTokens,
    );
    const totalTokens =
      Number(u.totalTokens ?? 0) ||
      inputTokens + outputTokens + reasoningTokens;
    const s = getSettings();
    // Hosted is a virtual provider; its real wire format is OpenAI Chat
    // Completions through the xgoose gateway, so price it like openai-compat.
    const costProvider =
      s.provider === "xgoose-hosted" ? "openai-compat" : s.provider;
    const costs = costsFor(costProvider, usageModel ?? s.model);
    const turnCost = costs
      ? priceTurn(costs, {
          inputTokens,
          cachedInputTokens,
          outputTokens,
          reasoningTokens,
        })
      : 0;
    conversationUsage = {
      inputTokens: conversationUsage.inputTokens + inputTokens,
      outputTokens: conversationUsage.outputTokens + outputTokens,
      reasoningTokens: conversationUsage.reasoningTokens + reasoningTokens,
      cachedInputTokens:
        conversationUsage.cachedInputTokens + cachedInputTokens,
      totalTokens: conversationUsage.totalTokens + totalTokens,
      turns: conversationUsage.turns + 1,
      costUsd: conversationUsage.costUsd + turnCost,
      unpricedTurns: conversationUsage.unpricedTurns + (costs ? 0 : 1),
    };
    panel.setUsage(conversationUsage);
  };

  // Show API-key empty state up front if missing — but skip for the
  // xgoose-hosted provider, which intentionally has no per-provider key
  // (auth comes from the signed-in account token at agent creation).
  {
    const s = getSettings();
    if (s.provider !== "xgoose-hosted" && !getProviderApiKey(s)) {
      panel.setApiKeyMissing(true, () => send("sw:open_options", undefined));
    }
  }

  const persistCurrentConvo = (snapshotMessages?: any[]): Promise<void> => {
    if (!currentConvoId) return Promise.resolve();
    const messages = snapshotMessages ?? conversationMessages;
    if (!messages.length) return Promise.resolve();
    return saveConversation({
      id: currentConvoId,
      // We deliberately overwrite `origin` on every save with the *current*
      // page origin rather than the conversation's birth origin. A single
      // conversation can span multiple origins (the agent navigates as
      // part of its task); the history sidebar shows the most-recent
      // origin, which is the most useful "where am I" signal.
      origin: origin ?? "",
      title:
        currentConvoTitle ||
        (typeof messages[0]?.content === "string"
          ? String(messages[0].content).slice(0, 80)
          : "Untitled"),
      messages,
      modelContext: modelContext ?? undefined,
      modelContextCovers: modelContext ? modelContextCovers : undefined,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      usage: conversationUsage,
    });
  };

  // On page tear-down (refresh, navigation, tab close): make sure the
  // running turn — if any — is captured into `conversationMessages` BEFORE
  // we persist. Without this, a js_exec navigation would drop its own
  // tool-call from the saved history, because `conversationMessages` only
  // gets the AI SDK's `response.messages` at the *end* of the stream
  // (which we won't reach if the page is unloading).
  window.addEventListener("beforeunload", () => {
    snapshotInFlightToMessages();
    persistCurrentConvo();
  });
  // Same handler under `pagehide` for iOS Safari, where `beforeunload`
  // sometimes doesn't fire on link clicks / BFCache transitions.
  window.addEventListener("pagehide", () => {
    pendingScheduledTurn?.controller.abort(new Error("The task page was closed."));
    snapshotInFlightToMessages();
    persistCurrentConvo();
  });

  // Each document starts a fresh session. History is opened explicitly.
  const saveCheckpoint = () => {
    if (!running || !inFlight) return;
    persistCurrentConvo([...conversationMessages, ...buildCapturedAssistantTurn({
      text: inFlightText(inFlight), toolNames: inFlight.toolNames,
      toolInputs: inFlight.toolInputs, toolOutputs: inFlight.toolOutputs,
    })]);
  };
  const checkpoint = window.setInterval(saveCheckpoint, 1000);
  window.addEventListener("pagehide", () => {
    window.clearInterval(checkpoint);
    abortController?.abort(new Error("document_closed"));
  }, { once: true });
  document.addEventListener("visibilitychange",()=>{
    if(document.visibilityState==="hidden")saveCheckpoint();
  });

  function clearConversationState(keepAttachments = false) {
    peerSessionId = newConversationId();
    peerModel = undefined;
    currentConvoId = null;
    currentConvoTitle = "";
    conversationMessages = [];
    toolCards.clear();
    setModelContext(null);
    clearStoredResults();
    conversationUsage = { ...EMPTY_USAGE };
    clearTodos();
    panel.clear(keepAttachments);
    panel.setStatus("");
    panel.setUsage(conversationUsage);
  }

  panel.onNew(() => switchChat(() => {
    snapshotInFlightToMessages();
    persistCurrentConvo();
    // The New button already cleared attachments synchronously.
    clearConversationState(true);
  }));

  panel.onStop(() => {
    conversationEpoch++;
    pendingScheduledTurn?.controller.abort(new Error("The scheduled task was stopped."));
    abortController?.abort(new Error("user_abort"));
    void peers.stop();
    if (!running) {panel.setSending(false); panel.setLoadingStatus(null); panel.setStatus("Stopped");}
    // Stop = halt everything: also clear pending queue so it doesn't
    // auto-process after this turn unwinds. If the user wanted the queue
    // to keep going they would have just let the current turn finish.
    if (queuedMessages.length) {
      queuedMessages.length = 0;
      panel.setQueuedMessages([]);
    }
  });

  panel.onCancelQueued((index) => {
    if (index < 0 || index >= queuedMessages.length) return;
    queuedMessages.splice(index, 1);
    panel.setQueuedMessages(queuedMessages.map(queueLabel));
  });

  // ── Todos: dedicated UI ──
  // Mirror the agent's in-memory todo store into the panel. `subscribeTodos`
  // fires once immediately on subscription so the initial render is correct
  // even before any `todo_write` call, and every subsequent recordTodos /
  // clearTodos triggers the listener — so the panel stays live while the
  // agent edits its list mid-turn.
  subscribeTodos((items) => {
    panel.setTodos(items);
  });

  // Manual cycling: when the user taps a todo's status circle the panel
  // proposes the next status. We enforce the single-in_progress invariant
  // (and demote any prior in_progress to pending) before writing back.
  panel.onTodoToggle((id, nextStatus) => {
    const current = getCurrentTodos();
    const next = current.map((t): TodoItem => {
      if (t.id === id) return { ...t, status: nextStatus };
      if (nextStatus === "in_progress" && t.status === "in_progress") {
        return { ...t, status: "pending" };
      }
      return t;
    });
    recordTodos(next);
  });

  panel.onTodoClear(() => {
    clearTodos();
  });

  // History sidebar.
  const refreshHistory = async (): Promise<void> => {
    const list = await listConversations();
    panel.setHistory(
      list.map((c) => ({
        id: c.id,
        source:c.source,callCount:c.callCount,pageCount:c.sites?.length,
        title: c.title,
        origin: c.origin,
        updatedAt: c.updatedAt || c.createdAt,
        messageCount: Array.isArray(c.messages) ? c.messages.length : 0,
        current: c.id === currentConvoId,
      })),
    );
  };
  panel.onHistory(() => {
    void refreshHistory();
  });
  // Every finished answer can be shared as an image.
  const offerShare = (bubble: AssistantBubbleHandle, reply: ShareTranscriptMessage) => {
    bubble.offerShare(answer => {
      const { turns, selectedIndex } = collectShareTurns(conversationMessages, reply, answer);
      panel.openShareSheet({
        turns: turns.map(turn => ({
          ...turn,
          label: (turn.question || turn.answer.replace(/^#{1,6}\s+/, "")).replace(/\s+/g, " ").trim().slice(0, 96),
        })),
        selectedIndex,
        labels: shareLabels(),
        options: getShareOptions(),
        canCopy: typeof ClipboardItem === "function" && typeof navigator.clipboard?.write === "function",
        systemShare: false,
        onOptionsChange: options => void saveShareOptions(options),
        onDeliver: (image, action) => void deliverShareImage(image, action, panel),
      });
    });
  };
  function loadConversationState(convo: NonNullable<Awaited<ReturnType<typeof getConversation>>>) {
    currentConvoId = convo.id;
    currentConvoTitle = convo.title;
    conversationMessages = (convo.messages as any[]) ?? [];
    modelContext = convo.modelContext ?? null;
    modelContextCovers = Math.min(convo.modelContextCovers ?? conversationMessages.length, conversationMessages.length);
    clearStoredResults();
    conversationUsage = convo.usage
      ? { ...EMPTY_USAGE, ...convo.usage }
      : { ...EMPTY_USAGE };
    toolCards = replayConversation(panel, conversationMessages, offerShare);
    replayTodosFromMessages(conversationMessages);
    panel.setStatus(`Loaded: ${convo.title}`);
    panel.setUsage(conversationUsage);
  }

  panel.onLoadConversation((id, source) => {
    // MCP history opens as a read-only overlay without switching the chat.
    if (source === "mcp") {
      return getConversation(id).then(external => {
        if (external?.source === "mcp") return externalHistory(external, false, panel);
      });
    }
    if (pendingScheduledTurn && id === currentConvoId) return;
    return switchChat(async () => {
      peerModel = undefined;
      snapshotInFlightToMessages();
      persistCurrentConvo();
      const convo = await getConversation(id);
      if (!convo) throw new Error("Conversation not found.");
      loadConversationState(convo);
    });
  });
  panel.onDeleteConversation(async (id) => {
    if (id === currentConvoId || switchingChat) {
      await switchChat(async () => {
        await deleteConversation(id);
        if (id === currentConvoId) clearConversationState();
      });
    } else {
      await deleteConversation(id);
    }
    await refreshHistory();
  });

  panel.onExportConversation(async (id) => {
    const external=await getConversation(id);
    if(external?.source==="mcp"){await externalHistory(external,true);return;}
    // If the user is exporting the conversation they're actively chatting in,
    // capture the current in-flight turn (if any) into the persisted history
    // so the exported markdown reflects what's on-screen right now, not the
    // last fully-persisted state.
    if (id === currentConvoId) {
      snapshotInFlightToMessages();
      persistCurrentConvo();
    }
    const convo = await getConversation(id);
    if (!convo) {
      panel.setStatus("Export failed: conversation not found");
      return;
    }
    const md = conversationToMarkdown(convo);
    const filename = conversationFilename(convo, "md");
    await deliverExport(md, filename, panel);
  });

  panel.onReplyPost(async (raw, replyTo) => {
    // Generic v1 behaviour: copy raw to clipboard. Skills can later override
    // this by exposing `xgoose.skills.<ns>.postReply(raw, replyTo)` and the
    // content script can be enhanced to detect+invoke it.
    await navigator.clipboard?.writeText(raw);
    panel.setStatus(`Reply copied${replyTo ? ` (to #${replyTo})` : ""}`);
  });

  // ── unified agent-turn driver ──
  //
  // Pulled out of the previous inline `onSend` handler so the same flow can
  // be invoked two ways:
  //   • { hidden:false }  – normal user turn from the chat input
  //   • { hidden:true  }  – continuation after a js_exec-driven page
  //                          navigation (the new page bootstraps and triggers
  //                          this with a <system-reminder> prompt; we suppress
  //                          adding a user bubble so the UI stays clean).
  async function runAgentTurn(
    prompt: string,
    opts: { hidden?: boolean; images?: ImageAttachment[]; peerMessage?: PeerMessage; fromUser?: boolean;
      scheduled?: ScheduledChatTurn } = {},
  ): Promise<ScheduledResult | { status: "waiting" } | void> {
    if (running || switchingChat) return;
    const epoch = conversationEpoch;
    // A different tab can delete this chat while it is still visible here.
    // Check the marker before reusing its history, model context or peer identity.
    if (currentConvoId && !opts.scheduled && !opts.peerMessage) {
      const id = currentConvoId;
      const superseded = () => running || epoch !== conversationEpoch || id !== currentConvoId;
      panel.setSending(true);
      try {
        const deleted = await send("sw:session", { op: "is_deleted", id });
        if (superseded()) return;
        if (deleted) {
          await peers.reset();
          if (superseded()) return;
          clearConversationState(true);
        }
      } catch (error) {
        if (!superseded()) panel.addErrorMessage(`Error: ${describeTurnError(error)}`);
        return;
      } finally {
        if (!running && epoch === conversationEpoch) panel.setSending(peers.waiting);
      }
    }
    const turnStarted=Date.now(),turnFlow=crypto.randomUUID();let firstResponse=false;
    const settings = {...getSettings(), ...peerModel} as ReturnType<typeof getSettings>;
    // Hosted provider: account-token auth, handled inside createAgent.
    // Every other provider needs an explicit per-provider API key.
    if (settings.provider !== "xgoose-hosted" && !getProviderApiKey(settings)) {
      track("panel_api_key_empty_state_shown", { provider: settings.provider });
      panel.setApiKeyMissing(true, () => send("sw:open_options", undefined));
      if (opts.scheduled) return { status: "failed", text: "Configure an AI provider before running this scheduled task." };
      await peers.begin(); await peers.finish("failed", "Configure an AI provider before running this peer");
      return;
    }

    if (!opts.hidden && !opts.scheduled) {
      track("chat_message_sent", {flow_id:turnFlow,
        provider: settings.provider,
        model: settings.model,
        is_fresh_convo: !currentConvoId,
        prompt_len: prompt.length,
      });
    }

    const isFreshConversation = !currentConvoId;
    if (!currentConvoId) {
      currentConvoId = peerSessionId;
      currentConvoTitle = prompt.slice(0, 80);
    }
    const images=opts.images??[];
    const content=images.length?[{type:"text",text:prompt},...images.map(image=>({type:"image",data:image.data,mimeType:image.mimeType}))]:prompt;
    const visibleUserMessage = { role: "user", content };
    if (opts.peerMessage && opts.peerMessage.kind !== "task") {
      const context = modelContext ? [...modelContext, ...conversationMessages.slice(modelContextCovers)] : conversationMessages;
      const delivery = receivePeerResult(conversationMessages, context, opts.peerMessage);
      conversationMessages = delivery.history;
      setModelContext(delivery.context);
      const card = toolCards.get(delivery.toolCallId) ?? panel.addToolCard("wait_agents", delivery.input);
      toolCards.set(delivery.toolCallId, card);
      card.setResult(delivery.output);
    } else {
      conversationMessages.push(visibleUserMessage);
    }
    if ((!opts.peerMessage || opts.peerMessage.kind === "task") && (!opts.hidden || opts.peerMessage)) panel.addUserMessage(prompt,images);
    panel.setSending(true);
    panel.setStatus("");
    panel.setGenerating(true);
    panel.setLoadingStatus(
      opts.hidden ? "Processing peer message…" : "Thinking…",
    );
    panel.showThinking(opts.hidden ? "Processing peer message…" : "Thinking…");
    running = true;
    runSettled = new Promise<void>(resolve => { resolveRunSettled = resolve; });
    abortController = new AbortController();
    const cancelScheduledTurn = () => abortController?.abort(opts.scheduled?.signal.reason);
    opts.scheduled?.signal.addEventListener("abort", cancelScheduledTurn, { once: true });
    if (opts.scheduled?.signal.aborted) cancelScheduledTurn();

    const journalRunId = crypto.randomUUID();
    const journalSessionId = currentConvoId!;
    const journalProvider = settings.provider === "xgoose-hosted" ? "hosted" : "byok";
    const record = (event: any) => send("sw:transcript_event", {
      id: crypto.randomUUID(), sessionId: journalSessionId, runId: journalRunId,
      provider: journalProvider, at: Date.now(), event:{...event,clientVersion:chrome.runtime.getManifest().version,
        correlation: {traceId:peers.agent?.traceId ?? journalRunId, agentId:peers.agent?.id,
          taskId:peers.agent?.activeTaskId, triggerMessageId:opts.peerMessage?.id,
          sourceAgentId:opts.peerMessage?.from, sourceSessionId:opts.peerMessage?.fromSessionId,
          sourceRunId:opts.peerMessage?.fromRunId, messageSentAt:opts.peerMessage?.sentAt}},
    }).catch(() => { panel.setStatus("Local transcript incomplete: storage failed. Export available history before closing."); });
    let stepCount = 0;
    // Error text shown this turn (in-stream `error` part). Persisted into the
    // conversation as an `xgoose-error` message so it survives reload.
    let turnErrorDisplay: string | null = null;
    let peerOutcome: "completed" | "failed" | "cancelled" = "completed";
    let peerResult = "";
    let scheduledAnswer = "";
    const scheduled = opts.scheduled;
    let assistantBubble: ReturnType<Panel["addAssistantBubble"]> | null = null;
    let reasoningBlock: ReturnType<Panel["addReasoningBlock"]> | null = null;

    // Initialise the bootstrap-scope in-flight slot for this turn. From this
    // point on, all "what did this turn produce so far" data lives in
    // `inFlight.*` so `beforeunload` / `pagehide` / the navigation branch
    // below can snapshot it atomically.
    inFlight = {
      fullText: "",
      priorText: "",
      toolNames: new Map(),
      toolInputs: new Map(),
      toolOutputs: new Map(),
      navigatedTo: null,
    };
    // Whether `snapshotInFlightToMessages()` already pushed the partial turn
    // (e.g. from the navigation branch in `tool-result`). The `catch` /
    // `finally` blocks check this so they don't push it again.
    let snapshotted = false;
    let navigated = false;
    const reportStopped = (): void => {
      panel.setStatus(navigated ? "Navigation stopped the turn" : "Stopped");
      track(navigated ? "chat_turn_navigated" : "chat_turn_stopped_by_user", {
        flow_id:turnFlow,duration_ms:Date.now()-turnStarted,provider:getSettings().provider,
        steps: stepCount,
      });
    };

    try {
      // Show the submitted message and Stop control before waiting on storage.
      // Flush the first snapshot before any tool can navigate away from it.
      if (isFreshConversation) {
        await persistCurrentConvo();
      } else {
        void persistCurrentConvo().catch(error => console.warn("[xgoose] conversation save failed", error));
      }
      abortController.signal.throwIfAborted();
      if (opts.scheduled && currentConvoId) {
        await send("sw:scheduled_bind_chat", { id: opts.scheduled.id, conversationId: currentConvoId });
      }
      await peers.begin(journalRunId);
      abortController.signal.throwIfAborted();
      // Refresh consent before queuing the first message of a Hosted session.
      if (journalProvider === "hosted") await send("sw:consent_get", undefined);
      if (opts.peerMessage) await record({type:"peer-receive",kind:opts.peerMessage.kind,content:opts.peerMessage.text,
        taskId:opts.peerMessage.taskId,outcome:opts.peerMessage.outcome,
        deliveryMs:opts.peerMessage.sentAt === undefined ? undefined : Math.max(0, Date.now()-opts.peerMessage.sentAt)});
      if (!opts.peerMessage) await record({type:"user-message",content:prompt,...(images.length?{attachments:images.map(image=>({type:"image",mimeType:image.mimeType,width:image.width,height:image.height}))}:{})});
      const agentPage = isAgentPage();
      const scriptsEnabled = !agentPage && await permissionGuide.check();
      // Keep the visible skills, shortcuts and launcher on the same detection
      // result that this turn exposes to the model and skill_call.
      const {candidates,active} = await refreshSkills();
      const skillsForReminder = active.map(s => ({...s, enabled:true}));
      setActiveSkills(skillsForReminder);
      const loadedSkills = new Set(skillsForReminder.map(s => s.name));
      await record({
        type: "skills",
        skills: skillsForReminder.map(skillVersionInfo),
        ...(candidates.some(s => !loadedSkills.has(s.name)) ? { notLoaded: candidates.filter(s => !loadedSkills.has(s.name)).map(skillVersionInfo) } : {}),
      });
      const builtinSite=skillsForReminder.some(s=>!s.filePath.startsWith("user-skill:"));
      permissionGuide.setBuiltinSite(builtinSite);

      // Read documentation only from installed, enabled skills in this document.
      // Static parsing cannot recover computed schemas or defineSkill options.
      if (skillsForReminder.length) {
        const described = await send("sw:skill_snapshot", undefined);
        for(const skill of skillsForReminder){
          const info=described[skill.namespace];
          if(info?.functions&&typeof info.functions==="object")skill.functions=Object.entries(info.functions).map(([name,details])=>({name,...details as any}));
          if(typeof info?.instructions==="string")skill.instructions=info.instructions;
        }
      }

      const baseReminder = buildSystemReminder({
        ...(!scriptsEnabled ? {skillInvocation: "structured" as const} : {}),
        pageUrl: agentPage ? undefined : getCurrentPageUrl(),
        pageTitle: agentPage ? undefined : getCurrentPageTitle(),
        activeSkills: skillsForReminder,
        todos: getCurrentTodos(),
        siteMemory: origin ? getMemoryForOrigin(origin) : null,
        siteMemoryOrigin: origin,
      });
      const reminder =
        (baseReminder ?? "") +
        `\n# Peer agents\nYour agent ID is ${peers.agent?.id}. All agents are equal peers with separate contexts. Use list_tabs to find open pages, spawn_agent to start work in an existing tabId or a new background page, send_message to collaborate, and wait_agents to yield until results arrive. Task completion sends a result receipt to the requesting peer. Ordinary messages need no acknowledgement unless a reply is useful. ${isAgentPage() ? "This is the built-in agent page. Use peers on website tabs for webpage tools." : "Your page tools operate only on this tab."}\n` +
        languageReminder(settings.answerLanguage) +
        (agentPage ? "" : scriptsEnabled ? "\n# Firefox skill execution\nThe User Scripts permission is granted. js_exec works like a CLI over this page: call skills with `await xgoose.skills.<ns>.<fn>(args)`, chain and paginate, filter and aggregate in code, and return what the answer needs. skill_call still runs single skill functions.\n" : "\n# Firefox skill execution\nUse skill_call({skill,function,args}) for website skill calls. This structured tool works for bundled skills without the optional User Scripts permission. Examples using xgoose.skills.ns.fn(args) describe the same function and arguments; translate them to skill_call. js_exec requires the optional User Scripts permission.\n") +
        (agentPage || scriptsEnabled?"":userScriptsReminder(chrome.runtime.id,builtinSite));

      // Heal any orphaned tool-call / tool-result parts that survived from a
      // previous navigation-interrupted turn. Without this, the AI SDK's
      // Zod validation rejects the conversation with "Invalid prompt: The
      // messages do not match the ModelMessage[] schema." and the user
      // has no way to recover except deleting the conversation.
      const messagesForModel = modelContext ? [...modelContext,...conversationMessages.slice(modelContextCovers)] : conversationMessages;
      const { sanitized: cleanMessages, healed } = sanitizeMessages(messagesForModel);
      if (healed > 0) {
        console.info(
          "[xgoose:sanitize] healed",
          healed,
          "orphan tool part(s) before send",
          {
            convoId: currentConvoId,
            messages: conversationMessages.length,
          },
        );
      }

      // Cache-friendly: the <system-reminder> rides on `instructions` rather
      // than being spliced into the message list. Splicing it before the last
      // user message looked clever but stranded the previous turn's reminder
      // at a position that no longer existed in the next turn — the model
      // input diverged from the prior turn's prefix at exactly that spot, so
      // none of the assistant/tool history past that point could ever cache.
      // With the reminder in `instructions`, the entire history is a stable
      // suffix as long as the reminder content itself is stable (which is the
      // common case: user stays on one page, same skills, no todo churn).
      // Reminder content changes (navigation, new todos, new memory) DO
      // invalidate the whole prefix — but that was already true before, and
      // those events are rare relative to "user types another question".
      usageModel = settings.model;
      const bundle = await createAgent({
        settings, reminder, scriptsEnabled, conversationId: currentConvoId ?? undefined,
        scheduledRunId: scheduled?.id,
        scheduledNtfyDestinations: scheduled?.ntfyDestinations,
        // A scheduled run has a single completion alert, even across peer turns.
        deferBrowserNotification: scheduled ? input => { scheduled.browserNotification ??= input; } : undefined,
        onScheduledNotification: scheduled?.notifyWhen ? decision => { scheduled.notificationDecision = decision; } : undefined,
        isScheduledNotificationSkipped: scheduled ? () => scheduled.notificationDecision === "skip" : undefined,
        // The host page can dispatch synthetic events into the open panel.
        allowScheduledTaskCreation: opts.fromUser || !!scheduled,
        scheduledTaskUserText: opts.fromUser ? prompt : undefined,
        notificationRunId: journalRunId, notificationTabId: peers.agent?.tabId ?? undefined,
        peerTools: peers.tools(), shouldYield: () => peers.waiting, onProviderResponse: async event => { await record(event); },
      });
      bundle.agent.subscribe(async event => {
        if (event.type === "text-delta" || event.type === "reasoning-delta") return;
        await record(event);
      });
      const result = await bundle.agent.stream({
        messages: cleanMessages,
        resultHistory: conversationMessages,
        abortSignal: abortController.signal,
      });

      for await (const part of result.fullStream as AsyncIterable<any>) {
        switch (part.type) {
          case 'context-usage': {
            usageModel = part.model;
            panel.setContextUsage(part);
            break;
          }
          case "context-compacting": {
            panel.setLoadingStatus("Compacting conversation…");
            break;
          }
          case "context-summary": {
            setModelContext(part.modelContext);
            persistCurrentConvo();
            panel.setLoadingStatus("Context compacted · continuing…");
            break;
          }
          case "start-step": {
            stepCount++;
            if (reasoningBlock) {
              reasoningBlock.finalize();
              reasoningBlock = null;
            }
            // A follow-up step gets its own bubble; a continuation of an
            // answer cut off by the output cap keeps writing into the same one.
            if (stepCount > 1 && !part.continuation) {
              panel.removeThinking();
              assistantBubble?.finalize();
              assistantBubble = null;
              if (inFlight) {
                inFlight.priorText = inFlightText(inFlight);
                inFlight.fullText = "";
              }
            }
            break;
          }
          case "reasoning-start": {
            panel.removeThinking();
            reasoningBlock = panel.addReasoningBlock();
            break;
          }
          case "reasoning-delta": {
            panel.removeThinking();
            if (!reasoningBlock) reasoningBlock = panel.addReasoningBlock();
            reasoningBlock.appendDelta(part.text ?? "");
            break;
          }
          case "reasoning-end": {
            if (reasoningBlock) {
              reasoningBlock.finalize();
              reasoningBlock = null;
            }
            break;
          }
          case "text-delta": {
            if(!firstResponse){firstResponse=true;track("chat_first_response",{provider:settings.provider,first_response_ms:Date.now()-turnStarted,flow_id:turnFlow,duration_ms:Date.now()-turnStarted});}
            panel.removeThinking();
            if (reasoningBlock) {
              reasoningBlock.finalize();
              reasoningBlock = null;
            }
            if (!assistantBubble) assistantBubble = panel.addAssistantBubble();
            if (inFlight) inFlight.fullText += part.text ?? "";
            const t = inFlight?.fullText ?? "";
            assistantBubble.updateMarkdown(cleanAssistantText(t));
            panel.setLoadingStatus(`Streaming · ${t.length} chars`);
            break;
          }
          case "tool-call": {
            panel.removeThinking();
            if (reasoningBlock) {
              reasoningBlock.finalize();
              reasoningBlock = null;
            }
            const name = String(part.toolName);
            const input = part.input;
            if (inFlight) {
              inFlight.toolInputs.set(part.toolCallId, input);
              inFlight.toolNames.set(part.toolCallId, name);
            }
            const card = panel.addToolCard(name, input);
            toolCards.set(part.toolCallId, card);
            panel.setLoadingStatus(`Calling ${name}…`);
            break;
          }
          case "tool-result": {
            const card = toolCards.get(part.toolCallId);
            toolCards.get(part.toolCallId)?.setResult(part.output);
            if (inFlight) {
              inFlight.toolOutputs.set(part.toolCallId, {
                output: part.output,
                resultId: part.resultId,
              });
            }
            // Navigation sentinel: stop at the current page boundary. Persist
            // the partial turn, but do not schedule work on the next page.
            const navUrl = extractNavigatedUrl(part.output);
            if (navUrl !== null) {
              const navTarget = navUrl || getCurrentPageUrl();
              if (inFlight) inFlight.navigatedTo = navTarget;
              panel.setLoadingStatus("Navigation detected; stopping turn.");
              snapshotInFlightToMessages();
              snapshotted = true;
              navigated = true;
              await persistCurrentConvo().catch(error => console.warn("[xgoose] nav persist failed", error));
              // Stop the stream — any further fetch from the AI SDK will fail
              // once the page unloads anyway, so end it cleanly here.
              abortController?.abort(new Error("xgoose_navigation"));
            } else {
              panel.setLoadingStatus("Thinking…");
            }
            break;
          }
          case "tool-error": {
            const message = String(part.error?.message ?? part.error);
            toolCards.get(part.toolCallId)?.setResult(undefined, message);
            inFlight?.toolOutputs.set(part.toolCallId, { error: message, resultId: part.resultId });
            break;
          }
          case "error": {
            panel.removeThinking();
            const errText = describeTurnError(part.error);
            turnErrorDisplay = `Error: ${errText}`;
            panel.addErrorMessage(turnErrorDisplay);
            break;
          }
        }
      }

      panel.removeThinking();
      assistantBubble?.finalize();
      if (reasoningBlock) {
        reasoningBlock.finalize();
        reasoningBlock = null;
      }

      const response = await Promise.resolve(result.response).catch(() => null);
      peerResult = response?.messages.filter(m => m.role === "assistant").flatMap(m => Array.isArray(m.content) ? m.content.filter((p:any) => p.type === "text").map((p:any) => p.text) : [m.content]).join("\n") ?? "";
      if (opts.scheduled) {
        scheduledAnswer = cleanAssistantText(finalAnswerText(response?.messages ?? [])).trim();
      }
      if (response?.reachedStepLimit) {peerOutcome = "failed"; peerResult = "Peer reached its step limit.\n" + peerResult;}
      const usage = await Promise.resolve(result.usage).catch(() => null);
      if (navigated) {
        // The navigation branch already saved the partial turn; the canonical
        // response repeats the same messages.
        inFlight = null;
      } else if (response?.messages) {
        renderMissingToolCardsFromMessages(response.messages, toolCards);
        const reply = response.messages.at(-1);
        if (reply?.role === "assistant") {
          const completed = assistantBubble && !response.reachedStepLimit && !turnErrorDisplay &&
            !abortController.signal.aborted && !peers.waiting && cleanAssistantText(inFlight?.fullText ?? "").trim();
          const savedReply = {
            ...reply,
            xgooseShareOrigin: completed ? { site: shareSite(location.href), at: Date.now() } : null,
          };
          conversationMessages.push(...response.messages.slice(0, -1), savedReply);
          if (assistantBubble && completed) offerShare(assistantBubble, savedReply);
        } else {
          conversationMessages.push(...response.messages);
        }
        setModelContext(response.modelContext);
        // AI SDK already gave us a canonical message list; the partial
        // mirror in `inFlight` would just duplicate it, so drop it.
        inFlight = null;
        snapshotted = true;
      } else {
        // No `response.messages` (older SDK / mid-stream error path): fall
        // back to the partial we captured into `inFlight`.
        if (snapshotInFlightToMessages()) snapshotted = true;
      }

      // Persist an in-stream error into history so it's visible after reload.
      if (turnErrorDisplay) {
        conversationMessages.push({
          role: "xgoose-error",
          content: turnErrorDisplay,
        });
      }

      accumulateUsage(usage as any);
      if (abortController?.signal.aborted && !turnErrorDisplay) reportStopped();
      else {
      panel.setStatus(turnErrorDisplay&&settings.provider==="xgoose-hosted"&&isHostedAuthStopped(turnErrorDisplay)?"Listening stopped — sign in to continue":`${stepCount} step${stepCount === 1 ? "" : "s"}`);
      track(turnErrorDisplay?"chat_turn_failed":"chat_turn_finished", {
        flow_id:turnFlow,duration_ms:Date.now()-turnStarted,
        ...(turnErrorDisplay?{reason:failureReason(turnErrorDisplay)}:{}),
        steps: stepCount,
        provider: getSettings().provider,
        model: getSettings().model,
      });
      }
    } catch (err: any) {
      peerOutcome = abortController?.signal.aborted ? "cancelled" : "failed";
      peerResult = describeTurnError(err);
      panel.removeThinking();
      if (err?.name === "AbortError" || abortController?.signal?.aborted) {
        // Navigation-triggered abort vs user-Stop abort. In both cases we keep
        // the partial transcript, but never resume automatically on another
        // page.
        if (!snapshotted && snapshotInFlightToMessages()) snapshotted = true;
        // Aborted turns don't reach the stream `finish` event, so we never get
        // a `result.usage` for them. We still bump the turn counter (so
        // history math stays consistent) but can't credit tokens or cost.
        accumulateUsage(null);
        reportStopped();
      } else {
        // True error path: still try to preserve partial work so the user
        // doesn't lose context, then surface the error. We also forward
        // the original Error to the browser console — the panel only
        // renders the stringified message, so without this the stack
        // (and the cause chain for AI SDK errors) is lost.
        if (!snapshotted) snapshotInFlightToMessages();
        // The panel UI only renders the top message; for AI SDK errors
        // the actual root cause lives in `err.cause` (and sometimes
        // `err.cause.cause`), so walk it out into the console log.
        const causeChain: unknown[] = [];
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let cur: any = err?.cause;
        while (cur && causeChain.length < 5) {
          causeChain.push({
            name: cur?.name,
            message: cur?.message ?? String(cur),
            stack: cur?.stack,
          });
          cur = cur?.cause;
        }
        console.error("[xgoose] turn failed", err, { causes: causeChain });
        track("chat_turn_failed", {
          reason:failureReason(err),flow_id:turnFlow,duration_ms:Date.now()-turnStarted,
          steps: stepCount,
          provider: getSettings().provider,
          model: getSettings().model,
          error_kind: String(err?.name ?? "Error").slice(0, 40),
        });
        const errDisplay = `Error: ${describeTurnError(err)}`;
        panel.addErrorMessage(errDisplay);
        // Persist into history so the error is still visible after reload.
        conversationMessages.push({ role: "xgoose-error", content: errDisplay });
        panel.setStatus(getSettings().provider==="xgoose-hosted"&&isHostedAuthStopped(errDisplay)?"Listening stopped — sign in to continue":"");
      }
    } finally {
      if (abortController?.signal.aborted) peerOutcome = "cancelled";
      try {
        await Promise.all([
          record({type:abortController?.signal.aborted?"run-interrupted":"run-end",
            outcome:turnErrorDisplay ? "failed" : peers.waiting && peerOutcome === "completed" ? "waiting" : peerOutcome,
            durationMs:Date.now()-turnStarted,sourceTabId:peers.agent?.tabId,
            ...(opts.scheduled ? { trigger: "scheduled", scheduledRunId: opts.scheduled.id } : {})}),
          persistCurrentConvo().catch(error => console.warn("[xgoose] final conversation save failed", error)),
          peers.finish(turnErrorDisplay ? "failed" : peerOutcome,
            turnErrorDisplay ?? peerResult).catch(error => panel.setStatus(`Peer: ${error.message}`)),
        ]);
      } finally {
        assistantBubble?.finalize();
        opts.scheduled?.signal.removeEventListener("abort", cancelScheduledTurn);
        abortController = null;
        running = false;
        inFlight = null;
        panel.setSending(peers.waiting);
        panel.setLoadingStatus(peers.waiting ? peers.waitingLabel : null);
        resolveRunSettled?.();
        resolveRunSettled = undefined;
      }
    }
    if (opts.scheduled) {
      if (opts.scheduled.signal.aborted) return { status: "failed", text: String(opts.scheduled.signal.reason?.message ?? "The scheduled task was stopped.") };
      if (turnErrorDisplay || peerOutcome !== "completed") {
        return { status: "failed", text: turnErrorDisplay || peerResult || "The scheduled task was stopped." };
      }
      if (peers.waiting) return { status: "waiting" };
      if (!scheduledAnswer) return { status: "failed", text: "The scheduled task returned no answer." };
      return { status: "completed", text: scheduledAnswer,
        ...(opts.scheduled.notificationDecision ? { notificationDecision: opts.scheduled.notificationDecision } : {}) };
    }
  }

  function renderMissingToolCardsFromMessages(
    messages: any[],
    liveCards: Map<string, ReturnType<Panel["addToolCard"]>>,
  ): void {
    for (const msg of messages) {
      if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
      for (const part of msg.content) {
        if (part?.type !== "tool-call") continue;
        const callId = String(part.toolCallId ?? part.id ?? "");
        if (!callId || liveCards.has(callId)) continue;
        const card = panel.addToolCard(
          String(part.toolName ?? part.name ?? "tool"),
          part.input ?? part.args ?? {},
        );
        liveCards.set(callId, card);
      }
    }
    for (const msg of messages) {
      if (msg?.role !== "tool" || !Array.isArray(msg.content)) continue;
      for (const part of msg.content) {
        if (part?.type !== "tool-result") continue;
        const callId = String(part.toolCallId ?? "");
        const card = liveCards.get(callId);
        if (card) applyStoredResult(card, part);
      }
    }
  }

  function describeTurnError(err: any): string {
    const parts: string[] = [];
    const push = (v: unknown): void => {
      if (typeof v === "string" && v.trim()) parts.push(v.trim());
    };
    push(err?.message);
    push(err?.name);
    push(err?.cause?.message);
    push(err?.cause?.name);
    push(err?.cause?.responseBody);
    push(err?.cause?.statusCode ? `HTTP ${err.cause.statusCode}` : "");
    if (!parts.length) push(String(err ?? "Unknown error"));
    const msg = parts.find((p) => p && p !== "Error") ?? "Unknown AI error";
    return isHostedAuthStopped(msg)?translate(HOSTED_AUTH_STOPPED):msg.slice(0, 1000);
  }


  // Claude-Code-style send-or-queue. While the agent is mid-turn, any
  // prompt the user submits is appended to `queuedMessages` and shown as a
  // pill above the input; the drain loop below picks them up between
  // turns. `agentLoopActive` covers the brief gap *between* runAgentTurn
  // calls, so a second onSend can't accidentally start a parallel loop.
  async function processQueue(initial?: PendingPrompt): Promise<void> {
    if (agentLoopActive || waitingSchedule || switchingChat) {
      if (initial?.text.trim()) {
        queuedMessages.push(initial);
        panel.setQueuedMessages(queuedMessages.map(queueLabel));
      }
      return;
    }
    agentLoopActive = true;
    try {
      if (initial?.text.trim()) {
        await runAgentTurn(initial.text, { hidden: false, images: initial.images, fromUser: initial.fromUser });
      }
      // Keep waiting prompts in the shared queue so Stop and conversation
      // switches can discard every item that has not started yet.
      while (!switchingChat && queuedMessages.length > 0) {
        const item = queuedMessages.shift()!;
        panel.setQueuedMessages(queuedMessages.map(queueLabel));
        await runAgentTurn(item.text, { hidden: false, images: item.images, fromUser: item.fromUser });
      }
    } finally {
      agentLoopActive = false;
      peers.kick();
    }
  }

  panel.onSend((prompt, images, trusted) => {
    void processQueue({ text: prompt, images, fromUser: trusted }).catch(error => {
      console.error("[xgoose] prompt queue failed", error);
      panel.addErrorMessage(`Error: ${describeTurnError(error)}`);
    });
  });

  panel.onSkillActionRun(async (action, trusted) => {
    if (!action.js || !await permissionGuide.check()) {
      void processQueue({ text: action.prompt, images: [], fromUser: trusted });
      return;
    }
    panel.addUserMessage(action.label);
    panel.setLoadingStatus("Running action…");
    let resultText = "";
    try {
      const res = (await callBridge("exec", {
        code: action.js,
        args: [],
        timeoutMs: getSettings().jsExecTimeoutMs,
        execId: Math.random().toString(36).slice(2, 12),
      })) as { ok: boolean; result?: unknown; resultId?: string; error?: string };
      resultText = res.ok
        ? boundedModelText(res.result, JSON.stringify(websiteEvidence(res.result ?? null, location.origin)), { id: res.resultId, pageHandle: true })
        : `ERROR: ${res.error ?? "exec failed"}`;
    } catch (e: any) {
      resultText = `ERROR: ${e?.message ?? String(e)}`;
    } finally {
      panel.setLoadingStatus(null);
    }
    const composed =
      `${action.prompt}\n\n` +
      `<action-result label=${JSON.stringify(action.label)}>\n${resultText}\n</action-result>`;
    void runAgentTurn(composed, { hidden: true });
  });

  void showRecommendations();

  function waitForScheduledPeers(run: ScheduledChatTurn): Promise<ScheduledResult> {
    return new Promise(resolve => {
      const finish = (result: ScheduledResult) => {
        if (waitingSchedule?.run !== run) return;
        waitingSchedule = undefined;
        run.signal.removeEventListener("abort", cancel);
        resolve(result);
      };
      const cancel = () => {
        finish({ status: "failed", text: String(run.signal.reason?.message ?? "The scheduled task was stopped.") });
        void peers.stop().catch(() => {}).finally(() => {
          panel.setSending(running);
          if (!running) panel.setLoadingStatus(null);
          if (queuedMessages.length) void processQueue();
        });
      };
      waitingSchedule = { run, finish };
      run.signal.addEventListener("abort", cancel, { once: true });
      if (run.signal.aborted) cancel();
    });
  }

  async function continueScheduledChat(id: string, epoch: number, controller: AbortController) {
    let claimed = false;
    try {
      const run = await send("sw:scheduled_claim", { id, documentId: scheduledDocumentId });
      if (!run) return;
      claimed = true;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(Math.max(1, run.deadline - Date.now()))]);
      signal.throwIfAborted();
      if (!matchesTaskPage(run.url, location.href)) throw new Error("The task tab moved to a different page.");
      const scheduled: ScheduledChatTurn = { ...run, signal };
      const result = await executeScheduledTask(run, signal, async () => {
        // Wait for the user's turn without switching conversations.
        while (running || agentLoopActive || peers.waiting || switchingChat) {
          signal.throwIfAborted();
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        signal.throwIfAborted();
        if (conversationEpoch !== epoch || !matchesTaskPage(run.url, location.href)) {
          throw new Error("The task tab moved to a different page or chat.");
        }
        agentLoopActive = true;
        try {
          const chatId = currentConvoId ?? run.conversationId;
          if (chatId) {
            const saved = await getConversation(chatId);
            if (currentConvoId === chatId && !saved && conversationEpoch === epoch) await peers.reset();
            signal.throwIfAborted();
            if (conversationEpoch !== epoch || !matchesTaskPage(run.url, location.href)) {
              throw new Error("The task tab moved to a different page or chat.");
            }
            if (currentConvoId === chatId && !saved) clearConversationState();
            if (!currentConvoId && saved?.origin === new URL(run.url).origin) {
              peerSessionId = saved.id;
              loadConversationState(saved);
            }
          }
          if (currentConvoId && run.conversationId && currentConvoId !== run.conversationId) {
            throw new Error("The task tab has a different chat open.");
          }
          const turn = await runAgentTurn(scheduledAgentPrompt(run), { scheduled });
          if (!turn) return { status: "failed", text: "The scheduled task could not start." };
          return turn.status === "waiting" ? waitForScheduledPeers(scheduled) : turn;
        } finally {
          agentLoopActive = false;
          if (queuedMessages.length) void processQueue();
          peers.kick();
        }
      });
      if (result.status === "completed" && scheduled.browserNotification) result.browserNotification = scheduled.browserNotification;
      await send("sw:scheduled_finish", { id, result, pageUrl: location.href });
    } catch (error) {
      if (claimed) await send("sw:scheduled_finish", {
        id,
        result: { status: "failed", text: error instanceof Error ? error.message : String(error) },
      }).catch(() => {});
    } finally {
      if (pendingScheduledTurn?.id === id) pendingScheduledTurn = undefined;
    }
  }

  // SW push messages.
  registerRouter({
    "cs:scheduled_ping": ({ url }) => !isAgentPage() && matchesTaskPage(url, location.href)
      ? { conversationId: currentConvoId, documentId: scheduledDocumentId } : null,
    "cs:scheduled_start": ({ id, url }) => {
      if (isAgentPage() || switchingChat || !matchesTaskPage(url, location.href)) return false;
      if (pendingScheduledTurn) return pendingScheduledTurn.id === id;
      const controller = new AbortController();
      pendingScheduledTurn = { id, controller };
      void continueScheduledChat(id, conversationEpoch, controller);
      return true;
    },
    "cs:scheduled_cancel": ({ id }) => {
      if (pendingScheduledTurn?.id === id) pendingScheduledTurn.controller.abort(new Error("The scheduled task was stopped."));
    },
    "cs:set_active_skills": async () => {
      // Source edits need reinjection, but resetting during a turn can
      // invalidate tools in use. Refresh always reapplies @detect filtering.
      if (!running) resetInjectedSkills();
      await refreshSkills();
    },
    "cs:toggle_panel": () => {
      panel.toggle();
    },
  });
  peers.start();
  if (!isAgentPage()) void scheduledTasksEnabled()
    .then(enabled => enabled ? send("sw:scheduled_tab_ready", undefined) : undefined)
    .catch(() => {});
}

function installOneClickSkillLinks(): void {
  document.addEventListener(
    "click",
    (event) => {
      const target = event.target as Element | null;
      const a = target?.closest?.("a") as HTMLAnchorElement | null;
      if (!a) return;
      const sourceUrl = xgooseInstallSourceUrl(a);
      if (!sourceUrl) return;
      event.preventDefault();
      event.stopPropagation();
      a.setAttribute("aria-busy", "true");
      void send("sw:open_install_url", {
        sourceUrl,
        originUrl: location.href,
      }).then((res) => {
        if (!res.ok) {
          a.removeAttribute("aria-busy");
          console.warn("[xgoose] install open failed", res.error);
          location.href = sourceUrl;
        }
      });
    },
    true,
  );
}

function xgooseInstallSourceUrl(a: HTMLAnchorElement): string | null {
  const explicit = a.dataset.xgooseInstallUrl || a.dataset.xgooseSkillUrl;
  const raw = explicit || a.href;
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw, location.href);
  } catch {
    return null;
  }
  if (!/\.xgs\.js$/i.test(url.pathname)) return null;
  const host = url.hostname.toLowerCase();
  if (
    !(
      host === "api.xgoose.org" ||
      host === "xgoose.org" ||
      host.endsWith(".xgoose.org")
    )
  ) {
    return null;
  }
  return url.toString();
}

// ── conversation replay ──

/**
 * AI SDK v5's `toolResultPartSchema` requires `output` to be a discriminated
 * union: `{ type: 'text' | 'json' | 'error-text' | 'error-json' | ..., value }`.
 * The SDK's own `response.messages` always emits this shape, but our
 * inflight-snapshot path stored the raw value coming out of the stream's
 * `tool-result` event (e.g. the literal string `"ok"` or a plain object),
 * which fails Zod validation with "The messages do not match the
 * ModelMessage[] schema." on the *next* turn's send. This helper wraps any
 * raw value into the proper v5 envelope (and is idempotent when called on
 * an already-wrapped value).
 */
function isV5OutputEnvelope(o: unknown): boolean {
  if (!o || typeof o !== "object") return false;
  const t = (o as { type?: unknown }).type;
  return (
    t === "text" ||
    t === "json" ||
    t === "error-text" ||
    t === "error-json" ||
    t === "execution-denied" ||
    t === "content"
  );
}

function normalizeToolOutput(raw: unknown): {
  type:
    | "text"
    | "json"
    | "error-text"
    | "error-json"
    | "execution-denied"
    | "content";
  value?: unknown;
} {
  if (isV5OutputEnvelope(raw)) return raw as any;
  if (raw === undefined || raw === null) return { type: "text", value: "" };
  if (typeof raw === "string") return { type: "text", value: raw };
  // Everything else (object / array / number / boolean) goes through as JSON.
  return { type: "json", value: raw };
}

function denormalizeToolOutput(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const obj = raw as { type?: unknown; value?: unknown };
  if (typeof obj.type !== "string") return raw;
  if ("value" in obj) return obj.value;
  return raw;
}

/** Show a persisted tool-result part on its card, keeping failures as failures. */
function applyStoredResult(card: ReturnType<Panel["addToolCard"]>, part: any): void {
  const value = denormalizeToolOutput(part.output ?? part.result);
  if (part.type === "tool-error" || part.error) card.setResult(undefined, String(part.error?.message ?? part.error));
  else if (part.output?.type === "error-text" || part.output?.type === "error-json") card.setResult(undefined, typeof value === "string" ? value : JSON.stringify(value));
  else card.setResult(value);
}

function cleanAssistantText(text: string): string {
  // Some OpenAI-compatible/Gemini gateways occasionally surface tool-result
  // adapter artifacts as plain text after the real answer. Tool cards already
  // render those results, so hide the artifact from the user-facing answer.
  return text
    .replace(/\n?\[Tool result for[^\]]*\]:[\s\S]*$/m, "")
    .replace(/\n?\[Assistant\]:\s*/g, "\n")
    .trimEnd();
}

/**
 * Heal a persisted message list so it satisfies the AI SDK v5
 * `ModelMessage[]` Zod schema. We hit several invalid shapes in practice:
 *
 *   • An assistant `tool-call` part whose `toolCallId` is never matched by
 *     a `tool-result` in the next `tool` message — "orphan tool-call".
 *   • A `tool` message containing a `tool-result` whose `toolCallId` doesn't
 *     match any preceding `tool-call` — "orphan tool-result".
 *   • A legacy `{ type: 'tool-error', error: '...' }` part anywhere — the v5
 *     schema has no such part. Errors live inside a `tool-result` with
 *     `output: { type: 'error-text', value: '...' }`.
 *   • A `tool-result` whose `output` is a raw string / object instead of
 *     the `{ type, value }` envelope — produced by the inflight-snapshot
 *     path before this helper existed.
 *
 * Strategy: normalise every `tool-result` `output` into the v5 envelope,
 * rewrite legacy `tool-error` parts into proper `tool-result`s with
 * `error-text` output, synthesise the same shape for orphaned tool-calls,
 * and drop orphan `tool-result` parts. The synthetic message tells the
 * agent what happened so it can continue.
 *
 * Returns the cleaned list and a `healed` count so the caller can surface
 * a console log if anything was rewritten.
 */
function sanitizeMessages(messages: any[]): {
  sanitized: any[];
  healed: number;
} {
  let healed = 0;
  const out: any[] = [];
  let pending: Map<string, string> | null = null;

  const flushPending = (): void => {
    if (!pending || pending.size === 0) {
      pending = null;
      return;
    }
    const content = [...pending.entries()].map(([callId, toolName]) => ({
      type: "tool-result",
      toolCallId: callId,
      toolName,
      output: {
        type: "error-text",
        value:
          "Tool execution was interrupted (likely a page navigation tore down " +
          "the previous content script); no result was captured. The page may " +
          "now be at a different URL — re-inspect with `page_info` if needed.",
      },
    }));
    out.push({ role: "tool", content });
    healed += pending.size;
    pending = null;
  };

  // Normalize an individual tool-message part (or assistant inline tool-result
  // part) into a valid v5 tool-result shape. Returns `null` if the part is
  // not a recognised tool-message part (we drop those at the call site).
  const normalizeToolPart = (
    part: any,
    toolNameFallback?: string,
  ): any | null => {
    if (!part || typeof part !== "object") return null;
    if (part.type === "tool-result") {
      const out: any = {
        ...part,
        type: "tool-result",
        toolCallId: String(part.toolCallId ?? ""),
        toolName: String(part.toolName ?? toolNameFallback ?? "tool"),
        output: normalizeToolOutput(part.output),
      };
      return out;
    }
    if (part.type === "tool-error") {
      // Legacy/our-own shape — convert to v5 tool-result.error-text.
      let errVal: string;
      const e = part.error;
      if (typeof e === "string") errVal = e;
      else if (
        e &&
        typeof e === "object" &&
        typeof (e as any).message === "string"
      ) {
        errVal = String((e as any).message);
      } else errVal = String(e ?? "unknown error");
      return {
        type: "tool-result",
        toolCallId: String(part.toolCallId ?? ""),
        toolName: String(part.toolName ?? toolNameFallback ?? "tool"),
        output: { type: "error-text", value: errVal },
      };
    }
    return null;
  };

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    // UI-only error markers are persisted in history but must never be sent
    // to the model.
    if (msg.role === "xgoose-error") {
      flushPending();
      continue;
    }

    if (msg.role === "assistant") {
      flushPending();
      const next = new Map<string, string>();
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (
            part?.type === "tool-call" &&
            typeof part.toolCallId === "string"
          ) {
            next.set(
              part.toolCallId,
              String(part.toolName ?? part.name ?? "tool"),
            );
          }
        }
      }
      pending = next;
      // Sharing metadata is used only when displaying the saved transcript.
      const { xgooseShareOrigin: _shareOrigin, ...providerMessage } = msg;
      out.push(providerMessage);
    } else if (msg.role === "tool") {
      if (!pending) {
        healed++;
        continue;
      }
      const validParts: any[] = [];
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          const callId = part?.toolCallId;
          if (typeof callId !== "string" || !pending.has(callId)) {
            healed++;
            continue;
          }
          const toolName = pending.get(callId)!;
          const normalized = normalizeToolPart(part, toolName);
          if (!normalized) {
            healed++;
            continue;
          }
          // Detect whether we rewrote anything (orig → normalized differs in
          // shape: legacy `tool-error` part, or raw `output` not in v5
          // envelope).
          const wasRewritten =
            part.type === "tool-error" || !isV5OutputEnvelope(part.output);
          if (wasRewritten) healed++;
          validParts.push(normalized);
          pending.delete(callId);
        }
      }
      if (validParts.length) {
        out.push({ ...msg, content: validParts });
      }
      if (pending.size === 0) pending = null;
    } else {
      flushPending();
      out.push(msg);
    }
  }
  flushPending();
  return { sanitized: out, healed };
}

/**
 * Walk the persisted message history backwards looking for the most recent
 * `todo_write` tool call, and seed the in-memory todo store with its input.
 * Falls back to `clearTodos()` when nothing matches so the panel doesn't
 * show stale items from a previous conversation.
 *
 * The matching shape — assistant messages with `content[].type === 'tool-call'`
 * carrying `toolName === 'todo_write'` and `input.todos` — mirrors the AI
 * SDK v5 message shape we render in `replayConversation`.
 */
function replayTodosFromMessages(messages: any[]): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content))
      continue;
    for (let j = msg.content.length - 1; j >= 0; j--) {
      const part = msg.content[j];
      if (!part || part.type !== "tool-call") continue;
      const name = String(part.toolName ?? part.name ?? "");
      if (name !== "todo_write") continue;
      const input = (part.input ?? part.args ?? {}) as { todos?: unknown };
      if (!Array.isArray(input.todos)) continue;
      const items: TodoItem[] = [];
      for (const raw of input.todos) {
        if (!raw || typeof raw !== "object") continue;
        const r = raw as Record<string, unknown>;
        const id = typeof r.id === "string" && r.id.length > 0 ? r.id : null;
        const content = typeof r.content === "string" ? r.content : "";
        const activeForm =
          typeof r.activeForm === "string" ? r.activeForm : content;
        const status =
          r.status === "in_progress" || r.status === "completed"
            ? r.status
            : "pending";
        if (!id || !content) continue;
        items.push({ id, content, activeForm, status });
      }
      recordTodos(items);
      return;
    }
  }
  clearTodos();
}

function replayConversation(
  panel: Panel,
  messages: any[],
  offerShare: (bubble: AssistantBubbleHandle, reply: ShareTranscriptMessage) => void,
): Map<string, ReturnType<Panel["addToolCard"]>> {
  panel.clear();
  // Tool results live in a separate `{role:'tool', content:[{type:'tool-result',
  // toolCallId, output}]}` message in the AI SDK v5 history shape, so we must
  // keep a toolCallId → card map and apply results when we encounter the tool
  // message. Otherwise replayed conversations show every tool card stuck in
  // the "running" state and the output text never appears.
  const cardsByCallId = new Map<string, ReturnType<Panel["addToolCard"]>>();
  // Consecutive assistant text (an answer continued after the output cap)
  // shares one bubble; any other element in between starts a new one.
  let openBubble: { bubble: ReturnType<Panel["addAssistantBubble"]>; text: string; reply: ShareTranscriptMessage } | null = null;
  const appendAssistantText = (text: string, reply: ShareTranscriptMessage): void => {
    openBubble ??= { bubble: panel.addAssistantBubble(), text: "", reply };
    openBubble.reply = reply;
    openBubble.text += text;
    openBubble.bubble.updateMarkdown(cleanAssistantText(openBubble.text));
    openBubble.bubble.finalize();
  };

  // Older transcripts have no completion marker. Keep sharing their final
  // visible text, while suppressing known drafts from interrupted new turns.
  const offerOpenAnswer = (): void => {
    if (openBubble && openBubble.reply.xgooseShareOrigin !== null) offerShare(openBubble.bubble, openBubble.reply);
  };

  for (const msg of messages) {
    if (!msg || typeof msg !== "object") continue;
    if (msg.role === "user") offerOpenAnswer();
    if (msg.role !== "assistant") openBubble = null;

    if (msg.role === "user") {
      const text =
        typeof msg.content === "string"
          ? msg.content
          : safeStringify(msg.content);
      if (text.startsWith("<system-reminder>")) continue;
      // The user message in saved history can also be an array of parts
      // (e.g. when the SDK wraps the user prompt into `[{type:'text',...}]`);
      // pull out plain text in that case.
      const display =
        typeof msg.content === "string"
          ? text
          : Array.isArray(msg.content)
            ? msg.content
                .filter(
                  (p: any) => p?.type === "text" && typeof p.text === "string",
                )
                .map((p: any) => p.text)
                .join("")
            : text;
      if (display.startsWith("<system-reminder>")) continue;
      const images:ImageAttachment[]=Array.isArray(msg.content)?msg.content.filter((part:any)=>part?.type==="image"&&typeof part.data==="string"&&/^image\/(jpeg|png|webp)$/.test(part.mimeType)).map((part:any)=>({...part,name:"Attached image"})):[];
      panel.addUserMessage(display,images);
    } else if (msg.role === "assistant") {
      if (typeof msg.content === "string") {
        appendAssistantText(msg.content, msg);
      } else if (Array.isArray(msg.content)) {
        const textParts: string[] = [];
        for (const p of msg.content) {
          if (p?.type === "text" && typeof p.text === "string") {
            textParts.push(p.text);
          } else if (p?.type === "reasoning" && typeof p.text === "string") {
            openBubble = null;
            const r = panel.addReasoningBlock();
            r.appendDelta(p.text);
            r.finalize();
          } else if (p?.type === "tool-call") {
            openBubble = null;
            const callId = String(p.toolCallId ?? p.id ?? "");
            const card = panel.addToolCard(
              String(p.toolName ?? p.name ?? "tool"),
              p.input ?? p.args ?? {},
            );
            if (callId) cardsByCallId.set(callId, card);
            // If the (legacy) save shape stuffed the result onto the call part
            // itself, honour that too so old conversations still display.
            const inline = p.result ?? p.output;
            if (inline !== undefined) card.setResult(inline);
          }
        }
        if (textParts.join("")) appendAssistantText(textParts.join(""), msg);
      }
    } else if (msg.role === "tool") {
      // Apply results to the matching tool cards rendered above.
      const parts = Array.isArray(msg.content) ? msg.content : [];
      for (const p of parts) {
        const callId = String(p?.toolCallId ?? p?.id ?? "");
        if (!callId) continue;
        const card = cardsByCallId.get(callId);
        if (card) applyStoredResult(card, p);
      }
    } else if (msg.role === "xgoose-error") {
      panel.addErrorMessage(
        typeof msg.content === "string"
          ? msg.content
          : safeStringify(msg.content),
      );
    }
  }
  offerOpenAnswer();
  return cardsByCallId;
}

function skillVersionInfo(skill: RegistrySkill) {
  return {
    name: skill.name,
    namespace: skill.namespace,
    version: skill.version,
    source: skill.filePath.startsWith("user-skill:") ? "user" : "builtin",
    ...(skill.sha || skill.sourceSha ? { sha: (skill.sha || skill.sourceSha)!.slice(0, 12) } : {}),
    ...(skill.updatedAt ? { updatedAt: skill.updatedAt } : {}),
    ...(skill.requires.length ? { requires: skill.requires } : {}),
  };
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

// pageBridge's beforeunload handler resolves pending RPCs with
//   { ok:true, result:{ __xgoose_navigated:true, newUrl:'…' } }
// before the page is torn down. The js_exec tool wraps that in its own
// envelope so the result we see in the stream can be either shape; detect
// both and return the new URL (or '' if unknown), or `null` if not a
// navigation result.
function extractNavigatedUrl(output: unknown): string | null {
  if (!output || typeof output !== "object") return null;
  const o = output as any;
  if (o.__xgoose_navigated) return typeof o.newUrl === "string" ? o.newUrl : "";
  if (
    o.result &&
    typeof o.result === "object" &&
    (o.result as any).__xgoose_navigated
  ) {
    const u = (o.result as any).newUrl;
    return typeof u === "string" ? u : "";
  }
  return null;
}

// Build an `assistant` + `tool` message pair from what we captured while the
// turn was streaming. Used when a navigation aborts the stream before AI SDK
// can hand us its own `response.messages` array. Returns the synthesised
// messages so the caller can push them onto its own conversation array
// (the array lives in the closure of bootstrap()).
type CapturedToolOutput = { output?: unknown; error?: string; resultId?: string };

function buildCapturedAssistantTurn(args: {
  text: string;
  toolNames: Map<string, string>;
  toolInputs: Map<string, unknown>;
  toolOutputs: Map<string, CapturedToolOutput>;
}): any[] {
  const { text, toolNames, toolInputs, toolOutputs } = args;
  const out: any[] = [];
  const assistantContent: any[] = [];
  if (text) assistantContent.push({ type: "text", text });
  for (const [callId, name] of toolNames) {
    assistantContent.push({
      type: "tool-call",
      toolCallId: callId,
      toolName: name,
      input: toolInputs.get(callId) ?? {},
    });
  }
  if (assistantContent.length) {
    out.push({ role: "assistant", content: assistantContent, xgooseShareOrigin: null });
  }
  const toolContent: any[] = [];
  for (const [callId, res] of toolOutputs) {
    let output: ReturnType<typeof normalizeToolOutput>;
    if (res.error !== undefined) {
      output = { type: "error-text", value: res.error };
    } else if (res.resultId) {
      output = { type: "json", value: res.output };
    } else {
      output = normalizeToolOutput(res.output);
    }
    toolContent.push({
      type: "tool-result",
      toolCallId: callId,
      toolName: toolNames.get(callId) ?? "tool",
      resultId: res.resultId,
      output,
    });
  }
  if (toolContent.length) {
    out.push({ role: "tool", content: toolContent });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Share image — a finished answer as a picture, with where it came from.
// ---------------------------------------------------------------------------

const SHARE_FILENAME = "xgoose-share.png";
type AnswerOrigin = { site: string; at: number };
type ShareTranscriptMessage = {
  role: string;
  content: unknown;
  /** Missing on legacy replies, null for drafts, recorded for completed answers. */
  xgooseShareOrigin?: AnswerOrigin | null;
};

function shareSite(url: string): string {
  return /^https?:/.test(url) ? new URL(url).hostname.replace(/^www\./, "") : "";
}

/** The conversation as question and answer pairs, with the steps the agent took for each. */
function collectShareTurns(messages: ShareTranscriptMessage[], reply: ShareTranscriptMessage, selectedAnswer: string) {
  const turns: (ShareTurn & { number: number })[] = [];
  let number = 0;
  let question = "";
  let answer = "";
  let steps = 0;
  let origin: AnswerOrigin | undefined;
  let isSelected = false;
  let selectedIndex = -1;
  const finishTurn = () => {
    const text = isSelected ? selectedAnswer : cleanAssistantText(answer);
    if (number && text.trim()) {
      if (isSelected) selectedIndex = turns.length;
      turns.push({ number, question, answer: text, steps, ...origin });
    }
  };
  for (const message of messages) {
    if (message?.role === "user") {
      const text = transcriptText(message.content);
      if (text.startsWith("<system-reminder>")) continue;
      finishTurn();
      number++;
      // A skill shortcut sends its prompt together with the action's output.
      question = text.split("\n\n<action-result label=", 1)[0]!;
      answer = "";
      steps = 0;
      origin = undefined;
      isSelected = false;
    } else if (message?.role === "assistant") {
      if (message === reply) isSelected = true;
      const calls = Array.isArray(message.content) ? message.content.filter(part => part?.type === "tool-call").length : 0;
      steps += calls;
      if (calls || message.xgooseShareOrigin === null) {
        answer = "";
        origin = undefined;
      } else {
        answer += transcriptText(message.content);
        origin = message.xgooseShareOrigin ?? origin;
      }
    } else if (message?.role === "tool" || message?.role === "xgoose-error") {
      answer = "";
      origin = undefined;
    }
  }
  finishTurn();
  if (selectedIndex < 0) {
    selectedIndex = turns.length;
    turns.push({ number: number + 1, question: "", answer: selectedAnswer });
  }
  return { turns, selectedIndex };
}

function shareLabels(): ShareLabels {
  const dates = new Intl.DateTimeFormat(getLocale(), { dateStyle: "long" });
  return {
    scan: translate("Scan to download xgoose"),
    about: translate("Your AI assistant on the current page"),
    excerpt: translate("Excerpt from the full answer"),
    conversation: translate("Conversation highlights"),
    sources: translate("Sources"),
    work(site, steps) {
      const count = `${steps} ${steps === 1 ? "step" : "steps"}`;
      if (site) return translate(steps ? `${count} on ${site}` : `Answered on ${site}`);
      return steps ? translate(count) : "";
    },
    date: at => dates.format(at),
  };
}

async function deliverShareImage(image: Blob, action: "copy" | "save", panel: Panel): Promise<void> {
  let copyFailed = false;
  if (action === "copy") {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": image })]);
      panel.setStatus("Copied image");
      return;
    } catch (error) {
      // Some pages forbid clipboard writes. The image is still worth keeping.
      console.warn("[xgoose] could not copy the share image", error);
      copyFailed = true;
    }
  }
  const url = URL.createObjectURL(image);
  const link = document.createElement("a");
  link.href = url;
  link.download = SHARE_FILENAME;
  link.hidden = true;
  document.documentElement.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  panel.setStatus(copyFailed ? "This page blocks copying images. Saved the image instead." : "Saved image");
}

// Deliver an exported file across desktop + iOS Safari:
//   1. navigator.share with a File  – iOS-native share sheet (best mobile UX)
//   2. <a href=blob:… download=…>   – macOS Safari download
//   3. clipboard fallback           – always available; surfaced via status
// The status line in the panel keeps the user informed regardless of path.
async function deliverExport(
  text: string,
  filename: string,
  panel: Panel,
): Promise<void> {
  const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });

  // Try the share sheet first on touch devices (iOS Safari supports
  // navigator.canShare({files:[…]}) since iOS 15).
  try {
    const nav = navigator as Navigator & {
      canShare?: (data: { files: File[] }) => boolean;
    };
    if (typeof nav.share === "function") {
      const file = new File([blob], filename, { type: "text/markdown" });
      if (!nav.canShare || nav.canShare({ files: [file] })) {
        await nav.share({
          files: [file],
          title: filename,
          text: "xgoose conversation export",
        } as ShareData);
        panel.setStatus(`Shared ${filename}`);
        return;
      }
    }
  } catch (err: any) {
    if (err?.name !== "AbortError") {
      console.warn("[xgoose] share failed, falling back", err);
    } else {
      // User explicitly cancelled the share sheet — no need to fall back.
      return;
    }
  }

  // Try anchor download (macOS Safari, Chromium, etc.).
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.documentElement.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
    // Also copy to clipboard so the user has the text immediately if the
    // browser refuses the download (some iOS configurations).
    try {
      await navigator.clipboard?.writeText(text);
      panel.setStatus(`Downloaded ${filename} (also copied to clipboard)`);
    } catch {
      panel.setStatus(`Downloaded ${filename}`);
    }
    return;
  } catch (err) {
    console.warn("[xgoose] download fallback failed", err);
  }

  // Last resort: clipboard only.
  try {
    await navigator.clipboard?.writeText(text);
    panel.setStatus(`Copied ${filename} as Markdown to clipboard`);
  } catch {
    panel.setStatus(`Export failed — see console`);
  }
}

// avoid "unused" stripping; keep the export shape stable for popup
export {};
