import { compileScheduledCondition } from "@/shared/scheduledCondition";
import { NTFY_MARKDOWN_GUIDANCE } from "@/shared/ntfyMarkdown";
import { callBridge } from "./pageRpc";
import type { ScheduledResult, ScheduledRun } from "@/shared/scheduledTasks";

async function runCondition(code: string, snapshot: object, run: ScheduledRun, signal: AbortSignal): Promise<unknown> {
  const execId = crypto.randomUUID();
  const timeoutMs = Math.max(100, run.deadline - Date.now());
  const abort = () => { void callBridge("abort", execId).catch(() => {}); };
  signal.throwIfAborted();
  signal.addEventListener("abort", abort, { once: true });
  try {
    const result = await callBridge("exec", {
      code: `const [snapshot, previouslyMatched] = args;\n${code}`,
      args: [snapshot, run.lastConditionMatched ?? false], timeoutMs, execId,
    }, timeoutMs + 2_000) as { ok: boolean; result?: unknown; error?: string };
    signal.throwIfAborted();
    if (!result.ok) throw new Error(result.error);
    return result.result;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function executeScheduledTask(run: ScheduledRun, signal: AbortSignal, executeAgent: () => Promise<ScheduledResult>): Promise<ScheduledResult> {
  if (!run.trigger) return executeAgent();
  const { selector, expression, code, action } = run.trigger;
  const elements = selector ? document.querySelectorAll<HTMLElement>(selector) : [];
  const snapshot = {
    title: document.title,
    text: elements[0]?.textContent ?? "",
    count: elements.length,
    exists: elements.length > 0,
  };
  let notificationMessages: string[] | undefined;
  let matched: boolean;
  if (code) {
    const value = await runCondition(code, snapshot, run, signal);
    if (typeof value === "boolean") matched = value;
    else {
      const messages = Array.isArray(value) ? value : [value];
      if (!messages.every(message => typeof message === "string" && message.trim().length)) {
        throw new Error("The JavaScript condition must return a boolean, a message, or an array of messages.");
      }
      notificationMessages = messages;
      matched = messages.length > 0;
    }
  } else {
    matched = compileScheduledCondition(expression!)(snapshot);
  }
  if (!matched) return { status: "completed", condition: "waiting", text: "The condition has not matched." };
  if (!code && run.lastConditionMatched) {
    return { status: "completed", condition: "unchanged", text: "The condition is still matched." };
  }
  if (action === "notify") {
    return { status: "completed", condition: "matched", text: notificationMessages?.join("\n\n") ?? run.prompt, notificationMessages };
  }
  try {
    return { ...await executeAgent(), condition: "matched" };
  } catch (error) {
    return { status: "failed", condition: "matched", text: error instanceof Error ? error.message : String(error) };
  }
}

export function scheduledAgentPrompt(run: ScheduledRun): string {
  const sections = [run.prompt];
  if (run.ntfyDestinations?.length) sections.push(`The answer may be delivered through ntfy. ${NTFY_MARKDOWN_GUIDANCE}`);
  if (run.notifyWhen) sections.push(`Notification condition: ${run.notifyWhen}`);
  return sections.join("\n\n");
}
