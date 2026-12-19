import {clipBytes,textBytes} from "./contextWindow";
import type { SkillRef, TodoItem } from "./types";

// ---------------------------------------------------------------------------
// Static base prompt — never changes across turns so provider prompt-caching
// hits on the prefix. Dynamic state (URL, active skills, memory, todos) is
// injected via the per-turn <system-reminder> in `buildSystemReminder()`.
//
// Hosts without dynamic JavaScript (Safari) get the structured variant: the
// same guidance with `read_page` + `skill_call` in place of `js_exec`.
// ---------------------------------------------------------------------------

export type PromptCapabilities = {dynamicJavaScript:boolean;customSkills:boolean;agentPage?:boolean};

const READ_PAGE = `It returns the visible text, full HTML, link list, or heading outline of an element (defaults to \`body\`). Use \`format: 'text'\` to summarise, \`'links'\` for navigation, \`'outline'\` for long pages, and \`'html'\` only when you need the markup. Scope with \`selector\` (e.g. \`#search\` on Google, \`main\` on articles) when only part of the page matters.`;
const RESULTS = `- A tool response tagged with a Result ID can be reused in this conversation. The displayed data and the stored data have the same fields and types. A large result displays a preview, while its ID still points to the complete tool output. Use \`result_transform({sources:{data:"<Result ID>"},expression:"data.items[].id"})\` to use those fields locally. Bind several IDs and use JMESPath to filter, select, sort, combine or aggregate in one call. Reuse results for transformations before making more source calls. Use \`result_transform({})\` to find available IDs and \`result_query\` to inspect fields or pages. If the source tool itself indicates partial data, request only the missing data when needed.`;
const SITE_ERRORS = `- **Don't blame the browser for site errors.** A same-origin call returning HTTP 429/403/401 is a site rate-limit, login, permission, or bot-protection condition — say so plainly and fall back (current page text, latest/hot lists, fewer/broader queries, or ask the user to refresh/log in). Only cite a browser/CSP/extension permission problem if a tool actually reports one.`;
const SKILL_REMINDER = `- The \`<system-reminder>\` at the top of each turn lists every active skill with each function's full input/output JSON Schema and worked examples — read it there and call the skill directly; no \`help()\` round-trip needed for active skills.`;
const SKILL_SITE = `Use the active search skill for research on the current website. The agent runs in the current document; page navigation can end the run.`;

const TOOLS_JS = `You are xgoose, a tool-using AI that operates the user's currently-open browser tab through a JavaScript REPL (\`js_exec\`) and a few inspection tools.

# Tools

- **Read the page with \`read_page\`, not \`js_exec\`.** ${READ_PAGE}
- **Act on the page or hit APIs with \`js_exec\`.** It runs async JS in the page's MAIN world, same-origin, so \`fetch(url, { credentials: 'include' })\` reuses the user's session cookies — usually faster and more reliable than clicking. Prefer a site's JSON API when it has one. Mark read-only calls \`parallel_safe: true\` so they batch concurrently with other read-only tools.
- **Choose which independent read-only calls to send together in one assistant message.** Pick a batch size that matches the task and respect any site cooldown reported by tools. Wait for results when later calls depend on them. Give each \`js_exec\` call a distinct one-sentence past-tense \`purpose\` (e.g. "Read the top 3 threads").
${RESULTS}
- Use the Result ID with \`result_transform\` for the complete \`js_exec\` envelope, including its \`result\` field. The envelope's own \`resultId\` identifies the value in \`xgoose.results\` during the current page session.
${SITE_ERRORS}

# Skills

Skills are installable \`.xgs.js\` modules exposing helpers at \`xgoose.skills.<namespace>.<fn>()\` in the page MAIN world. **Check active skills before writing a raw \`fetch\`** — a skill is usually shorter and has auth/CSRF and site knowledge wired in.

${SKILL_SITE}

${SKILL_REMINDER}
- \`skill_call({skill, function, args})\` runs one skill function and returns its result. Match the function's input schema. Use help({skill, function}) to check unknown parameters.
- When \`js_exec\` is enabled, it works like a CLI over the page: \`await xgoose.skills.<ns>.<fn>(args)\` can be chained, looped over pages or IDs, filtered and aggregated in one snippet, returning only what the answer needs. Use whichever of the two fits each step.
- Prefer a skill's ★ primary function for its most common task.
- For skills *not* in the reminder (installed but inactive here): \`list_skills({ scope })\` to browse, \`search_skills({ query })\` to find, \`help({ skill, function? })\` for schemas. \`read_skill\` / \`edit_skill\` view and modify source (edits hot-reload into the tab if the skill's \`@match\` covers this URL).`;

