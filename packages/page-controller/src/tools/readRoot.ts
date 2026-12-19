import { z } from "zod";

export const readSelector = z.string().optional().describe(
  'Standard CSS for document.querySelector. Reads the first match. Omit to inspect the body before narrowing the scope.',
);

// Only discover alternatives on failure. Never silently widen a scoped read.
function scopeHint(): string {
  if (!document.body) return "The page body is not available yet.";
  const scopes = ["main", '[role="main"]', "article", "section", "form"]
    .filter(selector => document.querySelector(selector));
  for (const child of document.body.children) {
    if (scopes.length >= 6) break;
    if (child.id === "xgoose-root") continue;
    if (child.matches("div, main, section, article") && /^[a-zA-Z_][\w-]{0,47}$/.test(child.id)) {
      scopes.push("#" + child.id);
    }
  }
  scopes.push("body");
  return "Matching CSS selectors on this page include " + scopes.join(", ") + ".";
}

export function readRoot(selector = "body"): Element {
  let root;
  try {
    root = document.querySelector(selector);
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "SyntaxError")) throw error;
    throw new Error(
      error.message + " Use standard CSS. The first match is selected automatically. " + scopeHint(),
      { cause: error },
    );
  }
  if (!root) throw new Error(`No element matched selector: ${selector}. ${scopeHint()}`);
  return root;
}
