import assert from "node:assert/strict";
import test from "node:test";
import { NTFY_MESSAGE_MAX_BYTES, splitNtfyMessage } from "../apps/firefox/src/shared/ntfyMarkdown";

test("multipart Markdown preserves fenced code and indentation", () => {
  const fence = "```";
  const contents = `${"x".repeat(NTFY_MESSAGE_MAX_BYTES - 15)}\n    indented();`;
  const parts = splitNtfyMessage(`${fence}js\n${contents}\n${fence}`);
  assert.equal(parts.length, 2);
  assert.ok(parts.every(part => Buffer.byteLength(part) <= NTFY_MESSAGE_MAX_BYTES && part.startsWith(fence + "js") && part.endsWith(fence)));
  const combined = parts.map(part => part.slice(fence.length + 3, -(fence.length + 1))).join("\n");
  assert.equal(combined, contents);
});

test("multipart delivery honors the UTF-8 byte budget for CJK and emoji", () => {
  const onePart = "中".repeat(1364) + "🌎";
  assert.deepEqual(splitNtfyMessage(onePart), [onePart]);
  const message = onePart + "🌱";
  for (const maxBytes of [1000, NTFY_MESSAGE_MAX_BYTES]) {
    const parts = splitNtfyMessage(message, maxBytes);
    assert.ok(parts.every(part => Buffer.byteLength(part) <= maxBytes));
    assert.equal(parts.join(""), message);
  }
});

test("moves a Markdown link intact to the next part", () => {
  const intro = "a".repeat(400);
  const link = `[Article](https://example.test/${"x".repeat(620)})`;
  assert.deepEqual(splitNtfyMessage(`${intro}\n\n${link}`, 1000), [intro, link]);
});
