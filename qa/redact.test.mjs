import assert from "node:assert/strict";
import { safeUrl, scrubMessage } from "./redact.mjs";
import { targetAllows } from "./network-policy.mjs";

assert.equal(safeUrl("https://u:p@example.com/a?token=x#h"), "https://example.com/a");
assert.equal(safeUrl("not a url"), "[invalid-url]");
const scrubbed = scrubMessage("GET https://a.example/x?sig=abc failed token=hunter2 Bearer abc.def " +
  "ghp_" + "a".repeat(30) + " AKIA" + "B".repeat(16) + " eyJ" + "x".repeat(12) + "." + "y".repeat(12) + "." + "z".repeat(12));
for (const leaked of ["sig=abc", "hunter2", "abc.def", "ghp_", "AKIA", "eyJ"]) {
  assert.ok(!scrubbed.includes(leaked), `scrubbed ${leaked}: ${scrubbed}`);
}
assert.ok(scrubMessage("x".repeat(500)).length <= 240, "messages are truncated");

const target = { allowedHosts: ["allowed.example"] };
assert.equal(targetAllows(target, "https://allowed.example/a"), true);
assert.equal(targetAllows(target, "https://ALLOWED.example/a"), true);
assert.equal(targetAllows(target, "http://allowed.example/a"), false);
assert.equal(targetAllows(target, "https://user@allowed.example/a"), false);
assert.equal(targetAllows(target, "https://other.example/a"), false);
console.log("Visual QA redaction and allowlist: ok");
