import { getAccount, onAccountChange } from "@/shared/account";
import { translate } from "@/shared/locale";
import { send, type NtfyChannel, type NtfySettings } from "@/shared/messages";

export async function mountNtfySettings() {
  const section = document.getElementById("ntfySettings")!;
  const platform = await chrome.runtime.getPlatformInfo().catch(() => null);
  if (!platform || platform.os === "android") return;
  section.hidden = false;

  const flag = section.querySelector<HTMLInputElement>("#ntfyEnabled")!;
  const signIn = section.querySelector<HTMLAnchorElement>("#ntfySignIn")!;
  const retry = section.querySelector<HTMLButtonElement>("#ntfyRetry")!;
  const channels = section.querySelector<HTMLElement>("#ntfyChannelSettings")!;
  const list = section.querySelector<HTMLElement>("#ntfyChannelList")!;
  const form = section.querySelector<HTMLFormElement>("#ntfyChannelForm")!;
  const name = section.querySelector<HTMLInputElement>("#ntfyChannelName")!;
  const label = section.querySelector<HTMLLabelElement>("#ntfyChannelLabel")!;
  const save = section.querySelector<HTMLButtonElement>("#ntfySaveChannel")!;
  const cancel = section.querySelector<HTMLButtonElement>("#ntfyCancelRename")!;
  const status = section.querySelector<HTMLElement>("#ntfyStatus")!;

  let accountId: string | undefined;
  let accountVersion = 0;
  let settings: NtfySettings | undefined;
  let editingId: string | undefined;
  let busy = false;

  function clearForm() {
    editingId = undefined;
    form.reset();
  }

  function channelButton(text: string, action: () => void) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn secondary compact";
    button.textContent = translate(text);
    button.disabled = busy;
    button.addEventListener("click", action);
    return button;
  }

  function renderChannel(channel: NtfyChannel, server: string) {
    const row = document.createElement("article");
    row.className = "scheduled-task";
    const title = document.createElement("h4");
    title.textContent = channel.name;
    title.dataset.noI18n = "";
    const actions = document.createElement("div");
    actions.className = "scheduled-task-actions";
    const url = new URL(channel.topic, server.replace(/\/?$/, "/")).href;
    const subscription = document.createElement("a");
    subscription.className = "btn secondary compact";
    subscription.textContent = translate("Open subscription");
    subscription.href = url;
    subscription.target = "_blank";
    subscription.rel = "noreferrer";
    actions.append(
      channelButton("Rename", () => {
        editingId = channel.id;
        name.value = channel.name;
        render();
        name.focus();
      }),
      channelButton("Copy subscription link", () => {
        void navigator.clipboard.writeText(url).then(
          () => { status.textContent = translate("Subscription link copied."); },
          () => { status.textContent = translate("Could not copy the subscription link."); },
        );
      }),
      subscription,
      channelButton("Send a test notification", () => {
        void request(id => send("sw:ntfy_send", {
          accountId: id,
          channelId: channel.id,
          channelName: channel.name,
          title: translate("xgoose test notification"),
          message: translate("Your ntfy subscription is working."),
        }), () => { status.textContent = translate("Test notification sent."); });
      }),
    );
    row.append(title, actions);
    return row;
  }

  function render() {
    flag.disabled = busy || !settings?.available;
    if (!busy) flag.checked = settings?.enabled ?? false;
    signIn.hidden = !!accountId;
    retry.hidden = !accountId || busy || !!settings;
    channels.hidden = !settings?.enabled;
    name.disabled = save.disabled = cancel.disabled = busy;
    label.textContent = translate(editingId ? "Channel name" : "New channel name");
    save.textContent = translate(editingId ? "Save name" : "Create channel");
    cancel.hidden = !editingId;
    const current = settings;
    list.replaceChildren(...(current?.enabled
      ? current.channels.map(channel => renderChannel(channel, current.server))
      : []));
  }

  async function request<T>(operation: (id: string) => Promise<T>, apply: (value: T) => void) {
    if (!accountId || busy) return;
    const version = accountVersion;
    busy = true;
    status.textContent = "";
    render();
    try {
      const result = await operation(accountId);
      if (version === accountVersion) apply(result);
    } catch (error) {
      if (version === accountVersion) status.textContent = translate(error instanceof Error ? error.message : String(error));
    } finally {
      if (version === accountVersion) {
        busy = false;
        render();
      }
    }
  }

  function load() {
    return request(id => send("sw:ntfy_settings", { accountId: id }), state => {
      settings = state;
      if (!state.available) status.textContent = translate("ntfy is currently unavailable.");
    });
  }

  function updateAccount(id?: string) {
    if (accountVersion && id === accountId) return;
    const changed = accountVersion > 0;
    accountVersion++;
    accountId = id;
    settings = undefined;
    busy = false;
    status.textContent = "";
    clearForm();
    render();
    if (changed) document.dispatchEvent(new Event("xgoose-ntfy-settings-changed"));
    if (id) void load();
  }

  retry.addEventListener("click", () => { void load(); });
  document.addEventListener("xgoose-ntfy-refresh", () => { void load(); });
  flag.addEventListener("change", () => {
    const enabled = flag.checked;
    void request(id => send("sw:ntfy_settings", { accountId: id, enabled }), state => {
      settings = state;
      clearForm();
      document.dispatchEvent(new Event("xgoose-ntfy-settings-changed"));
    });
  });
  form.addEventListener("submit", event => {
    event.preventDefault();
    const value = name.value.trim();
    if (!value) return;
    void request(id => send("sw:ntfy_save_channel", { accountId: id, channelId: editingId, name: value }), channel => {
      if (settings?.enabled) settings = {
        ...settings,
        channels: [...settings.channels.filter(item => item.id !== channel.id), channel]
          .sort((a, b) => a.name.localeCompare(b.name)),
      };
      clearForm();
      document.dispatchEvent(new Event("xgoose-ntfy-settings-changed"));
    });
  });
  cancel.addEventListener("click", () => {
    clearForm();
    render();
  });
  onAccountChange(account => updateAccount(account?.user.id));
  const account = await getAccount().catch(() => null);
  if (!accountVersion) updateAccount(account?.user.id);
}
