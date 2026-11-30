// Block-level markdown renderer ported from uscardforum-qa src/markdown.js.
// Handles fences, tables, headings, blockquotes, lists, `<hr>`, plus the
// special `reply` / `reply to=#N` fence that becomes a one-click Post widget.

export function renderMarkdown(text: string): string {
  return renderMarkdownBlocks(text).join("\n");
}

export function renderMarkdownBlocks(text: string, preview = false): string[] {
  if (!text) return [];
  const lines = text.replace(/<br\s*\/?>/gi, "\n").split("\n");
  const blocks: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") {
      i++;
      continue;
    }
    if (/^```/.test(line)) {
      const lang = line.slice(3).trim();
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i++;
      }
      i++;
      if (lang.startsWith("reply")) {
        const replyBody = `<div class="reply-body">${codeLines.map((l) => esc(l)).join("<br>")}</div>`;
        if (preview) {
          blocks.push(`<div class="reply-block">${replyBody}</div>`);
          continue;
        }
        const raw = codeLines.join("\n");
        const replyTo = lang.match(/(?:^|\s)to=#(\d+)/)?.[1] || "";
        const replyLabel = replyTo
          ? `<span class="reply-to">replying to #${esc(replyTo)}</span>`
          : "";
        blocks.push(
          `<div class="reply-block" data-raw="${escAttr(raw)}"${
            replyTo ? ` data-reply-to="${escAttr(replyTo)}"` : ""
          }>` +
            replyBody +
            `<div class="reply-footer">${replyLabel}<button class="reply-post-btn">Post</button></div>` +
            "</div>",
        );
      } else {
        blocks.push(
          `<pre><code class="lang-${escAttr(lang || "text")}">${esc(
            codeLines.join("\n"),
          )}</code></pre>`,
        );
      }
      continue;
    }
    if (isTableStart(lines, i)) {
      const headerCells = parseTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\|.+\|/.test(lines[i]!)) {
        rows.push(parseTableRow(lines[i]!));
        i++;
      }
      let t = "<table><thead><tr>";
      for (const c of headerCells) t += `<th>${inline(c)}</th>`;
      t += "</tr></thead><tbody>";
      for (const row of rows) {
        t += "<tr>";
        for (const c of row) t += `<td>${inline(c)}</td>`;
        t += "</tr>";
      }
      t += "</tbody></table>";
      blocks.push(t);
      continue;
    }
    if (/^#{1,3} /.test(line)) {
      const m = line.match(/^(#{1,3})\s*(.*)$/)!;
      const tag = `h${m[1]!.length}`;
      blocks.push(`<${tag}>${inline(m[2] || "")}</${tag}>`);
      i++;
      continue;
    }
    if (/^&gt; |^> /.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && /^(&gt; |> )/.test(lines[i]!)) {
        qLines.push(lines[i]!.replace(/^(&gt; |> )/, ""));
        i++;
      }
      blocks.push(
        `<blockquote>${qLines.map((l) => inline(l)).join("<br>")}</blockquote>`,
      );
      continue;
    }
    if (/^[-*] /.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*] /.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^[-*] /, ""));
        i++;
      }
      blocks.push(
        "<ul>" + items.map((t) => `<li>${inline(t)}</li>`).join("") + "</ul>",
      );
      continue;
    }
    if (/^\d+\. /.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\. /.test(lines[i]!)) {
        items.push(lines[i]!.replace(/^\d+\. /, ""));
        i++;
      }
      blocks.push(
        "<ol>" + items.map((t) => `<li>${inline(t)}</li>`).join("") + "</ol>",
      );
      continue;
    }
    if (line.trim() === "---" || line.trim() === "***") {
      blocks.push("<hr>");
      i++;
      continue;
    }
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !/^```/.test(lines[i]!) &&
      !/^#{1,3} /.test(lines[i]!) &&
      !/^[-*] /.test(lines[i]!) &&
      !/^\d+\. /.test(lines[i]!) &&
      !isTableStart(lines, i) &&
      !/^(&gt; |> )/.test(lines[i]!) &&
      lines[i]!.trim() !== "---" &&
      lines[i]!.trim() !== "***"
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    blocks.push(`<p>${paraLines.map((l) => inline(l)).join("<br>")}</p>`);
  }
  return blocks;
}

function isTableStart(lines: string[], index: number): boolean {
  return /^\|.+\|/.test(lines[index] ?? "") &&
    /^\|[\s:|-]+\|$/.test(lines[index + 1]?.trim() ?? "");
}

function parseTableRow(line: string): string[] {
  return line
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());
}

function inline(text: string): string {
  let html = "", offset = 0;
  let scanFrom = 0;
  while (scanFrom < text.length) {
    const labelStart = text.indexOf("[", scanFrom);
    if (labelStart === -1) break;
    const labelEnd = text.indexOf("]", labelStart + 1);
    if (labelEnd === -1) break;

    // Any other opening bracket before this closing bracket has the same
    // suffix. Advance past it so unfinished links stay cheap to render.
    scanFrom = labelEnd + 1;
    if (labelEnd === labelStart + 1 || text[scanFrom] !== "(") continue;
    const urlStart = scanFrom + 1;
    const urlEnd = text.indexOf(")", urlStart);
    if (urlEnd === -1) break;
    if (urlEnd === urlStart) continue;

    html += inlineText(text.slice(offset, labelStart));
    const label = inlineText(text.slice(labelStart + 1, labelEnd));
    const url = text.slice(urlStart, urlEnd);
    let allowed = false;
    try { allowed = ["http:", "https:", "mailto:"].includes(new URL(url, "https://xgoose.org").protocol); } catch {}
    html += allowed ? `<a href="${escAttr(url)}" target="_blank" rel="noopener">${label}</a>` : label;
    scanFrom = offset = urlEnd + 1;
  }
  return html + inlineText(text.slice(offset));
}

function inlineText(text: string): string {
  let s = esc(text);
  s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
  s = s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\*(.+?)\*/g, "<em>$1</em>");
  return s;
}

function esc(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escAttr(str: string): string {
  return esc(str).replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
