export const NTFY_MESSAGE_MAX_BYTES = 4 * 1024;
const encoder = new TextEncoder();

function bytes(value: string): number {
  return encoder.encode(value).byteLength;
}

export const NTFY_MARKDOWN_GUIDANCE =
  `Keep the notification below ${NTFY_MESSAGE_MAX_BYTES} UTF-8 bytes (4 KiB) when possible, including Markdown and URLs. Chinese characters and emoji can take multiple bytes. Prioritize key findings and source links. Use headings, bullets, and explicit Markdown links with short labels.`;

const plainLinkItem = /^(?!\s|[#>*+`~|_\-]|\d+[.)]\s)([^\[\]<>`]+?)\s+(https?:\/\/[^\s<>]+)$/u;

export function formatNtfyMessage(text: string, maxBytes = NTFY_MESSAGE_MAX_BYTES): string {
  const message = text.trim();
  // Preserve code blocks verbatim. A line of source can look like a digest item.
  if (/^\s*(?:```|~~~)/mu.test(message)) return message;

  const lines = message.split(/\r?\n/u);
  const messageBytes = bytes(message);
  let remaining = messageBytes > maxBytes ? Infinity : maxBytes - messageBytes;
  for (let start = 0; start < lines.length;) {
    const items: Array<{ label: string; url: string }> = [];
    for (let index = start; index < lines.length; index++) {
      const item = plainLinkItem.exec(lines[index]);
      if (!item || /https?:\/\//u.test(item[1]) || !URL.canParse(item[2])) break;
      items.push({ label: item[1], url: item[2] });
    }
    if (!items.length) {
      start++;
      continue;
    }

    const end = start + items.length;
    const preceding = lines[start - 1] ?? "";
    const heading = items.length > 1 && preceding.length <= 70 &&
      /^[\p{L}\p{N}\p{Extended_Pictographic}]/u.test(preceding);
    const original = lines.slice(start, end).join("\n");
    const list = items.map(({ label, url }) => `- [${label}](<${url}>)`).join("\n");
    if (items.length > 1 && list.length - original.length <= remaining) {
      lines.splice(start, items.length, ...list.split("\n"));
      remaining -= list.length - original.length;
      if (heading && remaining >= 3) {
        lines[start - 1] = `## ${preceding}`;
        remaining -= 3;
      }
    } else {
      // Near the publish limit, keep all original entries and linkify the ones that fit.
      for (let index = start; index < end && remaining >= 2; index++) {
        const { url } = items[index - start];
        lines[index] = lines[index].slice(0, -url.length) + `<${url}>`;
        remaining -= 2;
      }
    }
    start = end;
  }
  return lines.join("\n");
}

/** Split at Markdown boundaries and reopen code fences around continued code. */
export function splitNtfyMessage(text: string, maxBytes = NTFY_MESSAGE_MAX_BYTES): string[] {
  const message = formatNtfyMessage(text, maxBytes);
  if (!message) return [];
  if (bytes(message) <= maxBytes) return [message];

  const markers = [...message.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gmu)]
    .filter(marker => bytes(marker[0]) + marker[1].length + 4 < maxBytes);
  const closingSize = markers.reduce((size, marker) => Math.max(size, marker[1].length + 1), 0);
  const parts: string[] = [];
  const encoded = new Uint8Array(maxBytes);
  let fence: { opening: string; delimiter: string } | undefined;
  let cursor = 0;
  for (let offset = 0; offset < message.length;) {
    const opening = fence ? `${fence.opening}\n` : "";
    const capacity = Math.max(4, maxBytes - closingSize - bytes(opening));
    let window = message.slice(offset, offset + capacity);
    if (offset + window.length < message.length && /[\uD800-\uDBFF]$/u.test(window)) window = window.slice(0, -1);
    const { read } = encoder.encodeInto(window, encoded.subarray(0, capacity));
    window = window.slice(0, read);
    const hasMore = offset + window.length < message.length;
    const paragraph = window.lastIndexOf("\n\n");
    const line = window.lastIndexOf("\n");
    const space = window.lastIndexOf(" ");
    const marker = markers[cursor];
    const openingOnly = !fence && marker?.index === offset && line <= marker[0].length;
    // A complete line keeps a Markdown link together even when it uses most of a part.
    const boundary = paragraph >= window.length / 2 ? paragraph
      : line >= 0 && !openingOnly ? line
      : !fence && space >= window.length / 2 ? space : undefined;
    let end = hasMore ? offset + (boundary === undefined ? window.length : boundary + 1) : message.length;
    while (cursor < markers.length && markers[cursor].index < end) {
      const marker = markers[cursor];
      if (marker.index + marker[0].length > end) {
        if (marker.index > offset) end = marker.index;
        break;
      }
      cursor++;
      if (!fence && bytes(marker[0]) + closingSize + 5 < maxBytes) {
        fence = { opening: marker[0], delimiter: marker[1] };
      } else if (fence && marker[1][0] === fence.delimiter[0] &&
          marker[1].length >= fence.delimiter.length && !marker[2].trim()) {
        fence = undefined;
      }
    }
    const body = message.slice(offset, end);
    const closing = fence && end < message.length ? `${body.endsWith("\n") ? "" : "\n"}${fence.delimiter}` : "";
    const part = (opening + body + closing).trim();
    if (part) parts.push(part);
    offset = end;
  }
  return parts;
}
