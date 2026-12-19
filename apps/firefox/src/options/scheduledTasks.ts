import { getLocale, translate } from "@/shared/locale";
import { send } from "@/shared/messages";
import { DEFAULT_MISSED_RUN_POLICY, SCHEDULED_TASKS_FLAG, SCHEDULED_TASKS_KEY, taskNtfyDestinations, type ScheduledNtfyDestination, type ScheduledAuditEvent, type ScheduledTask, type ScheduledTaskFields } from "@/shared/scheduledTasks";

export function mountScheduledTasks() {
  const flag = document.querySelector<HTMLInputElement>("#scheduledTasksEnabled")!;
  const section = document.querySelector<HTMLElement>("#section-scheduled-tasks")!;
  const controls = document.querySelector<HTMLElement>("#scheduledTaskControls")!;
  const list = document.querySelector<HTMLElement>("#scheduledTasksList")!;
  const audit = document.querySelector<HTMLOListElement>("#scheduledTasksAudit")!;
  const form = document.querySelector<HTMLFormElement>("#scheduledTaskForm")!;
  const status = document.querySelector<HTMLElement>("#scheduledTasksStatus")!;
  const flagStatus = document.querySelector<HTMLElement>("#scheduledTasksFlagStatus")!;
  const alerts = document.querySelector<HTMLButtonElement>("#scheduledTaskAlerts")!;
  const add = document.querySelector<HTMLButtonElement>("#addScheduledTask")!;
  const condition = document.querySelector<HTMLFieldSetElement>("#scheduledTaskCondition")!;
  const notifyWhenField = document.querySelector<HTMLElement>("#scheduledTaskNotifyWhenField")!;
  const promptLabel = document.querySelector<HTMLLabelElement>('label[for="scheduledTaskPrompt"]')!;
  const ntfyEnabled = document.querySelector<HTMLInputElement>("#scheduledTaskNtfyEnabled")!;
  const ntfyField = document.querySelector<HTMLElement>("#scheduledTaskNtfyField")!;
  const ntfySelect = document.querySelector<HTMLSelectElement>("#scheduledTaskNtfyChannel")!;
  const browserTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let editing: string | undefined;
  let editingExpression = false;
  let editedNtfyChannels: ScheduledNtfyDestination[] = [];
  let channelChoices: ScheduledNtfyDestination[] = [];
  let refreshVersion = 0;
  let channelVersion = 0;

  function control(name: string): HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement {
    return form.elements.namedItem(name) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  }

  function label(tag: string, text: string, className?: string): HTMLElement {
    const element = document.createElement(tag);
    element.textContent = text;
    if (className) element.className = className;
    return element;
  }

  function report(error: unknown) {
    const target = controls.hidden ? flagStatus : status;
    target.textContent = translate(error instanceof Error ? error.message : String(error));
  }

  function button(text: string, action: () => void) {
    const element = label("button", translate(text), "btn secondary compact") as HTMLButtonElement;
    element.type = "button";
    element.addEventListener("click", action);
    return element;
  }

  function updateTaskType() {
    condition.hidden = condition.disabled = control("taskType").value !== "javascript";
    notifyWhenField.hidden = control("notifyWhen").disabled = !condition.hidden && control("action").value === "notify";
    promptLabel.textContent = translate(condition.hidden ? "What should the agent do?" : "Prompt or notification message");
  }
  control("taskType").addEventListener("change", updateTaskType);
  control("action").addEventListener("change", updateTaskType);

  function updateNtfyChoice() {
    ntfyField.hidden = ntfySelect.disabled = !ntfyEnabled.checked;
  }
  ntfyEnabled.addEventListener("change", updateNtfyChoice);

  function selectedChannels() {
    return Array.from(ntfySelect.selectedOptions, option => channelChoices[option.index]);
  }

  function sameChannel(a: ScheduledNtfyDestination, b: ScheduledNtfyDestination) {
    return a.accountId === b.accountId && a.channelId === b.channelId;
  }

  async function loadNtfyChannels(selected: ScheduledNtfyDestination[]) {
    if (ntfyEnabled.disabled) return;
    const version = ++channelVersion;
    channelChoices = selected;
    ntfySelect.replaceChildren(...selected.map(({ channelName }) => {
      const option = new Option(channelName, channelName, false, true);
      option.dataset.unavailable = "";
      return option;
    }));
    const result = await send("sw:ntfy_channels", undefined).catch(() => undefined);
    if (version !== channelVersion) return;
    // Names can be reused after a rename, including by a different account.
    const current = selectedChannels();
    const accountId = result?.accountId;
    const available = result && accountId ? result.channels.map(channel => ({
      accountId, channelId: channel.id, channelName: channel.name,
    })) : [];
    const missing = current.filter(saved => !available.some(channel => sameChannel(channel, saved)));
    channelChoices = [...available, ...missing];
    ntfySelect.replaceChildren(...channelChoices.map(channel => {
      const selected = current.some(saved => sameChannel(channel, saved));
      const name = channel.channelName;
      const option = new Option(missing.includes(channel) ? `${name} · ${translate("Unavailable")}` : name, name, false, selected);
      if (missing.includes(channel)) option.dataset.unavailable = "";
      return option;
    }));
  }

  async function edit(task?: ScheduledTask) {
    const platform = await chrome.runtime.getPlatformInfo().catch(() => null);
    const supportsNtfy = !!platform && platform.os !== "android";
    editing = task?.id;
    editedNtfyChannels = task ? taskNtfyDestinations(task) : [];
    form.reset();
    control("taskType").value = task?.trigger ? "javascript" : "prompt";
    control("selector").value = task?.trigger?.selector ?? "";
    editingExpression = !!task?.trigger?.expression && !task.trigger.code;
    control("expression").value = task?.trigger?.code ?? task?.trigger?.expression ?? "";
    const notify = control("action").querySelector<HTMLOptionElement>('option[value="notify"]')!;
    notify.disabled = notify.hidden = !supportsNtfy;
    control("action").value = supportsNtfy ? task?.trigger?.action ?? "notify" : "agent";
    control("notifyWhen").value = task?.notifyWhen ?? "";
    updateTaskType();
    ntfyEnabled.closest("label")!.hidden = ntfyEnabled.disabled = !supportsNtfy;
    ntfyEnabled.checked = supportsNtfy && (!task || editedNtfyChannels.length > 0);
    updateNtfyChoice();
    void loadNtfyChannels(editedNtfyChannels);
    control("taskTitle").value = task?.title ?? "";
    control("url").value = task?.url ?? "";
    control("cron").value = task?.cron ?? "";
    control("timezone").value = task?.timezone ?? browserTimezone;
    control("prompt").value = task?.prompt ?? "";
    control("missedRunPolicy").value = task?.missedRunPolicy ?? DEFAULT_MISSED_RUN_POLICY;
    (control("keepTabOpen") as HTMLInputElement).checked = task?.keepTabOpen ?? false;
    (control("notifyOnCompletion") as HTMLInputElement).checked = task?.notifyOnCompletion ?? true;
    (control("enabled") as HTMLInputElement).checked = task?.enabled ?? true;
    status.textContent = "";
    form.hidden = false;
    control("taskTitle").focus();
  }

  function renderTask(task: ScheduledTask, running: boolean) {
    const row = label("article", "", "scheduled-task");
    const title = label("h3", task.title);
    title.dataset.noI18n = "";
    row.append(
      title,
      label("div", task.url, "hint"),
      label("div", `${task.cron} · ${task.timezone}`, "hint mono"),
    );
    const formatTime = (timestamp: number) => new Intl.DateTimeFormat(getLocale(), {
      dateStyle: "medium", timeStyle: "short", timeZone: task.timezone,
    }).format(timestamp);
    const timing = task.enabled
      ? `${translate(running ? "Running · next run" : "Next run")} · ${formatTime(task.nextRunAt)}`
      : translate(running ? "Running once" : "Paused");
    row.append(label("p", timing, "hint"));
    row.append(label("div", translate(task.missedRunPolicy === "skip" ? "Skip missed runs" : "Run once when the browser reopens"), "hint"));
    if (task.trigger) row.append(label("div", translate("JavaScript condition"), "hint"));
    if (task.lastConditionMatchAt) row.append(label("div", `${translate("Last condition match")} · ${formatTime(task.lastConditionMatchAt)}`, "hint"));
    const destinations = taskNtfyDestinations(task);
    if (destinations.length) row.append(label("div", `ntfy · ${destinations.map(channel => channel.channelName).join(", ")}`, "hint"));
    if (task.notifyWhen) {
      const rule = label("div", `${translate("Notify only when")} · ${task.notifyWhen}`, "hint");
      rule.dataset.noI18n = "";
      row.append(rule);
    }
    if (task.keepTabOpen) row.append(label("div", translate("Prepare task tab on enable"), "hint"));
    if (task.notifyOnCompletion === false) row.append(label("div", translate("Browser completion notifications off for this task"), "hint"));
    if (task.lastRun) {
      const { result, finishedAt, alert } = task.lastRun;
      const details = document.createElement("details");
      const outcome = translate(result.status === "failed" ? "Failed" : result.condition ? outcomes[result.condition] : "Completed");
      const systemText = result.status === "failed" || result.condition === "waiting" || result.condition === "unchanged";
      const text = label("p", systemText ? translate(result.text) : result.text, "scheduled-task-result");
      text.dataset.noI18n = "";
      details.append(label("summary", `${outcome} · ${formatTime(finishedAt)}`), text);
      if (alert === "unavailable") details.append(label("p", translate("The browser alert could not be sent."), "hint"));
      if (task.lastRun.ntfyAlert === "sent") details.append(label("p", translate("ntfy sent"), "hint"));
      if (task.lastRun.ntfyAlert === "unavailable") details.append(label("p", translate("The ntfy notification could not be sent."), "hint"));
      row.append(details);
    }

    const actions = label("div", "", "scheduled-task-actions");
    const run = button("Run now", () => {
      run.disabled = true;
      status.textContent = "";
      void send("sw:scheduled_run_now", { id: task.id }).then(() => {
        status.textContent = translate("Manual run queued.");
        return refresh();
      }).catch(error => { run.disabled = false; report(error); });
    });
    run.disabled = running;
    const toggle = button(task.enabled ? "Disable" : "Enable", () => {
      toggle.disabled = true;
      void send("sw:scheduled_enabled", { id: task.id, enabled: !task.enabled }).then(refresh)
        .catch(error => { toggle.disabled = false; report(error); });
    });
    actions.append(
      run,
      toggle,
      button("Edit", () => edit(task)),
      button("Delete", () => {
        if (!confirm(`${translate("Delete this scheduled task?")}\n\n${task.title}`)) return;
        void send("sw:scheduled_delete", { id: task.id }).then(() => {
          if (editing === task.id) form.hidden = true;
          status.textContent = translate("Task deleted.");
          return refresh();
        }).catch(report);
      }),
    );
    row.append(actions);
    return row;
  }

  const auditLabels: Record<ScheduledAuditEvent["action"], string> = {
    created: "Task created", updated: "Task updated", enabled: "Task enabled", disabled: "Task disabled",
    deleted: "Task removed", prepared: "Task tab prepared", started: "Run queued", claimed: "Task tab accepted the run",
    skipped: "Run skipped", finished: "Run finished", alert: "Browser alert", condition: "Condition check",
    notification_decision: "Agent notification decision",
    chat_rebound: "Continued in a new chat",
  };
  const methods = { chat: "Current chat", temporary_tab: "Temporary tab", tab_opened: "Opened tab", tab_reused: "Reused tab", skip: "Browser closed", ntfy: "ntfy" };
  const outcomes = { completed: "Completed", failed: "Failed", cancelled: "Cancelled", sent: "Sent", retrying: "Retrying", unavailable: "Unavailable", disabled: "Disabled", waiting: "Waiting for condition", matched: "Condition matched", unchanged: "Condition already matched", send: "Notify", skip: "Stay silent", no_decision: "No decision recorded" };

  function renderAudit(event: ScheduledAuditEvent) {
    const item = document.createElement("li");
    const time = new Intl.DateTimeFormat(getLocale(), { dateStyle: "short", timeStyle: "medium" }).format(event.at);
    const title = label("strong", event.title);
    title.dataset.noI18n = "";
    const action = event.action === "started" && event.reason === "manual" ? "Manual run queued." : auditLabels[event.action];
    const details = [event.method === "ntfy" ? "ntfy" : translate(action), event.method && event.method !== "ntfy" && translate(methods[event.method]),
      event.outcome && translate(outcomes[event.outcome]), event.channelName, event.durationMs !== undefined && `${event.durationMs} ms`].filter(Boolean);
    item.append(title, label("div", `${time} · ${details.join(" · ")}`, "hint"));
    if (event.detail) item.append(label("div", translate(event.detail), "hint"));
    return item;
  }

  async function refresh() {
    const version = ++refreshVersion;
    const [state, hasAlerts] = await Promise.all([
      send("sw:scheduled_list", undefined),
      chrome.permissions.contains({ permissions: ["notifications"] }),
    ]);
    if (version !== refreshVersion) return;
    flag.checked = state.enabled;
    flag.disabled = false;
    controls.hidden = !state.enabled;
    alerts.hidden = hasAlerts;
    audit.replaceChildren(...(state.audit.length
      ? state.audit.slice().reverse().map(renderAudit)
      : [label("li", translate("No task activity yet."), "hint")]));
    if (state.enabled) {
      list.replaceChildren(...(state.tasks.length
        ? state.tasks.map(task => renderTask(task, state.runningTaskIds.includes(task.id)))
        : [label("p", translate("No scheduled tasks yet."), "hint")]));
    } else {
      form.hidden = true;
      list.replaceChildren();
    }
  }

  flag.addEventListener("change", async () => {
    const enabled = flag.checked;
    flagStatus.textContent = "";
    flag.disabled = true;
    try {
      if (enabled) {
        // Request during the click. The scheduler also works without tab groups.
        try { await chrome.permissions.request({ permissions: ["tabGroups"] }); }
        catch { /* Some Firefox platforms do not implement tab groups. */ }
      }
      await send("sw:scheduled_flag", { enabled });
    } catch (error) {
      report(error);
    } finally {
      await refresh().catch(report);
    }
  });
  alerts.addEventListener("click", async () => {
    const granted = await chrome.permissions.request({ permissions: ["notifications"] }).catch(() => false);
    status.textContent = granted ? "" : translate("Notification permission was denied. You can enable it in browser settings.");
    await refresh().catch(report);
  });
  add.addEventListener("click", () => edit());
  document.addEventListener("xgoose-ntfy-settings-changed", () => {
    if (!form.hidden) void loadNtfyChannels(selectedChannels());
  });
  form.querySelector<HTMLButtonElement>("#cancelScheduledTask")!.addEventListener("click", () => {
    form.hidden = true;
    add.focus();
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const save = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    save.disabled = true;
    try {
      const selected = selectedChannels();
      const channelNames = selected.map(channel => channel.channelName);
      const unchanged = editing && selected.length === editedNtfyChannels.length &&
        editedNtfyChannels.every(saved => selected.some(channel => sameChannel(channel, saved) && channel.channelName === saved.channelName));
      const wantsNtfy = ntfyEnabled.checked;
      if (wantsNtfy && !unchanged && ntfySelect.querySelector("option:checked[data-unavailable]")) {
        throw new Error("Choose available ntfy channels in your xgoose account.");
      }
      const useDefaultNtfy = wantsNtfy && channelNames.length === 0;
      const task = await send("sw:scheduled_save", {
        id: editing,
        title: control("taskTitle").value,
        url: control("url").value,
        cron: control("cron").value,
        timezone: control("timezone").value,
        prompt: control("prompt").value,
        ntfyChannels: !wantsNtfy ? null : unchanged || useDefaultNtfy ? undefined : channelNames,
        useDefaultNtfy,
        notifyWhen: notifyWhenField.hidden ? null : control("notifyWhen").value.trim() || null,
        trigger: condition.hidden ? null : {
          selector: control("selector").value.trim() || undefined,
          ...(editingExpression
            ? { expression: control("expression").value }
            : { code: control("expression").value }),
          action: control("action").value as "notify" | "agent",
        },
        keepTabOpen: (control("keepTabOpen") as HTMLInputElement).checked,
        notifyOnCompletion: (control("notifyOnCompletion") as HTMLInputElement).checked,
        missedRunPolicy: control("missedRunPolicy").value as ScheduledTaskFields["missedRunPolicy"],
        enabled: (control("enabled") as HTMLInputElement).checked,
      });
      form.hidden = true;
      add.focus();
      const hasNtfy = taskNtfyDestinations(task).length > 0;
      status.textContent = translate(wantsNtfy && !hasNtfy ? "Task saved. Enable ntfy and choose a channel in this task to receive notifications." : "Task saved.");
      if (useDefaultNtfy && hasNtfy) document.dispatchEvent(new Event("xgoose-ntfy-refresh"));
      await refresh();
    } catch (error) {
      report(error);
    } finally {
      save.disabled = false;
    }
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && (changes[SCHEDULED_TASKS_KEY] || changes[SCHEDULED_TASKS_FLAG])) void refresh().catch(report);
  });
  chrome.permissions.onAdded.addListener(() => { void refresh().catch(report); });
  chrome.permissions.onRemoved.addListener(() => { void refresh().catch(report); });
  void refresh().then(() => {
    if (location.hash === "#" + section.id) section.scrollIntoView();
  }).catch(report);
}