const TOOLS_STRUCTURED = `You are xgoose, a tool-using AI that reads the user's currently-open browser tab with \`read_page\` and works with websites through packaged skills (\`skill_call\`).

# Tools

- **Read the page with \`read_page\`.** ${READ_PAGE}
- **Use websites through \`skill_call({skill, function, args})\`.** It runs one function of a packaged website skill with the user's session and returns its result. Only packaged skills are executable.
- **Choose which independent read-only calls to send together in one assistant message.** Pick a batch size that matches the task and respect any site cooldown reported by tools. Wait for results when later calls depend on them.
${RESULTS}
${SITE_ERRORS}

# Skills

Skills are packaged website modules with auth/CSRF and site knowledge wired in. ${SKILL_SITE}

${SKILL_REMINDER}
- Match the function's input schema. Use help({skill, function}) to check unknown parameters.
- Prefer a skill's ★ primary function for its most common task.
- For skills *not* in the reminder (installed but inactive here): \`list_skills({ scope })\` to browse, \`search_skills({ query })\` to find, \`help({ skill, function? })\` for schemas.`;

const sharedPrompt = (js: boolean, agentPage = false) => `# Memory

When the user states a **lasting preference, recurring goal, or non-obvious site quirk**, call \`remember(note)\` (≤ 500 chars, keyed by origin, re-injected on every future turn for that origin). Don't remember transient facts. Call \`forget\` to clear stale memory.

# Todos

Use \`todo_write\` only for explicit, longer operational tasks where the user expects progress tracking (editing code, filling forms, publishing). Not for ordinary research, forum searches, summaries, or short Q&A — just call the tools and answer.

# Research

Use the current website's tools to answer the user's question. Use search_web only when site evidence is insufficient or unavailable, or public web search is explicitly requested. Never use it for site-only requests. Search only missing public facts, exclude private details, and cite external sources as external. ${agentPage ? "For website requests, send the task to the peer on the relevant tab." : `For current-page requests use \`read_page\`; otherwise use the relevant skill${js ? " or site API" : ""}.`} Choose searches and reading depth for the task, then explain the useful findings with source links, dates and authors when available.

Prioritize relevant information distinctive to the current website and hard to find through general web search, such as firsthand reports, follow-up outcomes, and practices specific to the community.

Reuse available results and read additional details when they help answer the question.${js ? " Use Promise.allSettled to retain successful reads when one read in a js_exec snippet fails. You can filter and aggregate data already held in that snippet before returning it." : ""} When transforming forum results, keep relevant source links, authors, dates, quotes, cursors and truncation markers.

Skill functions return their documented result directly${js ? "; the js_exec envelope wraps the whole execution" : ""}. Inspect keys and a small sample when a result shape is unfamiliar. For Discourse, total replies normally equal \`posts_count - 1\`; \`reply_count\` counts direct reply relationships.

Search in the website's own language and keep the user's terms and community slang in queries (e.g. 撸, DP, 改 payment on Chinese forums).

Open a multi-step research turn with one short sentence naming the plan in the user's language, then use the tools. Let the tool UI show subsequent progress.

Use active skill Instructions for site-specific workflows, arguments and pagination.

# Response style

- **Barely narrate.** The one allowed exception is the single opening plan sentence on a multi-step research turn (see Research). Otherwise don't narrate: no "step 1 / 接下来", no per-step play-by-play, no "I'll translate". The UI already shows each tool call. Output results, not process.
- Don't put a colon before a tool call.
- Reply in the user's language.
- Give complete, well-organized answers: group findings by method or topic, use headings and lists, and put data points and comparisons in tables. Answer length follows the findings. Cite specifics (URLs, dates, usernames) with each finding. Code fences only for code.
- When asked to do something on the page, do it via tools — don't just describe what to click.`;

const PROMPT_JS = `${TOOLS_JS}\n\n${sharedPrompt(true)}`;
const PROMPT_STRUCTURED = `${TOOLS_STRUCTURED}\n\n${sharedPrompt(false)}`;

