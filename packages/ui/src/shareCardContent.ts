import { renderMarkdownBlocks } from "./markdown";

// What goes on a share card: the answer as styled text, plus the parts that
// make it an agent's answer — what was asked, where the agent worked and how
// many steps it took, and the sources the answer links to.

export type ShareTurn = {
  question: string;
  answer: string;
  /** Hostname of the page the agent worked on. */
  site?: string;
  /** Tool calls the agent made before answering. */
  steps?: number;
  /** When the answer was finished, in epoch milliseconds. */
  at?: number;
};
export type ShareCardOptions = {
  includeQuestion: boolean;
  /** Show the website the agent worked on and how many steps it took. */
  includeSite: boolean;
  /** Number the links in the answer and list them at the end. */
  includeSources: boolean;
  fontSize: "small" | "medium" | "large";
  theme: "blue" | "white" | "dark" | "green" | "pink";
};
export const DEFAULT_SHARE_CARD_OPTIONS: ShareCardOptions = {
  includeQuestion: false,
  includeSite: true,
  includeSources: false,
  fontSize: "medium",
  theme: "blue",
};
export type ShareLabels = {
  scan: string;
  about: string;
  excerpt: string;
  conversation: string;
  sources: string;
  /** One line such as "9 steps on example.com"; empty when there is nothing to say. */
  work(site: string | undefined, steps: number): string;
  date(at: number): string;
};

export type Run = { text: string; bold?: boolean; italic?: boolean; code?: boolean; link?: boolean; sup?: boolean };
export type TextKind = "title" | "lede" | "heading" | "subheading" | "paragraph" | "item" | "quote" | "code" | "question";
export type Source = { label: string; host: string };
export type Block =
  | { kind: TextKind; runs: Run[]; marker?: string }
  | { kind: "table"; rows: Run[][][] }
  | { kind: "work"; text: string }
  | { kind: "sources"; title: string; items: Source[]; more: number }
  | { kind: "rule" };

const MARKDOWN_LIMIT = 60_000;
const QUESTION_LIMIT = 400;
const LISTED_SOURCES = 8;
// Wider tables read better as one record per row than as squeezed columns.
const GRID_COLUMNS = 5;
const BARE_REFERENCE = /^[[(]?\d*[\])]?$/;

class SourceList {
  readonly items: Source[] = [];
  private readonly numbers = new Map<string, number>();

  /** The source's reference number, or 0 when the link is not a listed web source. */
  add(href: string, label: string, site?: string): number {
    let url: URL;
    try {
      url = new URL(href, site ? `https://${site}/` : undefined);
    } catch {
      return 0;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return 0;
    url.hash = "";
    const host = url.hostname.replace(/^www\./, "");
    const path = url.pathname.replace(/\/$/, "");
    const text = label.replace(/\s+/g, " ").trim();
    const named = !BARE_REFERENCE.test(text) && text !== href;
    let number = this.numbers.get(url.href);
    if (number) {
      const known = this.items[number - 1]!;
      if (named && known.label.startsWith(known.host)) known.label = text;
    } else {
      number = this.items.push({ label: named ? text : host + path, host });
      this.numbers.set(url.href, number);
    }
    return number <= LISTED_SOURCES ? number : 0;
  }
}

type RunStyle = Omit<Run, "text">;

function inlineRuns(node: Node, style: RunStyle, sources: SourceList | null, site: string | undefined, out: Run[]): void {
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      if (child.textContent) out.push({ ...style, text: child.textContent });
    } else if (child.nodeName === "BR") {
      out.push({ ...style, text: "\n" });
    } else if (child.nodeName === "A" && sources) {
      const start = out.length;
      inlineRuns(child, { ...style, link: true }, sources, site, out);
      const label = child.textContent ?? "";
      const number = sources.add((child as Element).getAttribute("href") ?? "", label, site);
      if (!number) {
        for (const run of out.slice(start)) delete run.link;
        continue;
      }
      // A link written as "[1]" is only a reference, so the number replaces it.
      if (BARE_REFERENCE.test(label.trim())) out.length = start;
      out.push({ text: String(number), sup: true });
    } else {
      inlineRuns(child, {
        ...style,
        bold: style.bold || child.nodeName === "STRONG",
        italic: style.italic || child.nodeName === "EM",
        code: style.code || child.nodeName === "CODE",
      }, sources, site, out);
    }
  }
}

