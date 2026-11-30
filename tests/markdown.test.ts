import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { renderMarkdown } from "../packages/ui/src/markdown.ts";

test("every streamed table prefix terminates, including incomplete header rows", () => {
  // A synchronous renderer loop blocks Node's test timeout too. Isolate it so
  // regressions fail within a bounded time instead of hanging the test runner.
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { renderMarkdown } from "./packages/ui/src/markdown.ts";
    const text = "Introduction\\n\\n| Card | Coverage |\\n| --- | --- |\\n| A | B |\\n\\nDone.";
    for (let i = 1; i <= text.length; i++) renderMarkdown(text.slice(0, i));
    assert.equal(renderMarkdown("| Unfinished table |"), "<p>| Unfinished table |</p>");
    assert.equal(renderMarkdown("Intro\\n| literal pipes |\\nMore text"), "<p>Intro<br>| literal pipes |<br>More text</p>");
  `], { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 8000 });
  assert.equal(result.error, undefined, `Renderer failed or hung: ${result.error}`);
  assert.equal(result.status, 0, result.stderr);
});

test("complete tables still render separately from surrounding paragraphs", () => {
  assert.equal(
    renderMarkdown("Intro\n| Card | Coverage |\n| --- | :---: |\n| A | B |\nDone."),
    "<p>Intro</p>\n<table><thead><tr><th>Card</th><th>Coverage</th></tr></thead><tbody><tr><td>A</td><td>B</td></tr></tbody></table>\n<p>Done.</p>",
  );
});

test("code fence metadata cannot break out of the language class attribute", () => {
  const html = renderMarkdown('```js" onclick="alert(1)\n<img src=x onerror=alert(1)>\n```');
  assert.equal(html, '<pre><code class="lang-js&quot; onclick=&quot;alert(1)">&lt;img src=x onerror=alert(1)&gt;</code></pre>');
  assert(!html.includes(' onclick="'));
  assert(!html.includes("<img"));
  assert.equal(renderMarkdown("```typescript\nconst x = 1;\n```"), '<pre><code class="lang-typescript">const x = 1;</code></pre>');
});

test("links escape attributes, retain query strings and reject executable schemes", () => {
  assert.equal(renderMarkdown('[source](https://example.test/" onmouseover="globalThis.pwned=1)'),
    '<p><a href="https://example.test/&quot; onmouseover=&quot;globalThis.pwned=1" target="_blank" rel="noopener">source</a></p>');
  assert.equal(renderMarkdown('[**source**](https://example.test/?a=1&b=2)'),
    '<p><a href="https://example.test/?a=1&amp;b=2" target="_blank" rel="noopener"><strong>source</strong></a></p>');
  for (const url of ['javascript:globalThis.pwned=1','JaVaScRiPt:globalThis.pwned=1','java\tscript:globalThis.pwned=1','data:text/html,unsafe','vbscript:unsafe']) {
    assert.equal(renderMarkdown(`[source](${url})`), '<p>source</p>');
  }
  for (const url of ['/topic/1','#reply-2','mailto:hello@example.test']) {
    assert.ok(renderMarkdown(`[source](${url})`).includes(`href="${url}"`));
  }
  assert.equal(
    renderMarkdown('[](/empty-label) [empty-url]() [outer [inner](/a(b) [next](#ok) [unfinished'),
    '<p>[](/empty-label) [empty-url]() <a href="/a(b" target="_blank" rel="noopener">outer [inner</a> <a href="#ok" target="_blank" rel="noopener">next</a> [unfinished</p>',
  );
});

test("long streamed link prefixes stay readable without stalling the renderer", () => {
  const result = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { renderMarkdown } from "./packages/ui/src/markdown.ts";
    for (const text of ["[".repeat(320_000), "[label](".repeat(40_000)]) {
      assert.equal(renderMarkdown(text), "<p>" + text + "</p>");
    }
  `], { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 8000 });
  assert.equal(result.error, undefined, `Renderer failed or hung: ${result.error}`);
  assert.equal(result.status, 0, result.stderr);
});
