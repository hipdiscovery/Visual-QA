import assert from "node:assert/strict";
import fs from "node:fs";
import { validateRequest } from "./request-schema.mjs";

const targets = JSON.parse(fs.readFileSync("qa/targets.json", "utf8"));
const shipped = JSON.parse(fs.readFileSync("qa-request.json", "utf8"));
validateRequest(shipped, targets);

const variant = changes => ({ ...structuredClone(shipped), ...changes });
const rejects = (changes, pattern) => assert.throws(() => validateRequest(variant(changes), targets), pattern);

rejects({ cookies: "x" }, /Unsupported request field/);
rejects({ target: "constructor" }, /Unknown target/);
rejects({ target: "__proto__" }, /Unknown target/);
rejects({ viewports: ["constructor"] }, /Unknown viewport/);
rejects({ viewports: ["mobile", "mobile"] }, /duplicates/);
rejects({ path: "//evil.example/" }, /protocol-relative/);
rejects({ path: "/a?b=c" }, /query string/);
rejects({ deploymentProbes: undefined }, /requires deploymentProbes/);
rejects({ deploymentProbes: [{ path: "/a.css", gitBlobSha: "ABC" }] }, /40 lowercase hex/);
rejects({ waitMs: 2501 }, /waitMs/);
rejects({ journeys: [] }, /1-20 interaction journeys/);
rejects({ journeys: [{ name: "a", steps: [{ action: "type", selector: "x" }] }] }, /action must be/);
rejects({ journeys: [{ name: "a", steps: [{ action: "dispatch", selector: "x", event: "submit" }] }] }, /allowlisted event/);
assert.throws(() => validateRequest([], targets), /JSON object/);
console.log("Visual QA request schema: ok");
