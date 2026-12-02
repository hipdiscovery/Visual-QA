# Visual QA — agent guide

Purpose: a local, disposable browser runner that screenshots allowlisted public HipDiscovery pages (today only the hipdiscovery.com Cloudflare Pages origin) at fixed viewports, runs scripted interaction journeys, and writes layout/runtime diagnostics to ignored `out/`. It holds no private source, credentials or logged-in state. Status: active. Machine: either (Windows, macOS or Linux with an installed Chrome, Edge or Chromium).
This repository is public: treat every committed byte and every output as shareable. Read `SECURITY.md` before changing what the runner may fetch or record.

## Folder map
- `qa/run.mjs` — the renderer: deployment probes, per-viewport capture, diagnostics, journeys, `report.json`/`summary.md`. Legacy oversized file under a no-growth baseline.
- `qa/local.mjs` — `npm run qa` entry; finds a browser (`qa/browser-executable.mjs`) then loads `run.mjs`.
- `qa/request-schema.mjs` — closed request schema and limits. `qa/network-policy.mjs` — allowlist, private-network and top-level navigation guards. `qa/redact.mjs` — URL/secret scrubbing for reports.
- `qa/page-settle.mjs`, `qa/diagnostic-policy.mjs` — bounded font/image settling and diagnostic classification.
- `qa/visual-diff-review.mjs` — byte-hash comparison of two screenshots (a review signal only).
- `qa/targets.json` — the only allowlisted targets, hosts and viewports. `qa-request.json` — the current example request.
- `qa/policy-check.mjs` — parse check, runs every `qa/*.test.mjs`, pin/integrity and target-safety checks.
- `tools/` — file-size budget (`checkFileSizes.py`, baseline JSON, Node launcher), agent policy check, and the shared Windows owner-folder helper in `tools/owner/` (used by `Setup Owner Folder.cmd`; see `docs/OWNER_FOLDER.md`).
- `docs/` — visual review scorecard and diff workflow for humans and agents.

## Run, test, deploy
- Install: `npm ci --ignore-scripts --no-audit --no-fund` (Node 20+). Never download another browser; set `CHROME_BIN` only if discovery fails.
- Run: `npm run qa -- <request.json>` (default `qa-request.json`). Request format is in `README.md`.
- Required gate before every commit: `npm test` (same as `npm run verify`) and `git diff --check`. It needs Python 3 for the file-size check. `npm run qa` is a separate real-browser gate that needs network access to the target.
- Owner-folder helper tests (only when touching `tools/owner/`): `python -B tools/owner/testOwnerFolder.py`.
- Deploy: none. Nothing is hosted; output goes to ignored `out/`.

## Conventions
- Branch: master. Commit and push directly; no force-push; no Co-Authored-By trailer; no GitHub Actions.
- Plain ES modules, Node built-ins plus `playwright-core` only. Put new logic in a focused `qa/*.mjs` module with a matching `qa/*.test.mjs` (picked up automatically), not in `qa/run.mjs`.
- When `qa/run.mjs` shrinks, lower its entry in `tools/fileSizeBaseline.json` (`bytes` = `normalizedBytes` + `lines`, to allow CRLF checkouts).
- `npm run qa` replaces `out/` once the request and deployment probes pass. Copy evidence you still need first, and never run two requests in one checkout at once.

## Cross-repo contracts (do not break)
- Inbound: Hip MCP (`hipdiscovery/Hip-MCP`) may launch this runner as a plain local process. It must never pass Hip MCP tokens, private files, logged-in browser profiles or desktop control into it.
- Inbound: other repos' QA requests (notably `hipdiscovery/hipdiscovery.com`'s `VISUAL_QA.md` workflow) rely on the targets, viewport names and request schema here.
- Outbound: deployment probes compare live bytes with the source repo's Git blob SHA (not raw SHA-1 or SHA-256), using that repo's line endings.

## Metered resources and secrets
None. Requests and outputs must never contain credentials, cookies, headers, signed URLs or real profiles.

## Do not touch
- `qa/targets.json` guards and their enforcement: HTTPS host allowlists, literal-IP and DNS-resolved private-network blocking, GET/HEAD only, bounded responses, blocked service workers. Never add an arbitrary URL, header, cookie or session escape hatch.
- The exact, integrity-locked `playwright-core` pin (checked in `qa/policy-check.mjs`).
- The no-growth size baseline on `qa/run.mjs`: extract modules instead of extending it.
- `tools/owner/ownerFolder.py` is a helper shared across the owner's repos; change it in step with them, not here alone.

## Landmines
- Interactive changes need exhaustive impacted-state coverage: every changed control and its loading, error, expanded and selected states at each affected breakpoint. Nested controls and their child states are part of the same required QA pass.
- Look at every screenshot. A passing run or quiet diagnostics is not visual approval; `qa/visual-diff-review.mjs` compares file bytes only.
- `qa/diagnostic-policy.mjs` excuses horizontal scroll only inside a contained overflow ancestor. Never blanket-ignore classes or offscreen controls.
- Request limits are 1 to 4 probes of 5 MiB each, 1 to 8 viewports, 1 to 20 journeys of 1 to 30 steps and 100 steps total, `waitMs` 0 to 2500; the schema has no tracing field, so do not invent one.
- The custom domain may serve a bot challenge to automation; that is why the target is the `pages.dev` origin. A "bot/interstitial challenge detected" issue is a real failure, not something to bypass.
- Screenshots cannot verify native controls or audio; report those surfaces as untested.

Shared contract: hipdiscovery/Claude-Instructions/shared/AGENT-CONTRACT.md @ 2026-11-16
System map and shared ceilings: hipdiscovery/Claude-Instructions/SYSTEM.md
