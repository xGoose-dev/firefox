export function transcriptText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(part => part?.type === "text" && typeof part.text === "string")
    .map(part => part.text).join("");
}

/** Output-limit continuations are consecutive assistant messages within a single answer. */
export function finalAnswerText(messages: readonly { role: string; content: unknown }[]): string {
  let text = "";
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, content } = messages[i];
    if (role !== "assistant" || (Array.isArray(content) && content.some(part => part?.type === "tool-call"))) break;
    text = transcriptText(content) + text;
  }
  return text;
}