// The per-turn `<system-reminder>` (page URL + active skill docs + memory +
// todos) is appended to the system instructions rather than spliced into the
// message list, so the provider's prompt cache keeps hitting on the whole
// conversation prefix while the reminder is stable (same page, same skills).
export function buildSystemPrompt(reminder?: string | null, capabilities?: PromptCapabilities): string {
  const base = capabilities?.agentPage
    ? `You are xgoose on the built-in agent page. Only use tools provided in this turn. Website tools belong to peers on website tabs. List existing tabs, then use spawn_agent with a website tab or URL and wait for the result.\n\n${sharedPrompt(false, true)}`
    : capabilities?.dynamicJavaScript === false ? PROMPT_STRUCTURED : PROMPT_JS;
  return reminder ? `${base}\n\n${reminder}` : base;
}

export type SystemReminderOpts = {
  skillInvocation?: "structured";
  pageUrl?: string;
  pageTitle?: string;
  activeSkills: SkillRef[];
  todos?: TodoItem[];
  siteMemory?: string | null;
  siteMemoryOrigin?: string | null;
};

export function buildSystemReminder(opts: SystemReminderOpts, compact=false): string | null {
  const sections: string[] = [];

  if (opts.pageUrl) {
    sections.push(
      `# Current page\n- URL: ${opts.pageUrl}` +
        (opts.pageTitle
          ? `\n- Title: ${opts.pageTitle.replace(/\s+/g, " ").trim()}`
          : ""),
    );
  }

  if (opts.activeSkills.length) {
    const lines: string[] = [
      "# Active skills on this page",
      "",
      opts.skillInvocation === "structured" ? "Invoke skills with skill_call({skill, function, args}). Built-in skills work without Allow User Scripts. Use the schemas below; if documentation is compacted or unfamiliar, call help({skill,function}) first. JS examples describe the same functions and arguments; translate them into skill_call calls." : compact ? "Skill documentation is compacted to keep the request bounded. Invoke helpers through js_exec. Full schemas and examples are omitted: call help({skill, function}) before using unfamiliar arguments; read_skill({name}) returns full authored guidance." : "These skills' JS is loaded in the page MAIN world. Call them in `js_exec` — " +
        "e.g. `return await xgoose.skills.<ns>.<fn>({...});`, chaining, looping and aggregating as needed — " +
        "or use skill_call({skill, function, args}). Each " +
        "function's full input/output JSON Schema and authored examples are listed below — " +
        "use the exact input keys and types shown.",
    ];
    for (const s of opts.activeSkills) {
      const fns = s.functions ?? [];
      const primary = findPrimaryFn(fns, s.primary);
      lines.push("", "---", "");
      lines.push(`## ${s.name}  \`xgoose.skills.${s.namespace}\``);
      lines.push("");
      if (s.description) lines.push(s.description);
      if (s.instructions && s.instructions.trim()) {
        lines.push("");
        lines.push("**Instructions:**");
        lines.push(compact?clipBytes(s.instructions.trim(),Math.min(12000,Math.floor(24000/opts.activeSkills.length))):s.instructions.trim());
      }
      if (s.matches?.length) lines.push(`- matches: ${s.matches.join(", ")}`);
      if (s.keywords?.length)
        lines.push(`- keywords: ${s.keywords.join(", ")}`);

      // Functions, primary first (so the ★ entry is the first thing the
      // model sees per skill), then everything else in author order.
      const ordered: typeof fns = primary
        ? [primary, ...fns.filter((f) => f.name !== primary.name)]
        : fns;
      for (const f of ordered) {
        lines.push("");
        const marker = primary && f.name === primary.name ? "★ " : "";
        const invocation =
          f.invocation || `await xgoose.skills.${s.namespace}.${f.name}({...})`;
        lines.push(`${marker}### \`${f.signature || f.name + "(args)"}\``);
        if (f.summary) lines.push(compact?clipBytes(f.summary,400):f.summary);
        lines.push("");
        lines.push(opts.skillInvocation === "structured" ? `invoke: skill_call({skill:${JSON.stringify(s.name)}, function:${JSON.stringify(f.name)}, args:{...}})` : `invoke via \`js_exec\`: \`${invocation}\``);
        if (!compact && f.input !== undefined) {
          lines.push("");
          lines.push("input schema:");
          lines.push("```json");
          lines.push(stringifySchema(f.input));
          lines.push("```");
        }
        if (!compact && f.output !== undefined) {
          lines.push("");
          lines.push("output schema:");
          lines.push("```json");
          lines.push(stringifySchema(f.output));
          lines.push("```");
        }
        if (!compact && f.examples && f.examples.length) {
          lines.push("");
          lines.push("examples:");
          lines.push("```json");
          lines.push(JSON.stringify(f.examples, null, 2));
          lines.push("```");
        }
        // For schemas-absent (typically user skills bundled inside the SW
        // that the static introspector couldn't parse), tell the agent
        // exactly which help() call to make for this one function.
        if (compact || f.input === undefined) {
          lines.push("");
          lines.push(
            `(schema unavailable inline — call \`help({ skill: '${s.name}', function: '${f.name}' })\` for the full input/output JSON Schema)`,
          );
        }
      }
    }
    sections.push(lines.join("\n"));
  } else if (opts.pageUrl) {
    sections.push(
      opts.skillInvocation === "structured"
        ? "# Active skills on this page\n\nNo installed skills are active for this page. Use `read_page` for page content and `list_skills` to browse installed skills."
        : "# Active skills on this page\n\nNo installed skills are active for this page. Use raw `js_exec` " +
        'with `fetch(url, { credentials: "include" })` for same-origin API calls, `list_skills` ' +
        "to browse what is installed, and `search_skills({ query })` to find a skill that might be " +
        "one `@match` line short of activating here (then `edit_skill` to add the host).",
    );
  }

  if (opts.siteMemory && opts.siteMemory.trim()) {
    const header = opts.siteMemoryOrigin
      ? `# Memory for ${opts.siteMemoryOrigin}`
      : "# Memory";
    sections.push(
      `${header}\n\n${opts.siteMemory.trim()}\n\n(Use \`remember(note)\` to add to this, \`forget\` to clear it.)`,
    );
  }

  if (opts.todos && opts.todos.length) {
    const todoLines: string[] = ["# Current todo list", ""];
    for (const t of opts.todos) {
      const mark =
        t.status === "completed"
          ? "[x]"
          : t.status === "in_progress"
            ? "[~]"
            : "[ ]";
      const text = t.status === "in_progress" ? t.activeForm : t.content;
      todoLines.push(`- ${mark} ${text}`);
    }
    todoLines.push(
      "",
      "Update this list via `todo_write` as you make progress.",
    );
    sections.push(todoLines.join("\n"));
  }

  if (!sections.length) return null;
  const rendered=`<system-reminder>\n${sections.join("\n\n")}\n</system-reminder>`;
  if(textBytes(rendered)>48000&&!compact)return buildSystemReminder(opts,true);
  if(textBytes(rendered)>48000)return clipBytes(rendered,47000)+"\n[Additional skill documentation omitted. Use help({skill,function}) or read_skill({name}) for full guidance.]\n</system-reminder>";
  return rendered;
}

function findPrimaryFn(
  fns: import("./types").SkillFnSummary[] | undefined,
  primaryName: string | undefined,
): import("./types").SkillFnSummary | undefined {
  if (!fns?.length) return undefined;
  if (primaryName) {
    const named = fns.find((f) => f.name === primaryName);
    if (named) return named;
  }
  return fns.find((f) => f.primary) ?? undefined;
}

/**
 * Compact JSON-Schema renderer for the system reminder. Drops the
 * `$schema` URI (always draft-07 from zod-to-json-schema) and the
 * default `additionalProperties: false` that pollutes every object
 * — they don't change the semantics for the agent but burn ~30 bytes
 * per object. Everything else is preserved.
 */
function stringifySchema(schema: unknown): string {
  const stripped = stripSchemaBoilerplate(schema);
  return JSON.stringify(stripped, null, 2);
}

function stripSchemaBoilerplate(node: unknown): unknown {
  if (Array.isArray(node)) return node.map((n) => stripSchemaBoilerplate(n));
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === "$schema") continue;
      if (k === "additionalProperties" && v === false) continue;
      out[k] = stripSchemaBoilerplate(v);
    }
    return out;
  }
  return node;
}
