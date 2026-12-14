import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("./visual-diff-review.mjs", import.meta.url));
const digest = (data) => createHash("sha256").update(data).digest("hex");

test("reports exact screenshot sizes, hashes, and whether bytes differ", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "visual-diff-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const old = join(folder, "old.png");
  const current = join(folder, "current.png");
  const first = Buffer.alloc(256_001, 19);
  const second = Buffer.concat([first, Buffer.from([0])]);
  writeFileSync(old, first);
  for (const [sample, changed] of [[first, false], [second, true]]) {
    writeFileSync(current, sample);
    const run = spawnSync(process.execPath, [cli, current, old], { encoding: "utf8", timeout: 5000 });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.equal(result.currentBytes, sample.length);
    assert.equal(result.baselineBytes, first.length);
    assert.equal(result.currentSha256, digest(sample));
    assert.equal(result.baselineSha256, digest(first));
    assert.equal(result.changed, changed);
    assert.equal(result.reviewRequired, changed);
  }
});

test("rejects a directory instead of treating it as a screenshot", (t) => {
  const folder = mkdtempSync(join(tmpdir(), "visual-diff-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const run = spawnSync(process.execPath, [cli, folder, folder], { encoding: "utf8", timeout: 5000 });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Screenshot must be a regular file/);
});