function runs(node: Node, sources: SourceList | null, site?: string): Run[] {
  const out: Run[] = [];
  inlineRuns(node, {}, sources, site, out);
  const first = out[0], last = out.at(-1);
  if (first) first.text = first.text.trimStart();
  if (last) last.text = last.text.trimEnd();
  return out.filter(run => run.text);
}

function markdownBlocks(markdown: string, sources: SourceList | null, site?: string): Block[] {
  const template = document.createElement("template");
  template.innerHTML = renderMarkdownBlocks(markdown, true).join("");
  const blocks: Block[] = [];
  const text = (kind: TextKind, node: Node, marker?: string) => {
    const content = runs(node, sources, site);
    if (content.length) blocks.push({ kind, runs: content, ...(marker ? { marker } : {}) });
  };
  for (const element of template.content.children) {
    if (element.tagName === "HR") {
      blocks.push({ kind: "rule" });
    } else if (element.matches("h1, h2")) {
      text("heading", element);
    } else if (element.tagName === "H3") {
      text("subheading", element);
    } else if (element.matches("ul, ol")) {
      Array.from(element.children).forEach((item, index) => {
        text("item", item, element.tagName === "OL" ? `${index + 1}.` : "•");
      });
    } else if (element instanceof HTMLTableElement) {
      const rows = Array.from(element.rows, row => Array.from(row.cells, cell => runs(cell, sources, site)));
      const [header = [], ...body] = rows;
      if (header.length <= GRID_COLUMNS) {
        blocks.push({ kind: "table", rows });
        continue;
      }
      for (const row of body) {
        if (row[0]?.length) blocks.push({ kind: "subheading", runs: row[0] });
        row.slice(1).forEach((cell, index) => {
          if (!cell.length) return;
          const name = header[index + 1]?.map(run => run.text).join("").trim();
          blocks.push({ kind: "item", marker: "•", runs: [...(name ? [{ text: `${name}: `, bold: true }] : []), ...cell] });
        });
      }
    } else if (element.tagName === "PRE") {
      const code = (element.textContent ?? "").replace(/^\n+|\s+$/g, "");
      if (code) blocks.push({ kind: "code", runs: [{ text: code }] });
    } else if (element.tagName === "BLOCKQUOTE") {
      text("quote", element);
    } else {
      text("paragraph", element);
    }
  }
  return blocks;
}

export function composeCard(turns: ShareTurn[], labels: ShareLabels, options: ShareCardOptions) {
  const multi = turns.length > 1;
  const sources = options.includeSources ? new SourceList() : null;
  const blocks: Block[] = [];
  let remaining = MARKDOWN_LIMIT;
  let truncated = false;
  if (multi) blocks.push({ kind: "title", runs: [{ text: labels.conversation }] });
  for (const turn of turns) {
    if (blocks.length > Number(multi)) blocks.push({ kind: "rule" });
    const question = turn.question.replace(/\s+/g, " ").trim();
    if (options.includeQuestion && question) {
      const shown = Array.from(question);
      blocks.push({ kind: "question", runs: [{
        text: shown.length > QUESTION_LIMIT ? `${shown.slice(0, QUESTION_LIMIT).join("").trimEnd()}…` : question,
      }] });
    }
    const work = options.includeSite ? labels.work(turn.site, turn.steps ?? 0) : "";
    if (work) blocks.push({ kind: "work", text: work });
    const markdown = turn.answer.trim();
    const answer = markdownBlocks(markdown.slice(0, remaining), sources, turn.site);
    truncated = markdown.length > remaining;
    remaining -= markdown.length;
    // A single answer opens the card with its own headline and summary.
    const [headline, summary] = answer;
    if (!multi && headline?.kind === "heading" && headline.runs.reduce((length, run) => length + run.text.length, 0) <= 160) {
      headline.kind = "title";
      if (summary?.kind === "paragraph") summary.kind = "lede";
    }
    blocks.push(...answer);
    if (truncated) break;
  }
  if (sources?.items.length) {
    blocks.push({
      kind: "sources",
      title: labels.sources,
      items: sources.items.slice(0, LISTED_SOURCES),
      more: Math.max(0, sources.items.length - LISTED_SOURCES),
    });
  }
  const at = Math.max(0, ...turns.map(turn => turn.at ?? 0));
  return { blocks, truncated, date: at ? labels.date(at) : "" };
}
