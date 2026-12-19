import { translate } from "@/shared/locale";
import { send, type MessageMap } from "@/shared/messages";

function taskButton(label: string, title: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = translate(label);
  button.setAttribute("aria-label", `${button.textContent} ${title}`);
  return button;
}

export function renderScheduledTaskActions(tasks: MessageMap["sw:scheduled_agent_list"]["response"], sourceConversationId?: string): HTMLElement {
  const list = document.createElement("ul");
  list.className = "tool-output-list";
  if (!tasks.length) {
    const empty = document.createElement("li");
    empty.textContent = translate("No scheduled tasks yet.");
    list.append(empty);
  }
  for (const task of tasks) {
    const row = document.createElement("li");
    const details = document.createElement("span");
    details.dataset.noI18n = "";
    details.textContent = task.title;
    const url = document.createElement("small");
    url.textContent = new URL(task.url).origin;
    details.append(url);
    row.append(details);
    if (task.canUpdate) {
      const run = taskButton("Run now", task.title);
      const button = taskButton("Delete", task.title);
      const status = document.createElement("span");
      status.setAttribute("role", "status");
      run.addEventListener("click", async event => {
        if (!event.isTrusted) return;
        run.disabled = true;
        status.textContent = "";
        try {
          await send("sw:scheduled_run_now", { id: task.id, sourceConversationId });
          status.textContent = translate("Manual run queued.");
        } catch (error) {
          status.textContent = translate(error instanceof Error ? error.message : String(error));
        } finally {
          run.disabled = false;
        }
      });
      button.addEventListener("click", async event => {
        if (!event.isTrusted || !window.confirm(`${translate("Delete this scheduled task?")}\n\n${task.title}`)) return;
        button.disabled = true;
        try {
          await send("sw:scheduled_delete", { id: task.id, sourceConversationId });
          run.remove();
          button.remove();
          status.textContent = translate("Task deleted.");
        } catch (error) {
          button.disabled = false;
          status.textContent = translate(error instanceof Error ? error.message : String(error));
        }
      });
      row.append(run, button, status);
    }
    list.append(row);
  }
  return list;
}
