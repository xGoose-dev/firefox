import assert from "node:assert/strict";
import { test } from "node:test";
import { compileScheduledCondition, type PageSnapshot } from "../apps/firefox/src/shared/scheduledCondition";

const snapshot: PageSnapshot = { title: "Tickets", text: "Available", count: 3, exists: true };

test("evaluates a JavaScript condition against only the sampled page fields", () => {
  const check = compileScheduledCondition('snapshot.exists && snapshot.count >= 2 && snapshot.text.includes("Available")');
  assert.equal(check(snapshot), true);
  assert.equal(check({ ...snapshot, text: "Sold out" }), false);
  assert.equal(check({ ...snapshot, count: 1 }), false);
  assert.equal(compileScheduledCondition('!snapshot.exists || snapshot.title === "Tickets"')(snapshot), true);
});

test("rejects access to executable page objects and non-boolean results", () => {
  for (const source of ['document.cookie', 'fetch("https://example.org")', 'snapshot.constructor', 'snapshot.text.constructor("return true")()', 'snapshot.text.replace("a", "")', 'snapshot.exists; true']) {
    assert.throws(() => compileScheduledCondition(source));
  }
  assert.throws(() => compileScheduledCondition("snapshot.text")(snapshot), /return true or false/);
});
