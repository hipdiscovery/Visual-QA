#!/usr/bin/env node

/**
 * Lightweight visual regression helper.
 *
 * Detects whether two screenshot files are byte-identical using SHA-256.
 * A difference is only a signal for an agent to inspect the rendered images;
 * this is intentionally not presented as perceptual or pixel-level scoring.
 */

import fs from "node:fs";
import { createHash } from "node:crypto";

const [, , currentPath, baselinePath] = process.argv;

if (!currentPath || !baselinePath) {
  console.error("Usage: node qa/visual-diff-review.mjs <current-image> <baseline-image>");
  process.exit(1);
}

async function fingerprint(filePath) {
  if (!(await fs.promises.stat(filePath)).isFile()) {
    throw new Error("Screenshot must be a regular file.");
  }
  const file = await fs.promises.open(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Screenshot must be a regular file.");
    const hash = createHash("sha256");
    let bytes = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      hash.update(chunk);
      bytes += chunk.length;
    }
    return { bytes, sha256: hash.digest("hex") };
  } finally {
    await file.close();
  }
}

const current = await fingerprint(currentPath);
const baseline = await fingerprint(baselinePath);
const changed = current.sha256 !== baseline.sha256;

const result = {
  currentBytes: current.bytes,
  baselineBytes: baseline.bytes,
  currentSha256: current.sha256,
  baselineSha256: baseline.sha256,
  changed,
  reviewRequired: changed,
  note: changed
    ? "Screenshot bytes changed. Inspect the rendered images before approval."
    : "Screenshot files are byte-identical. Visual inspection is still required for final approval."
};

console.log(JSON.stringify(result, null, 2));
